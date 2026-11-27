import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { integer, object, Problem, shortText } from "../validation.mjs";
import { DEFAULT_ASPECT_RATIO, visibleIntervals } from "./timeline-composition.mjs";
import { editableTimeline } from "./timeline-repair.mjs";

export const timelineInstructions = `本次反馈绑定一份四轨成片，也可以直接使用以下工具：
inspect_timeline {}：读取用户标记片段的字幕、对白轨区间和增益。时间单位为相对片段起点的毫秒。未列出的对白时间（例如只有原声音轨）不能作为已知证据。
check_timeline_edit {kind:"subtitle",cueId,startMs?,endMs?,text?}：仅修改已读取的一条字幕。时间从片段起点算，保留未给的字段。
check_timeline_edit {kind:"dialogue_gain",itemId,gain}：仅修改已读取的一条独立对白轨的增益，100 为原音量。
工具回执会指出越界、遮挡或证据缺失。根据错误重新取证、换方案，或者请求创作者澄清。只能完成与反馈匹配的编辑。
若选择本地编辑，finish {decision:"propose",candidateId,message} 传入 check_timeline_edit 返回的候选 ID。后端会生成独立的 A/B 候选供用户采用，不提交媒体生成。需要改变分镜或重拍时，沿用 inspect_shots 和 check_patch。配乐及无独立轨的原声增益需在四轨人工编辑。`;

function targetClip(manifest, clipId) {
  const clip = manifest.clips.find(row => row.clipId === clipId);
  if (!clip) throw new Problem(409, "timeline_clip_missing", "审片标记无法定位到原片段");
  return clip;
}

export function inspectTimeline(manifest, clipId, frame) {
  const clip = targetClip(manifest, clipId);
  const nearby = (rows, from, to) => rows.filter(row => row.clipId === clipId).sort((a, b) => {
    const distance = row => Math.max(row[from] - frame, frame - row[to], 0);
    return distance(a) - distance(b);
  }).slice(0, 16);
  const cues = nearby(manifest.cues, "startFrame", "endFrame")
    .map(({ cueId, startMs, endMs, text, lineId }) => ({ cueId, startMs, endMs, text, lineId }));
  const frames = manifest.sampleRate / manifest.fps;
  const dialogue = nearby(manifest.dialogue.map(row => ({
    ...row, startFrame: row.startSamples / frames, endFrame: (row.startSamples + row.trimSamples) / frames
  })), "startFrame", "endFrame")
    .map(({ itemId, lineId, offsetSamples, trimSamples, gain }) => ({
      itemId, lineId, gain, startMs: Math.round(offsetSamples * 1000 / manifest.sampleRate),
      endMs: Math.round((offsetSamples + trimSamples) * 1000 / manifest.sampleRate)
    }));
  return { clipId, frameMs: Math.floor((frame - clip.startFrame) * 1000 / manifest.fps),
    durationMs: Math.ceil((clip.endFrame - clip.startFrame) * 1000 / manifest.fps),
    burnCaptions: manifest.burnCaptions, cues, dialogue, originalAudio: clip.originalAudio };
}

export function simulateTimelineEdit(manifest, clipId, input) {
  const args = object(input, "时间线修改");
  const clip = targetClip(manifest, clipId);
  const fail = (code, message) => { throw new Problem(422, code, message); };
  const caption = args.kind === "subtitle";
  if (!caption && args.kind !== "dialogue_gain") fail("timeline_edit_kind", "请选择字幕或独立对白音量");
  const targetKey = caption ? "cueId" : "itemId";
  const fields = caption ? ["startMs", "endMs", "text"] : ["gain"];
  if (Object.keys(args).some(key => !["kind", targetKey, ...fields].includes(key))) {
    fail("timeline_edit_fields", "方案含有当前工具无法修改的字段");
  }
  const track = caption ? "cues" : "dialogue";
  const original = manifest[track].find(row => row.clipId === clipId && row[targetKey] === args[targetKey]);
  if (!original) fail("timeline_edit_scope", "只能修改审片已标记片段中的目标条目");
  const edit = { kind: args.kind, [targetKey]: original[targetKey] };
  const changes = [];
  for (const field of fields) {
    if (!Object.hasOwn(args, field)) continue;
    const value = field === "text" ? shortText(args.text, "字幕", 500, true) :
      field === "gain" ? integer(args.gain, 0, 200, "对白增益") :
        integer(args[field], 0, Math.ceil((clip.endFrame - clip.startFrame) * 1000 / manifest.fps), "字幕时间");
    if (original[field] !== value) {
      edit[field] = value;
      changes.push({ field, before: original[field], after: value });
    }
  }
  if (!changes.length) fail("timeline_edit_unchanged", "方案没有改变字幕或声音");
  const updated = { ...original, ...Object.fromEntries(changes.map(({ field, after }) => [field, after])) };
  if (caption) {
    const absolute = ms => Math.min(clip.endFrame, clip.startFrame + Math.ceil(ms * manifest.fps / 1000));
    updated.startFrame = absolute(updated.startMs);
    updated.endFrame = absolute(updated.endMs);
    if (updated.endFrame <= updated.startFrame) fail("timeline_edit_interval", "字幕至少需要覆盖一帧，请修正起止时间");
    if (changes.some(row => row.field !== "text") && manifest.cues.some(row => row !== original &&
        row.startFrame < updated.endFrame && row.endFrame > updated.startFrame)) {
      fail("timeline_edit_overlap", "修改后的字幕会与另一条字幕重叠，请调整时间");
    }
  }
  const proposed = { ...manifest, [track]: manifest[track].map(row => row === original ? updated : row) };
  if (caption && !visibleIntervals(proposed.cues, "startFrame", "endFrame").some(({ item }) => item === updated)) {
    fail("timeline_subtitle_hidden", "目标字幕被其他字幕完全覆盖，请调整时间");
  }
  const candidate = { id: createHash("sha256").update(JSON.stringify([manifest.timelineRevisionId, clipId, edit])).digest("hex").slice(0, 16),
    kind: args.kind, changes, media: 0, video: 0, captionMode: caption ? (manifest.burnCaptions ? "burned" : "srt") : undefined };
  return { edit, candidate, manifest: proposed };
}

export function verifyTimelineEdit(original, candidate, clipId, edit) {
  const result = simulateTimelineEdit(original, clipId, edit);
  const verified = candidate.timelineHash === createHash("sha256").update(JSON.stringify(editableTimeline(candidate))).digest("hex")
    && candidate.parentTimelineRevisionId === original.timelineRevisionId
    && isDeepStrictEqual(timelineContent(candidate), timelineContent(result.manifest));
  if (!verified) throw new Problem(422, "timeline_edit_verification", "候选与通过校验的时间线修改不一致");
  return { kind: edit.kind, sourcePinned: true, protectedTracks: true, providerSubmissions: 0 };
}

function timelineContent(manifest) {
  return { clips: manifest.clips, cues: manifest.cues, dialogue: manifest.dialogue, music: manifest.music,
    originalGain: manifest.originalGain, durationFrames: manifest.durationFrames, sources: manifest.sources,
    fps: manifest.fps, sampleRate: manifest.sampleRate, width: manifest.width, height: manifest.height,
    aspectRatio: manifest.aspectRatio ?? DEFAULT_ASPECT_RATIO, burnCaptions: manifest.burnCaptions,
    transition: manifest.transition ?? "cut" };
}
