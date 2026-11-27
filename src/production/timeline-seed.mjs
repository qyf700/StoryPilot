import { clipCues, clipRange, usesLineSpeech } from "./clip-ranges.mjs";
import { speechInput } from "./store.mjs";

export async function convertTimelineEpisode(row, mediaRows, { probe, warn = () => {} } = {}) {
  const episode = JSON.parse(row.doc);
  if (row.id !== episode.id || row.project_id !== episode.projectId) throw new Error("Episode identity mismatch");
  const available = new Map(mediaRows.map(item => [item.id, item]));
  const media = new Map();
  async function use(id, slots) {
    const item = available.get(id);
    if (!item || !slots.includes(item.slot)) throw new Error("Missing or incompatible media: " + id);
    const durationMs = item.duration_ms > 0 ? item.duration_ms : await probe?.(item.filename);
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Invalid media duration: " + id);
    const kind = item.slot === "video" ? "video" : "audio";
    const length = kind === "video" ? Math.ceil(durationMs * 30 / 1000) : durationMs * 48;
    media.set(id, { id, kind, length });
    return { ...item, durationMs, length };
  }

  const timeline = { clips: [], dialogue: [], cues: [], music: [], originalGain: episode.mix?.dialoguePercent ?? 100 };
  const shots = [];
  let totalFrames = 0;
  for (const shotId of episode.order) {
    const shot = episode.shots[shotId];
    const revision = shot.revisions.at(-1);
    for (const version of shot.revisions) shots.push({ id: version.id, shotId });
    if (!shot.selected.video) {
      warn("No selected video, clip pending for shot " + shotId);
      continue;
    }
    const video = await use(shot.selected.video, ["video"]);
    const { startMs, endMs } = clipRange(shot, video);
    if (startMs < 0 || endMs <= startMs || endMs > video.durationMs) throw new Error("Invalid trim for shot " + shotId);
    const sourceInFrame = Math.floor(startMs * 30 / 1000);
    const clipFrames = Math.ceil((endMs - startMs) * 30 / 1000);
    const clipId = "clip-" + shotId;
    const voiceTrack = usesLineSpeech(shot);
    const selectedAudio = !voiceTrack && !["original", "mute"].includes(revision.audioMode) && shot.selected.audio;
    const originalAudio = voiceTrack || selectedAudio || revision.audioMode === "mute" ? "mute" : "source";
    timeline.clips.push({ clipId, shotRevisionId: revision.id, videoVersionId: video.id, sourceInFrame,
      sourceOutFrame: sourceInFrame + clipFrames, originalAudio });
    totalFrames += clipFrames;
    const gain = episode.mix?.dialoguePercent ?? 100;
    const automaticCues = [];
    function addDialogue(id, lineId, audio, from, to) {
      const audibleStart = Math.max(from, startMs);
      const audibleEnd = Math.min(to, endMs);
      if (audibleEnd <= audibleStart) return;
      timeline.dialogue.push({ itemId: "voice-" + id, clipId, lineId, audioVersionId: audio.id,
        offsetSamples: (audibleStart - startMs) * 48, sourceInSamples: (audibleStart - from) * 48,
        trimSamples: (audibleEnd - audibleStart) * 48, gain });
    }
    if (voiceTrack) {
      let position = 0;
      for (const line of revision.lines ?? []) {
        const selected = shot.selectedSpeech?.[line.id];
        if (!selected) {
          warn("No selected voice, dialogue pending for line " + line.id);
          continue;
        }
        const audio = await use(selected, ["speech"]);
        if (JSON.stringify(JSON.parse(audio.input)) !== JSON.stringify(speechInput(episode, line))) {
          warn("Selected voice requires review for line " + line.id);
        }
        const start = position + line.gapMs;
        position = start + audio.durationMs;
        addDialogue(line.id, line.id, audio, start, position);
        automaticCues.push({ startMs: start, endMs: position, text: line.text, lineId: line.id });
      }
    }
    if (selectedAudio) {
      const audio = await use(selectedAudio, ["audio"]);
      addDialogue(shotId, null, audio, 0, audio.durationMs);
    }
    const subtitles = revision.subtitles?.length ? revision.subtitles : automaticCues;
    clipCues(subtitles, startMs, endMs).forEach((cue, index) => {
      timeline.cues.push({ cueId: "cue-" + shotId + "-" + index, clipId, lineId: cue.lineId ?? null,
        startMs: cue.startMs, endMs: cue.endMs, text: cue.text, styleId: "default" });
    });
  }
  if (episode.mix?.musicVersionId && totalFrames) {
    const audio = await use(episode.mix.musicVersionId, ["music"]);
    const gain = episode.mix.musicPercent ?? 20;
    timeline.music.push({ itemId: "music-" + episode.id, audioVersionId: audio.id, startSamples: 0,
      sourceInSamples: 0, durationSamples: totalFrames * 1600, gain, muted: gain === 0, loop: true });
  }
  for (const item of mediaRows) {
    if (item.slot === "video" && Number.isSafeInteger(item.duration_ms) && item.duration_ms > 0 && !media.has(item.id)) {
      media.set(item.id, { id: item.id, kind: "video", length: Math.ceil(item.duration_ms * 30 / 1000) });
    }
  }
  return { id: row.id, episodeRevisionId: episode.episodeRevisionId, title: episode.title, shots,
    media: [...media.values()], timeline };
}
