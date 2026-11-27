import { integer, requireValue } from "../validation.mjs";

function adoptedVoice(shot, line, media) {
  const id = shot.selectedSpeech?.[line.id];
  const voice = id && media(id);
  return voice?.slot === "speech" && voice.id === id && Number.isSafeInteger(voice.durationMs) && voice.durationMs > 0
    ? voice : null;
}

const captionKey = text => text?.normalize("NFKC").replace(/[\s\p{P}]+/gu, "").toLowerCase();

export function planDialogueLipSync(shot, source, media) {
  const { lines = [], subtitles = [] } = shot.revisions.at(-1);
  let speechEnd = 0;
  return lines.map(line => {
    const voice = adoptedVoice(shot, line, media);
    const scheduled = speechEnd === null ? null : speechEnd + (line.gapMs ?? 0);
    speechEnd = voice && scheduled !== null ? scheduled + voice.durationMs : null;
    const row = { lineId: line.id, speakerAssetId: line.speakerAssetId, text: line.text,
      voiceId: voice?.id ?? null, durationMs: voice?.durationMs ?? null, startMs: null, basis: null };
    if (!voice) return { ...row, reason: "尚无已采用的配音" };
    const bounded = start => Number.isSafeInteger(start) && start >= 0 && start + voice.durationMs <= source.durationMs;
    if (!subtitles.length) {
      if (bounded(scheduled)) return { ...row, startMs: scheduled, basis: "speech" };
      return { ...row, reason: "前序对白未配音，或此句超出原片时长，请手动填写位置" };
    }

    const key = captionKey(line.text);
    const candidates = key ? subtitles.filter(cue => captionKey(cue.text) === key) : [];
    if (candidates.length !== 1 || lines.filter(other => captionKey(other.text) === key).length !== 1)
      return { ...row, reason: candidates.length ? "台词存在重复匹配，请手动选择原片时段" : "没有同文字幕，请手动填写位置" };
    const [cue] = candidates;
    if (!bounded(cue.startMs) || cue.startMs + voice.durationMs > cue.endMs)
      return { ...row, reason: "配音超过匹配字幕时段，请核对视频位置或调整配音" };
    return { ...row, startMs: cue.startMs, basis: "subtitle" };
  });
}

export function prepareDialogueWindows(cues, shot, source, media) {
  const { lines = [] } = shot.revisions.at(-1);
  requireValue(Array.isArray(cues) && cues.length > 0 && cues.length <= 24, "请选择 1 至 24 句对白");
  const seen = new Set();
  return cues.map(cue => {
    const line = cue && lines.find(item => item.id === cue.lineId);
    requireValue(line && !seen.has(line.id), "对白无效或重复");
    seen.add(line.id);
    const voice = adoptedVoice(shot, line, media);
    requireValue(voice && (cue.voiceId === undefined || cue.voiceId === voice.id), "选用配音已变化，请重新核对");
    const startMs = integer(cue.startMs, 0, source.durationMs - 1, "源视频起点");
    requireValue(startMs + voice.durationMs <= source.durationMs, "对白超出原视频时长");
    return { line, voice, startMs, endMs: startMs + voice.durationMs, faceBox: cue.faceBox };
  }).sort((a, b) => a.startMs - b.startMs);
}

export function prepareDialogueCues(cues, shot, source, media) {
  const turns = prepareDialogueWindows(cues, shot, source, media);
  const { lines = [] } = shot.revisions.at(-1);
  const multiSpeaker = new Set(lines.map(line => line.speakerAssetId)).size > 1;
  for (const [index, turn] of turns.entries()) {
    requireValue(!index || turn.startMs >= turns[index - 1].endMs, "对白时段重叠，请调整起点或配音");
    requireValue(!multiSpeaker || turn.faceBox, "多人对白请为每句对白框选说话人");
  }
  return turns;
}
