import { useRef, useState, type DragEvent, type PointerEvent } from 'react';
import { clamp, FPS, floorMs, SAMPLES_PER_FRAME, type Command, type Selection,
  type Span, type Timeline, type Workspace } from './editor-state.ts';

const TRACKS = ['视频', '对白', '字幕', '配乐'];
const LABEL = 70;
const TOP = 28;
const HEIGHT = 39;
export const ASSET_MIME = 'application/x-storypilot-video';
type Part = { target: Selection; from: number; to: number; row: number; label: string };
type Drag = { part: Part; initial: number; mode: 'move' | 'in' | 'out'; pointer: number };
type Props = { spans: Span[]; draft: Timeline; workspace: Workspace; zoom: number; frame: number; selection: Selection | null;
  seek: (frame: number, selection?: Selection) => void; edit: (commands: Command[], selection?: Selection) => void;
  insert: (id: string, index: number) => void };
function stamp(frame: number) {
  const seconds = Math.floor(frame / FPS);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

export function TimelineView(props: Props) {
  const { spans, draft, workspace, zoom, frame, selection, seek, edit, insert } = props;
  const total = spans.at(-1)?.end ?? 0;
  const range = Math.max(FPS * 12, total);
  const graph = Math.max(900, Math.min(4500, Math.round((range * 1.8 + 860) * zoom)));
  const px = graph / range;
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const [ghost, setGhost] = useState<number | null>(null);
  const x = (at: number) => LABEL + at * px;
  const cursor = (event: { clientX: number }) => {
    const bounds = svg.current!.getBoundingClientRect();
    return clamp(((event.clientX - bounds.left) * (LABEL + graph) / bounds.width - LABEL) / px, 0, range);
  };
  const frameAt = (event: { clientX: number }) => Math.round(cursor(event));
  const spansById = new Map(spans.map(span => [span.clip.clipId, span]));
  const parts: Part[] = [];
  for (const span of spans) parts.push({ target: { track: 'clip', id: span.clip.clipId }, from: span.start, to: span.end,
    row: 0, label: (workspace.pendingShots.includes(workspace.shotIds[span.clip.shotRevisionId]) ? '待返工 · ' : '') + (workspace.shotTitles[span.clip.shotRevisionId] ?? '视频片段') });
  for (const line of draft.dialogue) {
    const span = spansById.get(line.clipId);
    if (!span) continue;
    const from = span.start + line.offsetSamples / SAMPLES_PER_FRAME;
    parts.push({ target: { track: 'dialogue', id: line.itemId }, from, to: from + line.trimSamples / SAMPLES_PER_FRAME,
      row: 1, label: line.lineId ? workspace.lineText[line.lineId] ?? '对白' : '镜头配音' });
  }
  for (const cue of draft.cues) {
    const span = spansById.get(cue.clipId);
    if (span) parts.push({ target: { track: 'cue', id: cue.cueId }, from: span.start + cue.startMs * FPS / 1000,
      to: span.start + cue.endMs * FPS / 1000, row: 2, label: cue.text });
  }
  for (const item of draft.music) parts.push({ target: { track: 'music', id: item.itemId },
    from: item.startSamples / SAMPLES_PER_FRAME, to: (item.startSamples + item.durationSamples) / SAMPLES_PER_FRAME,
    row: 3, label: item.muted ? '配乐 · 静音' : '配乐' });

  function snapped(at: number) {
    const boundaries = [frame, ...spans.map(span => span.start), total];
    const best = boundaries.reduce((closest, candidate) => Math.abs(candidate - at) < Math.abs(closest - at) ? candidate : closest, Infinity);
    return Math.abs(best - at) * px <= 8 ? best : at;
  }
  function start(event: PointerEvent<SVGElement>, part: Part, mode: Drag['mode']) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    drag.current = { part, initial: frameAt(event), mode, pointer: event.pointerId };
    svg.current?.setPointerCapture(event.pointerId);
  }
  function cancel() { drag.current = null; setGhost(null); }
  function finish(event: PointerEvent<SVGSVGElement>) {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    cancel();
    const { part, mode, initial } = active;
    const { target } = part;
    const current = frameAt(event);
    if (Math.abs(current - initial) * px < 5) {
      seek(Math.min(Math.max(0, total - 1), Math.ceil(part.from)), target);
      return;
    }
    const at = snapped(current);
    const delta = at - initial;
    if (target.track === 'clip') {
      const span = spansById.get(target.id)!;
      const clip = span.clip;
      if (mode === 'move') {
        const index = spans.filter(item => item.clip.clipId !== clip.clipId && (item.start + item.end) / 2 < at).length;
        edit([{ type: 'moveClip', clipId: clip.clipId, index }], target);
      } else {
        const edge = mode === 'in' ? span.start : span.end;
        const shift = at - edge;
        const limit = workspace.catalog[clip.videoVersionId] ?? clip.sourceOutFrame;
        edit([{ type: 'trimClip', clipId: clip.clipId,
          sourceInFrame: mode === 'in' ? clamp(clip.sourceInFrame + shift, 0, clip.sourceOutFrame - 1) : clip.sourceInFrame,
          sourceOutFrame: mode === 'out' ? clamp(clip.sourceOutFrame + shift, clip.sourceInFrame + 1, limit) : clip.sourceOutFrame }], target);
      }
    } else if (target.track === 'dialogue') {
      const line = draft.dialogue.find(item => item.itemId === target.id)!;
      edit([{ type: 'moveDialogue', itemId: line.itemId,
        offsetSamples: Math.max(0, line.offsetSamples + delta * SAMPLES_PER_FRAME) }], target);
    } else if (target.track === 'cue') {
      const cue = draft.cues.find(item => item.cueId === target.id)!;
      const ms = Math.max(-cue.startMs, floorMs(delta));
      edit([{ type: 'setCue', cueId: cue.cueId, cue: { ...cue,
        startMs: mode === 'out' ? cue.startMs : cue.startMs + ms,
        endMs: mode === 'in' ? cue.endMs : cue.endMs + ms } }], target);
    } else {
      const item = draft.music.find(row => row.itemId === target.id)!;
      const samples = delta * SAMPLES_PER_FRAME;
      const head = Math.max(-Math.min(item.startSamples, item.sourceInSamples), samples);
      edit([{ type: 'setMusic', itemId: item.itemId, music: { ...item,
        startSamples: mode === 'in' ? item.startSamples + head : mode === 'move' ? Math.max(0, item.startSamples + samples) : item.startSamples,
        sourceInSamples: mode === 'in' ? item.sourceInSamples + head : item.sourceInSamples,
        durationSamples: item.durationSamples + (mode === 'in' ? -head : mode === 'out' ? samples : 0) } }], target);
    }
  }
  function drop(event: DragEvent<SVGSVGElement>) {
    event.preventDefault();
    const id = event.dataTransfer.getData(ASSET_MIME);
    if (id) insert(id, spans.filter(span => (span.start + span.end) / 2 < frameAt(event)).length);
  }
  const tick = Math.ceil(range / 12 / FPS) * FPS;
  return <div className="track-scroll" aria-label="四轨时间线" data-testid="timeline">
    <svg ref={svg} width={LABEL + graph} height={TOP + HEIGHT * TRACKS.length} viewBox={`0 0 ${LABEL + graph} ${TOP + HEIGHT * TRACKS.length}`}
      onPointerDown={event => { if (event.button === 0) seek(frameAt(event)); }}
      onPointerMove={event => { if (drag.current) setGhost(snapped(frameAt(event))); }}
      onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={cancel}
      onKeyDown={event => { if (event.key === 'Escape') cancel(); }}
      onDragOver={event => { if (event.dataTransfer.types.includes(ASSET_MIME)) event.preventDefault(); }} onDrop={drop}>
      <rect width={LABEL + graph} height={TOP + HEIGHT * TRACKS.length} className="track-base"/>
      {TRACKS.map((label, row) => <g key={label}>
        <rect x={LABEL} y={TOP + HEIGHT * row + 1} width={graph} height={HEIGHT - 2} className="track-row"/>
        <text x="15" y={TOP + HEIGHT * row + 25} className="track-label">{label}</text>
      </g>)}
      {Array.from({ length: Math.floor(range / tick) + 1 }, (_, i) => i * tick).map(at => <g key={at} className="tick">
        <text x={x(at) + 3} y="17">{stamp(at)}</text><path d={`M${x(at)} 24 V${TOP + HEIGHT * TRACKS.length}`}/>
      </g>)}
      {parts.map(part => {
        const left = x(part.from), width = Math.max(2, x(part.to) - left - 2), top = TOP + part.row * HEIGHT + 5;
        const active = part.target.track === selection?.track && part.target.id === selection.id;
        const current = part.target.track === 'clip' && frame >= part.from && frame < part.to;
        const trim = part.target.track !== 'dialogue' && active && width > 30;
        return <g key={part.target.id} tabIndex={0} role="button" aria-label={TRACKS[part.row] + ' ' + part.label}
          data-track={part.target.track} data-item-id={part.target.id}
          className={`segment track-${part.row}${active ? ' selected' : ''}${current ? ' playing' : ''}`}
          onPointerDown={event => start(event, part, 'move')}
          onKeyDown={event => { if (event.key === 'Enter') seek(Math.ceil(part.from), part.target); }}>
          <title>{part.label}</title>
          <rect x={left} y={top} width={width} height="28" rx="5" />
          {width > 18 && <text x={left + 8} y={top + 19}>{[...part.label].slice(0, Math.floor((width - 12) / 12)).join('')}</text>}
          {trim && <>
            <rect className="handle" x={left + 1} y={top + 4} width="7" height="20" rx="2"
              onPointerDown={event => start(event, part, 'in')} />
            <rect className="handle" x={left + width - 8} y={top + 4} width="7" height="20" rx="2"
              onPointerDown={event => start(event, part, 'out')} />
          </>}
        </g>;
      })}
      {spans.slice(1).filter(span => span.clip.incomingTransition === 'fade-black').map(span => (
        <path key={span.clip.clipId} className="cut-transition" data-transition-cut={span.clip.clipId}
          d={`M${x(span.start)} ${TOP + 6} l5 5 -5 5 -5 -5 Z`}><title>淡黑转场</title></path>
      ))}
      <path className="playhead" d={`M${x(frame)} 22 V${TOP + HEIGHT * TRACKS.length}`}/>
      <path className="playhead top-mark" d={`M${x(frame) - 5} 19 h10 l-5 6 z`}/>
      {ghost !== null && <path className="ghost" d={`M${x(ghost)} 22 V${TOP + HEIGHT * TRACKS.length}`}/>}
    </svg>
  </div>;
}
