import { createHash, randomUUID } from "node:crypto";
import { makeComposition } from "./timeline-composition.mjs";
import { Problem } from "../validation.mjs";

export function editableTimeline(manifest) {
  return { clips: manifest.clips.map(({ startFrame, endFrame, shotId, title, file, referenceVersions, ...clip }) => clip),
    cues: manifest.cues.map(({ startFrame, endFrame, ...cue }) => cue),
    dialogue: manifest.dialogue.map(({ startSamples, ...line }) => line),
    originalGain: manifest.originalGain, music: structuredClone(manifest.music) };
}

export function repairVideoSourceEnd(source, shot) {
  const revisionId = shot.revisions.at(-1).id;
  return source.clips.reduce((end, clip) => {
    if (clip.shotId !== shot.id || clip.shotRevisionId !== revisionId ||
        clip.videoVersionId !== shot.selected.video) return end;
    return Math.max(end, clip.sourceOutFrame);
  }, 0);
}

export function repairVideoRangeBlockers(source, episode, staged, steps) {
  return steps.filter(step => step.kind === "video").flatMap(({ targetId }) => {
    const shot = episode.shots[targetId];
    const revision = staged.shots[targetId].revisions.at(-1);
    const requiredFrames = repairVideoSourceEnd(source, shot);
    const projectedFrames = Math.ceil(revision.durationMs * source.fps / 1000);
    if (projectedFrames >= requiredFrames) return [];
    return [{ code: "repair_video_too_short", targetId, requiredFrames, projectedFrames,
      reason: "候选视频预计 " + projectedFrames + " 帧，原剪辑需保留至源片第 " + requiredFrames + " 帧（不含）。请延长候选视频或调整裁切。" }];
  });
}

export function repairedComposition(source, before, after, stage, steps, media) {
  const timeline = editableTimeline(source);
  const catalog = new Map(source.sources.map(row => [row.id, row]));
  const clips = new Map(source.clips.map(row => [row.clipId, row]));
  const fail = message => { throw new Problem(422, "repair_range_conflict", message); };
  for (const step of steps) {
    if (!["video", "speech"].includes(step.kind)) continue;
    const asset = media(step.resultVersionId);
    if (!asset?.durationMs) fail("候选素材缺少可核对的时长");
    const kind = step.kind === "video" ? "video" : "audio";
    catalog.set(asset.id, { id: asset.id, kind, length: kind === "video" ? Math.ceil(asset.durationMs * 0.03) : asset.durationMs * 48 });
  }
  for (const clip of timeline.clips) {
    const original = clips.get(clip.clipId);
    const shot = after.shots[original.shotId];
    if (!stage.shots[original.shotId] || original.shotRevisionId !== before.shots[original.shotId].revisions.at(-1).id) continue;
    const revision = shot.revisions.at(-1);
    clip.shotRevisionId = revision.id;
    const video = steps.find(s => s.kind === "video" && s.targetId === original.shotId && s.beforeVersionId === clip.videoVersionId);
    if (video) {
      if (catalog.get(video.resultVersionId).length < clip.sourceOutFrame) fail("新视频短于已保留的源出点，请先调整裁切");
      clip.videoVersionId = video.resultVersionId;
    }
    const prior = before.shots[original.shotId].revisions.at(-1);
    for (const line of timeline.dialogue.filter(item => item.clipId === clip.clipId)) {
      const speech = steps.find(s => s.kind === "speech" && s.targetId === line.lineId && s.beforeVersionId === line.audioVersionId);
      if (!speech) continue;
      const oldLength = catalog.get(line.audioVersionId).length;
      const length = catalog.get(speech.resultVersionId).length;
      const duration = line.sourceInSamples + line.trimSamples === oldLength ? length - line.sourceInSamples : line.trimSamples;
      if (duration <= 0 || line.sourceInSamples + duration > length ||
          line.offsetSamples + duration > (clip.sourceOutFrame - clip.sourceInFrame) * 1600) fail("新对白超出原片段，请调整对白或镜头时长");
      const oldEnd = Math.round((line.offsetSamples + line.trimSamples) / 48);
      const newEnd = Math.round((line.offsetSamples + duration) / 48);
      for (const cue of timeline.cues.filter(cue => cue.clipId === clip.clipId && cue.lineId === line.lineId)) {
        if (cue.endMs === oldEnd && cue.startMs < newEnd) cue.endMs = newEnd;
      }
      line.audioVersionId = speech.resultVersionId;
      line.trimSamples = duration;
    }
    for (const cue of timeline.cues.filter(item => item.clipId === clip.clipId)) {
      const oldLine = prior.lines?.find(item => item.id === cue.lineId);
      const newLine = revision.lines?.find(item => item.id === cue.lineId);
      if (oldLine && newLine && cue.text === oldLine.text) cue.text = newLine.text;
      const index = prior.subtitles?.findIndex(item => item.text === cue.text);
      if (index >= 0 && prior.subtitles.length === revision.subtitles?.length) cue.text = revision.subtitles[index].text;
    }
  }
  for (const clip of timeline.clips) {
    const lines = timeline.dialogue.filter(line => line.clipId === clip.clipId).sort((a,b) => a.offsetSamples-b.offsetSamples);
    if (lines.some((line,i) => i && lines[i-1].offsetSamples + lines[i-1].trimSamples > line.offsetSamples)) {
      fail("新对白与下一句重叠，请调整对白或镜头时长");
    }
  }
  for (const speech of steps.filter(s => s.kind === "speech")) {
    if (!timeline.dialogue.some(row => row.audioVersionId === speech.resultVersionId)) fail("新配音缺少匹配的对白轨区间，请先在制作工作台定位对白");
  }
  const manifest = makeComposition({ timeline, timelineRevisionId: randomUUID(), episodeRevisionId: before.episodeRevisionId,
    hash: createHash("sha256").update(JSON.stringify(timeline)).digest("hex") }, [...catalog.values()], after,
    source.projectTitle, source.episodeNumber, media, {
      height: source.height, aspectRatio: source.aspectRatio, burnCaptions: source.burnCaptions, transition: source.transition
    });
  manifest.parentTimelineRevisionId = source.timelineRevisionId;
  return manifest;
}
