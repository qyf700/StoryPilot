import { useEffect, useState } from 'react';
import { request } from './save-queue.ts';

type Episode = { episodeRevisionId:string; assets:Record<string,{name:string}>; shots:Record<string,{revision:{title:string;assetIds:string[]}}>;
  order:string[]; tasks:{id:string; repair?:{trialShotIds?:string[]}}[] };
type Version = {id:string;slot:string;origin:string;declaration?:{source:string}|null};
type Plan = {planId:string; estimatedCost:{status:string}; costs:{kind:string;count:number;quote:{amount?:number;currency?:string}}[];
  blockers:{reason:string}[]; review:{id:string;reason:string}[]};
const post = (body:unknown,key?:string):RequestInit => ({method:'POST',headers:{'Content-Type':'application/json',
  ...(key?{'Idempotency-Key':key}:{})},body:JSON.stringify(body)});

export function ShotProduction({base,episodeId,shotId,refresh,pause,trackTrial}:{base:string;episodeId:string;shotId:string;
  refresh:()=>Promise<void>;pause:()=>void;trackTrial:(taskId:string)=>void}) {
  const path = base+'/episodes/'+episodeId;
  const [open,setOpen] = useState(false);
  const [episode,setEpisode] = useState<Episode|null>(null);
  const [target,setTarget] = useState(shotId);
  const [versions,setVersions] = useState<Version[]>([]);
  const [revision,setRevision] = useState(0);
  const [plan,setPlan] = useState<(Plan & {key:string})|null>(null);
  const [submittedTrial,setSubmittedTrial] = useState<string|null>(null);
  const [message,setMessage] = useState('');
  const [busy,setBusy] = useState(false);
  const isVideo = target === shotId;
  const slot = isVideo?'video':'referenceImage';
  const targetPath = base+(isVideo?'/shots/':'/assets/')+target;
  useEffect(()=>{
    if (!open) return;
    let live=true;
    void Promise.all([request<Episode>(path),request<Version[]>(targetPath+'/versions?episodeId='+episodeId)])
      .then(([e,v])=>{if(live){setEpisode(e);setVersions(v.filter(item=>item.slot===slot));}})
      .catch(e=>{if(live)setMessage(e.message);});
    return ()=>{live=false;};
  },[open,path,episodeId,targetPath,slot,revision]);
  async function run(fn:()=>Promise<void>) {
    setBusy(true);setMessage('');
    try {await fn();} catch(e){setMessage((e as Error).message);} finally{setBusy(false);}
  }
  const shot = episode?.shots[shotId];
  const trialId = submittedTrial ?? episode?.tasks.find(row =>
    row.repair?.trialShotIds?.length === 1 && row.repair.trialShotIds[0] === shotId)?.id;
  const affected = episode?.order.filter(id=>episode.shots[id].revision.assetIds.includes(target))
    .map(id=>episode.shots[id].revision.title);
  return <details onToggle={e=>{setOpen(e.currentTarget.open);if(e.currentTarget.open)pause();}}>
    <summary>当前镜头制作</summary>{open && episode && shot && <fieldset disabled={busy}>
      <p>{shot.revision.title}</p>
      {trialId && <button type="button" onClick={()=>trackTrial(trialId)}>查看本镜试拍</button>}
      <label>替换目标<select value={target} onChange={e=>{setVersions([]);setTarget(e.target.value);setPlan(null);}}>
        <option value={shotId}>镜头视频</option>{shot.revision.assetIds.map(id=>
          <option key={id} value={id}>{episode.assets[id]?.name} · 参考图</option>)}</select></label>
      {!isVideo && <p>本集引用此素材的镜头：{affected?.join('、')}</p>}
      <form onSubmit={e=>{
        e.preventDefault();const form=e.currentTarget;const body=new FormData(form);
        body.set('baseEpisodeRevisionId',episode.episodeRevisionId);body.set('targetId',target);body.set('slot',slot);
        void run(async()=>{await request(path+'/uploads',{method:'POST',body});setRevision(n=>n+1);
          form.reset();setMessage('已上传。请预览并选用版本。');});
      }}>
        <label>上传{isVideo?'视频':'参考图'}<input name="file" type="file" accept={isVideo?'video/mp4':'image/png,image/jpeg,image/webp'} required/></label>
        <label>素材来源<input name="source" maxLength={300} required/></label>
        <label>使用授权<select name="rights" required defaultValue=""><option value="">请选择</option>
          <option value="original">本人原创</option><option value="licensed">已获授权</option><option value="public_domain">公有领域</option></select></label>
        <button>上传候选</button>
      </form>
      {versions.map(v=><details key={v.id}><summary>{v.declaration?.source || (v.origin==='uploaded'?'上传素材':'生成素材')} · {v.id.slice(0,8)}</summary>
        {isVideo?<video controls preload="none" width="180" src={base+'/media/'+v.id+'/content'}/>:
          <img width="120" alt="候选参考图" loading="lazy" src={base+'/media/'+v.id+'/content'}/>}
        <button onClick={()=>void run(async()=>{
          await request(targetPath+'/selection',post({baseEpisodeRevisionId:episode.episodeRevisionId,episodeId,
            ...(isVideo?{mediaVersionId:v.id,slot}:{assetVersionId:v.id})}));
          setPlan(null);setRevision(n=>n+1);await refresh();setMessage('制作版本已更新，可在剪辑区核对换版。');
        })}>选用此版本</button></details>)}
      <form onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget);
        void run(async()=>{const p=await request<Plan>(path+'/episode-production',post({baseEpisodeRevisionId:episode.episodeRevisionId,
          trialShotIds:[shotId],freshTrial:true,budgetMinor:Math.round(Number(f.get('budget'))*100),currency:f.get('currency')}));
          setPlan({...p,key:crypto.randomUUID()});});}} onChange={()=>setPlan(null)}>
        <label>试拍预算<input name="budget" type="number" min="0" max="1000000" step="0.01" required/></label>
        <label>币种<select name="currency">{['CNY','USD','SGD','EUR'].map(c=><option key={c}>{c}</option>)}</select></label>
        <button>预检本镜重拍</button></form>
      {plan && <form onSubmit={e=>{e.preventDefault();void run(async()=>{
        const data=await request<{tasks:{id:string}[]}>(base+'/generation-plans/'+plan.planId+'/submit',
          post({acknowledgeEstimate:true,acknowledgedIssueIds:plan.review.map(v=>v.id)},plan.key));
        setSubmittedTrial(data.tasks[0].id);setPlan(null);setMessage('已提交试拍。');});}}>
        {plan.costs.map(c=><p key={c.kind}>{({frame:'首帧',video:'视频',speech:'配音'} as Record<string,string>)[c.kind]} × {c.count} · {c.quote.amount ?? '待计价'} {c.quote.currency}</p>)}
        {plan.blockers.map((b,i)=><p key={i}>{b.reason}</p>)}
        {plan.review.map(v=><label key={v.id}><input type="checkbox" required/>{v.reason}</label>)}
        {!plan.blockers.length && <button>确认费用并试拍</button>}</form>}
    </fieldset>}{message && <p role="status">{message}</p>}</details>;
}
