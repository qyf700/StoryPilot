import { clipCues } from "./clip-ranges.mjs";
import { referenceBindings } from "./references.mjs";
import { shotInput } from "./store.mjs";

export function provisionalCaptions(revision) {
  if (revision.subtitles?.length) {
    return { kind: "saved", cues: clipCues(revision.subtitles, 0, revision.durationMs) };
  }
  const lines = revision.lines?.length ? revision.lines.map(line => line.text) : (revision.dialogue ?? "").split(/\r?\n/);
  const segments = lines.map(text => text?.trim()).filter(Boolean)
    .map(text => ({ text, weight: Math.max(1, [...text].length) }));
  const weight = segments.reduce((sum, row) => sum + row.weight, 0);
  let used = 0;
  const cues = segments.flatMap(row => {
    const startMs = Math.floor(used * revision.durationMs / weight);
    used += row.weight;
    const endMs = Math.floor(used * revision.durationMs / weight);
    return startMs < endMs ? [{ text: row.text, startMs, endMs }] : [];
  });
  return { kind: cues.length ? "estimated" : "none", cues };
}

function shotImage(episode, shot, media) {
  const frame = media(shot.selected.frame);
  if (frame?.episodeId === episode.id && frame.targetId === shot.id && frame.slot === "frame") {
    const current = JSON.stringify(frame.input) === JSON.stringify(shotInput(episode, shot, "frame"));
    return { id: frame.id, kind: current ? "frame" : "previousFrame" };
  }
  const available = referenceBindings(episode, shot, media).filter(row => row.versionId);
  const chosen = available.find(row => episode.assets[row.assetId]?.category === "scene") ?? available[0];
  return chosen ? { id: chosen.versionId, kind: "reference", name: chosen.name } : null;
}

export function previsualization(episode, media) {
  let at = 0;
  const shots = episode.order.map(id => {
    const shot = episode.shots[id], revision = shot.revisions.at(-1);
    const startMs = at;
    at += revision.durationMs;
    return { id, revisionId: revision.id, title: revision.title, action: revision.action,
      startMs, endMs: at, image: shotImage(episode, shot, media), captions: provisionalCaptions(revision) };
  });
  return { episodeRevisionId: episode.episodeRevisionId, durationMs: at, shots };
}
