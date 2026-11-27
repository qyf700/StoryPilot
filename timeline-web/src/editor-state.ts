export const FPS = 30;
export const RATE = 48000;
export const SAMPLES_PER_FRAME = RATE / FPS;

export type Clip = {
  clipId: string; shotRevisionId: string; videoVersionId: string;
  sourceInFrame: number; sourceOutFrame: number; originalAudio: 'source' | 'mute';
  incomingTransition?: 'fade-black';
};
export type Dialogue = {
  itemId: string; clipId: string; lineId: string | null; audioVersionId: string;
  offsetSamples: number; sourceInSamples: number; trimSamples: number; gain: number;
};
export type Cue = {
  cueId: string; clipId: string; lineId: string | null;
  startMs: number; endMs: number; text: string; styleId: string;
};
export type Music = {
  itemId: string; audioVersionId: string; startSamples: number; sourceInSamples: number;
  durationSamples: number; gain: number; muted: boolean; loop: boolean;
};
export type Timeline = { clips: Clip[]; dialogue: Dialogue[]; cues: Cue[]; music: Music[]; originalGain: number };
export type Snapshot = { schemaVersion: number; episodeId: string; episodeRevisionId: string;
  timelineRevisionId: string; parentTimelineRevisionId: string | null; hash: string; durationFrames: number; timeline: Timeline };
export type Workspace = { snapshot: Snapshot; title: string; scope: string; sourceRevisionId: string;
  catalog: Record<string, number>; shotTitles: Record<string, string>; shotIds: Record<string, string>; lineText: Record<string, string>;
  videos: Array<{ id: string; title: string; shotRevisionId: string; frames: number; origin: string }>;
  pendingShots: string[]; missingShots: number };
export type Selection = { track: 'clip' | 'dialogue' | 'cue' | 'music'; id: string };
export type Command =
  | { type: 'insertClip'; clip: Clip; index: number }
  | { type: 'removeClip'; clipId: string }
  | { type: 'replaceClip'; clip: Clip }
  | { type: 'splitClip'; clipId: string; atFrame: number; newClipId: string }
  | { type: 'joinClips'; clipId: string; rightClipId: string }
  | { type: 'trimClip'; clipId: string; sourceInFrame: number; sourceOutFrame: number }
  | { type: 'moveClip'; clipId: string; index: number }
  | { type: 'moveDialogue'; itemId: string; offsetSamples: number }
  | { type: 'setCue'; cueId: string; cue: Cue | null }
  | { type: 'setMusic'; itemId: string; music: Music | null }
  | { type: 'setGain'; track: 'original' | 'dialogue' | 'music'; itemId?: string; gain: number };
export const duration = (clip: Clip) => clip.sourceOutFrame - clip.sourceInFrame;
export const floorMs = (frames: number) => Math.floor(frames * 1000 / FPS);
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function clipLayout(clips: Clip[]) {
  let end = 0;
  return clips.map((clip, index) => {
    const start = end;
    end += duration(clip);
    return { clip, index, start, end };
  });
}
export type Span = ReturnType<typeof clipLayout>[number];

export class EditError extends Error {
  readonly objectId: string;

  constructor(objectId: string, message: string) {
    super(message);
    this.objectId = objectId;
  }
}
function need<T>(item: T | undefined, id: string): T {
  if (item === undefined) throw new EditError(id, '找不到这个时间线对象');
  return item;
}
function byId<T>(items: T[], id: string, field: keyof T): T {
  return need(items.find(item => item[field] === id), id);
}
function setItem<T>(items: T[], id: string, field: keyof T, value: T | null) {
  const index = items.findIndex(item => item[field] === id);
  if (index < 0) {
    if (value) items.push(value);
  } else if (value) items[index] = value;
  else items.splice(index, 1);
}
function inside(start: number, length: number, end: number) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(length) && start >= 0 && length > 0 && start + length <= end;
}
function validate(draft: Timeline, lengths: Workspace['catalog']) {
  const spans = clipLayout(draft.clips);
  const map = new Map(spans.map(span => [span.clip.clipId, span]));
  const end = spans.at(-1)?.end ?? 0;
  if (spans.length > 300 || draft.dialogue.length > 2000 || draft.cues.length > 2000 || draft.music.length > 32 || end > 18000) {
    throw new EditError('timeline', '时间线超出项目规格');
  }
  const ids = new Set<string>();
  function unique(id: string) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || ids.has(id)) throw new EditError(id, '时间线对象编号重复或无效');
    ids.add(id);
  }
  function gain(value: number, id: string) {
    if (!Number.isInteger(value) || value < 0 || value > 200) throw new EditError(id, '音量范围为 0–200%');
  }
  gain(draft.originalGain, 'original');
  for (const { clip } of spans) {
    unique(clip.clipId);
    if (clip.incomingTransition !== undefined && clip.incomingTransition !== 'fade-black') {
      throw new EditError(clip.clipId, '切点转场类型无效');
    }
    if (!inside(clip.sourceInFrame, duration(clip), lengths[clip.videoVersionId] ?? Infinity)) {
      throw new EditError(clip.clipId, '修剪位置超出原视频');
    }
  }
  const dialogueEnds = new Map<string, number>();
  for (const line of [...draft.dialogue].sort((a, b) => a.offsetSamples - b.offsetSamples)) {
    unique(line.itemId);
    const span = map.get(line.clipId);
    if (!span || !inside(line.offsetSamples, line.trimSamples, (span.end - span.start) * SAMPLES_PER_FRAME) ||
        !inside(line.sourceInSamples, line.trimSamples, lengths[line.audioVersionId] ?? Infinity)) {
      throw new EditError(line.itemId, '对白超出片段或音频范围，请先调整对白');
    }
    if (line.offsetSamples < (dialogueEnds.get(line.clipId) ?? 0)) {
      throw new EditError(line.itemId, '对白与同镜的另一句重叠');
    }
    dialogueEnds.set(line.clipId, line.offsetSamples + line.trimSamples);
    gain(line.gain, line.itemId);
  }
  for (const cue of draft.cues) {
    unique(cue.cueId);
    const span = map.get(cue.clipId);
    if (!span || !inside(cue.startMs, cue.endMs - cue.startMs, Math.ceil((span.end - span.start) * 1000 / FPS)) ||
        !cue.text.trim() || cue.text.length > 500 || !cue.styleId.trim()) {
      throw new EditError(cue.cueId, '字幕为空或超出片段范围，请先调整字幕');
    }
  }
  for (const item of draft.music) {
    unique(item.itemId);
    const length = lengths[item.audioVersionId] ?? Infinity;
    if (!inside(item.startSamples, item.durationSamples, end * SAMPLES_PER_FRAME) ||
        !inside(item.sourceInSamples, item.loop ? 1 : item.durationSamples, length)) {
      throw new EditError(item.itemId, '配乐超出剧集或音频范围，请先调整配乐');
    }
    gain(item.gain, item.itemId);
  }
}

export function apply(timeline: Timeline, commands: Command[], lengths: Workspace['catalog']) {
  const draft: Timeline = { clips: [...timeline.clips], dialogue: [...timeline.dialogue],
    cues: [...timeline.cues], music: [...timeline.music], originalGain: timeline.originalGain };
  const inverse: Command[] = [];
  const clipIndex = (id: string) => {
    const at = draft.clips.findIndex(clip => clip.clipId === id);
    if (at < 0) throw new EditError(id, '找不到视频片段');
    return at;
  };
  function reanchor(from: string, to: string, deltaSamples: number, deltaMs: number) {
    draft.dialogue = draft.dialogue.map(line => line.clipId === from
      ? { ...line, clipId: to, offsetSamples: line.offsetSamples + deltaSamples } : line);
    draft.cues = draft.cues.map(cue => cue.clipId === from
      ? { ...cue, clipId: to, startMs: cue.startMs + deltaMs, endMs: cue.endMs + deltaMs } : cue);
  }
  for (const command of commands) {
    let undo: Command;
    switch (command.type) {
      case 'insertClip':
        draft.clips.splice(command.index, 0, command.clip);
        undo = { type: 'removeClip', clipId: command.clip.clipId };
        break;
      case 'removeClip': {
        const at = clipIndex(command.clipId);
        const [clip] = draft.clips.splice(at, 1);
        undo = { type: 'insertClip', clip, index: at };
        break;
      }
      case 'replaceClip': {
        const at = clipIndex(command.clip.clipId);
        undo = { type: 'replaceClip', clip: draft.clips[at] };
        draft.clips[at] = command.clip;
        break;
      }
      case 'moveClip': {
        const at = clipIndex(command.clipId);
        const [clip] = draft.clips.splice(at, 1);
        draft.clips.splice(command.index, 0, clip);
        undo = { ...command, index: at };
        break;
      }
      case 'trimClip': {
        const at = clipIndex(command.clipId);
        const clip = draft.clips[at];
        reanchor(clip.clipId, clip.clipId, (clip.sourceInFrame - command.sourceInFrame) * SAMPLES_PER_FRAME,
          floorMs(clip.sourceInFrame) - floorMs(command.sourceInFrame));
        draft.clips[at] = { ...clip, sourceInFrame: command.sourceInFrame, sourceOutFrame: command.sourceOutFrame };
        undo = { type: 'trimClip', clipId: clip.clipId, sourceInFrame: clip.sourceInFrame, sourceOutFrame: clip.sourceOutFrame };
        break;
      }
      case 'splitClip': {
        const at = clipIndex(command.clipId);
        const { clip, start, end } = clipLayout(draft.clips)[at];
        const local = command.atFrame - start;
        if (local <= 0 || command.atFrame >= end) throw new EditError(clip.clipId, '把播放头移到片段内部再分割');
        const samples = local * SAMPLES_PER_FRAME, ms = floorMs(local);
        draft.dialogue = draft.dialogue.map(line => {
          if (line.clipId !== clip.clipId) return line;
          if (line.offsetSamples >= samples) return { ...line, clipId: command.newClipId, offsetSamples: line.offsetSamples - samples };
          if (line.offsetSamples + line.trimSamples > samples) throw new EditError(line.itemId, '分割点切穿对白，请先调整对白');
          return line;
        });
        draft.cues = draft.cues.map(cue => {
          if (cue.clipId !== clip.clipId) return cue;
          if (cue.startMs >= ms) return { ...cue, clipId: command.newClipId, startMs: cue.startMs - ms, endMs: cue.endMs - ms };
          if (cue.endMs > ms) throw new EditError(cue.cueId, '分割点切穿字幕，请先调整字幕');
          return cue;
        });
        const cut = clip.sourceInFrame + local;
        const { incomingTransition: _incomingTransition, ...right } = clip;
        draft.clips.splice(at, 1, { ...clip, sourceOutFrame: cut }, { ...right, clipId: command.newClipId, sourceInFrame: cut });
        undo = { type: 'joinClips', clipId: clip.clipId, rightClipId: command.newClipId };
        break;
      }
      case 'joinClips': {
        const at = clipIndex(command.clipId);
        const { clip: left, end } = clipLayout(draft.clips)[at];
        const right = need(draft.clips[at + 1], command.rightClipId);
        if (right.clipId !== command.rightClipId || left.sourceOutFrame !== right.sourceInFrame ||
            left.videoVersionId !== right.videoVersionId || left.shotRevisionId !== right.shotRevisionId || left.originalAudio !== right.originalAudio ||
            right.incomingTransition !== undefined) {
          throw new EditError(left.clipId, '相邻片段无法重新合并');
        }
        reanchor(right.clipId, left.clipId, duration(left) * SAMPLES_PER_FRAME, floorMs(duration(left)));
        draft.clips.splice(at, 2, { ...left, sourceOutFrame: right.sourceOutFrame });
        undo = { type: 'splitClip', clipId: left.clipId, newClipId: right.clipId, atFrame: end };
        break;
      }
      case 'moveDialogue': {
        const line = byId(draft.dialogue, command.itemId, 'itemId');
        setItem(draft.dialogue, line.itemId, 'itemId', { ...line, offsetSamples: command.offsetSamples });
        undo = { ...command, offsetSamples: line.offsetSamples };
        break;
      }
      case 'setCue': {
        const previous = draft.cues.find(cue => cue.cueId === command.cueId);
        setItem(draft.cues, command.cueId, 'cueId', command.cue);
        undo = { ...command, cue: previous ?? null };
        break;
      }
      case 'setMusic': {
        const previous = draft.music.find(item => item.itemId === command.itemId);
        setItem(draft.music, command.itemId, 'itemId', command.music);
        undo = { ...command, music: previous ?? null };
        break;
      }
      case 'setGain': {
        if (command.track === 'original') {
          undo = { ...command, gain: draft.originalGain };
          draft.originalGain = command.gain;
        } else if (command.track === 'dialogue') {
          const item = byId(draft.dialogue, command.itemId ?? '', 'itemId');
          setItem(draft.dialogue, item.itemId, 'itemId', { ...item, gain: command.gain });
          undo = { ...command, gain: item.gain };
        } else {
          const item = byId(draft.music, command.itemId ?? '', 'itemId');
          setItem(draft.music, item.itemId, 'itemId', { ...item, gain: command.gain });
          undo = { ...command, gain: item.gain };
        }
        break;
      }
    }
    inverse.unshift(undo);
  }
  validate(draft, lengths);
  return { draft, inverse };
}
