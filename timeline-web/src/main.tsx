import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { clipLayout, clamp, floorMs, FPS, EditError, type Command, type Selection } from './editor-state.ts';
import { ASSET_MIME, TimelineView } from './TimelineView.tsx';
import { ProductionSidebar } from './ProductionSidebar.tsx';
import { ShotProduction } from './ShotProduction.tsx';
import { Inspector } from './Inspector.tsx';
import { ExportPanel } from './ExportPanel.tsx';
import { Monitor } from './Monitor.tsx';
import { SaveQueue, request } from './save-queue.ts';
import './style.css';

const params = new URLSearchParams(location.search);
const project = params.get('project') ?? '', episode = params.get('episode') ?? '';
const valid = /^[a-f0-9-]{36}$/i;
const base = '/api/projects/' + encodeURIComponent(project) + '/production';
const queuePath = base + '/episodes/' + episode + '/timeline';
const exit = '/?' + new URLSearchParams({ project, episode });
const media = (id: string) => base + '/media/' + encodeURIComponent(id) + '/content';
const statusLabel = { saved: '已保存', pending: '待保存', saving: '保存中', retry: '待同步', blocked: '保存已暂停' };

function download(name: string, contents: string, mime: string) {
  const url = URL.createObjectURL(new Blob([contents], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Workbench({ queue }: { queue: SaveQueue }) {
  const [state, setState] = useState(queue.state);
  const [frame, setFrame] = useState(state.record.view.frame);
  const [playing, setPlaying] = useState(false);
  const [problem, setProblem] = useState('');
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(true);
  const [listening, setListening] = useState<string | null>(null);
  const productionDialog = useRef<HTMLDialogElement>(null);
  const productionFrame = useRef<HTMLIFrameElement>(null);
  const [productionUrl, setProductionUrl] = useState('');
  const [productionTrial, setProductionTrial] = useState<string | null>(null);
  const [changes, setChanges] = useState<string[] | null>(null);
  const [keepMedia, setKeepMedia] = useState(false);
  const audition = useRef<HTMLAudioElement | null>(null);
  const auditionTimer = useRef<number | undefined>(undefined);
  const { workspace, record, draft } = state;
  const spans = useMemo(() => clipLayout(draft.clips), [draft.clips]);
  const total = spans.at(-1)?.end ?? 0;
  const at = clamp(frame, 0, Math.max(0, total - 1));
  const current = spans.find(span => span.start <= at && at < span.end);
  const selection = record.view.selection;
  const stale = workspace.sourceRevisionId !== record.base.episodeRevisionId;

  useEffect(() => {
    queue.onChange = setState;
    setState(queue.state);
    return () => { queue.onChange = undefined; };
  }, [queue]);
  function show(error: unknown) {
    const message = error instanceof Error ? error.message : '处理时间线失败';
    let target: Selection | undefined;
    if (error instanceof EditError) {
      const id = error.objectId;
      if (draft.dialogue.some(line => line.itemId === id)) target = { track: 'dialogue', id };
      else if (draft.cues.some(cue => cue.cueId === id)) target = { track: 'cue', id };
      else if (draft.music.some(item => item.itemId === id)) target = { track: 'music', id };
    }
    if (target) void queue.view({ selection: target }).catch(() => {});
    setProblem(message);
  }
  function stopAudition() {
    clearTimeout(auditionTimer.current);
    audition.current?.pause();
    setListening(null);
  }
  function listen(id: string, source: string, start: number, length: number, gain: number) {
    setPlaying(false);
    if (listening === id) { stopAudition(); return; }
    stopAudition();
    const audio = new Audio(media(source));
    audition.current = audio;
    audio.volume = clamp(gain / 100, 0, 1);
    audio.addEventListener('loadedmetadata', () => {
      if (audition.current !== audio) return;
      audio.currentTime = start;
      void audio.play().then(() => {
        auditionTimer.current = window.setTimeout(stopAudition, length * 1000);
      }).catch(show);
    }, { once: true });
    audio.addEventListener('error', () => { if (audition.current === audio) { stopAudition(); show(new Error('无法试听当前音频')); } }, { once: true });
    setListening(id);
  }
  function seek(next: number, selected?: Selection) {
    setPlaying(false);
    const value = clamp(Math.round(next), 0, Math.max(0, total - 1));
    setFrame(value);
    void queue.view({ frame: value, ...(selected ? { selection: selected } : {}) }).catch(show);
  }
  function stop() {
    setPlaying(false);
    void queue.view({ frame: at }).catch(show);
  }
  function play() {
    if (!total) return;
    if (playing) { stop(); return; }
    stopAudition();
    if (at >= total - 1) setFrame(0);
    setPlaying(true);
  }
  function edit(commands: Command[], selected?: Selection) {
    if (stale) { setProblem('制作素材已有新版本，当前剪辑保留。'); return; }
    setProblem('');
    setPlaying(false);
    stopAudition();
    void queue.edit(commands).then(() => queue.view({ frame: at, ...(selected ? { selection: selected } : {}) })).catch(show);
  }
  async function reconcile(confirm: boolean) {
    try {
      const result = await request<{ changed: {title: string;from:string;to:string}[] }>(queuePath + '/reconcile', { method: 'POST',
        headers: {'Content-Type':'application/json'}, body: JSON.stringify({ base: record.base.timelineRevisionId,
          source: workspace.sourceRevisionId, confirm, keepMedia }) });
      if (confirm) { await queue.reload(); setChanges(null); setProblem(''); }
      else setChanges(result.changed.map(row => row.title + '：' + row.from.slice(0,8) + (keepMedia ? '（保留）' : ' → ' + row.to.slice(0,8))));
    } catch (error) { show(error); }
  }
  function openProduction() {
    stop(); stopAudition();
    const shot = current && workspace.shotIds[current.clip.shotRevisionId];
    if (!productionUrl) setProductionUrl(exit + '&embedded=timeline' + (shot ? '&shot=' + shot : ''));
    else productionFrame.current?.contentWindow?.postMessage({ type: 'timeline-select', episode, shot }, location.origin);
    productionDialog.current?.showModal();
  }
  function trackTrial(taskId: string) {
    stop(); stopAudition();
    setProductionTrial(taskId);
    productionDialog.current?.showModal();
  }
  useEffect(() => {
    function select(event: MessageEvent) {
      if (event.origin !== location.origin || event.source !== productionFrame.current?.contentWindow ||
          event.data?.type !== 'production-shot' || event.data.episode !== episode) return;
      const segment = spans.find(row => workspace.shotIds[row.clip.shotRevisionId] === event.data.shot);
      if (segment) seek(segment.start, { track: 'clip', id: segment.clip.clipId });
    }
    window.addEventListener('message', select);
    return () => window.removeEventListener('message', select);
  }, [spans, workspace.shotIds]);
  function split() {
    if (!current || at <= current.start) { setProblem('把播放头移到视频片段内部再分割。'); return; }
    const newClipId = crypto.randomUUID();
    edit([{ type: 'splitClip', clipId: current.clip.clipId, atFrame: at, newClipId }], { track: 'clip', id: newClipId });
  }
  function history(mode: 'undo' | 'redo') {
    if (stale) return;
    setPlaying(false);
    setProblem('');
    void queue.edit([], mode).catch(show);
  }
  function insert(id: string, index: number) {
    const item = workspace.videos.find(video => video.id === id);
    if (!item) return;
    const clipId = crypto.randomUUID();
    edit([{ type: 'insertClip', index, clip: { clipId, shotRevisionId: item.shotRevisionId, videoVersionId: id,
      sourceInFrame: 0, sourceOutFrame: item.frames, originalAudio: 'source' } }], { track: 'clip', id: clipId });
  }
  function addCue() {
    if (!current) return;
    const cueId = crypto.randomUUID();
    const startMs = floorMs(at - current.start);
    const endMs = Math.min(Math.ceil((current.end - current.start) * 1000 / FPS), startMs + 1500);
    edit([{ type: 'setCue', cueId, cue: { cueId, clipId: current.clip.clipId, lineId: null,
      startMs, endMs, text: '新字幕', styleId: 'default' } }], { track: 'cue', id: cueId });
  }

  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return;
      if ((event.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        history(event.shiftKey ? 'redo' : 'undo');
      } else if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.code === 'Space' && !(event.target as HTMLElement | null)?.closest('button, a, summary')) {
          event.preventDefault();
          play();
        }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          seek(at + (event.key === 'ArrowLeft' ? -1 : 1));
        }
      }
    }
    window.addEventListener('keydown', shortcuts);
    return () => window.removeEventListener('keydown', shortcuts);
  });

  const display = new Date(floorMs(at)).toISOString().slice(14, 23);
  const disabled = stale || state.status === 'blocked';
  return <>
    <header className="topbar">
      <div className="title"><a className="back" href={exit}>← 制作工作台</a><h1>{workspace.title}</h1></div>
      <div className="top-actions">
        <span className={'save-state ' + state.status} role="status" aria-live="polite" data-testid="save-status">{statusLabel[state.status]}</span>
        <span className="revision" title={record.base.timelineRevisionId}>版本 {record.base.timelineRevisionId.slice(0, 8)}</span>
        <button onClick={openProduction}>剧本、分镜与任务</button>
        <ExportPanel hasCutTransitions={spans.some(span => span.index > 0 && span.clip.incomingTransition === 'fade-black')} frame={at} onVersionChange={() => { if (queue.state.status === 'saved') void queue.refresh().catch(show); }} endpoint={base + '/episodes/' + episode + '/timeline/exports'} revision={record.base.timelineRevisionId}
          canExport={state.status === 'saved' && !stale && total > 0} pause={() => { stop(); stopAudition(); }}/>
      </div>
    </header>
    <dialog ref={productionDialog} className="production-dialog" onClose={() => {
      setProductionTrial(null);
      if (queue.state.status === 'saved') void queue.refresh().catch(show);
    }}>
      <button onClick={() => productionDialog.current?.close()}>返回当前剪辑</button>
      <a className="back" href={'/studio?' + new URLSearchParams({project,episode})} target="_blank" rel="noopener">打开导演室与审片</a>
      {productionUrl && <iframe title="剧集制作" src={productionUrl} ref={productionFrame}
        style={{ display: productionTrial ? 'none' : undefined }}/>}
      {productionTrial && <iframe key={productionTrial} title="单镜试拍"
        src={exit + '&embedded=timeline&trial=' + encodeURIComponent(productionTrial)}/>}</dialog>
    {(problem || state.message || stale) && <div className="alert" role="alert">
      <span>{problem || state.message || '制作素材已有新版本。当前剪辑与素材快照已保留。'}</span>
      {stale && !record.pending.length && <div><label><input type="checkbox" checked={keepMedia} onChange={event => {setKeepMedia(event.target.checked);setChanges(null);}}/>保留原剪辑素材</label>
        <button onClick={() => void reconcile(false)}>核对制作新版本</button>
        {changes && <><span>{changes.length} 个片段涉及换版 {changes.join('、')}</span><button onClick={() => void reconcile(true)}>确认继续剪辑</button></>}</div>}
      {state.status === 'retry' && <button onClick={() => queue.retry()}>重试保存</button>}
      {(record.pending.length > 0 || state.status === 'blocked') && <>
        <button onClick={() => download('storypilot-draft-' + episode.slice(0, 8) + '.json', queue.copy(), 'application/json')}>下载草稿副本</button>
        {state.status === 'blocked' && <button onClick={() => {
          if (window.confirm('载入服务器版本会移除这份本地待同步草稿。继续？')) {
            void queue.reload().then(() => setProblem('')).catch(show);
          }
        }}>载入服务端版本</button>}
      </>}
      {problem && <button onClick={() => setProblem('')}>关闭提示</button>}
    </div>}
    <main className="editor">
      <div className={'upper' + (!left ? ' hide-assets' : '') + (!right ? ' hide-inspector' : '')}>
        {left && <aside className="panel assets">
          <div className="panel-heading"><h2>素材</h2><button onClick={() => setLeft(false)} aria-label="折叠素材">收起</button></div>
          <ProductionSidebar onSaved={()=>queue.refresh()} canSave={state.status === 'saved'} path={queuePath.split('/timeline')[0]} onEdit={openProduction} onShot={id => {
            const target = spans.find(span => workspace.shotIds[span.clip.shotRevisionId] === id);
            if (target) {setRight(true);seek(target.start,{track:'clip',id:target.clip.clipId});}
            else setProblem('此分镜尚无剪辑片段。');
          }}><div className="assets-list">
            {workspace.videos.map(item => <button className="asset" key={item.id} draggable={!disabled} disabled={disabled}
              onDragStart={event => event.dataTransfer.setData(ASSET_MIME, item.id)}
              onDoubleClick={() => insert(item.id, spans.length)} aria-label={'添加视频 ' + item.title}>
              <span className="asset-icon" aria-hidden="true">▶</span><span><strong>{item.title}</strong>
                <small>{(item.frames / FPS).toFixed(1)} 秒 · {item.id.slice(0, 8)}</small></span>
            </button>)}
            {!workspace.videos.length && <p className="muted">返回制作工作台上传或选用视频。</p>}
          </div>
          {workspace.missingShots > 0 && <p className="muted">{workspace.missingShots} 个镜头尚无选用视频</p>}
          {workspace.videos.length > 0 && <p className="muted">拖入视频轨，或双击追加。</p>}</ProductionSidebar>
        </aside>}
        <Monitor spans={spans} draft={draft} catalog={workspace.catalog} frame={at}
          playing={playing} media={media} setFrame={setFrame} stop={stop}/>
        {right && <aside className="panel inspector">
          <div className="panel-heading"><h2>属性</h2><button onClick={() => setRight(false)} aria-label="折叠属性">收起</button></div>
          <fieldset disabled={disabled}>
            <Inspector draft={draft} spans={spans} workspace={workspace} selection={selection}
              edit={edit} listening={listening} listen={listen}/>
          </fieldset>
          {state.status === 'saved' && current && workspace.shotIds[current.clip.shotRevisionId] && <ShotProduction
            key={workspace.shotIds[current.clip.shotRevisionId]} shotId={workspace.shotIds[current.clip.shotRevisionId]}
            base={base} episodeId={episode} pause={stop} refresh={()=>queue.refresh()} trackTrial={trackTrial}/>}
        </aside>}
      </div>
      <section className="panel timeline-panel" aria-label="剪辑控制">
        <div className="transport">
          <div className="row">
            {!left && <button onClick={() => setLeft(true)}>素材</button>}
            {!right && <button onClick={() => setRight(true)}>属性</button>}
            <div className="play-controls">
              <button aria-label="上一帧" onClick={() => seek(at - 1)} disabled={!total}>‹</button>
              <button className="primary" onClick={play} disabled={!total}>{playing ? '暂停' : '播放'}</button>
              <button aria-label="下一帧" onClick={() => seek(at + 1)} disabled={!total}>›</button>
            </div>
            <output className="timecode" aria-label="播放位置">{display} <small>F{at}</small></output>
            <button onClick={split} disabled={disabled || !current}>分割</button>
            <button onClick={addCue} disabled={disabled || !current}>添加字幕</button>
            <button onClick={() => history('undo')} disabled={disabled || !record.undo.length}>撤销</button>
            <button onClick={() => history('redo')} disabled={disabled || !record.redo.length}>重做</button>
          </div>
          <label className="zoom">缩放<input aria-label="时间线缩放" type="range" min={0.6} max={3} step={0.1}
            value={record.view.zoom} onChange={event => { void queue.view({ zoom: Number(event.target.value) }).catch(show); }}/></label>
        </div>
        <TimelineView spans={spans} draft={draft} workspace={workspace} zoom={record.view.zoom}
          frame={at} selection={selection} seek={seek} edit={edit} insert={insert}/>
      </section>
    </main>
  </>;
}

const root = createRoot(document.getElementById('editor')!);
function fallback(message: string) {
  root.render(<main className="panel fallback"><h1>四轨剪辑</h1><p>{message}</p><a href={exit}>返回制作工作台</a></main>);
}
if (!valid.test(project) || !valid.test(episode)) fallback('请从制作工作台打开要剪辑的剧集。');
else {
  fallback('正在载入剪辑草稿…');
  SaveQueue.open(base + '/episodes/' + episode + '/timeline')
    .then(queue => root.render(<StrictMode><Workbench queue={queue}/></StrictMode>))
    .catch(error => fallback(error instanceof Error ? error.message : '无法打开该剧集'));
}
