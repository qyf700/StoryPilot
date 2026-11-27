import { useEffect, useRef, useState } from 'react';

import { CostLedger } from './CostLedger.tsx';
import { RepairCandidate } from './RepairCandidate.tsx';

type AspectRatio = '9:16' | '16:9';
type Transition = 'cut' | 'fade-black' | 'timeline';
type Settings = { timelineRevisionId: string; height: number; aspectRatio: AspectRatio; burnCaptions: boolean; transition: Transition };
type Preflight = Settings & { width: number; durationFrames: number; upscaleCount: number; paddedCount: number };
type Job = Settings & { width: number; candidate?: boolean; sourceExportId?: string; adopted?: boolean; id: string; state: 'queued' | 'rendering' | 'succeeded' | 'failed'; durationFrames: number; error?: string; artifacts: string[] };
type Props = { hasCutTransitions: boolean; frame: number; onVersionChange: () => void; endpoint: string; revision: string; canExport: boolean; pause: () => void };
const formats: Record<string, string> = { mp4: 'MP4', srt: 'SRT', zip: 'ZIP' };
const labels = { queued: '等待合成', rendering: '正在合成', succeeded: '可下载', failed: '合成失败' };

async function request<T>(url: string, signal?: AbortSignal, body?: object, key?: string): Promise<T> {
  const result = await fetch(url, { signal, method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await result.json().catch(() => null);
  if (!result.ok || data == null) throw new Error(data?.message ?? '无法读取导出，请重试');
  return data;
}

type Director = { draftId: string; taskId: string };
type Note = { director?: Director; id: string; text: string; frame: number; clipNumber: number; title: string; sourceFrame: number; shotUrl: string | null };

type Analysis = { repairTaskId?: string; timelineCandidate?: { kind: string; captionMode?: string; changes: { field: string; before: string | number; after: string | number }[] }; visualReview?: {state: string; findings: {observation:string;certainty:string;source:{timeMs?:number;versionId?:string;label?:string}}[]}; state: string; decision?: string; message?: string; error?: string;
  baseEpisodeRevisionId: string; draftRevisionId: string; reviewContext: { visualRequested?: boolean; visual?: boolean; clipCountForShot: number; shotRevisionId: string; videoVersionId: string; caption: string | null } };
type RepairPlan = {videoProviderId?:string;planId:string; currency:string; remainingMinor?: number; estimatedCost:{status:string};
  reviewShots:string[]; shotTitles:Record<string,string>; changes:{title:string;fields:{field:string;before:unknown;after:unknown}[]}[]; impact: { changed: string[]; reusedVideo: string[]; regenerateVideo: string[] };
  costs: { kind: string; count: number; quote: { status: string; amount?: number; currency?: string; quantity?:number; unitPrice?:number; unit?:string } }[];
  blockers: { reason: string }[] };
const editFields: Record<string, string> = { startMs: '字幕开始（毫秒）', endMs: '字幕结束（毫秒）', text: '字幕文字', gain: '对白音量（%）' };
const mediaNames: Record<string, string> = { frame: '分镜图', video: '视频', speech: '配音' };
const analysisStates: Record<string, string> = { generating: '导演正在分析…', failed: '分析失败', discarded: '草案已放弃',
  staged: '已进入候选制作', applied: '草案已采用' };

function DirectorReview({ url, note, onLink, onChange, seek }: { seek: (ms:number)=>void; onChange: () => void; url: string; note: Note; onLink: (link: Director) => void }) {
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [plan, setPlan] = useState<RepairPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [budget, setBudget] = useState('');
  const [adjacent, setAdjacent] = useState('');
  const [visual, setVisual] = useState(false);
  const path = note.director ? url.split('/episodes/')[0] + '/drafts/' + note.director.draftId : '';
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer = 0;
    async function poll() {
      try {
        const data = await request<Analysis>(path, controller.signal);
        if (controller.signal.aborted) return;
        setAnalysis(data);
        if (data.state === 'generating') timer = window.setTimeout(poll, 900);
      } catch (e) { if (!controller.signal.aborted) setError((e as Error).message); }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, refresh]);
  async function start() {
    setBusy(true); setError('');
    try {
      const link = await request<Director>(url + '/director', undefined, { noteId: note.id, adjacent, visual, retryDraftId: note.director?.draftId });
      setAnalysis(null); setPlan(null); onLink(link); setRefresh(n => n + 1);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function preflight() {
    if (!analysis) return;
    setBusy(true); setError(''); setPlan(null);
    try {
      setPlan(await request<RepairPlan>(path + '/repair-plan', undefined, {
        baseEpisodeRevisionId: analysis.baseEpisodeRevisionId, draftRevisionId: analysis.draftRevisionId, timelineFilm: true,
        ...(budget.trim() ? {budgetMinor:Math.round(Number(budget) * 100)} : {})
      }));
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function submit() {
    if (!plan || !analysis) return;
    setBusy(true); setError('');
    try {
      const known = plan.estimatedCost.status === 'estimated';
      const result = await request<{tasks:{id:string}[]}>(url.split('/episodes/')[0] + '/generation-plans/' + plan.planId + '/submit',
        undefined, known ? {acknowledgeEstimate:true} : {acknowledgeUnknownCost:true}, plan.planId);
      setAnalysis({...analysis,state:'staged',repairTaskId:result.tasks[0].id}); setPlan(null); setRefresh(n => n + 1);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const retry = analysis && ['failed', 'discarded'].includes(analysis.state);
  return <div>
    {(!path || retry) && <div><label>审看范围<select value={adjacent} onChange={e => setAdjacent(e.target.value)}>
      <option value="">该镜</option><option value="previous">含前一片段</option><option value="next">含后一片段</option></select></label>
      <label><input type="checkbox" checked={visual} onChange={e => setVisual(e.target.checked)}/>抽帧核对画面</label></div>}
    {(!path || retry) && <button disabled={busy} onClick={() => void start()}>{retry ? '重新分析' : '导演分析'}</button>}
    {analysis && <details><summary>分析依据</summary><p>分镜版本 {analysis.reviewContext.shotRevisionId.slice(0, 8)} · 视频版本 {analysis.reviewContext.videoVersionId.slice(0, 8)}</p>
      <p>该帧字幕：{analysis.reviewContext.caption || '无字幕'}</p><p>分析基于这条反馈、标记的成片版本和读取到的素材。</p></details>}
    {analysis && <p>{analysisStates[analysis.state]} {analysis.error || analysis.message}
      {analysis.decision === 'clarify' && ' 请在同一帧写下补充后的反馈。'}</p>}
    {analysis?.timelineCandidate && <div>
      <p>{analysis.timelineCandidate.kind === 'subtitle' ? '局部字幕修订' : '局部对白音量修订'} · 无需重新生成媒体</p>
      {analysis.timelineCandidate.changes.map(change => <p key={change.field}>
        {editFields[change.field] ?? change.field} {change.before} → {change.after}
      </p>)}
      {analysis.timelineCandidate.captionMode === 'srt' && <p>此版本未烧录字幕。调整后的字幕见候选 SRT。</p>}
    </div>}
    {analysis?.state === 'open' && analysis.decision === 'propose' && <>
      {analysis.reviewContext.clipCountForShot > 1 && <p>这版成片有 {analysis.reviewContext.clipCountForShot} 个片段使用该分镜。</p>}
      <label>本次返工预算（选填）<input type="number" min="0" step="0.01" value={budget}
        onChange={e => {setBudget(e.target.value);setPlan(null);}}/></label>
      <button disabled={busy} onClick={() => void preflight()}>预检返工范围和费用</button></>}
    {plan && <div><p>当前剧集分镜：修改 {plan.impact.changed.length} 镜，重做视频 {plan.impact.regenerateVideo.length} 镜，可复用视频 {plan.impact.reusedVideo.length} 镜。</p>
      {plan.costs.map(item => <p key={item.kind}>{mediaNames[item.kind] ?? item.kind} × {item.count} · {item.quote.status === 'estimated'
        ? '预计 ' + item.quote.currency + ' ' + item.quote.amount : '费用未知'}</p>)}
      <details><summary>逐镜影响</summary>
      <p>重做视频：{plan.impact.regenerateVideo.map(id=>plan.shotTitles[id]).join('、') || '无'}</p>
      <p>复用视频：{plan.impact.reusedVideo.map(id=>plan.shotTitles[id]).join('、') || '无'}</p>
      <p>待复核：{plan.reviewShots.join('、') || '无'}</p></details>
      {plan.changes.map((change,i) => <details key={i}><summary>{change.title} · 修改前后</summary>{change.fields.map(f =>
        <p className="review-fields" key={f.field}>{f.field}：{JSON.stringify(f.before) ?? '空'} → {JSON.stringify(f.after)}</p>)}</details>)}
      {plan.costs.some(row=>row.quote.status==='estimated') && <details><summary>计价依据</summary>{plan.costs.filter(row=>row.quote.status==='estimated').map(row=>
        <p key={row.kind}>{mediaNames[row.kind]} · {row.quote.quantity} {row.quote.unit==='second'?'秒':row.kind==='speech'?'句':'张'} × {row.quote.currency} {row.quote.unitPrice}
          {row.kind==='video' && plan.videoProviderId ? ' · '+plan.videoProviderId : ''}</p>)}</details>}
      {plan.remainingMinor !== undefined && <p>预计剩余 {plan.currency} {(plan.remainingMinor / 100).toFixed(2)}</p>}
      {!plan.blockers.length && <button disabled={busy} onClick={() => void submit()}>{plan.estimatedCost.status === 'estimated'
        ? '确认费用并生成候选' : '接受未知费用并生成候选'}</button>}
      {plan.blockers.map((item, index) => <p key={index}>{item.reason}</p>)}</div>}
    {analysis?.reviewContext.visualRequested && !analysis.reviewContext.visual && <p>画面审看未配置，已使用文字反馈。</p>}
    {analysis?.visualReview && <p>{analysis.visualReview.state === 'reviewed' ? '已抽帧审看' : '画面审看不可用'} {analysis.visualReview.findings.map(f =>
      (f.source.timeMs !== undefined ? f.source.timeMs + 'ms ' : '') + f.observation + (f.certainty === 'uncertain' ? '（待复核）' : '')).join('；')}</p>}
    {analysis?.visualReview?.findings.map((f,i)=>f.source.timeMs !== undefined ?
      <button key={i} onClick={()=>seek(f.source.timeMs!)}>回看证据 {Math.round(f.source.timeMs*30/1000)} 帧</button> :
      f.source.versionId ? <img width="96" key={i} alt={f.source.label || '审看参考图'} src={url.split('/episodes/')[0]+'/media/'+f.source.versionId+'/content'}/> : null)}
    {analysis?.repairTaskId && <RepairCandidate url={url} taskId={analysis.repairTaskId} frame={note.frame} onChange={onChange}/>}
    {error && <p role="alert">{error} {path && <button onClick={() => { setError(''); setRefresh(n => n + 1); }}>刷新分析</button>}</p>}
  </div>;
}

function ReviewedFilm({ url, frames, initialFrame, onChange }: { initialFrame: number | null; onChange: () => void; url: string; frames: number }) {
  const video = useRef<HTMLVideoElement>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [draft, setDraft] = useState<{ frame: number; text: string; requestId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void request<Note[]>(url + '/notes', controller.signal).then(rows => {
      if (!controller.signal.aborted) setNotes(current => [...current, ...rows.filter(row => !current.some(n => n.id === row.id))]);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [url]);
  function mark() {
    const player = video.current;
    if (!player) return;
    player.pause();
    const frame = Math.min(frames - 1, Math.max(0, Math.floor(player.currentTime * 30 + 1e-7)));
    setDraft({ frame, text: '', requestId: crypto.randomUUID() });
  }
  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    try {
      const saved = await request<Note>(url + '/notes', undefined, draft);
      setNotes(rows => [saved, ...rows.filter(row => row.id !== saved.id)]);
      setDraft(null);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section>
    <video ref={video} onLoadedMetadata={() => {if (video.current && initialFrame !== null) video.current.currentTime = (Math.min(initialFrame, frames-1)+0.5)/30;}} src={url + '/play'} controls playsInline aria-label="导出成片" />
    {!draft && <button onClick={mark}>在此帧写反馈</button>}
    {draft && <div><label>第 {draft.frame} 帧的反馈 <textarea maxLength={2000} disabled={busy} value={draft.text}
      onChange={event => setDraft({ ...draft, text: event.target.value, requestId: crypto.randomUUID() })}/></label>
      <button disabled={busy || !draft.text.trim()} onClick={() => void save()}>保存反馈</button>
      <button disabled={busy} onClick={() => setDraft(null)}>取消</button></div>}
    {error && <p role="alert">{error}</p>}
    {notes.map(note => <article key={note.id}><p><button onClick={() => {
      if (video.current) { video.current.pause(); video.current.currentTime = (note.frame + 0.5) / 30; }
    }}>回看第 {note.frame} 帧</button> 片段 {note.clipNumber} · {note.title} · 源片第 {note.sourceFrame} 帧 {note.shotUrl && <a href={note.shotUrl}>打开当前分镜</a>}<br/>{note.text}</p>
      <DirectorReview seek={ms => {if(video.current){video.current.pause();video.current.currentTime=ms/1000;}}} onChange={onChange} url={url} note={note} onLink={director => setNotes(rows => rows.map(row => row.id === note.id ? { ...row, director } : row))}/></article>)}
  </section>;
}

export function ExportPanel({ endpoint, revision, canExport, pause, frame, hasCutTransitions, onVersionChange }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [resolution, setResolution] = useState(1080);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('9:16');
  const landscape = aspectRatio === '16:9';
  const height = landscape ? resolution : resolution * 16 / 9;
  const [burnCaptions, setBurnCaptions] = useState(true);
  const [transitionOverride, setTransition] = useState<Transition | null>(null);
  const transition = transitionOverride ?? (hasCutTransitions ? 'timeline' : 'cut');
  const [plan, setPlan] = useState<Preflight | null>(null);
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [reviewFrame, setReviewFrame] = useState<number | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [listError, setListError] = useState('');
  const [actionError, setActionError] = useState('');
  const [planError, setPlanError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const active = jobs?.some(item => item.state === 'queued' || item.state === 'rendering');

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer = 0;
    async function poll() {
      try {
        const rows = await request<Job[]>(endpoint, controller.signal);
        if (controller.signal.aborted) return;
        setJobs(rows);
        if (reviewFrame !== null) {
          const match = rows.find(job => !job.sourceExportId && job.timelineRevisionId === revision && job.state === 'succeeded' &&
            job.transition === transition);
          if (match) setPreview(match.id);
        }
        setListError('');
        if (rows.some(job => job.state === 'queued' || job.state === 'rendering')) timer = window.setTimeout(poll, 900);
      } catch (error) {
        if (!controller.signal.aborted) setListError((error as Error).message);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, endpoint, refresh, reviewFrame, revision, transition]);

  useEffect(() => {
    if (!open || !canExport) return;
    const controller = new AbortController();
    setPlan(null);
    setPlanError('');
    const parameters = new URLSearchParams({ timelineRevisionId: revision, height: String(height),
      aspectRatio, burnCaptions: String(burnCaptions), transition });
    void request<Preflight>(endpoint + '/preflight?' + parameters, controller.signal)
      .then(data => { if (!controller.signal.aborted) setPlan(data); })
      .catch(error => { if (!controller.signal.aborted) setPlanError(error.message); });
    return () => controller.abort();
  }, [open, canExport, revision, height, aspectRatio, burnCaptions, transition, endpoint]);

  async function submit(path: string, body: object) {
    setBusy(true);
    setActionError('');
    try {
      const job = await request<Job>(endpoint + path, undefined, body);
      setJobs(rows => [job, ...(rows ?? []).filter(row => row.id !== job.id)]);
      setRefresh(value => value + 1);
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function show() {
    pause();
    setPlan(null);
    setActionError('');
    dialog.current?.showModal();
    setOpen(true);
  }
  return <>
    <button onClick={() => {setReviewFrame(frame);show();}} disabled={!canExport}>审看当前帧</button>
    <button className="primary" onClick={() => {setReviewFrame(null);show();}}>导出</button>
    <dialog ref={dialog} className="export-panel" aria-labelledby="export-title"
      onClose={() => { setOpen(false); setPreview(null); onVersionChange(); }}>
      <div className="panel-heading"><h2 id="export-title">导出剪辑</h2>
        <button aria-label="关闭导出" onClick={() => dialog.current?.close()}>关闭</button></div>
      <section className="export-content">
        {reviewFrame !== null && !preview && <p>审看第 {reviewFrame} 帧需要该剪辑版本的成片。合成后自动定位。</p>}
        <div className="row export-options">
          <label>画幅 <select value={aspectRatio} onChange={event => { setPlan(null); setAspectRatio(event.target.value as AspectRatio); }}>
            <option value="9:16">竖屏 9:16</option>
            <option value="16:9">横屏 16:9</option>
          </select></label>
          <label>分辨率 <select value={height} onChange={event => {
            setPlan(null);
            setResolution(Number(event.target.value) * (landscape ? 1 : 9 / 16));
          }}>
            <option value={landscape ? 1080 : 1920}>{landscape ? '1920 × 1080' : '1080 × 1920'}</option>
            <option value={landscape ? 720 : 1280}>{landscape ? '1280 × 720' : '720 × 1280'}</option>
          </select></label>
          <label>镜头转场 <select value={transition} onChange={event => {
            setPlan(null); setTransition(event.target.value as Transition);
          }}>
            <option value="timeline">按时间线切点</option>
            <option value="cut">全部直接切换</option>
            <option value="fade-black">全部切点淡黑</option>
          </select></label>
          <label><input type="checkbox" checked={burnCaptions} onChange={event => {
            setPlan(null); setBurnCaptions(event.target.checked);
          }}/> 烧录字幕</label>
        </div>
        {!canExport && <p>保存当前可播放的剪辑后才能发起导出。已提交的版本可继续查看。</p>}
        {canExport && planError && <p role="alert">{planError}</p>}
        {canExport && !plan && !planError && <p role="status">正在检查选用素材…</p>}
        {canExport && plan && <div className="export-summary">
          <p>版本 {plan.timelineRevisionId.slice(0, 8)} · {(plan.durationFrames / 30).toFixed(2)} 秒 · 30 fps</p>
          {(plan.upscaleCount > 0 || plan.paddedCount > 0) && <p className="export-warning">
            {plan.upscaleCount > 0 && plan.upscaleCount + ' 段低分辨率素材会放大。'}
            {plan.paddedCount > 0 && plan.paddedCount + ' 段素材会补边以适应所选画幅。'}</p>}
        </div>}
        <button className="primary" disabled={!canExport || plan?.timelineRevisionId !== revision || plan?.height !== height ||
          plan.aspectRatio !== aspectRatio || plan.burnCaptions !== burnCaptions || plan.transition !== transition || active || busy}
          onClick={() => { void submit('', { timelineRevisionId: revision, height, aspectRatio, burnCaptions, transition }); }}>合成并导出</button>
        {actionError && <p role="alert">{actionError}</p>}
        <CostLedger project={endpoint.split('/episodes/')[0]}/>
        <div className="export-history">
          <div className="panel-heading"><h3>导出记录</h3>
            <button onClick={() => setRefresh(value => value + 1)}>刷新</button></div>
          {listError && <p role="alert">{listError}</p>}
          {!jobs && !listError && <p role="status">正在读取导出记录…</p>}
          {!jobs?.length && jobs && <p className="muted">暂无导出记录</p>}
          {jobs?.map(job => <article key={job.id} className="export-job">
            <div className="row"><strong>{job.adopted ? "当前采用版" : job.sourceExportId ? "返工版本" : "版本"} {job.timelineRevisionId.slice(0, 8)}</strong>
              <span>{job.width} × {job.height} · {job.aspectRatio} · {job.burnCaptions ? '含烧录字幕' : '无烧录字幕'}{job.transition === 'fade-black' ? ' · 全部淡黑' : job.transition === 'timeline' ? ' · 按时间线切点' : ''}</span>
              <span role="status" data-testid="export-status">{labels[job.state]}</span></div>
            {job.error && <p className="export-warning">{job.error}</p>}
            {job.state === 'failed' && <button disabled={busy || active}
              onClick={() => { void submit('/' + job.id + '/retry', {}); }}>重试合成</button>}
            {job.state === 'succeeded' && <div className="row export-links">
              <button onClick={() => setPreview(preview === job.id ? null : job.id)}>{preview === job.id ? '关闭预览' : '预览成片'}</button>
              {job.artifacts.map(name => <a key={name} href={endpoint + '/' + job.id + '/' + name}>下载 {formats[name]}</a>)}</div>}
            {preview === job.id && <ReviewedFilm initialFrame={reviewFrame} onChange={onVersionChange} url={endpoint + '/' + job.id} frames={job.durationFrames} />}
          </article>)}
        </div>
      </section>
    </dialog>
  </>;
}
