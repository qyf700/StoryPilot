import { useEffect, useRef, useState } from 'react';
import { FPS, RATE, SAMPLES_PER_FRAME, clamp, floorMs, type Span, type Timeline, type Workspace } from './editor-state.ts';

type Props = { spans: Span[]; draft: Timeline; catalog: Workspace['catalog']; frame: number; playing: boolean;
  media: (id: string) => string; setFrame: (frame: number) => void; stop: () => void };
type MixTrack = { element: HTMLMediaElement; gain: GainNode };
type Mix = { context: AudioContext; tracks: Map<HTMLMediaElement, MixTrack> };

function output(mix: Mix | null, element: HTMLMediaElement, gain: number) {
  if (mix?.context.state !== 'running') {
    element.volume = clamp(gain, 0, 1);
    return;
  }
  let track = mix.tracks.get(element);
  if (!track) {
    const source = mix.context.createMediaElementSource(element);
    const node = mix.context.createGain();
    source.connect(node).connect(mix.context.destination);
    track = { element, gain: node };
    mix.tracks.set(element, track);
  }
  element.volume = 1;
  track.gain.gain.value = gain;
}

function syncAudio(element: HTMLAudioElement, url: string | undefined, seconds: number, gain: number,
  audible: boolean, mix: Mix | null) {
  if (!url || !audible) { element.pause(); return; }
  if (element.getAttribute('src') !== url) {
    element.src = url;
  }
  output(mix, element, gain);
  if (element.readyState < 1) return;
  if (Math.abs(element.currentTime - seconds) > 0.12 || element.paused) {
    element.currentTime = Math.min(seconds, element.duration || seconds);
  }
  if (element.paused) void element.play().catch(() => {});
}

function previewFade(span: Span, next: Span | undefined, frame: number) {
  // Fades use the same endpoints and upper bound as the FFmpeg frame filters.
  const frames = span.end - span.start;
  const length = Math.min(6, Math.floor((frames - 1) / 2));
  if (!length) return 0;
  const local = frame - span.start;
  const fadeIn = span.index > 0 && span.clip.incomingTransition === 'fade-black' ? 1 - local / length : 0;
  const fadeOut = next?.clip.incomingTransition === 'fade-black' ? 1 - (frames - 1 - local) / length : 0;
  return Math.max(0, fadeIn, fadeOut);
}

export function Monitor(props: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const voice = useRef<HTMLAudioElement>(null);
  const music = useRef<HTMLAudioElement>(null);
  const mix = useRef<Mix | null>(null);
  const current = useRef(props);
  current.current = props;
  const { spans, draft, frame, playing, media } = props;
  const span = spans.find(item => item.start <= frame && frame < item.end);
  const url = span ? media(span.clip.videoVersionId) : undefined;
  const caption = span && draft.cues.find(cue => cue.clipId === span.clip.clipId &&
    cue.startMs <= floorMs(frame - span.start) && cue.endMs > floorMs(frame - span.start));
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    if (!playing || !span) return;
    let active = true;
    if (!mix.current) mix.current = { context: new AudioContext(), tracks: new Map() };
    void mix.current.context.resume().catch(() => {});
    const element = video.current!;
    const dialogue = voice.current!;
    const soundtrack = music.current!;
    let requested = 0;
    let animation = 0;
    const sourceTime = (span.clip.sourceInFrame + frame - span.start) / FPS;
    function begin() {
      if (!active || element.readyState < 1 || !span) return;
      element.currentTime = Math.min(sourceTime, element.duration || sourceTime);
      output(mix.current, element, span.clip.originalAudio === 'mute' ? 0 : current.current.draft.originalGain / 100);
      void element.play().catch(() => { if (active) current.current.stop(); });
    }
    function tick() {
      if (!active || !span) return;
      const now = current.current;
      const stable = element.readyState >= 2 && !element.seeking && !element.paused;
      setWaiting(!stable && !element.ended);
      if (stable || element.ended) {
        const played = Math.floor(element.currentTime * FPS + 0.03);
        const visible = span.start + Math.max(0, played - span.clip.sourceInFrame);
        if (visible >= span.end || element.ended) {
          if (span.end < (now.spans.at(-1)?.end ?? 0)) now.setFrame(span.end);
          else { now.setFrame(span.end - 1); now.stop(); }
          return;
        }
        if (visible !== now.frame) now.setFrame(visible);
        const relative = Math.max(0, element.currentTime - span.clip.sourceInFrame / FPS) * RATE;
        const line = now.draft.dialogue.find(item => item.clipId === span.clip.clipId &&
          item.offsetSamples <= relative && relative < item.offsetSamples + item.trimSamples);
        syncAudio(dialogue, line && now.media(line.audioVersionId), line
          ? (line.sourceInSamples + relative - line.offsetSamples) / RATE : 0, (line?.gain ?? 0) / 100, stable, mix.current);
        const playhead = span.start * SAMPLES_PER_FRAME + relative;
        const track = now.draft.music.find(item => !item.muted &&
          item.startSamples <= playhead && playhead < item.startSamples + item.durationSamples);
        const length = track && (now.catalog[track.audioVersionId] || soundtrack.duration * RATE);
        const soundTime = track ? track.sourceInSamples + playhead - track.startSamples : 0;
        syncAudio(soundtrack, track && now.media(track.audioVersionId),
          (track?.loop && length ? soundTime % length : soundTime) / RATE, (track?.gain ?? 0) / 100, stable, mix.current);
      } else {
        dialogue.pause();
        soundtrack.pause();
      }
      animation = requestAnimationFrame(tick);
    }
    if (element.readyState >= 1) begin();
    else {
      const listener = () => begin();
      element.addEventListener('loadedmetadata', listener, { once: true });
      requested = window.setTimeout(() => {
        element.removeEventListener('loadedmetadata', listener);
        if (active && element.readyState < 1) current.current.stop();
      }, 10000);
    }
    animation = requestAnimationFrame(tick);
    return () => {
      active = false;
      if (requested) clearTimeout(requested);
      cancelAnimationFrame(animation);
      element.pause();
      dialogue.pause();
      soundtrack.pause();
    };
  }, [playing, span?.clip.clipId, url]);

  useEffect(() => {
    const element = video.current;
    if (playing || !span || !element) return;
    const sourceTime = (span.clip.sourceInFrame + frame - span.start) / FPS;
    const seek = () => { element.currentTime = Math.min(sourceTime, element.duration || sourceTime); };
    if (element.readyState >= 1) seek();
    else element.addEventListener('loadedmetadata', seek, { once: true });
    return () => element.removeEventListener('loadedmetadata', seek);
  }, [frame, playing, span?.clip.clipId, url]);

  const next = span && spans[span.index + 1];
  const fade = span ? previewFade(span, next, frame) : 0;
  return <section className="panel monitor" aria-label="镜头监看">
    <div className="panel-heading"><h2>监看</h2><span>{span ? '剪辑草稿' : '未选视频'}</span></div>
    <div className="stage">
      <video ref={video} src={url} preload="auto" playsInline aria-label="剪辑预览" hidden={!span}
        onError={() => playing && props.stop()} />
      {fade > 0 && <div className="monitor-fade" data-testid="monitor-fade" style={{ opacity: fade }} aria-hidden="true"/>}
      {!span && <p>添加视频后开始剪辑</p>}
      {caption && <span className={"caption " + (caption.styleId === "highlight" ? "highlight" : "")}
        data-caption-style={caption.styleId} data-testid="live-caption">{caption.text}</span>}
      {playing && waiting && <span className="buffering">正在缓冲</span>}
    </div>
    {span && next && next.clip.videoVersionId !== span.clip.videoVersionId &&
      <video className="preload" src={media(next.clip.videoVersionId)} preload="auto" muted aria-hidden="true" />}
    <audio ref={voice} preload="auto"/><audio ref={music} preload="auto"/>
  </section>;
}
