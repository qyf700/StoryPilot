import { useEffect, useRef, useState } from 'react';
import { request } from './save-queue.ts';

type Task = { state: string; error?: string; repair: {canRetryRender:boolean; steps:{taskId?:string;kind:string;allowedActions?:string[]}[]; budgetMinor?:number; currency?:string;renderId?: string; adopted: boolean; undone: boolean; canUndo: boolean; stale: boolean; timelineVerification?: { kind: string; protectedTracks: boolean } } };

export function RepairCandidate({ url, taskId, frame, onChange }: { url: string; taskId: string; frame: number; onChange: () => void }) {
  const [job, setJob] = useState<Task | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [limit,setLimit] = useState('');
  const [side, setSide] = useState<'A'|'B'>('B');
  const [refresh, setRefresh] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const retryKey = useRef<{action:string;key:string} | null>(null);
  const position = useRef((frame + 0.5) / 30);
  const episode = url.split('/timeline/')[0];
  const path = episode.split('/episodes/')[0] + '/tasks/' + taskId;
  useEffect(() => {
    const abort = new AbortController();
    let timer = 0;
    async function poll() {
      try {
        const response = await fetch(path, {signal: abort.signal});
        if (!response.ok) throw new Error('读取候选失败');
        const value = await response.json() as Task;
        if (abort.signal.aborted) return;
        setJob(value);
        if (!['succeeded','discarded','failed'].includes(value.state)) timer = window.setTimeout(poll, 800);
      } catch (e) { if (!abort.signal.aborted) setError((e as Error).message); }
    }
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [path, refresh]);
  async function action(name: string, prompt: string) {
    if (!window.confirm(prompt)) return;
    setBusy(true); setError('');
    try {
      const current = await request<{episodeRevisionId: string}>(episode);
      await request(path + '/' + name, {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({baseEpisodeRevisionId:current.episodeRevisionId})});
      setRefresh(n => n + 1); onChange();
    } catch (e) {setError((e as Error).message);}
    finally {setBusy(false);}
  }
  const repair = job?.repair;
  async function resume(stepId: string, mode: string) {
    if (mode === 'resubmit' && !window.confirm('重新向供应商提交此步，可能再次收费。确认继续？')) return;
    setError(''); setBusy(true);
    try {
      const current = await request<{episodeRevisionId:string}>(episode);
      const action = stepId + mode;
      if (retryKey.current?.action !== action) retryKey.current = {action,key:crypto.randomUUID()};
      const key = retryKey.current.key;
      await request(path+'/resume',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({
        baseEpisodeRevisionId:current.episodeRevisionId,stepId,mode,acknowledgeCost:mode==='resubmit'
      })});retryKey.current=null;setRefresh(n=>n+1);
    } catch(e){setError((e as Error).message);} finally{setBusy(false);}
  }
  const finished = job?.state === 'succeeded';
  return <section><p role="status">{job?.state === 'discarded' ? '候选已放弃' : repair?.undone ? '已恢复首版' :
    repair?.adopted ? '已采用候选' : finished ? '候选可对比' : job?.state === 'failed' ? job.error : '正在制作候选…'}</p>
    {finished && repair?.renderId && <>
      <div>{(['A','B'] as const).map(key => <button key={key} aria-pressed={key === side} onClick={() => {
        position.current = video.current?.currentTime ?? position.current; setSide(key);
      }}>{key === 'A' ? 'A 原成片' : 'B 返工候选'}</button>)}</div>
      <video key={side} ref={video} aria-label="返工对比" controls playsInline onLoadedMetadata={() => {
        const player = video.current; if (player) player.currentTime = Math.min(position.current, player.duration);
      }} src={(side === 'A' ? url : episode + '/timeline/exports/' + repair.renderId) + '/play'}/>
      {repair.timelineVerification?.protectedTracks && <p>候选已通过局部改动和受保护轨道检查。</p>}
      {repair.timelineVerification?.kind === 'subtitle' &&
        <a href={episode + '/timeline/exports/' + repair.renderId + '/srt'}>下载候选字幕</a>}
      {!repair.adopted && <button disabled={busy || repair.stale} onClick={() => void action('adopt-repair','采用候选成片与本次返工素材？')}>采用候选</button>}
      {repair.canUndo && <button disabled={busy} onClick={() => void action('undo-repair','恢复采用前的成片和素材选择？')}>撤回采用</button>}
    </>}
    {job && !repair?.adopted && ['succeeded','failed','queued'].includes(job.state) && <button disabled={busy}
      onClick={() => void action('discard-repair','放弃该候选并保留原版？')}>放弃候选</button>}
    {job?.state === 'failed' && repair && <div>{repair.canRetryRender && repair.renderId &&
      <button disabled={busy} onClick={()=>void resume(repair.renderId!, 'render')}>仅重试合成</button>}
      {repair.steps.flatMap(step=>(step.allowedActions ?? []).map(mode=><button disabled={busy} key={step.taskId+mode}
        onClick={()=>step.taskId && void resume(step.taskId, mode)}>{({'query':'核对远端任务','resubmit':'重新提交失败步骤','download':'重试下载'} as Record<string,string>)[mode]}</button>))}</div>}
    {job?.state === 'failed' && repair?.budgetMinor !== undefined && <form onSubmit={async e => {
      e.preventDefault();
      if (!window.confirm('确认提高该任务的返工预算？')) return;
      try { await request(path+'/budget',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        confirm:true,previousMinor:repair.budgetMinor,budgetMinor:Math.round(Number(limit)*100)})});setRefresh(n=>n+1);setError(''); }
      catch(e){setError((e as Error).message);}
    }}><label>调整预算（{repair.currency}，当前 {repair.budgetMinor/100}）<input type="number" min={(repair.budgetMinor+1)/100} step="0.01"
      value={limit} onChange={e=>setLimit(e.target.value)} required/></label><button>确认新上限</button></form>}
    {error && <p role="alert">{error} <button onClick={() => setRefresh(n => n + 1)}>刷新任务</button></p>}</section>;
}
