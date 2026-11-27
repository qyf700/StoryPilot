import {createHash,randomUUID} from "node:crypto";
import {transaction} from "../db.mjs";
import {identifier,integer,items,requireValue,shortText,missing,Problem} from "../validation.mjs";
import {selectPilot,quoteMinor} from "./pilot-selection.mjs";
import {playbackMilestonesSince} from "./metrics.mjs";
import {applyOperations} from "./store.mjs";

const txt=(v,name,max)=>shortText(v,name,max,true);
export const recipes=[
  {id:"mystery",name:"悬疑短剧",rules:"列出线索首次出现、谁能知道和揭晓集数。每集兑现上一集的问题并留下可追踪的新问题。"},
  {id:"dialogue",name:"双人对手戏",rules:"明确每句对白的说话人、另一人的反应以及二人站位。标出最容易串嘴或越轴的镜头。"},
  {id:"localize",name:"出海改编",rules:"统一地名、关系称谓、文化背景和配音语言。在不改变角色动机的前提下调整文化细节。"}
];
function outline(value,count) {
  requireValue(Array.isArray(value)&&value.length===count,"分集数与目标不符");
  return value.map((r,i)=>({number:i+1,title:txt(r.title,"集名",120),summary:txt(r.summary,"剧情",1200),
    hook:txt(r.hook,"集尾钩子",500),continuity:shortText(r.continuity??"","承接状态",700),
    dependsOn:[...new Set(items(r.dependsOn??[],24,"依赖集数").map(n=>integer(n,1,i,"所依赖的前集")))]}));
}

function pilotCoverageIssues(manifest) {
  return manifest.shots.flatMap(shot => {
    const evidence = manifest.trialVideoEvidence?.find(row =>
      row.shotId === shot.shotId && row.videoVersionId === shot.videoVersionId);
    if (evidence?.status === "covered") return [];
    const label = "第 " + (shot.episodeShotNumber ?? shot.number) + " 镜";
    return [evidence?.status === "short" ?
      label + "可用 " + evidence.decodedFrames + " 帧，需 " + evidence.requiredFrames + " 帧" :
      label + "缺少可用帧核验结果"];
  });
}

function trackWritingCalls(db, model) {
  // Outline attempts can precede the saved plan, including failures the user retries.
  db.exec(`CREATE TABLE IF NOT EXISTS series_writing_calls (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, run TEXT NOT NULL, stage TEXT NOT NULL,
    intent TEXT NOT NULL, status TEXT NOT NULL, retry INTEGER NOT NULL, joined INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS series_writing_intent ON series_writing_calls(project,run,stage,intent,id);`);
  const start = db.prepare(`INSERT INTO series_writing_calls(project,run,stage,intent,status,retry)
    SELECT ?,?,?,?,'started',COALESCE((SELECT status='failed' FROM series_writing_calls
      WHERE project=? AND run=? AND stage=? AND intent=? ORDER BY id DESC LIMIT 1),0)`);
  const finish = db.prepare("UPDATE series_writing_calls SET status=? WHERE id=?");
  const join = db.prepare("UPDATE series_writing_calls SET joined=joined+1 WHERE id=?");
  const totals = db.prepare(`SELECT stage,COUNT(*) AS attempts,SUM(status='failed') AS failed,
    SUM(retry) AS retries,SUM(joined) AS joined FROM series_writing_calls
    WHERE project=? AND run=? GROUP BY stage`);
  return {
    async generate(entry, project, run, stage, prompt, input, limit) {
      const intent = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const key = [project, run, stage, intent];
      entry.attemptId = start.run(...key, ...key).lastInsertRowid;
      let output;
      try {
        output = await model.generate(prompt, input, limit);
      } catch (error) {
        finish.run("failed", entry.attemptId);
        throw error;
      }
      finish.run("returned", entry.attemptId);
      return output;
    },
    join(entry) {
      if (entry.attemptId != null) join.run(entry.attemptId);
    },
    report(run) {
      const empty = () => ({attempts:0, failed:0, retries:0, joined:0});
      const result = {coverage:run.writingUsageVersion === 1 ? "complete" : "since-upgrade",
        outline:empty(), screenplay:empty()};
      for (const {stage, ...counts} of totals.all(run.project, run.id)) result[stage] = counts;
      return result;
    }
  };
}

export function seriesDirector({db,store,model,preview,launch,task,currency,ledger,studio,repairCalls,adoptTrial,adoptedRepair,repairPilot,retryStep,needsSubmissionConfirmation,voices,prepareReference,launchReference,retryReferenceRead}){
  db.exec(`CREATE TABLE IF NOT EXISTS series_runs(id TEXT PRIMARY KEY, project TEXT NOT NULL, state TEXT NOT NULL,doc TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS series_pending ON series_runs(state);
    CREATE TABLE IF NOT EXISTS series_recipes(id TEXT PRIMARY KEY,project TEXT NOT NULL,name TEXT NOT NULL,rules TEXT NOT NULL);`);
  const writingCalls=trackWritingCalls(db,model);
  const save=r=>{db.prepare("INSERT INTO series_runs VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,doc=excluded.doc").run(r.id,r.project,r.state,JSON.stringify(r));return r;};
  function storedRun(doc){
    const run=JSON.parse(doc);
    // Older runs link adopted repairs only through the episode's current job.
    const jobs=new Set(run.jobs);
    for(const episode of run.episodes)if(episode.job)jobs.add(episode.job);
    run.jobs=[...jobs];
    return run;
  }
  const read=(p,id)=>{const row=db.prepare("SELECT doc FROM series_runs WHERE id=? AND project=?").get(identifier(id),p);if(!row)throw missing("整剧计划");return storedRun(row.doc);};
  const skills=p=>[...recipes,...db.prepare("SELECT id,name,rules FROM series_recipes WHERE project=? ORDER BY rowid").all(p)];
  function predecessorNumbers(r,item){
    const linked=new Set();
    const collect=x=>{for(const n of x.dependsOn){if(!linked.has(n)){linked.add(n);collect(r.episodes[n-1]);}}};
    collect(item);
    return [...linked].sort((a,b)=>a-b);
  }
  function missingPredecessors(r,item){
    return predecessorNumbers(r,item).filter(n=>!r.episodes[n-1].id);
  }
  function dependencies(r,item){
    return predecessorNumbers(r,item).map(n=>{const ep=r.episodes[n-1];
      const current=ep.id && store.episode(ep.id);
      const latestFact=ep.id && db.prepare("SELECT id FROM studio_notes WHERE episode=? AND kind='fact' ORDER BY rowid DESC LIMIT 1").get(ep.id)?.id;
      return [n,current?.scripts.at(-1).id??null,latestFact??null];
    });
  }
  function drift(r){
    return r.episodes.filter(ep=>ep.baseline && JSON.stringify(ep.baseline)!==JSON.stringify(dependencies(r,ep))).map(ep=>ep.number);
  }
  function continuityReview(r,item){
    if(r.state!=="planned" || !item.id || !item.baseline)return null;
    const current=dependencies(r,item);
    const changed=current.filter((row,i)=>JSON.stringify(row)!==JSON.stringify(item.baseline[i])).map(row=>row[0]);
    if(!changed.length)return null;
    const revision=store.episode(item.id).episodeRevisionId;
    const token=createHash("sha256").update(JSON.stringify([r.id,item.id,revision,item.baseline,current])).digest("hex");
    return {changed,token};
  }
  function verifyReview(r,item,token){
    const review=continuityReview(r,item);
    if(!review || review.token!==token)throw new Problem(409,"review_changed","待复核版本已变化，请刷新整剧进度");
  }
  function acceptContinuity(r,item){
    const current=dependencies(r,item);
    for(const [index,[number,script]] of current.entries()){
      if(script!==item.baseline[index]?.[1])r.episodes[number-1].scriptId=script;
    }
    item.baseline=current;
  }
  function staleCandidate(episode,item,job){
    if(job?.state!=="succeeded" || !job.renderId)return false;
    if(item.phase==="trial")return (!job.adopted || job.undone) && job.input.base!==episode.episodeRevisionId;
    return item.phase==="film" && task(job.renderId).input.manifest.episodeRevisionId!==episode.episodeRevisionId;
  }
  function rememberStaleCandidate(item,job){
    item.staleFilm=job.renderId;
    if(item.trialFilm===job.renderId)delete item.trialFilm;
  }
  function pendingReference(run,episode){
    const bound=new Set(episode.order.flatMap(id=>episode.shots[id].revisions.at(-1).assetIds));
    return (run.cast??[]).find(asset=>bound.has(asset.id)&&!episode.assets[asset.id]?.selected);
  }
  function pilotFor(run,episode){
    const strict=run.targetsOnly===true;
    const quote=shot=>{
      if(strict && pendingReference(run,shot))return {blockers:[{reason:"请先选用全剧参考图"}],review:[],costs:[]};
      return preview(shot);
    };
    return selectPilot(episode,run.goal,run.budget-run.spent,quote,strict);
  }
  const planRenders=db.prepare(`SELECT film.doc FROM json_each(?) member
    JOIN production_tasks parent ON parent.id=member.value
    JOIN production_tasks film ON film.id=json_extract(parent.doc,'$.renderId')
    WHERE json_extract(parent.doc,'$.input.episodeProduction')=1 AND film.state='succeeded' AND film.kind='render'`);
  function report(r){
    // Runs created before the structured start timestamp retain the original start event.
    const startedAt=r.startedAt??r.events.find(e=>e.message==="授权按媒体预算顺序制作")?.time;
    const firstFullPlayback=startedAt ? playbackMilestonesSince(startedAt,
      planRenders.all(JSON.stringify(r.jobs)).map(row=>JSON.parse(row.doc))).firstFull : null;
    const pendingEpisode=r.state==="paused" ? r.episodes[r.index] : null;
    const pendingJob=pendingEpisode?.job ? task(pendingEpisode.job) : null;
    const pendingSubmissionTaskId=needsSubmissionConfirmation(pendingJob) ? pendingJob.id : undefined;
    let pendingAudit;
    if(pendingEpisode?.auditPending && pendingJob?.renderId){
      const episode=store.episode(pendingEpisode.id);
      pendingAudit={episodeId:episode.id,filmId:pendingJob.renderId};
      if(!pendingJob.adopted && !staleCandidate(episode,pendingEpisode,pendingJob)){
        pendingAudit.baselineTaskId=pendingJob.id;
      }
    }
    const calls=ledger.report(r.project).calls.filter(c=>r.jobs.includes(c.parentId)||r.jobs.includes(c.taskId));
    const actual=calls.filter(c=>c.bill?.currency===r.currency);
    const seconds=r.episodes.reduce((sum,item)=>sum+(item.film?task(item.film).input.manifest.shots.reduce((s,x)=>s+x.durationMs,0)/1000:0),0);
    const firstShots=new Map(),repairs=new Map();
    for(const row of db.prepare("SELECT doc FROM acceptance_records WHERE project_id=? ORDER BY rowid").all(r.project)){
      const rec=JSON.parse(row.doc);
      if(rec.type!=="quality"||!r.episodes.some(ep=>ep.film===rec.filmId||ep.trialFilm===rec.filmId))continue;
      const k=rec.filmId+"/"+rec.shotId;
      if(rec.round==="first"){const byReviewer=firstShots.get(k)??new Map();byReviewer.set(rec.person,Object.values(rec.checks).every(Boolean));firstShots.set(k,byReviewer);}
    }
    for(const ep of r.episodes){
      if(!ep.id)continue;
      for(const row of db.prepare("SELECT film,doc FROM studio_notes WHERE episode=? AND kind='recheck' ORDER BY rowid").all(ep.id)){
        const check=JSON.parse(row.doc);
        const original=db.prepare("SELECT film FROM studio_notes WHERE id=? AND episode=?").get(check.issue,ep.id);
        if(original && [ep.film,ep.trialFilm,ep.repair?.original].includes(original.film))repairs.set(check.issue,check.verdict);
      }
    }
    const rated=[...firstShots.values()].filter(m=>m.size>=2);
    const deliveries=r.episodes.filter(item=>item.film && item.acceptedFilm);
    const acceptedSeconds=deliveries.reduce((sum,item)=>{
      const m=task(item.acceptedFilm).input.manifest;
      return sum+(m.shots?m.shots.reduce((a,s)=>a+s.durationMs/1000,0):m.durationFrames/m.fps);
    },0);
    const allDelivered=deliveries.length===r.episodes.length;
    const known=calls.length>0 && actual.length===calls.length;
    return {...r,episodes:r.episodes.map(item=>item.id?{...item,continuityReview:continuityReview(r,item)}:{...item,missingPredecessors:missingPredecessors(r,item)}),pendingSubmissionTaskId,pendingAudit,affected:drift(r),metrics:{agentCalls:writingCalls.report(r),visualAuditCalls:studio.auditCalls(r),repairAgentCalls:repairCalls.report(r),firstFullPlayback,seconds,acceptedSeconds,allDelivered,acceptedPerMinuteMinor:known&&acceptedSeconds&&allDelivered?Math.round(actual.reduce((sum,c)=>sum+c.bill.actualMinor,0)*60/acceptedSeconds):null,submissions:calls.length,settled:actual.length,firstReviewed:rated.length,firstUsable:rated.filter(m=>[...m.values()].every(Boolean)).length,rechecked:repairs.size,resolved:[...repairs.values()].filter(v=>v==="resolved").length,
      actualPerMinuteMinor:known&&seconds?Math.round(actual.reduce((s,c)=>s+c.bill.actualMinor,0)*60/seconds):null,
      humanDecisions:r.events.filter(v=>v.human).length}};
  }
  function event(r,message,human=false){r.events.push({time:new Date().toISOString(),message,human});}
  const getState=p=>({currency,skills:skills(p),episodes:store.list(p).map(e=>({id:e.id,title:e.title,shots:e.order.length})),
    runs:db.prepare("SELECT doc FROM series_runs WHERE project=? ORDER BY rowid DESC").all(p).map(row=>report(storedRun(row.doc)))});
  const pendingPlans=new Map();
  const pendingScreenplays=new Map();
  async function generateScreenplay(run,item,input,reserve){
    const key=run.id+"/"+item.number;
    const lease=run.state==="writing_busy"?run.lease:null;
    const context=JSON.stringify(input);
    const pending=pendingScreenplays.get(key);
    if(pending && pending.context===context && (!pending.lease || pending.lease===lease)){
      // A worker may reuse a manual generation. A replacement lease starts its own attempt.
      if(lease)pending.lease=lease;
      writingCalls.join(pending);
      return pending.result;
    }
    requireValue(model.info.ready,"请配置文本导演");reserve("text",1);
    const entry={lease,context};
    entry.result=writingCalls.generate(entry,run.project,run.id,"screenplay","依照整剧大纲、前集状态和创作规则写一集。返回 JSON {script,shots:[{title,action,durationMs,assetIds,framePrompt,videoPrompt}]}。每镜4至12秒，最多12镜。给出本镜实际可见的 assetIds。对白逐句输出 lines:[{speakerAssetId,text,gapMs}]，叙述也需有说话人。闪回时标出承接造型和道具。",input,4500);
    pendingScreenplays.set(key,entry);
    try{return await entry.result;}
    finally{if(pendingScreenplays.get(key)===entry)pendingScreenplays.delete(key);}
  }
  async function createPlan(p,key,b,reserve,owner,entry){
    requireValue(!b.repairOnce || (b.trial===true && b.audit===true),"自动返工需要同时启用试拍和视觉审片");
    requireValue(b.targetsOnly===undefined || typeof b.targetsOnly==="boolean","试拍模式无效");
    requireValue(!b.targetsOnly || b.trial===true,"只试拍目标镜头需要启用试拍");
    const goal=txt(b.goal,"整剧目标",3000),skill=skills(p).find(s=>s.id===b.skill);requireValue(skill,"请选择创作流程");
    const budget=integer(b.budgetMinor,0,100000000,"媒体预算"),count=integer(b.count,1,24,"集数");
    let episodes,cast=[];
    if(b.episodeIds){
      requireValue(b.episodeIds.length===count && new Set(b.episodeIds).size===count,"剧集选择重复或数量有误");
      episodes=b.episodeIds.map((id,i)=>{const e=store.episode(identifier(id));requireValue(e.projectId===p,"剧集不属于此项目");
        return {number:i+1,id,title:e.title,summary:e.scripts.at(-1).text.slice(0,1200),scriptId:e.scripts.at(-1).id,dependsOn:i?[i]:[],continuity:"",hook:""};});
      for(const item of episodes)item.baseline=dependencies({episodes},item);
    }else{
      requireValue(model.info.ready,"请配置文本导演或选用已有剧集");reserve("text",1);
      const v=await writingCalls.generate(entry,p,key,"outline","规划指定集数的整部短剧，遵循所选流程。返回 JSON {cast:[{name,description,category,voice}],episodes:[{title,summary,hook,continuity,dependsOn}]}，角色、场景、道具写明固定外观。category 选 character/scene/prop，角色可从 voices 选音色。dependsOn 是引用的前集序号数组，闪回标明时间。",{type:"series_outline",goal,count,skill,voices},Math.min(13000,500+count*550));
      episodes=outline(v.episodes,count);
      cast=items(v.cast??[],24,"全剧资产").map(a=>{
        requireValue(["character","scene","prop"].includes(a.category),"未知资产类型");
        const voice=voices.find(x=>x.id===a.voice);
        return {id:randomUUID(),name:txt(a.name,"资产名",120),description:txt(a.description,"外观",1200),category:a.category,selected:null,
          ...(voice&&a.category==="character"?{voiceBinding:{presetId:voice.id,revisionId:randomUUID()}}:{})};
      });
      requireValue(new Set(cast.map(a=>a.name)).size===cast.length,"角色或素材名称重复");
    }
    return transaction(db,()=>db.prepare("SELECT 1 FROM series_runs WHERE id=?").get(key)?read(p,key):save({id:key,project:p,writingUsageVersion:1,visualAuditUsageVersion:1,repairUsageVersion:1,owner,goal,skill,budget,currency,episodes,cast,
      state:"planned",index:0,spent:0,jobs:[],events:[],...(b.trial===true?{pilotStrategy:"risk-budget-v1",...(b.targetsOnly&&{targetsOnly:true})}:{}),audit:b.audit===true,trial:b.trial===true,repairOnce:b.repairOnce===true}));
  }
  async function command(p,action,b,reserve,owner){
    if(action==="skill"){
      const name=txt(b.name,"流程名称",80),rules=txt(b.rules,"创作规则",1600);
      db.prepare("INSERT INTO series_recipes VALUES(?,?,?,?)").run(randomUUID(),p,name,rules);return getState(p);
    }
    if(action==="plan"){
      const key=identifier(b.requestId);
      if(db.prepare("SELECT 1 FROM series_runs WHERE id=?").get(key))return read(p,key);
      const pending=pendingPlans.get(key);
      if(pending){
        if(pending.project!==p)throw missing("整剧计划");
        writingCalls.join(pending);
        return pending.result;
      }
      const entry={project:p};
      entry.result=createPlan(p,key,b,reserve,owner,entry);
      pendingPlans.set(key,entry);
      try{return await entry.result;}
      finally{pendingPlans.delete(key);}
    }
    const r=read(p,b.run);
    if(action==="preview-pilot"){
      requireValue(r.state==="planned" && r.pilotStrategy==="risk-budget-v1","请在新试拍计划启动前预览");
      const item=r.episodes[integer(b.number,1,r.episodes.length,"集数")-1];
      requireValue(item.id,"请先写本集剧本和分镜");
      return pilotFor(r,store.episode(item.id));
    }
    const rewriting=action==="rewrite-script";
    if(action==="write" || rewriting){
      requireValue((r.state==="planned"||r.state==="writing_busy"&&b.lease===r.lease),"剧本生成状态已变化");
      const item=r.episodes[integer(b.number,1,r.episodes.length,"集数")-1];
      if(rewriting)verifyReview(r,item,b.token);
      else if(item.id)return r;
      const missingNumbers=missingPredecessors(r,item);
      if(missingNumbers.length)throw new Problem(409,"missing_predecessors","请先编写第 "+missingNumbers.join("、")+" 集");
      const before=dependencies(r,item);
      const earlier=r.episodes.slice(0,item.number-1).filter(x=>x.id);
      const source=earlier.length?store.episode(earlier.at(-1).id):store.list(p).find(x=>Object.keys(x.assets).length);
      const inherited=earlier.filter(x=>item.dependsOn.includes(x.number)).map(x=>{
        const prior=store.episode(x.id);
        const facts=db.prepare("SELECT doc FROM studio_notes WHERE episode=? AND kind='fact' ORDER BY rowid DESC LIMIT 12").all(x.id).map(f=>JSON.parse(f.doc).text);
        return {number:x.number,script:prior.scripts.at(-1).text.slice(-1600),facts};
      });
      const assets=[...new Map([...Object.values(source?.assets??{}),...(r.cast??[])].map(a=>[a.id,a])).values()].map(({id,name,category,description})=>({id,name,category,description}));
      const input={type:"series_screenplay",goal:r.goal,skill:r.skill,outline:r.episodes.map(({title,summary,hook,continuity})=>({title,summary,hook,continuity})),target:item,inherited,assets};
      const v=await generateScreenplay(r,item,input,reserve);
      const operations=items(v.shots,12,"镜头").map(s=>({op:"insert",fields:{title:s.title,action:s.action,durationMs:integer(s.durationMs,4000,12000,"镜头时长"),framePrompt:s.framePrompt,videoPrompt:s.videoPrompt,assetIds:s.assetIds??[],lines:s.lines??[]}}));
      requireValue(operations.length,"至少需要一个分镜");
      return transaction(db,()=>{
        const fresh=read(p,r.id),slot=fresh.episodes[item.number-1];
        if(rewriting){verifyReview(fresh,slot,b.token);acceptContinuity(fresh,slot);}
        else if(slot.id)return fresh;
        requireValue(fresh.state==="planned"||fresh.state==="writing_busy"&&fresh.lease===b.lease,"计划状态已变");
        if(JSON.stringify(before)!==JSON.stringify(dependencies(fresh,slot))){
          throw new Problem(409,"predecessor_changed","编写期间前集剧本或连续性事实已更新，请重新编写本集");
        }
        const e=store.createEpisode(p,{title:item.title,scriptText:txt(v.script,"剧本",40000),assetSourceEpisodeId:source?.id,assetSourceRevisionId:source?.episodeRevisionId,reuseAssetIds:Object.keys(source?.assets??{})});
        const next=store.update(e.id,e.episodeRevisionId,x=>{
          for(const asset of fresh.cast??[])if(!x.assets[asset.id])x.assets[asset.id]=structuredClone(asset);
          applyOperations(x,operations);
        });
        Object.assign(slot,{id:e.id,scriptId:next.scripts.at(-1).id,baseline:before});
        event(fresh,(rewriting?"按最新前集重写第 ":"已写入第 ")+item.number+" 集和 "+operations.length+" 个分镜",rewriting);
        return save(fresh);
      });
    }
    return transaction(db,()=>{
      const r=read(p,b.run);
      if(action==="keep-script"){
        const item=r.episodes[integer(b.number,1,r.episodes.length,"集数")-1];
        verifyReview(r,item,b.token);
        acceptContinuity(r,item);
        event(r,"复核前集变更，保留第 "+item.number+" 集稿件",true);
      }else if(action==="delivery"){
        const item=r.episodes[integer(b.number,1,r.episodes.length,"集数")-1];
        requireValue(item.film,"本集尚未完成整剧制作与审看，暂不能登记交付版");
        const f=task(identifier(b.film));requireValue(f.episodeId===item.id && f.state==="succeeded" && ["render","timeline-export"].includes(f.kind)&&!f.input.candidate&&!f.input.manifest.trial,"请选择本集已经采用的正式成片");
        if(item.acceptedFilm===f.id)return r;
        item.acceptedFilm=f.id;event(r,"登记第 "+item.number+" 集采用版",true);
      }else if(action==="start"){if(r.state!=="planned")return r;
        requireValue(!r.audit || (model.info.ready && model.info.vision),"自动审片需要已配置的视觉模型");
        const affected=drift(r);
        if(affected.length)throw new Problem(409,"continuity_review","请先复核第 "+affected.join("、")+" 集的前集改动");
        for(const item of r.episodes)if(item.id)item.baseline??=dependencies(r,item);
        requireValue(r.episodes.every(x=>!x.id||store.episode(x.id).order.length),"请先为已有剧集准备分镜");
        r.state=r.episodes.some(x=>!x.id)?"writing":"queued";event(r,"授权按媒体预算顺序制作",true);r.startedAt=r.events.at(-1).time;
      }else if(action==="budget"){
        requireValue(r.state==="paused" && b.previousMinor===r.budget,"请刷新暂停中的计划");
        r.budget=integer(b.budgetMinor,r.spent,100000000,"新预算");event(r,"调整媒体预算",true);
      }else if(action==="continue"){
        if(r.state!=="paused")return r;
        const item=r.episodes[r.index];
        const episode=item?.id ? store.episode(item.id) : null;
        const j=item?.job ? task(item.job) : null;
        const pendingSubmissionTaskId=needsSubmissionConfirmation(j) ? j.id : undefined;
        requireValue(b.confirmResubmitTaskId===pendingSubmissionTaskId,pendingSubmissionTaskId ?
          "请核对供应商后台后，确认对当前制作任务重新提交" : "待核对任务已变化，请刷新整剧进度");
        let resumedStep=null;
        if(j){requireValue(j.state==="succeeded"||["failed","discarded"].includes(j.state),"任务仍在处理中");
          if(staleCandidate(episode,item,j)){
            rememberStaleCandidate(item,j);
            const replacement=item.phase==="film"&&item.auditPending ? adoptedRepair(episode,j.renderId) : null;
            delete item.job;delete item.reviewed;delete item.auditPending;delete item.requiresPilotDecision;
            if(item.phase==="trial" && item.repair)item.repair.stale=true;
            if(replacement){
              item.job=replacement.id;
              if(!r.jobs.includes(replacement.id))r.jobs.push(replacement.id);
              resumedStep="adopted-repair";
            }
          }else if(item.phase==="trial"&&j.state==="succeeded"){
            if(item.requiresPilotDecision)requireValue(j.adopted && !j.undone,"请先在试拍回执中选用满意的镜头");
            if(j.adopted && !j.undone){item.trialDone=true;delete item.job;delete item.requiresPilotDecision;}
          }
          if(j.state!=="succeeded"){
            resumedStep=retryStep(episode,j);
            if(!resumedStep)delete item.job;
          }
          if(r.audit && item.job===j.id && !item.reviewed && j.state==="succeeded" && j.renderId &&
            studio.resumeAudit(episode,j.renderId,reserve,r.id))resumedStep="audit";
        }
        if(item?.auditPending){
          const unreviewed=studio.auditStatus(episode,j.renderId).issues.filter(issue=>issue.rating!=="confirmed").length;
          requireValue(!unreviewed,"本版还有 "+unreviewed+" 项审片问题待复核，请在导演室确认问题或标为误报");
          item.reviewed=true;delete item.auditPending;
          resumedStep="review";
        }
        if(episode){
          if(!j && !(r.targetsOnly && r.trial && !item.trialDone)){
            const reference=pendingReference(r,episode);
            if(reference?.job){
              const mode=retryReferenceRead(task(reference.job));
              if(mode)resumedStep="reference-"+mode;
            }
          }
          item.baseline=dependencies(r,item);item.scriptId=episode.scripts.at(-1).id;
        }
        r.error=null;r.state=r.episodes.some(x=>!x.id)?"writing":"queued";
        const recoveryMessages={render:"已确认用本集已有素材重新合成",query:"已确认按原供应商任务恢复查询",
          download:"已确认按原供应商任务恢复下载","reference-query":"已按原供应商任务恢复全剧参考图查询",
          "reference-download":"已按原供应商任务恢复全剧参考图下载",audit:"已确认继续审查本版剩余镜头",
          review:"已完成人工复核，继续整剧制作","adopted-repair":"沿用已采用的局部返工样片及其审片记录"};
        event(r,recoveryMessages[resumedStep] ?? (pendingSubmissionTaskId?
          "已核对未回执任务，确认按剩余预算重新提交":"已核对并继续"),true);
      }else if(action==="stop"){if(["done","stopped"].includes(r.state))return r;r.state="stopped";event(r,"停止安排后续任务",true);}
      else throw missing("整剧操作");
      return save(r);
    });
  }
  function tick(active,quota){
    const rows=db.prepare("SELECT doc FROM series_runs WHERE state IN ('queued','waiting') ORDER BY rowid").all();
    for(const row of rows)transaction(db,()=>{
      const old=JSON.parse(row.doc),r=read(old.project,old.id);if(!["queued","waiting"].includes(r.state))return;
      const item=r.episodes[r.index];try{
        requireValue(active(r.project,r.owner),"项目或账号已停用");
        const e=store.episode(item.id);
        const j=item.job && task(item.job);
        if(staleCandidate(e,item,j)){
          rememberStaleCandidate(item,j);
          throw Error("本集分镜或素材版本已变化，可回看旧样片，核对后按当前版本继续制作");
        }
        requireValue(item.scriptId===e.scripts.at(-1).id&&!drift(r).includes(item.number),"前集剧本已有更新，请核对依赖集");
        const reserve=(kind,n)=>quota(r.owner,kind,n);
        if(j){
          if(!["failed","discarded","succeeded"].includes(j.state))return;
          requireValue(!needsSubmissionConfirmation(j),"未收到供应商任务号，提交结果待核对。请查看供应商后台，确认后再提交");
          requireValue(j.state==="succeeded",j.error??"本集任务未完成，请核对后继续");
          if(item.phase==="trial"){
            item.trialFilm=j.renderId;
            if(j.adopted&&!j.undone){item.trialDone=true;delete item.job;r.state="queued";save(r);return;}
            if(!r.audit){item.requiresPilotDecision=true;throw Error("试拍已完成，请审看并采用后继续");}
            const coverageIssues=pilotCoverageIssues(task(j.renderId).input.manifest);
            if(coverageIssues.length){
              item.requiresPilotDecision=true;
              throw Error("请先人工核对试拍画面覆盖并采用合格镜头 · "+coverageIssues.join("；"));
            }
            const audit=studio.auditStatus(e,j.renderId);
            if(!audit.job){studio.queueAudit(e,j.renderId,reserve,r.id);return;}
            if(audit.job.status==="paused")throw Error("试拍审查已中断，确认后继续审查本版剩余镜头");
            if(audit.job.status!=="done")return;
            if(audit.issues.length){
              if(r.repairOnce&&!item.repair){
                const repair=repairPilot(e,j,audit.issues,r.budget-r.spent,reserve);
                item.repair={original:j.renderId,issues:audit.issues.map(x=>({id:x.id,shotId:x.shotId})),shots:repair.shots};
                item.job=repair.job;r.jobs.push(repair.job);r.spent+=repair.cost;
                event(r,"按试拍证据重拍 "+repair.shots.length+" 个问题镜头；再次未通过将转人工");save(r);return;
              }
              item.requiresPilotDecision=true;
              throw Error("试拍有 "+audit.issues.length+" 个疑点，请审看并人工决定是否采用");
            }
            if(item.repair && !item.repair.stale && !item.repair.verified){
              item.repair.candidate=j.renderId;r.state="comparing";save(r);return;
            }
            adoptTrial(e,j);item.trialDone=true;delete item.job;r.state="queued";
            event(r,"试拍各镜已审且无已报问题，采用试拍素材并准备全片");save(r);return;
          }
          if(r.audit && !item.reviewed){
            const a=studio.auditStatus(e,j.renderId);
            if(!a.job){studio.queueAudit(e,j.renderId,reserve,r.id);return;}
            if(a.job.status==="paused")throw Error("视觉审查中断，确认后继续审查本版剩余镜头");
            if(a.job.status!=="done")return;
            if(a.issues.length){item.auditPending=true;throw Error("审片发现 "+a.issues.length+" 项，请在导演室复核");}
          }
          item.film=j.renderId;r.index++;r.state=r.index===r.episodes.length?"done":"queued";
          event(r,"完成第 "+item.number+" 集可审样片");save(r);return;
        }
        const trial=r.trial&&!item.trialDone;
        const asset=trial && r.targetsOnly ? null : pendingReference(r,e);
        if(asset){
          if(asset.job){
            const j=task(asset.job);
            if(j.state==="succeeded")asset.mediaId=j.resultVersionId;
            else if(["failed","submissionUnknown","downloadFailed","discarded"].includes(j.state))throw Error("角色参考图需核对或重新选用");
            else return;
          }
          if(asset.mediaId){
            store.update(e.id,e.episodeRevisionId,x=>{x.assets[asset.id].selected=asset.mediaId;});
            event(r,"已引用全剧参考图 · "+asset.name);save(r);return;
          }
          const ref=prepareReference(e,asset.id);
          requireValue(ref.cost.status==="estimated","请配置参考图生成与单价");
          const cost=Math.ceil(ref.cost.amount*100-1e-8);requireValue(r.spent+cost<=r.budget,"全剧参考图超过剩余预算");
          asset.job=launchReference(e,ref,reserve);r.jobs.push(asset.job);r.spent+=cost;event(r,"为全剧生成参考图 · "+asset.name);save(r);return;
        }
        const selection=trial && r.pilotStrategy==="risk-budget-v1" ? pilotFor(r,e) : null;
        if(selection?.reason)throw Error("目标试拍已暂停："+selection.reason);
        const trialIds=trial ? selection?.shots.map(shot=>shot.id)??e.order.slice(0,2) : null;
        const view=trialIds?{...e,order:trialIds}:e;
        const quote=preview(view);
        requireValue(!quote.blockers.length,quote.blockers[0]?.reason??"制作输入未齐");
        requireValue(!quote.review.length,"存在待核对素材，请在剧集确认素材版本");
        requireValue(quote.costs.every(v=>v.quote.status==="estimated"),"存在未配置单价的媒体步骤");
        const minor=quoteMinor(quote.costs);
        requireValue(r.spent+minor<=r.budget,"剩余媒体预算不足");
        const id=launch(e,quote,trialIds,reserve,minor);
        if(selection)item.pilotSelection={...selection,costMinor:minor,revision:e.episodeRevisionId};
        item.job=id;item.phase=trial?"trial":"film";r.jobs.push(id);r.spent+=minor;
        r.state="waiting";event(r,(trial?"试拍":"整集制作")+"已提交 · "+item.title);save(r);
      }catch(err){r.state="paused";r.error=String(err.message).slice(0,500);event(r,r.error);save(r);}
    });
  }
  async function writeNext(active,quota){
    const lease=randomUUID(),claim=transaction(db,()=>{
      for(const row of db.prepare("SELECT doc FROM series_runs WHERE state IN ('writing_busy','comparing_busy')").all()){
        const r=JSON.parse(row.doc);if(r.expires<Date.now()){r.state="paused";r.error="编剧任务中断，请核对后继续";save(r);}
      }
      const row=db.prepare("SELECT doc FROM series_runs WHERE state IN ('writing','comparing') ORDER BY rowid LIMIT 1").get();if(!row)return;
      const r=JSON.parse(row.doc);r.state=r.state==="comparing"?"comparing_busy":"writing_busy";r.lease=lease;r.expires=Date.now()+600000;return save(r);
    });
    if(!claim)return false;
    try{
      requireValue(active(claim.project,claim.owner),"项目或账号已停用");
      if(claim.state==="comparing_busy"){
        const item=claim.episodes[claim.index],e=store.episode(item.id),results=[];
        for(const issue of item.repair.issues){
          const result=await studio.compare(e,issue.id,item.repair.candidate,issue.shotId,(k,n)=>quota(claim.owner,k,n));
          results.push(result.verdict);
          const current=read(claim.project,claim.id);if(current.state!=="comparing_busy"||current.lease!==lease)return true;
        }
        const current=read(claim.project,claim.id),repair=current.episodes[current.index].repair;
        repair.verdicts=results;repair.verified=results.every(v=>v==="resolved");
        if(!repair.verified)current.episodes[current.index].requiresPilotDecision=true;
        current.state=repair.verified?"waiting":"paused";current.error=repair.verified?null:"原问题仍存在或证据不足，请人工审看";
        event(current,repair.verified?"原版和新试拍的证据对照通过":current.error);save(current);return true;
      }
      const number=claim.episodes.find(x=>!x.id)?.number;
      if(number)await command(claim.project,"write",{run:claim.id,number,lease},(k,n)=>quota(claim.owner,k,n),claim.owner);
      const r=read(claim.project,claim.id);
      if(r.state==="writing_busy"&&r.lease===lease){r.state=r.episodes.some(x=>!x.id)?"writing":"queued";if(r.state==="queued"){
          if(drift(r).length){r.state="planned";event(r,"编写期间前集已变化，请复核后重新启动制作");}
          else for(const item of r.episodes)item.baseline??=dependencies(r,item);
        }save(r);}
    }catch(err){const r=read(claim.project,claim.id);if(["writing_busy","comparing_busy"].includes(r.state)&&r.lease===lease){r.state="paused";r.error=String(err.message);save(r);}}
    return true;
  }
  return {getState,command,tick,writeNext};
}
