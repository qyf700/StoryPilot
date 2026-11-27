export function clipRange(shot, video) {
  if (shot.trim?.videoVersionId === video.id) return shot.trim;
  return { videoVersionId: video.id, startMs: 0, endMs: video.durationMs };
}

export function clipCues(cues, startMs, endMs) {
  return cues.filter(cue => cue.endMs > startMs && cue.startMs < endMs).map(cue => ({
    ...cue, startMs: Math.max(startMs, cue.startMs) - startMs, endMs: Math.min(endMs, cue.endMs) - startMs
  }));
}

export function usesLineSpeech(shot) {
  const { audioMode, lines } = shot.revisions.at(-1);
  return Boolean(lines?.length && !["original", "mute"].includes(audioMode) &&
    (audioMode === "selectedVoice" || !shot.selected.audio));
}
