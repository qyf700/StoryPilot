import { basename, extname } from "node:path";
import { Problem, requireValue } from "../validation.mjs";

export const FPS = 30;
export const RATE = 48000;
export const SAMPLES_PER_FRAME = RATE / FPS;
export const DEFAULT_ASPECT_RATIO = "9:16";
const aspectMultipliers = { "9:16": 9 / 16, "16:9": 16 / 9 };
const exportHeights = { "9:16": [1920, 1280], "16:9": [1080, 720] };

export function timelineExportSettings({ height, aspectRatio = DEFAULT_ASPECT_RATIO, burnCaptions, transition = "cut" }) {
  burnCaptions ??= true;
  requireValue(typeof aspectRatio === "string" && Object.hasOwn(exportHeights, aspectRatio) &&
    typeof burnCaptions === "boolean" && ["cut", "fade-black", "timeline"].includes(transition), "导出规格无效");
  const available = exportHeights[aspectRatio];
  height ??= available[0];
  requireValue(available.includes(height), "分辨率与导出画幅不匹配");
  return { aspectRatio, height, burnCaptions, transition };
}
const toMilliseconds = frames => Math.floor(frames * 1000 / FPS);
const toFrame = ms => Math.ceil(ms * FPS / 1000);

export function makeComposition(snapshot, registered, episode, projectTitle, episodeNumber, media, settings) {
  const { timeline, timelineRevisionId, episodeRevisionId, hash } = snapshot;
  if (!timeline.clips.length) throw new Problem(422, "empty_timeline", "请先在视频主轨添加片段");
  const catalog = new Map(registered.map(record => [record.id, record]));
  const sources = new Map();
  function addSource(id, kind) {
    const item = media(id);
    const entry = catalog.get(id);
    if (entry?.kind !== kind || item?.episodeId !== episode.id || !item.filename ||
        basename(item.filename) !== item.filename) {
      throw new Problem(422, "timeline_media_missing", "快照引用的素材无法读取，请核对素材版本", { mediaVersionId: id });
    }
    const folder = kind === "video" ? "original-video" : item.slot === "music" ? "music" : "dialogue";
    sources.set(id, { id, kind, slot: item.slot, origin: item.origin, shotRevisionId: item.shotRevisionId,
      declaration: item.declaration ?? null, length: entry.length, file: folder + "/" + id + extname(item.filename),
      ...(item.input?.rough ? { derivedFrom: item.input.rough } : {}) });
  }
  const shotDetails = new Map(Object.values(episode.shots).flatMap(shot =>
    shot.revisions.map(revision => [revision.id, { shotId: shot.id, title: revision.title }])));
  let cursor = 0;
  const clips = timeline.clips.map((clip, index) => {
    addSource(clip.videoVersionId, "video");
    const startFrame = cursor;
    cursor += clip.sourceOutFrame - clip.sourceInFrame;
    return { ...clip, ...shotDetails.get(clip.shotRevisionId), referenceVersions: (media(clip.videoVersionId)?.input?.image?.assets ?? []).map(ref=>({...ref,declaration:media(ref.versionId)?.declaration ?? null})), startFrame, endFrame: cursor,
      file: "clips/" + String(index + 1).padStart(3, "0") + ".mp4" };
  });
  const byId = new Map(clips.map(clip => [clip.clipId, clip]));
  const dialogue = timeline.dialogue.map(item => {
    addSource(item.audioVersionId, "audio");
    return { ...item, startSamples: byId.get(item.clipId).startFrame * SAMPLES_PER_FRAME + item.offsetSamples };
  });
  for (const music of timeline.music) addSource(music.audioVersionId, "audio");
  const cues = timeline.cues.map(cue => {
    const clip = byId.get(cue.clipId);
    return { ...cue, startFrame: Math.min(clip.endFrame, clip.startFrame + toFrame(cue.startMs)),
      endFrame: Math.min(clip.endFrame, clip.startFrame + toFrame(cue.endMs)) };
  });
  const output = timelineExportSettings(settings);
  return { schemaVersion: 1, fps: FPS, sampleRate: RATE, ...output, width: output.height * aspectMultipliers[output.aspectRatio],
    projectId: episode.projectId, episodeId: episode.id, projectTitle, episodeNumber, episodeTitle: episode.title,
    episodeRevisionId, timelineRevisionId, timelineHash: hash, durationFrames: cursor,
    originalGain: timeline.originalGain, clips, dialogue, cues, music: timeline.music, sources: [...sources.values()] };
}

// Overlaps follow the monitor's first active item in track order.
export function visibleIntervals(items, from, to) {
  const edges = [...new Set(items.flatMap(item => [item[from], item[to]]))].sort((a, b) => a - b);
  const result = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const start = edges[i], end = edges[i + 1];
    const item = items.find(entry => entry[from] <= start && start < entry[to]);
    if (!item) continue;
    const last = result.at(-1);
    if (last?.item === item && last.end === start) last.end = end;
    else result.push({ item, start, end });
  }
  return result;
}

export function timelineSrt(manifest) {
  const time = frame => new Date(toMilliseconds(frame)).toISOString().slice(11, 23).replace(".", ",");
  const events = visibleIntervals(manifest.cues, "startFrame", "endFrame");
  return events.map(({ item, start, end }, index) => [
    index + 1, time(start) + " --> " + time(end), item.text.trim().replace(/\r?\n\s*\r?\n/g, "\n"), ""
  ].join("\n")).join("\n");
}

export function outputName(manifest, extension) {
  const title = [...(manifest.projectTitle ?? "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").trim()].slice(0, 48).join("");
  const landscape = manifest.aspectRatio === "16:9";
  const resolution = landscape ? manifest.height + "p-横屏" : manifest.height + "p";
  const transition = manifest.transition === "fade-black" ? ["淡黑转场"] : manifest.transition === "timeline" ? ["按切点转场"] : [];
  return [title || "StoryPilot", "第" + manifest.episodeNumber + "集", "v" + manifest.timelineRevisionId.slice(0, 8),
    resolution, ...transition, manifest.burnCaptions ? "含字幕" : "无烧录"].join("-") + "." + extension;
}
