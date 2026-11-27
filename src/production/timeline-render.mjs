import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { Problem } from "../validation.mjs";
import { writeZip } from "./media.mjs";
import { renderTimeout } from "./render.mjs";
import { FPS, RATE, SAMPLES_PER_FRAME, timelineSrt, visibleIntervals } from "./timeline-composition.mjs";

const execute = promisify(execFile);
const seconds = frames => (frames / FPS).toFixed(9);
const normalizeFrames = "fps=fps=" + FPS + ":start_time=0";
const fadeFrames = 6;
const captionStyles = {
  default: "",
  highlight: ",PrimaryColour=&H0053DCFF",
  boxed: ",BorderStyle=3,Outline=3,Shadow=0,OutlineColour=&H20000000",
  top: ""
};

export function createTimelineRenderer(env = process.env) {
  const ffmpeg = env.STORYPILOT_FFMPEG || "ffmpeg", ffprobe = env.STORYPILOT_FFPROBE || "ffprobe";
  const font = process.platform === "win32" ? "Microsoft YaHei" : "Noto Sans CJK SC";
  const sourcePath = (files, media, id) => resolve(files.path(media(id).filename));

  async function countUsableFrames(path, requiredFrames) {
    try {
      const { stdout } = await execute(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-xerror",
        "-threads", "2", "-i", path, "-map", "0:v:0", "-an", "-filter_threads", "2", "-vf", normalizeFrames,
        "-frames:v", String(requiredFrames), "-progress", "pipe:1", "-nostats", "-f", "null", "-"],
        { timeout: 30000, maxBuffer: 64 * 1024, windowsHide: true });
      const report = [...stdout.matchAll(/^frame=\s*(\d+)\s*$/gm)].at(-1);
      if (!report) throw new Error("FFmpeg progress is missing a frame count");
      return Number(report[1]);
    } catch (cause) {
      throw new Error("无法核对候选视频可用帧，请检查素材或 FFmpeg 后重试下载", { cause });
    }
  }

  async function preflight(files, manifest, media) {
    const video = {};
    for (let index = 0; index < manifest.sources.length; index += 6) {
      await Promise.all(manifest.sources.slice(index, index + 6).map(async source => {
        try {
          const path = sourcePath(files, media, source.id);
          if (source.kind === "audio") {
            if (!(await stat(path)).isFile()) throw new Error("missing file");
            return;
          }
          const { stdout } = await execute(ffprobe, ["-v", "error", "-show_entries",
            "stream=codec_type,width,height:stream_tags=rotate:stream_side_data=rotation", "-of", "json", path],
            { timeout: 8000, maxBuffer: 64 * 1024, windowsHide: true });
          const { streams } = JSON.parse(stdout);
          const picture = streams.find(stream => stream.codec_type === "video" && stream.width && stream.height);
          const rotation = picture.side_data_list?.find(entry => entry.rotation !== undefined)?.rotation ??
            Number(picture.tags?.rotate ?? 0);
          const rotated = Math.abs(rotation) % 180 === 90;
          video[source.id] = { width: rotated ? picture.height : picture.width,
            height: rotated ? picture.width : picture.height, audio: streams.some(stream => stream.codec_type === "audio") };
        } catch {
          throw new Problem(422, "timeline_media_unreadable", "无法读取所选素材，请核对素材版本", { mediaVersionId: source.id });
        }
      }));
    }
    const used = manifest.clips.map(clip => video[clip.videoVersionId]);
    const upscaleCount = used.filter(item => Math.min(manifest.width / item.width, manifest.height / item.height) > 1).length;
    const targetRatio = manifest.width / manifest.height;
    const paddedCount = used.filter(item => Math.abs(item.width / item.height - targetRatio) > 0.003).length;
    return { video, upscaleCount, paddedCount };
  }

  async function render(files, manifest, media, video) {
    await mkdir(files.path("."), { recursive: true });
    const tmp = await mkdtemp(files.path("timeline-render-"));
    const id = randomUUID();
    const outputs = { mp4: id + ".mp4", srt: id + ".srt", zip: id + ".zip" };
    const signal = AbortSignal.timeout(renderTimeout);
    const ff = args => execute(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args],
      { cwd: tmp, signal, windowsHide: true, maxBuffer: 128 * 1024 });
    const source = key => sourcePath(files, media, key);
    const samples = manifest.durationFrames * SAMPLES_PER_FRAME;
    const sourceLengths = new Map(manifest.sources.map(item => [item.id, item.length]));
    const captions = timelineSrt(manifest);
    const originals = new Set();
    const clips = [];
    const inputs = [];
    function audio(key, start, from, length, gain, loop = 0) {
      if (gain > 0) inputs.push({ path: source(key), start, from, length, gain, loop });
    }

    async function mixTracks() {
      let stems = [];
      for (let index = 0; index < inputs.length; index += 16) {
        const group = inputs.slice(index, index + 16);
        const filters = group.map((track, n) => {
          const loop = track.loop ? ",apad=whole_len=" + track.loop + ",atrim=end_sample=" + track.loop +
            ",aloop=loop=-1:size=" + track.loop : "";
          return "[" + n + ":a]aresample=" + RATE + ",aformat=sample_fmts=fltp:channel_layouts=stereo" + loop +
            ",apad,atrim=start_sample=" + track.from + ":end_sample=" + (track.from + track.length) +
            ",asetpts=PTS-STARTPTS,volume=" + track.gain / 100 + ",adelay=" + track.start + "S|" + track.start +
            "S,apad,atrim=end_sample=" + samples + "[a" + n + "]";
        });
        filters.push(group.map((_, n) => "[a" + n + "]").join("") +
          (group.length === 1 ? "anull" : "amix=inputs=" + group.length + ":duration=first,volume=" + group.length) + "[out]");
        const stem = "stem-" + index + ".wav";
        await ff([...group.flatMap(item => ["-i", item.path]), "-filter_complex_threads", "2",
          "-filter_complex", filters.join(";\n"), "-map", "[out]", "-c:a", "pcm_f32le", stem]);
        stems.push(stem);
      }
      // Normalize all inputs to the same duration before summing, including on older FFmpeg builds.
      for (let round = 0; stems.length > 16; round++) {
        const next = [];
        for (let index = 0; index < stems.length; index += 16) {
          const group = stems.slice(index, index + 16);
          const stem = "submix-" + round + "-" + index + ".wav";
          if (group.length === 1) { next.push(group[0]); continue; }
          await ff([...group.flatMap(name => ["-i", name]), "-filter_complex_threads", "2", "-filter_complex",
            "amix=inputs=" + group.length + ":duration=first,volume=" + group.length, "-c:a", "pcm_f32le", stem]);
          next.push(stem);
        }
        stems = next;
      }
      return stems;
    }

    try {
      for (const [index, clip] of manifest.clips.entries()) {
        const name = "clip-" + index + ".mp4";
        const filters = [normalizeFrames, "tpad=stop_mode=clone:stop_duration=1",
          "trim=start_frame=" + clip.sourceInFrame + ":end_frame=" + clip.sourceOutFrame, "setpts=PTS-STARTPTS",
          "scale=" + manifest.width + ":" + manifest.height + ":force_original_aspect_ratio=decrease:force_divisible_by=2",
          "pad=" + manifest.width + ":" + manifest.height + ":(ow-iw)/2:(oh-ih)/2", "setsar=1"];
        const next = manifest.clips[index + 1];
        const fadeAll = manifest.transition === "fade-black";
        const fadeSelected = manifest.transition === "timeline";
        const fadeIn = index > 0 && (fadeAll || (fadeSelected && clip.incomingTransition === "fade-black"));
        const fadeOut = Boolean(next) && (fadeAll || (fadeSelected && next.incomingTransition === "fade-black"));
        // Keep the edit point and audio clocks unchanged. Short shots get a shorter fade.
        const frames = clip.endFrame - clip.startFrame;
        const length = Math.min(fadeFrames, Math.floor((frames - 1) / 2));
        if (length > 0 && fadeIn) filters.push("fade=t=in:s=0:n=" + length);
        if (length > 0 && fadeOut) filters.push("fade=t=out:s=" + (frames - 1 - length) + ":n=" + length);
        try {
          // A CFR intermediate gives the last sample a full duration for subtitle re-encoding.
          await ff(["-filter_threads", "2", "-i", source(clip.videoVersionId), "-map", "0:v:0", "-an", "-vf", filters.join(","),
            "-r", "30", "-fps_mode", "cfr", "-c:v", "libx264", "-threads", "2", "-bf", "0", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
            "-video_track_timescale", "30000", name]);
        } catch (cause) {
          throw new Problem(422, "clip_render_failed", "第 " + (index + 1) + " 段视频合成失败，请核对选用素材", { cause });
        }
        clips.push({ filename: join(basename(tmp), name), name: clip.file });
        if (clip.originalAudio === "source" && video[clip.videoVersionId].audio) {
          originals.add(clip.videoVersionId);
          audio(clip.videoVersionId, clip.startFrame * SAMPLES_PER_FRAME, clip.sourceInFrame * SAMPLES_PER_FRAME,
            (clip.endFrame - clip.startFrame) * SAMPLES_PER_FRAME, manifest.originalGain);
        }
      }
      const index = manifest.clips.flatMap((clip, n) => ["file clip-" + n + ".mp4",
        "duration " + seconds(clip.endFrame - clip.startFrame)]);
      await writeFile(join(tmp, "clips.txt"), index.join("\n") + "\n");
      await writeFile(join(tmp, "captions.srt"), captions);
      for (const line of manifest.dialogue) audio(line.audioVersionId, line.startSamples, line.sourceInSamples, line.trimSamples, line.gain);
      const music = manifest.music.filter(track => !track.muted)
        .map(track => ({ ...track, endSamples: track.startSamples + track.durationSamples }));
      for (const { item, start, end } of visibleIntervals(music, "startSamples", "endSamples")) {
        const loop = item.loop ? sourceLengths.get(item.audioVersionId) : 0;
        const offset = item.sourceInSamples + start - item.startSamples;
        audio(item.audioVersionId, start, loop ? offset % loop : offset, end - start, item.gain, loop);
      }
      const stems = await mixTracks();
      const sound = stems.length ? stems.flatMap(name => ["-i", name]) : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
      const mix = stems.length > 1 ? stems.map((_, n) => "[" + (n + 1) + ":a]").join("") +
        "amix=inputs=" + stems.length + ":duration=first,volume=" + stems.length + "," : "[1:a]";
      const filters = mix + "alimiter=limit=0.95:level=0:attack=1,atrim=end_sample=" + samples + "[out]";
      const overlays = [];
      if (manifest.burnCaptions && captions) {
        const events = visibleIntervals(manifest.cues, "startFrame", "endFrame");
        for (const [style, overrides] of Object.entries(captionStyles)) {
          const cues = events.filter(({ item }) => (Object.hasOwn(captionStyles, item.styleId) ? item.styleId : "default") === style)
            .map(({ start, end, item }) => ({ ...item, startFrame: start, endFrame: end }));
          if (!cues.length) continue;
          const file = style + ".srt";
          await writeFile(join(tmp, file), timelineSrt({ cues }));
          // libass force_style uses SSA alignment flags (6 is top-center).
          const alignment = style === "top" ? 6 : 2;
          overlays.push("subtitles=" + file + ":force_style='FontName=" + font + ",FontSize=17,Outline=1,MarginV=31,Alignment=" + alignment + overrides + "'");
        }
      }
      const picture = manifest.burnCaptions && captions ? ["-vf",
        ["settb=1/30", "setpts=N", ...overlays].join(","),
        "-r", "30", "-fps_mode", "cfr",
        "-c:v", "libx264", "-threads", "2", "-bf", "0", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p"] : ["-c:v", "copy"];
      await ff(["-f", "concat", "-safe", "1", "-i", "clips.txt", ...sound, "-filter_threads", "2", "-filter_complex_threads", "2",
        "-filter_complex", filters, "-map", "0:v:0", "-map", "[out]", ...picture, "-c:a", "aac", "-b:a", "160k",
        "-video_track_timescale", "30000", "-movflags", "+faststart", "film.mp4"]);

      const { stdout } = await execute(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries",
        "stream=nb_frames,duration_ts,time_base", "-of", "json", join(tmp, "film.mp4")],
        { signal, maxBuffer: 4096, windowsHide: true });
      const track = JSON.parse(stdout).streams[0];
      if (Number(track?.nb_frames) !== manifest.durationFrames || track?.time_base !== "1/30000" ||
          track.duration_ts !== manifest.durationFrames * 1000) {
        throw new Problem(422, "timeline_duration_mismatch", "合成时长与所选时间线不一致，请检查素材后重试");
      }
      const included = manifest.sources.map(item => item.kind === "audio" || originals.has(item.id) ? item : { ...item, file: null });
      await writeZip(files, id, [...clips, ...included.filter(item => item.file)
        .map(item => ({ name: item.file, filename: media(item.id).filename })),
        { name: "subtitles.srt", text: captions },
        { name: "manifest.json", text: JSON.stringify({ ...manifest, sources: included }, null, 2) }]);
      await rename(join(tmp, "film.mp4"), files.path(outputs.mp4));
      await rename(join(tmp, "captions.srt"), files.path(outputs.srt));
      return outputs;
    } catch (cause) {
      await Promise.all(Object.values(outputs).map(files.remove));
      if (signal.aborted) throw new Error("剪辑导出超时，可重试合成", { cause });
      if (cause instanceof Problem) throw cause;
      throw new Error("剪辑导出失败，请检查音频素材及 FFmpeg 配置", { cause });
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
  return { preflight, render, countUsableFrames };
}
