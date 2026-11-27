import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";
import { createRoughHandoff } from "./production/rough-handoff.mjs";
import { convertTimelineEpisode } from "./production/timeline-seed.mjs";
import { editableTimeline } from "./production/timeline-repair.mjs";
import { Problem, identifier, missing, requireValue } from "./validation.mjs";

const execute = promisify(execFile);
export const timelinePath = path => path.length === 7 && path[0] === "api" && path[1] === "projects" &&
  path[3] === "production" && path[4] === "episodes" && path[6] === "timeline";

export function createTimelineGateway(db, mediaDirectory, env = process.env) {
  if (!env.STORYPILOT_TIMELINE_URL) return null;
  const origin = new URL(env.STORYPILOT_TIMELINE_URL);
  const key = env.STORYPILOT_TIMELINE_GATEWAY_KEY ?? "";
  if (!["https:", "http:"].includes(origin.protocol) || origin.pathname !== "/" ||
      origin.search || origin.hash || origin.username || origin.password ||
      (origin.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
    throw new Error("Timeline gateway requires HTTPS or loopback HTTP and a 32–128 character gateway key");
  }
  const episodes = db.prepare("SELECT id, project_id, doc FROM production_episodes WHERE id = ? AND project_id = ?");
  const media = db.prepare("SELECT * FROM production_media WHERE episode_id = ? ORDER BY created_at, id");
  const ffprobe = env.STORYPILOT_FFPROBE || "ffprobe";
  const roughTask = db.prepare("SELECT doc FROM production_tasks WHERE id=? AND episode_id=? AND kind='rough-cut' AND state='succeeded'");
  const prepareRough = createRoughHandoff(db, mediaDirectory, env);

  async function probe(filename) {
    if (!filename || basename(filename) !== filename) throw new Error("Invalid audio file");
    const { stdout } = await execute(ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries",
      "stream=duration", "-of", "csv=p=0", resolve(mediaDirectory, filename)],
      { timeout: 10000, windowsHide: true, maxBuffer: 4096 });
    return Math.ceil(Number(stdout.trim()) * 1000);
  }

  async function remote(path, account, { method = "GET", body, headers = {} } = {}) {
    try {
      const response = await fetch(new URL(path, origin), { method, headers: {
        Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers, "X-Timeline-Key": key, "X-Timeline-Account": account
      }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(8000) });
      return { status: response.status, body: await response.json().catch(() => null) };
    } catch {
      throw new Problem(503, "timeline_unavailable", "时间线服务暂时不可用，草稿已保留，可重试。");
    }
  }

  function checked(response) {
    if (response.status >= 200 && response.status < 300 && response.body) return response.body;
    if (response.status === 409) {
      if (response.body?.error === "rough_timeline_already_edited") {
        throw new Problem(409, "rough_timeline_already_edited", "四轨已有剪辑，已保留当前时间线。");
      }
      const changed = response.body?.error === "production_revision_changed";
      throw new Problem(409, response.body?.error ?? "timeline_conflict",
        changed ? "制作素材已有新版本，当前剪辑和本地草稿已保留。" : "另一个工作区保存了新版本，当前草稿已保留。",
        response.body?.details);
    }
    if (response.status === 422 || response.status === 413) {
      throw new Problem(response.status, response.body?.error ?? "invalid_timeline",
        "服务器校验未通过，当前草稿已保留。", response.body?.details);
    }
    if (response.status === 404) throw missing("时间线");
    throw new Problem(503, "timeline_unavailable", "时间线服务暂时不可用，草稿已保留，可重试。");
  }

  function draft(project, episode) {
    const row = episodes.get(episode, project);
    if (!row) throw missing("剧集");
    return { row, source: JSON.parse(row.doc) };
  }

  return {
    async ready() {
      try {
        const response = await remote("/internal/timeline/readiness", "health");
        return response.status === 200 && response.body?.ready === true;
      } catch { return false; }
    },
    async head(project, episode, user) {
      return checked(await remote("/internal/timeline/projects/" + project + "/episodes/" + episode, user?.username ?? "local"));
    },
    async route({ req, res, send, requestBody, projectId, episodeId, user, projectTitle, reserve, suffix, exportRoute }) {
      identifier(episodeId, "剧集 ID");
      const account = user?.username ?? "local";
      const scope = createHash("sha256").update(user?.id ?? "local").digest("hex").slice(0, 24);
      const path = "/internal/timeline/projects/" + projectId + "/episodes/" + episodeId;
      if (suffix.length) {
        if (suffix.length === 1 && suffix[0] === "rough-cut" && req.method === "POST") {
          const input = await requestBody(req, 8192);
          const taskId = identifier(input.taskId, "粗剪任务 ID");
          const { row, source } = draft(projectId, episodeId);
          const taskRow = roughTask.get(taskId, episodeId);
          if (!taskRow) throw missing("已完成的粗剪");
          const job = JSON.parse(taskRow.doc);
          const previous = await remote(path + "/state", account);
          const state = previous.status === 404 ? null : checked(previous);
          if (state?.roughCutId === taskId) return send(res, 200, { snapshot: state.snapshot });
          if (state?.edited) throw new Problem(409, "rough_timeline_already_edited", "四轨已有剪辑，已保留当前时间线。");
          if (job.input.manifest.episodeRevisionId !== source.episodeRevisionId) {
            throw new Problem(409, "production_revision_changed", "此粗剪来自旧剧集版本，请重新生成当前粗剪。");
          }
          const handoff = await prepareRough(source, job);
          const seed = await convertTimelineEpisode(row, media.all(episodeId), { probe });
          seed.media = [...new Map([...seed.media, ...handoff.media].map(item => [item.id, item])).values()];
          seed.timeline = { clips: handoff.clips, dialogue: handoff.dialogue, cues: handoff.cues, music: [], originalGain: 100 };
          if (draft(projectId, episodeId).source.episodeRevisionId !== source.episodeRevisionId) {
            throw new Problem(409, "production_revision_changed", "制作素材刚刚更新，请用当前剧集重新生成粗剪。");
          }
          const query = new URLSearchParams({ roughCutId: taskId });
          if (state) query.set("knownRevision", state.snapshot.timelineRevisionId);
          const snapshot = checked(await remote(path + "/seed?" + query, account, { method: "POST", body: seed }));
          return send(res, 200, { snapshot });
        }
        if (suffix.length === 1 && suffix[0] === "reconcile" && req.method === "POST") {
          const input = await requestBody(req, 8192);
          const { row, source } = draft(projectId, episodeId);
          const state = checked(await remote(path + "/state", account));
          const baseline = state.snapshot;
          if (input.base !== baseline.timelineRevisionId || input.source !== source.episodeRevisionId) {
            throw new Problem(409, "timeline_conflict", "剧集或剪辑已变化，请刷新并重新核对");
          }
          const mediaRows = media.all(episodeId);
          const seed = await convertTimelineEpisode(row, mediaRows, { probe });
          // Keep previously registered rough audio and video lengths when reconciling.
          seed.media = [...new Map([...seed.media, ...state.media].map(item => [item.id, item])).values()];
          const roughSources = new Map(mediaRows.filter(item => item.slot === "video" && item.origin === "rough-cut")
            .map(item => [item.id, JSON.parse(item.input).rough?.sourceVideoId]));
          const next = structuredClone(baseline.timeline);
          const shotByRevision = new Map(seed.shots.map(shot => [shot.id, shot.shotId]));
          const lengths = new Map(seed.media.map(item => [item.id, item.length]));
          const changed = [];
          for (const clip of next.clips) {
            const shotId = shotByRevision.get(clip.shotRevisionId);
            const shot = source.shots[shotId];
            if (!shot || !shot.selected.video) continue;
            const latest = shot.revisions.at(-1);
            if (roughSources.get(clip.videoVersionId) === shot.selected.video) {
              clip.shotRevisionId = latest.id;
              continue;
            }
            if (latest.id === clip.shotRevisionId && shot.selected.video === clip.videoVersionId) continue;
            changed.push({ clipId: clip.clipId, title: latest.title, from: clip.videoVersionId, to: shot.selected.video });
            if (input.keepMedia !== true) {
              requireValue(lengths.get(shot.selected.video) >= clip.sourceOutFrame, latest.title + " 的新素材短于原出点，可保留旧素材");
              clip.videoVersionId = shot.selected.video;
            }
            clip.shotRevisionId = latest.id;
          }
          seed.timeline = next;
          if (source.timelineSync && source.timelineFilmId && input.keepMedia !== true) {
            const saved = db.prepare("SELECT doc FROM production_tasks WHERE id=? AND episode_id=? AND kind='timeline-export'").get(source.timelineFilmId, episodeId);
            const film = saved && JSON.parse(saved.doc);
            const parent = film?.input.manifest.parentTimelineRevisionId;
            if (parent === baseline.timelineRevisionId) seed.timeline = editableTimeline(film.input.manifest);
          }
          if (input.confirm !== true) return send(res, 200, { changed });
          requireValue(draft(projectId, episodeId).source.episodeRevisionId === source.episodeRevisionId, "制作版本已变化，请重新检查");
          return send(res, 200, checked(await remote(path + "/seed?reconcile=true&knownRevision=" + baseline.timelineRevisionId, account,
            { method: "POST", body: seed })));
        }
        if (suffix[0] !== "exports") throw missing("时间线接口");
        draft(projectId, episodeId);
        async function readSnapshot(revisionId) {
          const [selected, state] = await Promise.all([
            remote(path + "?revisionId=" + revisionId, account), remote(path + "/state", account)
          ]);
          return { snapshot: checked(selected), registered: checked(state).media };
        }
        return exportRoute({ req, res, send, requestBody, projectId, episodeId, projectTitle, reserve,
          path: suffix.slice(1), search: new URL(req.url, "http://localhost").searchParams, readSnapshot });
      }
      if (req.method === "PATCH") {
        const request = await requestBody(req, 256 * 1024);
        const batch = req.headers["idempotency-key"];
        requireValue(typeof batch === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(batch), "缺少有效的编辑批次 ID");
        const source = draft(projectId, episodeId).source;
        const result = await remote(path, account, { method: "PATCH", body: request,
          headers: { "Idempotency-Key": batch, "X-Timeline-Source-Revision": source.episodeRevisionId } });
        return send(res, 200, checked(result));
      }

      draft(projectId, episodeId);
      let previous = await remote(path + "/state", account);
      const { row, source } = draft(projectId, episodeId);
      const mediaRows = media.all(episodeId);
      if (previous.status === 200 && source.timelineSync && previous.body.snapshot.episodeRevisionId !== source.episodeRevisionId &&
          source.timelineSync.fromHead === previous.body.snapshot.timelineRevisionId) {
        const saved = db.prepare("SELECT doc FROM production_tasks WHERE id=? AND episode_id=? AND kind='timeline-export'").get(source.timelineFilmId, episodeId);
        if (saved) {
          const seed = await convertTimelineEpisode(row, mediaRows, { probe });
          seed.timeline = editableTimeline(JSON.parse(saved.doc).input.manifest);
          if (draft(projectId, episodeId).source.episodeRevisionId !== source.episodeRevisionId) throw new Problem(409,"production_revision_changed","制作版本已变化");
          checked(await remote(path + "/seed?reconcile=true&knownRevision=" + source.timelineSync.fromHead, account, {method:"POST",body:seed}));
          previous = await remote(path + "/state", account);
        }
      }
      if (previous.status === 404 || (previous.status === 200 && previous.body?.snapshot &&
          !previous.body.edited && previous.body.snapshot.episodeRevisionId !== source.episodeRevisionId)) {
        let seed;
        try {
          seed = await convertTimelineEpisode(row, mediaRows, { probe });
        } catch {
          throw new Problem(422, "timeline_seed_invalid", "无法载入选用素材，请核对制作工作台中的媒体时长和文件。");
        }
        if (draft(projectId, episodeId).source.episodeRevisionId !== source.episodeRevisionId) {
          throw new Problem(409, "production_revision_changed", "制作素材刚刚更新，请重新打开剪辑。");
        }
        const seedPath = path + "/seed" + (previous.status === 200
          ? "?knownRevision=" + previous.body.snapshot.timelineRevisionId : "");
        checked(await remote(seedPath, account, { method: "POST", body: seed }));
        previous = await remote(path + "/state", account);
      }
      const { snapshot, media: registered } = checked(previous);
      const shotIndex = new Map();
      const shotTitles = {};
      const lineText = {};
      for (const shotId of source.order) {
        const shot = source.shots[shotId];
        const latest = shot.revisions.at(-1);
        shotIndex.set(shotId, latest);
        for (const version of shot.revisions) {
          shotTitles[version.id] = version.title;
          for (const line of version.lines ?? []) lineText[line.id] = line.text;
        }
      }
      const catalog = Object.fromEntries(registered.map(record => [record.id, record.length]));
      const videos = [];
      for (const record of mediaRows) {
        const isVideo = record.slot === "video";
        const shot = shotIndex.get(record.target_id);
        if (isVideo && catalog[record.id] && shot) videos.push({ id: record.id, title: shot.title,
          origin: record.origin, shotRevisionId: record.shot_revision_id && shotTitles[record.shot_revision_id]
            ? record.shot_revision_id : shot.id, frames: catalog[record.id] });
      }
      const pending = db.prepare(`SELECT d.doc FROM production_drafts d WHERE d.episode_id=? AND
        json_extract(d.doc,'$.reviewContext.timelineExportId') IS NOT NULL AND json_extract(d.doc,'$.state') IN ('generating','open','staged')`).all(episodeId);
      const pendingShots = [...new Set(pending.flatMap(row => JSON.parse(row.doc).reviewContext.scope))];
      const coveredShots = new Set(snapshot.timeline.clips.map(clip => Object.values(source.shots)
        .find(shot => shot.revisions.some(revision => revision.id === clip.shotRevisionId))?.id));
      return send(res, 200, { snapshot, pendingShots, scope, title: source.title, sourceRevisionId: source.episodeRevisionId,
        shotTitles, shotIds: Object.fromEntries(source.order.flatMap(id => source.shots[id].revisions.map(rev => [rev.id, id]))), lineText, catalog, videos, missingShots: source.order.filter(id => !coveredShots.has(id)).length });
    }
  };
}
