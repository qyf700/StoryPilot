import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const renderTimeout = 8 * 60_000;

export function createRenderer(env = process.env) {
  const ffmpeg = env.STORYPILOT_FFMPEG || "ffmpeg";
  const ffprobe = env.STORYPILOT_FFPROBE || "ffprobe";
  const toolsReady = [ffmpeg, ffprobe].every(binary =>
    spawnSync(binary, ["-version"], { stdio: "ignore", timeout: 3000, windowsHide: true }).status === 0);
  const videoFilter = "scale=w='trunc(iw*min(720/iw,1280/ih)/2)*2':h='trunc(ih*min(720/iw,1280/ih)/2)*2'," +
    "pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=1";
  return {
    ready: toolsReady,
    async audioPauses(path, range) {
      // Preserve the original media clock; ignore silence that began before the retained cut.
      const {stderr} = await execute(ffmpeg, ["-hide_banner","-nostats","-nostdin","-i",path,
        "-map","0:a:0","-vn","-af","silencedetect=noise=-32dB:d=0.18","-f","null","-"],
        {timeout:20000,maxBuffer:1024*1024,windowsHide:true});
      const starts = [];
      let soundSince = 0, quietAt;
      for (const line of stderr.split(/\r?\n/)) {
        const marker = /\[silencedetect [^\]]+\] silence_(start|end): ([-\d.]+)/.exec(line);
        if (!marker) continue;
        const ms = Math.round(Number(marker[2])*1000);
        if (marker[1] === "start") { quietAt=ms; continue; }
        if (quietAt !== undefined && quietAt-Math.max(soundSince,range.startMs)>=120 &&
            Math.min(ms,range.endMs)-quietAt>=180) starts.push(quietAt);
        soundSince=ms;quietAt=undefined;
      }
      return starts;
    },
    async reviewFrame(path, timeMs = 0) {
      const { stdout } = await execute(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin",
        "-ss", (timeMs / 1000).toFixed(3), "-i", path, "-frames:v", "1",
        "-vf", "scale=384:384:force_original_aspect_ratio=decrease", "-q:v", "5",
        "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"],
        { encoding: "buffer", timeout: 10000, maxBuffer: 512 * 1024, windowsHide: true });
      if (!stdout.length) throw new Error("无法提取审看画面");
      return "data:image/jpeg;base64," + stdout.toString("base64");
    },
    async probeVideo(path) {
      if (!toolsReady) throw new Error("请先配置 FFmpeg 和 FFprobe");
      const { stdout } = await execute(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
        { timeout: 10000, maxBuffer: 4096, windowsHide: true });
      return Math.round(Number(stdout.trim()) * 1000);
    },
    async probeSpeech(path, maxMs = 120000) {
      if (!toolsReady) throw new Error("请先配置 FFmpeg 和 FFprobe");
      try {
        const { stdout } = await execute(ffprobe, ["-v", "error", "-select_streams", "a:0",
          "-show_entries", "stream=duration", "-of", "csv=p=0", path],
        { timeout: 10000, maxBuffer: 4096, windowsHide: true });
        const ms = Math.ceil(Number(stdout.trim()) * 1000);
        if (Number.isSafeInteger(ms) && ms > 0 && ms <= maxMs) return ms;
      } catch {}
      throw new Error("配音文件无法读取有效时长");
    },
    async render(files, manifest, media, captions) {
      if (!toolsReady) throw new Error("请先配置 FFmpeg 和 FFprobe");
      const signal = AbortSignal.timeout(renderTimeout);
      const call = (binary, args) => execute(binary, args, { signal, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
      const ff = args => call(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args]);
      await mkdir(files.path("."), { recursive: true });
      const temp = await mkdtemp(files.path("render-"));
      try {
        const segments = [];
        for (const [index, shot] of manifest.shots.entries()) {
          const segment = "clip-" + index + ".mp4";
          const source = files.path(media(shot.videoVersionId).filename);
          try {
            let audio = shot.audioVersionId && files.path(media(shot.audioVersionId).filename);
            if (shot.speechLines?.length) {
              audio = join(temp, "voices-" + index + ".wav");
              const inputs = shot.speechLines.flatMap(line => ["-i", files.path(media(line.mediaVersionId).filename)]);
              const tracks = shot.speechLines.map((line, n) => {
                const gap = line.startMs - (shot.speechLines[n - 1]?.endMs ?? 0);
                return "[" + n + ":a:0]aformat=sample_rates=48000:channel_layouts=stereo,adelay=" +
                  gap + "|" + gap + "[a" + n + "]";
              });
              const map = shot.speechLines.map((_, n) => "[a" + n + "]").join("");
              await ff([...inputs, "-filter_complex", tracks.join(";") + ";" + map +
                "concat=n=" + shot.speechLines.length + ":v=0:a=1[out]", "-map", "[out]", audio]);
            }
            const { stdout } = audio ? { stdout: "" } : await call(ffprobe, ["-v", "error", "-select_streams", "a:0",
              "-show_entries", "stream=index", "-of", "csv=p=0", source]);
            const audioInput = audio ? ["-i", audio] : stdout.trim() && shot.audioMode !== "mute" ? [] :
              ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"];
            const offset = (shot.sourceStartMs ?? 0) / 1000;
            const picture = offset ? "trim=start=" + offset + ",setpts=PTS-STARTPTS," + videoFilter : videoFilter;
            const sound = "aresample=async=1:first_pts=0,apad" +
              (offset ? ",atrim=start=" + offset + ",asetpts=PTS-STARTPTS" : "");
            await ff(["-filter_threads", "2", "-i", source, ...audioInput, "-map", "0:v:0", "-map", audioInput.length ? "1:a:0" : "0:a:0",
              "-vf", picture, "-af", sound, "-t", (shot.durationMs / 1000).toFixed(3),
              "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
              "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "128k", join(temp, segment)]);
          } catch {
            if (signal.aborted) throw new Error("成片合成超时");
            throw new Error("第 " + shot.number + " 个镜头无法解码或合成，请检查选用视频和配音文件");
          }
          segments.push("file '" + segment + "'", "duration " + (Math.ceil(shot.durationMs * 30 / 1000) / 30).toFixed(6));
        }
        const list = join(temp, "clips.txt");
        await writeFile(list, segments.join("\n") + "\n");
        const subtitle = join(temp, "subtitles.srt");
        if (captions.trim()) await writeFile(subtitle, captions);
        const output = join(temp, "episode.mp4");
        const concatList = process.platform === "win32" ? list.replaceAll("\\", "/") : list;
        const music = manifest.mix?.musicVersionId && (manifest.mix.musicPercent ?? 20) > 0
          ? files.path(media(manifest.mix.musicVersionId).filename) : null;
        const voiceGain = (manifest.mix?.dialoguePercent ?? 100) / 100;
        const limiter = "alimiter=limit=0.95:level=0:attack=1";
        const audioMix = music ? [
          // Both streams are present for the entire mix. Restore the sum after amix averages them.
          "-filter_complex", "[0:a:0]volume=" + voiceGain + "[voice];[1:a:0]volume=" +
            (manifest.mix.musicPercent ?? 20) / 100 + "[music];[voice][music]amix=inputs=2:duration=first,volume=2," + limiter + "[mix]",
          "-map", "[mix]", "-c:a", "aac", "-b:a", "128k"
        ] : ["-map", "0:a:0", ...(voiceGain === 1 ? ["-c:a", "copy"] :
          ["-af", "volume=" + voiceGain + "," + limiter, "-c:a", "aac", "-b:a", "128k"])];
        await ff(["-f", "concat", "-safe", "1", "-i", concatList, ...(music ? ["-stream_loop", "-1", "-i", music] : []),
          ...(captions.trim() ? ["-i", subtitle] : []), "-map", "0:v:0", "-c:v", "copy", ...audioMix,
          ...(captions.trim() ? ["-map", (music ? "2" : "1") + ":s:0", "-c:s", "mov_text", "-metadata:s:s:0", "language=zho"] : []),
          "-movflags", "+faststart", output]).catch(() => {
          throw new Error(signal.aborted ? "成片合成超时" : "无法合并镜头或写入字幕，请重新核对成片预检");
        });
        const filename = randomUUID() + ".mp4";
        await rename(output, files.path(filename));
        return filename;
      } finally {
        await rm(temp, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
}
