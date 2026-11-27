import { voiceOnlyNames } from "./storyboard-brief.mjs";
import {stagingPrompt} from "./blocking.mjs";
import { randomUUID as id } from "node:crypto";
import { transaction } from "../db.mjs";
import { integer, items, missing, object, Problem, requireValue, shortText } from "../validation.mjs";

const json = JSON.stringify;
export const now = () => new Date().toISOString();
export const maxShotSubtitles = 120;
const text = (value, label, max = 2000, required = false) => shortText(value ?? "", label, max, required);
export const conflict = (message, details) => new Problem(409, "production_conflict", message, details);

function orderedShots(episode) {
  return episode.order.map(key => episode.shots[key]);
}

export function quoteEvidence(script, quote) {
  if (!quote || typeof quote !== "string") return null;
  const startOffset = script.text.indexOf(quote);
  if (startOffset < 0 || script.text.indexOf(quote, startOffset + 1) >= 0) return null;
  return { scriptRevisionId: script.id, startOffset, endOffset: startOffset + quote.length, quote };
}

export function shotFields(episode, input) {
  object(input, "镜头");
  const script = episode.scripts.at(-1);
  const durationMs = integer(input.durationMs ?? 5000, 500, 120000, "镜头时长");
  const assetIds = [...new Set(items(input.assetIds ?? [], 30, "素材引用"))];
  requireValue(assetIds.every(key => typeof key === "string" && Object.hasOwn(episode.assets, key)), "素材不属于当前剧集");
  const lines = items(input.lines ?? [], 24, "分句").map(line => {
    object(line, "对白");
    requireValue(Object.hasOwn(episode.assets, line.speakerAssetId) && episode.assets[line.speakerAssetId].category === "character", "对白须绑定现有角色");
    if (line.id !== undefined) requireValue(typeof line.id === "string" && /^[a-f0-9-]{36}$/.test(line.id), "对白编号无效");
    return { id: line.id ?? id(), speakerAssetId: line.speakerAssetId, text: text(line.text, "对白", 500, true),
      gapMs: integer(line.gapMs ?? 0, 0, 5000, "对白间隔") };
  });
  requireValue(new Set(lines.map(line => line.id)).size === lines.length, "对白编号重复");
  const audioMode = input.audioMode ?? null;
  requireValue([null, "original", "selectedVoice", "mute"].includes(audioMode), "未知音轨策略");
  return {
    title: text(input.title, "镜头标题", 160, true),
    action: text(input.action, "画面动作", 2500, true),
    dialogue: text(input.dialogue, "台词"),
    framing: text(input.framing, "景别", 120),
    durationMs, framePrompt: text(input.framePrompt, "首帧描述"), videoPrompt: text(input.videoPrompt, "视频动作"),
    assetIds, lines, audioMode, ...(input.useCharacterAngles === true ? { useCharacterAngles: true } : {}), evidence: quoteEvidence(script, input.quote),
    subtitles: items(input.subtitles ?? [], maxShotSubtitles, "字幕").map(row => {
      object(row, "字幕");
      const startMs = integer(row.startMs, 0, 120000, "字幕起点");
      return { text: text(row.text, "字幕内容", 500, true), startMs,
        endMs: integer(row.endMs, startMs + 1, 120000, "字幕终点") };
    })
  };
}

export function speechInput(episode, line) {
  return { text: line.text, speakerAssetId: line.speakerAssetId, voiceBinding: episode.assets[line.speakerAssetId]?.voiceBinding ?? null };
}

export function locateLine(episode, lineId) {
  for (const shotId of episode.order) {
    const shot = episode.shots[shotId];
    const line = shot.revisions.at(-1).lines?.find(entry => entry.id === lineId);
    if (line) return { shot, line };
  }
  return null;
}

export const characterViews = ["front", "side", "full"];

export function matchesReferenceMedia(episode, assetId, media) {
  return Object.hasOwn(episode.assets, assetId) && media?.slot === "referenceImage" && media.targetId === assetId &&
    (media.episodeId === episode.id || Boolean(episode.projectId && media.projectId === episode.projectId));
}

export function shotAssetVersions(episode, shot) {
  const revision = shot.revisions.at(-1);
  const primary = revision.assetIds.map(assetId => ({ assetId, versionId: episode.assets[assetId].selected }));
  if (!revision.useCharacterAngles) return primary;
  const additional = [];
  for (const { assetId, versionId } of primary) {
    const asset = episode.assets[assetId];
    const seen = new Set([versionId]);
    if (asset.category !== "character") continue;
    for (const view of characterViews) {
      const versionId = asset.look?.views?.[view];
      if (!versionId || seen.has(versionId)) continue;
      seen.add(versionId);
      additional.push({ assetId, versionId, view });
    }
  }
  return primary.concat(additional);
}

export function shotInput(episode, shot, slot) {
  const revision = shot.revisions.at(-1);
  if (slot === "audio") return { dialogue: revision.dialogue };
  const assets = shotAssetVersions(episode, shot);
  const notes = (revision.useCharacterNotes ?? revision.useCharacterAngles) ? revision.assetIds.map(id => episode.assets[id]).flatMap(asset =>
    asset.look && (asset.look.outfit || asset.look.prop)
      ? [asset.name + " · " + [asset.look.outfit, asset.look.prop].filter(Boolean).join(" · ")] : []) : [];
  const image = { action: revision.action, framing: revision.framing, prompt: [revision.framePrompt,stagingPrompt(episode,shot.id)].filter(Boolean).join("\n") || revision.framePrompt, assets,
    ...(notes.length ? { characterNotes: notes.join("\n") } : {}) };
  if (slot === "frame") return image;
  return { image, ...(episode.motionGuides?.[shot.id]?{motionReferenceId:episode.motionGuides[shot.id]}:{}), frameVersionId: shot.selected.frame ?? null, motion: [revision.videoPrompt,stagingPrompt(episode,shot.id)].filter(Boolean).join("\n") || revision.videoPrompt, durationMs: revision.durationMs };
}

function sourceParagraph(text, evidence) {
  const start = text.lastIndexOf("\n", evidence.startOffset - 1) + 1;
  const end = text.indexOf("\n", evidence.endOffset);
  return text.slice(start, end < 0 ? text.length : end).trim();
}

function scriptNeedsReview(revision, script, history) {
  if (revision.scriptRevisionId === script.id) return false;
  const prior = history.get(revision.scriptRevisionId);
  const original = revision.evidence;
  const current = quoteEvidence(script, original?.quote);
  if (!prior || !original || original.scriptRevisionId !== prior.id || !current) return true;
  return sourceParagraph(prior.text, original) !== sourceParagraph(script.text, current);
}

export function scriptDrifts(episode) {
  const script = episode.scripts.at(-1);
  const history = new Map(episode.scripts.map(item => [item.id, item]));
  return orderedShots(episode).flatMap(shot => {
    const revision = shot.revisions.at(-1);
    if (!scriptNeedsReview(revision, script, history)) return [];
    const previous = revision.evidence;
    const current = quoteEvidence(script, previous?.quote);
    return [{ shotId: shot.id, previous, current,
      currentPassage: current ? sourceParagraph(script.text, current).slice(0, 650) : null }];
  });
}

export function reviewEpisode(episode, media, drifts = scriptDrifts(episode)) {
  const result = [];
  const affected = new Set(drifts.map(issue => issue.shotId));
  for (const shot of orderedShots(episode)) {
    if (affected.has(shot.id)) {
      result.push({ id: "script:" + shot.id, shotId: shot.id, reason: "关联剧本段落已变化或无法定位，请复核分镜" });
    }
    for (const [slot, versionId] of Object.entries(shot.selected)) {
      const version = media(versionId);
      if (!version) continue;
      if (json(version.input) !== json(shotInput(episode, shot, slot))) {
        const refs = version.input.assets ?? version.input.image?.assets ?? [];
        const current = slot === "audio" ? [] : shotAssetVersions(episode, shot);
        const changedRefs = (a, b) => a.filter(ref => !b.some(other => other.assetId === ref.assetId &&
          other.versionId === ref.versionId && other.view === ref.view)).map(ref => ref.assetId);
        const assetIds = [...new Set([...changedRefs(refs, current), ...changedRefs(current, refs)])];
        result.push({ id: slot + ":" + shot.id, shotId: shot.id, slot, versionId, assetIds,
          reason: assetIds.length ? "参考素材已更换" : "镜头内容或选用首帧已变化" });
      }
    }
  }
  return result;
}

export function createProductionStore(db, story) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS production_episodes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      source_episode_id TEXT NOT NULL UNIQUE REFERENCES entities(id), doc TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS production_media (
      id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES production_episodes(id),
      target_id TEXT NOT NULL, slot TEXT NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL,
      duration_ms INTEGER, input TEXT NOT NULL, shot_revision_id TEXT, origin TEXT NOT NULL,
      created_at TEXT NOT NULL, job_id TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS media_declarations (
      media_id TEXT PRIMARY KEY REFERENCES production_media(id), declaration TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS production_media_target ON production_media(episode_id,target_id,slot);
    CREATE TABLE IF NOT EXISTS production_drafts (
      id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES production_episodes(id), doc TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS production_director_drafts ON production_drafts(episode_id)
      WHERE json_extract(doc,'$.type')='revision';
    CREATE TABLE IF NOT EXISTS production_plans (
      id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES production_episodes(id), doc TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS production_tasks (
      id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES production_episodes(id),
      kind TEXT NOT NULL, state TEXT NOT NULL, next_at INTEGER NOT NULL, lease TEXT, lease_until INTEGER,
      doc TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS production_tasks_ready ON production_tasks(state,next_at);
  `);
  const get = (table, key) => db.prepare(`SELECT doc FROM ${table} WHERE id = ?`).get(key);
  const read = (table, key) => {
    const row = get(table, key);
    if (!row) throw missing("制作记录");
    return JSON.parse(row.doc);
  };
  const save = (table, value) => db.prepare(`UPDATE ${table} SET doc = ? WHERE id = ?`).run(json(value), value.id);
  const episode = key => read("production_episodes", key);
  const media = key => {
    if (typeof key !== "string") return undefined;
    const row = db.prepare(`SELECT m.*, e.project_id, d.declaration FROM production_media m LEFT JOIN media_declarations d ON d.media_id=m.id
      JOIN production_episodes e ON e.id = m.episode_id WHERE m.id = ?`).get(key);
    return row && { id: row.id, episodeId: row.episode_id, projectId: row.project_id, targetId: row.target_id, slot: row.slot,
      declaration: row.declaration ? JSON.parse(row.declaration) : null, filename: row.filename, mime: row.mime, durationMs: row.duration_ms, input: JSON.parse(row.input),
      shotRevisionId: row.shot_revision_id, origin: row.origin, createdAt: row.created_at, jobId: row.job_id };
  };
  const versions = (e, target) => db.prepare("SELECT id FROM production_media WHERE episode_id=? AND target_id=? ORDER BY rowid DESC")
    .all(e.id, target).map(row => media(row.id));
  const referenceVersions = (e, target) => db.prepare(`SELECT m.id FROM production_episodes e
      JOIN production_media m ON m.episode_id = e.id
      WHERE e.project_id=? AND m.target_id=? AND m.slot='referenceImage' ORDER BY m.rowid DESC`)
    .all(e.projectId, target).map(row => media(row.id));
  const list = projectId => db.prepare("SELECT doc FROM production_episodes WHERE project_id=? ORDER BY rowid DESC").all(projectId)
    .map(row => JSON.parse(row.doc));
  const createEpisode = (projectId, input) => transaction(db, () => {
    const reuseIds = items(input.reuseAssetIds ?? [], 100, "复用素材");
    requireValue(new Set(reuseIds).size === reuseIds.length && reuseIds.every(key => typeof key === "string"), "复用素材无效");
    const assets = {};
    if (reuseIds.length) {
      requireValue(typeof input.assetSourceEpisodeId === "string" && !input.sourceEpisodeId, "请选择素材来源剧集");
      const sourceEpisode = episode(input.assetSourceEpisodeId);
      if (sourceEpisode.projectId !== projectId) throw missing("素材来源剧集");
      if (sourceEpisode.episodeRevisionId !== input.assetSourceRevisionId) {
        throw conflict("素材来源剧集已更新，请重新打开新建剧集");
      }
      for (const key of reuseIds) {
        if (!Object.hasOwn(sourceEpisode.assets, key)) throw missing("复用素材");
        const asset = structuredClone(sourceEpisode.assets[key]);
        // Each episode owns its selection; media version IDs continue to refer to the same bytes.
        if (asset.evidence) {
          asset.sourceEvidence ??= { episodeId: sourceEpisode.id, ...asset.evidence };
          delete asset.evidence;
        }
        assets[key] = asset;
      }
    }
    let title, script, source;
    if (input.sourceEpisodeId) {
      const record = story.get(projectId, input.sourceEpisodeId);
      requireValue(record.kind === "episode" && record.approved, "请先批准原有剧集");
      const existing = db.prepare("SELECT id FROM production_episodes WHERE source_episode_id=?").get(record.id);
      if (existing) return episode(existing.id);
      const bundle = story.productionPackage(projectId).episodes.find(item => item.id === record.id);
      requireValue(bundle, "请至少批准一场戏");
      title = bundle.revision.title;
      script = bundle.scenes.map(scene => scene.revision.body).filter(Boolean).join("\n\n");
      source = { id: record.id, revisionId: bundle.revision.id,
        sceneRevisionIds: bundle.scenes.map(scene => scene.revision.id) };
    } else {
      title = text(input.title, "剧集名称", 180, true);
      script = text(input.scriptText, "剧本", 40000, true);
      source = story.add(projectId, { kind: "episode", title });
    }
    const value = { id: id(), projectId, title, episodeRevisionId: id(), sourceEpisodeId: source.id,
      scripts: [{ id: id(), text: script, sourceRevisionId: source.revisionId ?? null,
        sourceSceneRevisionIds: source.sceneRevisionIds ?? [], createdAt: now() }],
      voiceOnly: voiceOnlyNames(input.voiceOnly), creativeNotes: text(input.creativeNotes ?? "", "创作要求", 5001),
      order: [], shots: {}, assets, createdAt: now() };
    db.prepare("INSERT INTO production_episodes VALUES (?,?,?,?)").run(value.id, projectId, source.id, json(value));
    return value;
  });
  function update(key, base, callback, { restoreFilm = false } = {}) {
    return transaction(db, () => {
      const value = episode(key);
      if (value.episodeRevisionId !== base) throw conflict("剧集已更新，请重新核对", { episodeRevisionId: value.episodeRevisionId });
      delete value.timelineSync;
      callback(value);
      value.episodeRevisionId = id();
      if (restoreFilm && value.restoredFilm) value.restoredFilm.revisionId = value.episodeRevisionId;
      else delete value.restoredFilm;
      save("production_episodes", value);
      return value;
    });
  }
  return {
    episode, update, createEpisode, media, versions, referenceVersions, list,
    draft: key => read("production_drafts", key),
    saveDraft: value => save("production_drafts", value),
    drafts(e) {
      return db.prepare("SELECT doc FROM production_drafts WHERE episode_id=? ORDER BY rowid DESC").all(e.id)
        .map(row => JSON.parse(row.doc));
    },
    addDraft(value) {
      db.prepare("INSERT INTO production_drafts VALUES (?,?,?)").run(value.id, value.episodeId, json(value));
    },
    plan: key => read("production_plans", key),
    savePlan: value => save("production_plans", value),
    addPlan(value) {
      db.prepare("INSERT INTO production_plans VALUES (?,?,?)").run(value.id, value.episodeId, json(value));
    },
    addMedia(value) {
      db.prepare(`INSERT INTO production_media VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id) DO NOTHING`).run(
        value.id, value.episodeId, value.targetId, value.slot, value.filename, value.mime, value.durationMs,
        json(value.input), value.shotRevisionId ?? null, value.origin, now(), value.jobId ?? null);
      const key = value.jobId
        ? db.prepare("SELECT id FROM production_media WHERE job_id=?").get(value.jobId).id : value.id;
      if (value.declaration) db.prepare("INSERT INTO media_declarations VALUES (?,?)").run(key,json(value.declaration));
      return media(key);
    },
    overview(e) {
      const drifts = scriptDrifts(e);
      return { ...e, script: e.scripts.at(-1), review: reviewEpisode(e, media, drifts), scriptDrifts: drifts, drafts: this.drafts(e) };
    }
  };
}

// The cold import exposes one source utterance through both existing editing surfaces.
function updatedShotFields(episode, shot, input) {
  const prior = shot.revisions.at(-1);
  const merged = {...prior, quote:prior.evidence?.quote, ...object(input)};
  if (shot.scriptLineId && prior.lines.length === 1 && prior.lines[0].id === shot.scriptLineId &&
      Array.isArray(merged.lines)) {
    const [row] = merged.lines;
    const changedPlain = merged.dialogue !== prior.dialogue;
    if (merged.lines.length === 1 && row?.id === shot.scriptLineId) {
      if (row.text !== prior.lines[0].text) {
        requireValue(!changedPlain || merged.dialogue === row.text, "台词和逐句对白同时修改，请统一两处文字");
        merged.dialogue = row.text;
      } else if (changedPlain && typeof merged.dialogue === "string") {
        merged.lines = merged.dialogue.trim() && merged.dialogue.length <= 500 ? [{...row,text:merged.dialogue}] : [];
      }
    } else if (!changedPlain && Object.hasOwn(input,"lines")) {
      merged.dialogue = "";
    }
  }
  return shotFields(episode, merged);
}

export function applyOperations(episode, raw) {
  const recorded = [];
  const currentScript = episode.scripts.at(-1);
  for (const input of items(raw, 100, "修改操作")) {
    object(input, "修改操作");
    switch (input.op) {
      case "insert": {
        const index = input.afterShotId ? episode.order.indexOf(input.afterShotId) + 1 : episode.order.length;
        requireValue(!input.afterShotId || index > 0, "找不到插入位置");
        const key = id();
        const fields = shotFields(episode, input.fields);
        requireValue(fields.lines.every(line => !locateLine(episode, line.id)), "对白编号已属于其他镜头");
        episode.shots[key] = { id: key, revisions: [{ id: id(), ...fields, scriptRevisionId: currentScript.id }], selected: {} };
        episode.order.splice(index, 0, key);
        recorded.push(key);
        break;
      }
      case "update": {
        const shot = Object.hasOwn(episode.shots, input.shotId) && episode.shots[input.shotId];
        if (!shot) throw missing("镜头");
        const prior = shot.revisions.at(-1);
        const fields = updatedShotFields(episode, shot, input.fields);
        if (prior.useCharacterNotes !== undefined && Boolean(prior.useCharacterAngles) === Boolean(fields.useCharacterAngles)) {
          fields.useCharacterNotes = prior.useCharacterNotes;
        }
        requireValue(fields.lines.every(line => (locateLine(episode, line.id)?.shot.id ?? shot.id) === shot.id), "对白编号已属于其他镜头");
        shot.revisions.push({ id: id(), ...fields, scriptRevisionId: currentScript.id });
        recorded.push(shot.id);
        break;
      }
      case "reorder": {
        const order = items(input.order, 100, "镜头顺序");
        requireValue(order.length === episode.order.length && new Set(order).size === order.length &&
          order.every(key => episode.order.includes(key)), "镜头顺序必须覆盖现有镜头");
        episode.order = [...order];
        break;
      }
      default:
        requireValue(false, "未知镜头操作");
    }
  }
  requireValue(episode.order.length <= 100, "单集最多 100 镜头");
  return recorded;
}
