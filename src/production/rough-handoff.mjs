import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { transaction } from "../db.mjs";
import { Problem } from "../validation.mjs";
import { roughTimingRecipe } from "./rough-cut.mjs";
import { FPS, RATE, SAMPLES_PER_FRAME } from "./timeline-composition.mjs";

const execute = promisify(execFile);
const samplesPerMs = RATE / 1000;
const framesToMs = frames => frames * 1000 / FPS;

function spansFor(manifest) {
  const cumulative = manifest.timingRecipe === roughTimingRecipe;
  let milliseconds = 0, frames = 0;
  return manifest.shots.map(shot => {
    const startFrame = frames, startMs = cumulative ? milliseconds : Math.round(framesToMs(frames));
    milliseconds += shot.durationMs;
    frames = cumulative ? Math.max(frames + 1, Math.round(milliseconds * FPS / 1000)) : frames + Math.ceil(shot.durationMs * FPS / 1000);
    return { shot, startMs, startFrame, endFrame: frames };
  });
}

function hasDisplayFrame(from, to) {
  return to > from && Math.ceil(to * FPS / 1000) > Math.ceil(from * FPS / 1000);
}

function fitCaption(cue, offsetMs, frames) {
  const start = offsetMs + cue.startMs;
  const end = offsetMs + cue.endMs;
  const from = Math.max(0, start);
  const to = Math.min(Math.floor(framesToMs(frames)), end);
  if (hasDisplayFrame(from, to)) return { startMs: from, endMs: to, rounded: false };
  // A logical subtitle can land entirely outside its rounded picture span,
  // or fit between two frame samples. Keep it on the closest display frame.
  const frame = Math.max(0, Math.min(frames - 1, Math.floor(start * FPS / 1000)));
  return { startMs: Math.floor(framesToMs(frame)), endMs: Math.floor(framesToMs(frame + 1)), rounded: true };
}

function editableCaptions(cues, offsetMs, frames) {
  const items = cues.map((cue, index) => ({ cue, index, ...fitCaption(cue, offsetMs, frames) }))
    .sort((a, b) => a.cue.startMs - b.cue.startMs);
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1], item = items[i];
    // Preserve intentionally overlapping source cues. Trim a neighboring
    // cue only when the rounded boundary introduced the overlap and both
    // captions can still be displayed on separate frames.
    if (prev.cue.endMs > item.cue.startMs || item.startMs >= prev.endMs) continue;
    if (item.rounded && hasDisplayFrame(prev.startMs, item.startMs)) prev.endMs = item.startMs;
    else if (prev.rounded && hasDisplayFrame(prev.endMs, item.endMs)) item.startMs = prev.endMs;
  }
  return items;
}

function wave(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function createRoughHandoff(db, mediaDirectory, env) {
  db.exec("CREATE TABLE IF NOT EXISTS production_rough_handoffs (task_id TEXT PRIMARY KEY REFERENCES production_tasks(id), doc TEXT NOT NULL)");
  const saved = db.prepare("SELECT doc FROM production_rough_handoffs WHERE task_id=?");
  const findMedia = db.prepare("SELECT id, episode_id, target_id, filename, input FROM production_media WHERE id=?");
  const addMedia = db.prepare("INSERT INTO production_media (id,episode_id,target_id,slot,filename,mime,duration_ms,input,shot_revision_id,origin,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const episodeRevision = db.prepare("SELECT json_extract(doc,'$.episodeRevisionId') AS id FROM production_episodes WHERE id=?");
  const ffmpeg = env.STORYPILOT_FFMPEG || "ffmpeg", ffprobe = env.STORYPILOT_FFPROBE || "ffprobe";
  const inProgress = new Map();

  async function materialize(episode, job) {
    const existing = saved.get(job.id);
    if (existing) return JSON.parse(existing.doc);
    const spans = spansFor(job.input.manifest);
    if (!spans.length || spans.length > 300 || spans.at(-1).endFrame > 18000) {
      throw new Problem(422, "rough_timeline_limits", "四轨剪辑最多支持 300 镜或 10 分钟");
    }
    if (!job.filename || basename(job.filename) !== job.filename) throw new Error("Invalid rough file");
    const input = resolve(mediaDirectory, job.filename);
    const cwd = await mkdtemp(resolve(mediaDirectory, "timeline-rough-"));
    const options = { cwd, signal: AbortSignal.timeout(180000), maxBuffer: 128 * 1024, windowsHide: true };
    const ff = (...args) => execute(ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", ...args], options);
    const probe = (...args) => execute(ffprobe, ["-v", "error", ...args], options);
    const staged = [];
    const published = [];
    let committed = false;
    try {
      const cuts = spans.slice(1).map(span => span.startFrame);
      await ff("-i", input, "-map", "0:v:0", "-c:v", "copy", ...(cuts.length ? [
        "-f", "segment", "-segment_frames", cuts.join(","), "-reset_timestamps", "1", "clip-%03d.mp4"
      ] : ["clip-000.mp4"]));
      await ff("-i", input, "-map", "0:a:0", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "audio.pcm");
      const pcm = await readFile(join(cwd, "audio.pcm"));
      const clips = [], dialogue = [], cues = [], media = [];
      for (const [index, span] of spans.entries()) {
        const { shot, startMs, startFrame, endFrame } = span;
        const shotRevision = episode.shots[shot.shotId]?.revisions.find(revision => revision.id === shot.shotRevisionId);
        if (!shotRevision) throw new Error("Unknown rough-cut shot revision");
        const frames = endFrame - startFrame;
        const clipFile = "clip-" + String(index).padStart(3, "0") + ".mp4";
        const { stdout } = await probe("-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", clipFile);
        if (Number(stdout.trim()) !== frames) throw new Error("Rough-cut fragment has an unexpected frame count");
        const clipId = "clip-" + shot.shotId;
        const rough = { taskId: job.id, sourceVideoId: shot.video?.id ?? null, sourceVideoStartMs: shot.video?.startMs ?? null,
          closeup: shot.video?.closeup ?? null, imageVersionId: shot.image?.id ?? null };
        const source = shot.video && findMedia.get(shot.video.id);
        const inputReferences = source && JSON.parse(source.input).image;
        function stage(file, slot, length, extra = {}) {
          const id = randomUUID();
          const isVideo = slot === "video";
          const filename = id + (isVideo ? ".mp4" : ".wav");
          staged.push({ id, file, filename, slot, mime: isVideo ? "video/mp4" : "audio/wav",
            durationMs: isVideo ? Math.floor(framesToMs(length)) : Math.ceil(length / samplesPerMs),
            shotId: shot.shotId, revisionId: shot.shotRevisionId, input: { rough, ...extra } });
          media.push({ id, kind: isVideo ? "video" : "audio", length });
          return id;
        }
        const videoVersionId = stage(clipFile, "video", frames, inputReferences ? { image: inputReferences } : {});
        clips.push({ clipId, shotRevisionId: shot.shotRevisionId, videoVersionId, sourceInFrame: 0, sourceOutFrame: frames, originalAudio: "mute" });

        const frameStart = startFrame * SAMPLES_PER_FRAME, frameEnd = endFrame * SAMPLES_PER_FRAME;
        const audioBase = job.input.manifest.timingRecipe === roughTimingRecipe ? startMs * samplesPerMs : frameStart;
        const lines = shotRevision.lines ?? [];
        function lineId(cue) {
          if (cue.missingLineId) return cue.missingLineId;
          if (cue.recordingId) return findMedia.get(cue.recordingId)?.target_id ?? null;
          const matches = lines.filter(line => line.text === cue.text);
          return matches.length === 1 ? matches[0].id : null;
        }
        let original = shot.video?.audioMode === "original";
        if (shot.video?.audioMode === "auto" && !original && source?.episode_id === episode.id && basename(source.filename) === source.filename) {
          const audio = await probe("-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", resolve(mediaDirectory, source.filename));
          original = Boolean(audio.stdout.trim());
        }
        const takes = original ? [{ startMs: 0, endMs: shot.durationMs }] : shot.speech ?? [];
        for (const [takeIndex, cue] of takes.entries()) {
          const first = Math.max(frameStart, audioBase + cue.startMs * samplesPerMs);
          const last = Math.min(frameEnd, audioBase + cue.endMs * samplesPerMs, pcm.length / 2);
          if (last <= first) continue;
          const bytes = pcm.subarray(first * 2, last * 2);
          if (original && !bytes.some(byte => byte !== 0)) continue;
          const file = "take-" + index + "-" + takeIndex + ".wav";
          await writeFile(join(cwd, file), wave(bytes));
          const audioVersionId = stage(file, "audio", last - first, {
            take: original ? "original" : cue.recordingId ? "recorded" : "rehearsal",
            recordedVersionId: cue.recordingId ?? null
          });
          dialogue.push({ itemId: "rough-voice-" + shot.shotId + "-" + takeIndex, clipId,
            lineId: original ? null : lineId(cue), audioVersionId, offsetSamples: first - frameStart,
            sourceInSamples: 0, trimSamples: last - first, gain: 100 });
        }
        const relative = startMs - Math.round(framesToMs(startFrame));
        for (const { cue, index, startMs, endMs } of editableCaptions(shot.subtitles ?? [], relative, frames)) {
          cues.push({ cueId: "rough-cue-" + shot.shotId + "-" + index, clipId,
            lineId: lineId(cue), startMs, endMs, text: cue.text, styleId: "default" });
        }
      }
      if (dialogue.length > 2000 || cues.length > 2000) throw new Problem(422, "rough_timeline_limits", "对白或字幕超出四轨剪辑规格");
      for (const asset of staged) {
        published.push(resolve(mediaDirectory, asset.filename));
        await rename(join(cwd, asset.file), published.at(-1));
      }
      const result = transaction(db, () => {
        const prior = saved.get(job.id);
        if (prior) return JSON.parse(prior.doc);
        if (episodeRevision.get(episode.id)?.id !== episode.episodeRevisionId) {
          throw new Problem(409, "production_revision_changed", "制作素材刚刚更新，请用当前剧集重新生成粗剪。");
        }
        for (const asset of staged) {
          addMedia.run(asset.id, episode.id, asset.shotId, asset.slot, asset.filename, asset.mime, asset.durationMs,
            JSON.stringify(asset.input), asset.revisionId, "rough-cut", new Date().toISOString());
        }
        const result = { media, clips, dialogue, cues };
        db.prepare("INSERT INTO production_rough_handoffs VALUES (?,?)").run(job.id, JSON.stringify(result));
        return result;
      });
      committed = result.media[0]?.id === media[0]?.id;
      return result;
    } catch (error) {
      if (error instanceof Problem) throw error;
      const failure = new Problem(422, "rough_handoff_media_failed", "无法拆分这版粗剪，请检查成片文件和 FFmpeg 后重试。");
      failure.cause = error;
      throw failure;
    } finally {
      if (!committed) await Promise.all(published.map(file => rm(file, { force: true })));
      await rm(cwd, { recursive: true, force: true });
    }
  }

  return (episode, job) => {
    if (!inProgress.has(job.id)) {
      inProgress.set(job.id, materialize(episode, job).finally(() => inProgress.delete(job.id)));
    }
    return inProgress.get(job.id);
  };
}
