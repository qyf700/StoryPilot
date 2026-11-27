import { transaction } from "../db.mjs";
import { identifier, integer, missing, Problem, requireValue, shortText } from "../validation.mjs";
import { DEFAULT_ASPECT_RATIO, makeComposition, outputName, timelineExportSettings } from "./timeline-composition.mjs";

export const timelineExportKind = "timeline-export";
const mime = { mp4: "video/mp4", srt: "application/x-subrip; charset=utf-8", zip: "application/zip" };

export function createTimelineExports({ db, files, available, renderer, media, episode, addTask, task, updateTask, readDraft, startDirector }) {
  db.exec(`CREATE TABLE IF NOT EXISTS timeline_review_notes (
    export_id TEXT NOT NULL REFERENCES production_tasks(id), request_id TEXT NOT NULL,
    note TEXT NOT NULL, PRIMARY KEY (export_id, request_id)
  )`);
  const notes = db.prepare("SELECT note FROM timeline_review_notes WHERE export_id=? ORDER BY rowid DESC");
  const saveNote = db.prepare("INSERT INTO timeline_review_notes VALUES (?,?,?)");
  const existingNote = db.prepare("SELECT note FROM timeline_review_notes WHERE export_id=? AND request_id=?");
  const number = db.prepare("SELECT COUNT(*) AS n FROM production_episodes WHERE project_id=? AND " +
    "rowid <= (SELECT rowid FROM production_episodes WHERE id=?)");
  const recent = db.prepare("SELECT doc FROM production_tasks WHERE kind=? AND episode_id=? ORDER BY rowid DESC LIMIT 20");
  const find = db.prepare("SELECT doc FROM production_tasks WHERE kind=? AND episode_id=? " +
    "AND json_extract(doc, '$.input.manifest.timelineRevisionId')=? AND json_extract(doc, '$.input.manifest.height')=? " +
    "AND json_extract(doc, '$.input.manifest.burnCaptions')=? " +
    "AND COALESCE(json_extract(doc, '$.input.manifest.aspectRatio'), '9:16')=? " +
    "AND COALESCE(json_extract(doc, '$.input.manifest.transition'), 'cut')=? ORDER BY rowid DESC LIMIT 1");
  const active = db.prepare("SELECT 1 FROM production_tasks WHERE kind=? AND episode_id=? AND state IN ('queued','rendering')");
  function describe(job, adoptedId) {
    const { timelineRevisionId, timelineHash, width, height, aspectRatio = DEFAULT_ASPECT_RATIO,
      burnCaptions, transition = "cut", durationFrames } = job.input.manifest;
    return { id: job.id, adopted: job.id === adoptedId, state: job.state, timelineRevisionId, timelineHash,
      width, height, aspectRatio, burnCaptions, transition,
      durationFrames, sourceExportId: job.input.repairId ? task(job.input.repairId).input.timelineExportId : undefined,
      candidate: job.input.repairId ? !task(job.input.repairId).adopted : false, createdAt: job.createdAt, error: job.error, artifacts: Object.keys(job.artifacts ?? {}) };
  }
  function ready() {
    if (!available) throw new Problem(503, "renderer_unavailable", "服务端需要配置 FFmpeg 和 FFprobe");
  }
  function checkCapacity(episodeId) {
    if (active.get(timelineExportKind, episodeId)) throw new Problem(409, "export_in_progress", "本剧集已有剪辑正在合成");
  }

  return async function route({ req, res, send, requestBody, projectId, episodeId, projectTitle, path, search, readSnapshot, reserve }) {
    const e = episode(projectId, episodeId);
    const [id, artifact] = path;
    if (!path.length && req.method === "GET") {
      return send(res, 200, recent.all(timelineExportKind, e.id).map(row => describe(JSON.parse(row.doc), e.timelineFilmId)));
    }
    const preview = path.length === 1 && id === "preflight" && req.method === "GET";
    if (preview || (!path.length && req.method === "POST")) {
      const input = preview ? { timelineRevisionId: search.get("timelineRevisionId"),
        height: search.has("height") ? Number(search.get("height")) : undefined,
        aspectRatio: search.get("aspectRatio") ?? undefined, transition: search.get("transition") ?? undefined,
        burnCaptions: search.get("burnCaptions") !== "false" } : await requestBody(req, 8192);
      const revision = identifier(input.timelineRevisionId, "时间线版本 ID");
      const settings = timelineExportSettings(input);
      const { aspectRatio, height, burnCaptions, transition } = settings;
      const existing = () => {
        const row = find.get(timelineExportKind, e.id, revision, height, Number(burnCaptions), aspectRatio, transition);
        return row && JSON.parse(row.doc);
      };
      if (!preview) {
        const job = existing();
        if (job) return send(res, 202, describe(job));
        checkCapacity(e.id);
      }
      ready();
      const { snapshot, registered } = await readSnapshot(revision);
      const manifest = makeComposition(snapshot, registered, e, projectTitle, number.get(projectId, e.id).n, media, settings);
      const { video, upscaleCount, paddedCount } = await renderer.preflight(files, manifest, media);
      if (preview) return send(res, 200, { timelineRevisionId: revision, durationFrames: manifest.durationFrames,
        width: manifest.width, height, aspectRatio, burnCaptions, transition, upscaleCount, paddedCount });
      const job = transaction(db, () => {
        const saved = existing();
        if (saved) return saved;
        checkCapacity(e.id);
        return addTask(e, timelineExportKind, { manifest, video });
      });
      return send(res, 202, describe(job));
    }
    if (!id || path.length > 2) throw missing("剪辑导出");
    const jobId = identifier(id, "导出任务 ID");
    const get = () => {
      const job = task(jobId);
      if (job.kind !== timelineExportKind || job.episodeId !== e.id) throw missing("剪辑导出");
      return job;
    };
    if (artifact === "retry" && req.method === "POST") {
      const job = transaction(db, () => {
        const saved = get();
        if (saved.state !== "failed") return saved;
        ready();
        checkCapacity(e.id);
        updateTask(saved, "queued", { error: null });
        return get();
      });
      return send(res, 202, describe(job));
    }
    const job = get();
    if (!artifact && req.method === "GET") return send(res, 200, describe(job,e.timelineFilmId));
    if (artifact === "notes" && job.state === "succeeded") {
      const describeNote = note => ({ ...note, shotUrl: note.shotId && Object.hasOwn(e.shots, note.shotId)
        ? "/?" + new URLSearchParams({ project: projectId, episode: episodeId, shot: note.shotId }) : null });
      if (req.method === "GET") return send(res, 200, notes.all(job.id).map(row => describeNote(JSON.parse(row.note))));
      if (req.method === "POST") {
        const input = await requestBody(req, 16384);
        const requestId = identifier(input.requestId, "反馈编号");
        const manifest = job.input.manifest;
        const frame = integer(input.frame, 0, manifest.durationFrames - 1, "成片帧号");
        const text = shortText(input.text, "反馈", 2000, true);
        const note = transaction(db, () => {
          const prior = existingNote.get(job.id, requestId);
          if (prior) {
            const saved = JSON.parse(prior.note);
            if (saved.frame !== frame || saved.text !== text) throw new Problem(409, "note_conflict", "反馈编号已用于其他内容");
            return saved;
          }
          const index = manifest.clips.findIndex(item => item.startFrame <= frame && frame < item.endFrame);
          const clip = manifest.clips[index];
          if (!clip) throw new Problem(422, "missing_clip", "该帧无法对应到导出片段");
          const value = { id: requestId, text, frame, clipNumber: index + 1, clipId: clip.clipId,
            shotId: clip.shotId ?? null, title: clip.title ?? "导入片段", shotRevisionId: clip.shotRevisionId,
            videoVersionId: clip.videoVersionId, sourceFrame: clip.sourceInFrame + frame - clip.startFrame,
            timelineRevisionId: manifest.timelineRevisionId, timelineHash: manifest.timelineHash };
          saveNote.run(job.id, requestId, JSON.stringify(value));
          return value;
        });
        return send(res, 200, describeNote(note));
      }
    }
    if (artifact === "director" && req.method === "POST" && job.state === "succeeded") {
      const input = await requestBody(req, 8192);
      const noteId = identifier(input.noteId, "反馈编号");
      const director = transaction(db, () => {
        const row = existingNote.get(job.id, noteId);
        if (!row) throw missing("当前导出的反馈");
        const note = JSON.parse(row.note);
        if (note.director) {
          const prior = readDraft(note.director.draftId);
          if (input.retryDraftId !== prior.id || !["failed", "discarded"].includes(prior.state)) return note.director;
        }
        const current = episode(projectId, episodeId);
        const shot = current.shots[note.shotId];
        if (!shot || shot.revisions.at(-1).id !== note.shotRevisionId || shot.selected.video !== note.videoVersionId) {
          throw new Problem(409, "review_source_changed", "当前分镜或选用视频已变更，请核对素材并从新的剪辑导出发起分析。");
        }
        const manifest = job.input.manifest;
        const context = { timelineExportId: job.id, timelineRevisionId: note.timelineRevisionId, timelineHash: note.timelineHash,
          noteId, clipId: note.clipId, frame: note.frame, sourceFrame: note.sourceFrame,
          shotId: note.shotId, scope: [note.shotId], shotNumber: current.order.indexOf(note.shotId) + 1,
          renderedShotNumber: note.clipNumber, shotRevisionId: note.shotRevisionId, videoVersionId: note.videoVersionId,
          timeMs: Math.floor(note.frame * 1000 / manifest.fps), shotTimeMs: Math.floor(note.sourceFrame * 1000 / manifest.fps),
          caption: manifest.cues.find(cue => cue.startFrame <= note.frame && note.frame < cue.endFrame)?.text ?? null,
          clipCountForShot: manifest.clips.filter(clip => clip.shotId === note.shotId).length };
        if (input.adjacent === "previous" || input.adjacent === "next") {
          const index = note.clipNumber - 1 + (input.adjacent === "next" ? 1 : -1);
          const other = manifest.clips[index], otherShot = current.shots[other?.shotId];
          requireValue(otherShot && otherShot.revisions.at(-1).id === other.shotRevisionId &&
            otherShot.selected.video === other.videoVersionId, "相邻片段不存在或素材版本已变更");
          context.scope = [...new Set([...context.scope, other.shotId])];
          context.adjacentShotNumber = current.order.indexOf(other.shotId) + 1;
          context.adjacentRenderedShotNumber = index + 1;
        }
        context.visual = input.visual === true;
        note.director = startDirector(current, note, context, reserve);
        db.prepare("UPDATE timeline_review_notes SET note=? WHERE export_id=? AND request_id=?")
          .run(JSON.stringify(note), job.id, noteId);
        return note.director;
      });
      return send(res, 202, director);
    }
    const extension = artifact === "play" ? "mp4" : artifact;
    if (req.method === "GET" && job.state === "succeeded" && Object.hasOwn(mime, extension) && job.artifacts?.[extension]) {
      return files.deliver(req, res, job.artifacts[extension], mime[extension],
        artifact === "play" ? undefined : outputName(job.input.manifest, extension));
    }
    throw missing("剪辑导出结果");
  };
}
