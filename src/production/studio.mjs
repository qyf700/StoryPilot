import {randomUUID,randomBytes,createHash} from "node:crypto";
import {integer,identifier,missing,requireValue,shortText,Problem} from "../validation.mjs";
import {transaction} from "../db.mjs";
import {blocking,stagingPrompt} from "./blocking.mjs";
import {stageSet} from "./virtual-set.mjs";
import {spliceTake,finishTake,renderReference,inspectAV,dialogueEnsemble,performLine, lipCandidate, lipReady, paintFrame, paintReady, activeSpeakerReady, activeSpeakerSuggestions} from "./studio-media.mjs";
import {shotInput,speechInput} from "./store.mjs";
import {planDialogueLipSync, prepareDialogueWindows, prepareDialogueCues} from "./lip-sync-plan.mjs";

const digest=v=>createHash("sha256").update(v).digest("hex");
export function studio({db,store,files,task,renderer,model,shotTimeline,quoteShots}){
  db.exec(`CREATE TABLE IF NOT EXISTS studio_notes(id TEXT PRIMARY KEY,episode TEXT NOT NULL,film TEXT,kind TEXT NOT NULL,doc TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_audit_jobs(film TEXT PRIMARY KEY,episode TEXT NOT NULL,status TEXT NOT NULL,
    next_index INTEGER NOT NULL,total INTEGER NOT NULL,lease TEXT,expires INTEGER,error TEXT);
    CREATE TABLE IF NOT EXISTS studio_series_audits(film TEXT PRIMARY KEY,run TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS studio_series_audits_run ON studio_series_audits(run,film);
    CREATE TABLE IF NOT EXISTS studio_audit_attempts(id INTEGER PRIMARY KEY,film TEXT NOT NULL,clip INTEGER NOT NULL,status TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS studio_audit_attempts_clip ON studio_audit_attempts(film,clip);
    CREATE INDEX IF NOT EXISTS studio_film_notes ON studio_notes(episode,film,kind);
    CREATE TABLE IF NOT EXISTS studio_shares(hash TEXT PRIMARY KEY,episode TEXT NOT NULL,film TEXT NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);`);
  const assignAudit=db.prepare("INSERT OR IGNORE INTO studio_series_audits(film,run) VALUES(?,?)");
  const startAttempt=db.prepare(`INSERT INTO studio_audit_attempts(film,clip,status)
    SELECT film,?,'started' FROM studio_series_audits WHERE film=?`);
  const finishAttempt=db.prepare("UPDATE studio_audit_attempts SET status=? WHERE id=?");
  const auditTotals=db.prepare(`SELECT COALESCE(SUM(calls),0) AS attempts,COALESCE(SUM(failures),0) AS failed,
    COALESCE(SUM(calls-1),0) AS retries FROM (
      SELECT COUNT(*) AS calls,SUM(a.status='failed') AS failures
      FROM studio_series_audits s JOIN studio_audit_attempts a ON a.film=s.film
      WHERE s.run=? GROUP BY a.film,a.clip)`);
  const running=new Set();
  const put=(e,f,kind,data,id=randomUUID())=>{
    db.prepare("INSERT INTO studio_notes VALUES(?,?,?,?,?)").run(id,e,f,kind,JSON.stringify(data));return {...data,id};
  };
  function notes(e){return db.prepare("SELECT id,film,kind,doc FROM studio_notes WHERE episode=? ORDER BY rowid DESC").all(e)
    .map(n=>({...JSON.parse(n.doc),id:n.id,film:n.film,kind:n.kind}));}
  function film(e,id){
    const j=task(identifier(id));
    if(j.episodeId!==e.id || j.state!=="succeeded" || !["timeline-export","render"].includes(j.kind))throw missing("此集成片");
    const m=j.input.manifest;
    const shots=j.kind==="render"?shotTimeline(m):m.clips.map(c=>({...c,startMs:Math.round(c.startFrame*1000/30),endMs:Math.round(c.endFrame*1000/30)}));
    return {job:j,file:j.artifacts?.mp4??j.filename,shots};
  }
  const at=(e,id,ms)=>{const f=film(e,id);integer(ms,0,f.shots.at(-1).endMs-1,"成片时间");return {...f,shot:f.shots.find(c=>ms>=c.startMs&&ms<c.endMs)};};
  const facts=pid=>db.prepare("SELECT n.id,n.doc,e.id episode FROM studio_notes n JOIN production_episodes e ON e.id=n.episode WHERE e.project_id=? AND n.kind='fact' ORDER BY n.rowid DESC").all(pid)
    .map(r=>({...JSON.parse(r.doc),episode:r.episode,id:r.id}));
  async function evidence(file,ms){return renderer.reviewFrame(files.path(file),ms);}
  async function analyze(e,b,reserve,queuedScan=false){
    const compare=b.action==="recheck", f=film(e,b.film), prior=compare && notes(e.id).find(n=>n.id===b.issue && n.kind==="issue");
    if(compare) requireValue(prior && prior.film!==b.film,"请选择来自本集另一版成片的问题");
    const i=integer(b.index,0,f.shots.length-1,"片段号"), c=f.shots[i];
    if(compare)requireValue(c.shotId && prior.shotId===c.shotId,"请选择新版中同一分镜的片段");
    const key=digest(JSON.stringify([e.id,b.film,i,prior?.id??null]));
    const previous=db.prepare("SELECT doc FROM studio_notes WHERE id=?").get(key);
    if(previous)return JSON.parse(previous.doc);
    requireValue(model.info.vision && model.info.ready,"逐镜画面审查需要配置视觉模型");
    if(running.has(key))throw new Problem(409,"busy","此片段正在审查");
    running.add(key);
    let attemptId;
    try{
      const mid=s=>Math.floor((s.startMs+s.endMs)/2),tail=s=>Math.max(s.startMs,s.endMs-100);
      const points=[{film:b.film,ms:c.startMs,role:"本镜开始"},{film:b.film,ms:mid(c),role:"本镜中段"},{film:b.film,ms:tail(c),role:"本镜末尾"}];
      if(i)points.unshift({film:b.film,ms:tail(f.shots[i-1]),role:"上一镜末尾"});
      if(prior)points.unshift(...prior.evidence.slice(0,2).map(x=>({...x,role:"原问题证据"})));
      const pictures=[];
      for(const p of points)pictures.push(await evidence(film(e,p.film).file,p.ms));
      const source=c.videoVersionId && store.media(c.videoVersionId);
      reserve("text",1);
      if(queuedScan){
        const inserted=startAttempt.run(i,b.film);
        if(inserted.changes)attemptId=inserted.lastInsertRowid;
      }
      const result=await model.generate("你是短剧审片员。图片顺序见 points。只报能在两张图中定位的连续性或构图问题，不从静帧推断声音。对照已拍输入、镜头意图和上镜末尾，按编号给出两张证据。返回 JSON {issues:[{description,indices:[a,b]}],verdict:'resolved|persists|uncertain',reason:'证据说明'}。复核时判断原问题是否消除，另返回 comparisonIndices:[原版证据序号,新版本镜证据序号]，并列出新版本中发现的新问题。图片编号从 0 开始。看不清选 uncertain。",
        {type:compare?"studio_recheck":"studio_cut_review",points,intent:source?.input?.image??null,originalIssue:prior?.description??null},900,pictures);
      requireValue(Array.isArray(result?.issues),"视觉模型未返回有效逐镜结果");
      const found=[];
      for(const item of result.issues.slice(0,4)){
        const indices=[...new Set(Array.isArray(item?.indices)?item.indices:[])];
        requireValue(indices.length>=2 && indices.every(n=>Number.isInteger(n)&&points[n]) && typeof item.description==="string" && item.description.trim(),"审查结论缺少有效的两帧证据，请重试");
        const evidence=indices.slice(0,2).map(n=>points[n]);
        const mark=evidence.find(p=>p.film===b.film&&p.ms>=c.startMs&&p.ms<c.endMs);
        found.push({description:item.description.trim().slice(0,600),evidence,shotId:c.shotId,ms:mark?.ms??mid(c),index:i});
      }
      const pair=compare && Array.isArray(result.comparisonIndices)?result.comparisonIndices:[];
      const comparison=pair.length===2 && pair.every(Number.isInteger)?pair.map(index=>points[index]):[];
      const grounded=prior && comparison[0]?.film===prior.film && comparison[1]?.film===b.film && comparison[1].ms>=c.startMs;
      const verdict=grounded && typeof result.reason==="string" && result.reason.trim() && ["resolved","persists"].includes(result.verdict)?result.verdict:"uncertain";
      return transaction(db,()=>{
        const issues=found.map(n=>put(e.id,b.film,"issue",n));
        const row={index:i,ms:mid(c),issueIds:issues.map(n=>n.id),evidence:points,...(prior?{issue:prior.id,verdict,comparison:grounded?comparison:[],reason:String(result.reason??"").slice(0,500)}:{})};
        put(e.id,b.film,compare?"recheck":"scan",row,key);
        if(attemptId!=null)finishAttempt.run("completed",attemptId);
        return row;
      });
    }catch(error){
      if(attemptId!=null)finishAttempt.run("failed",attemptId);
      throw error;
    }finally{running.delete(key);}
  }
  const auditJob=id=>db.prepare("SELECT film,status,next_index AS completed,total,error FROM studio_audit_jobs WHERE film=?").get(id);
  function queueAudit(e,id,reserve,runId){
    const f=film(e,id);requireValue(model.info.vision && model.info.ready,"请配置视觉模型");
    return transaction(db,()=>{
      const prev=auditJob(id);
      if(prev && ["queued","running","done"].includes(prev.status))return prev;
      const completed=new Set(notes(e.id).filter(n=>n.kind==="scan" && n.film===id).map(n=>n.index));
      const total=f.shots.length,count=total-completed.size;
      requireValue(total>0,"没有可审片段");
      if(count>0){
        reserve("text",count);
        if(runId)assignAudit.run(id,runId);
      }
      db.prepare("INSERT OR REPLACE INTO studio_audit_jobs VALUES(?,?,?,?,?,NULL,NULL,NULL)").run(id,e.id,count?"queued":"done",prev?.completed??0,total);
      if(!count)db.prepare("UPDATE studio_audit_jobs SET next_index=total WHERE film=?").run(id);
      return auditJob(id);
    });
  }
  async function runAudit(isActive){
    const claim=transaction(db,()=>{
      db.prepare("UPDATE studio_audit_jobs SET status='paused',lease=NULL,error='审片中断，请确认继续，以核对可能已发生的调用' WHERE status='running' AND expires<?").run(Date.now());
      const j=db.prepare("SELECT * FROM studio_audit_jobs WHERE status='queued' ORDER BY rowid LIMIT 1").get();
      if(!j)return null;
      const lease=randomUUID();
      db.prepare("UPDATE studio_audit_jobs SET status='running',lease=?,expires=? WHERE film=?").run(lease,Date.now()+600000,j.film);
      return {...j,lease};
    });
    if(!claim)return false;
    try{
      const e=store.episode(claim.episode);
      requireValue(isActive(e.projectId),"项目已归档，请恢复后继续");
      await analyze(e,{action:"scan",film:claim.film,index:claim.next_index},()=>{},true);
      const index=claim.next_index+1;
      db.prepare("UPDATE studio_audit_jobs SET next_index=?,status=?,lease=NULL,error=NULL WHERE film=? AND lease=?")
        .run(index,index===claim.total?"done":"queued",claim.film,claim.lease);
    }catch(err){db.prepare("UPDATE studio_audit_jobs SET status='paused',lease=NULL,error=? WHERE film=? AND lease=?")
      .run(String(err.message).slice(0,400),claim.film,claim.lease);}
    return true;
  }
  async function route({e,action,req,res,send,body,reserve}){
    if(action==="state" && req.method==="GET"){
      const films=db.prepare("SELECT id,doc FROM production_tasks WHERE episode_id=? AND state='succeeded' AND kind IN ('render','timeline-export') ORDER BY rowid DESC").all(e.id)
        .map(r=>{const f=film(e,r.id);return {id:r.id,kind:f.job.kind,date:f.job.createdAt,
          candidate:f.job.kind==="render"&&Boolean(f.job.input.candidate),
          trial:f.job.kind==="render"&&Boolean(f.job.input.manifest.trial),
          shots:f.shots.map(c=>({shotId:c.shotId,startMs:c.startMs,endMs:c.endMs,startFrame:c.startFrame,endFrame:c.endFrame,title:c.title}))};});
      const shares=db.prepare("SELECT hash,film,expires FROM studio_shares WHERE episode=? AND revoked=0 AND expires>?").all(e.id,Date.now());
      return send(res,200,{auditJobs:films.map(f=>auditJob(f.id)).filter(Boolean),films,notes:notes(e.id),facts:facts(e.projectId),shares,vision:!!(model.info.vision&&model.info.ready),lip:lipReady(),paint:paintReady()});
    }
    if(action==="frame" && req.method==="GET"){
      const q=new URL(req.url,"http://localhost").searchParams,ms=Number(q.get("ms")),f=at(e,q.get("film"),ms);
      const data=await evidence(f.file,ms);return send(res,200,Buffer.from(data.split(",")[1],"base64"),"image/jpeg",{"Cache-Control":"private, no-store"});
    }
    if(req.method!=="POST")throw missing("导演室操作");
    const b=await body(req);let result;
    if(action==="lip-plan" || action==="lip-speakers"){
      const shot=e.shots[identifier(b.shotId)];
      requireValue(shot && e.episodeRevisionId===b.baseEpisodeRevisionId,"镜头已更新，请刷新");
      const source=shot.selected.video && store.media(shot.selected.video);
      requireValue(source?.slot==="video" && source.id===b.source && source.episodeId===e.id && source.targetId===shot.id,"请选择当前镜头的视频版本");
      if (action === "lip-plan") {
        result = { sourceId: source.id, durationMs: source.durationMs, activeSpeakerReady: activeSpeakerReady(),
          turns: planDialogueLipSync(shot, source, store.media) };
      } else {
        const turns = prepareDialogueWindows(b.cues, shot, source, store.media);
        const key = "active-speaker";
        if (running.has(key)) throw new Problem(409, "busy", "本地识别器正在处理，请稍后重试。");
        running.add(key);
        try {
          const suggestions = await activeSpeakerSuggestions({ turns, source, files });
          if (store.episode(e.id).episodeRevisionId !== e.episodeRevisionId) {
            throw new Problem(409, "stale_source", "识别期间剧集已更新，请重新核对当前版本。");
          }
          result = put(e.id, null, "speaker-review", { shotId: shot.id, sourceId: source.id,
            episodeRevisionId: e.episodeRevisionId, suggestions });
        } finally {
          running.delete(key);
        }
      }
    } else if (action === "adopt-lip") {
      const shotId = identifier(b.shotId);
      const candidate = store.media(identifier(b.candidateId));
      requireValue(candidate?.episodeId === e.id && candidate.targetId === shotId && candidate.slot === "video", "请选择本镜的口型候选");
      const row = db.prepare("SELECT doc FROM studio_notes WHERE episode=? AND kind='candidate' AND json_extract(doc,'$.mediaId')=?")
        .get(e.id, candidate.id);
      const note = row && JSON.parse(row.doc);
      requireValue(note?.action === "ensemble" && note.shotId === shotId, "找不到本镜的口型候选记录");
      const current = store.update(e.id, b.baseEpisodeRevisionId, episode => {
        const shot = episode.shots[shotId];
        if (episode.episodeRevisionId !== note.episodeRevisionId || shot?.selected.video !== note.sourceId) {
          throw new Problem(409, "stale_source", "口型候选来自旧的镜头版本，请确认当前素材后重新生成。");
        }
        for (const range of [shot.trim, shot.roughCloseup]) {
          if (range?.videoVersionId !== note.sourceId) continue;
          requireValue(range.endMs <= candidate.durationMs, "口型候选时长不足以保留当前裁切或局部特写");
          range.videoVersionId = candidate.id;
        }
        const revision = shot.revisions.at(-1);
        const lines = revision.lines ?? [];
        const complete = !revision.subtitles?.length && note.cues.length === lines.length;
        const subtitles = complete ? note.cues.map(cue => ({
          text: lines.find(line => line.id === cue.lineId).text,
          startMs: cue.startMs,
          endMs: Math.min(candidate.durationMs, cue.endMs)
        })).filter(cue => cue.endMs > cue.startMs) : revision.subtitles;
        shot.selected.video = candidate.id;
        shot.revisions.push({ ...revision, id: randomUUID(), audioMode: "original", subtitles });
      });
      result = { videoId: candidate.id, episodeRevisionId: current.episodeRevisionId };
    }else if(action==="queue-audit")result=queueAudit(e,b.film,reserve);
    else if(action==="quote-takes"||action==="quote-retake"){
      requireValue(e.episodeRevisionId===b.baseEpisodeRevisionId,"剧集已更新，请刷新");
      result=quoteShots(e,b,action==="quote-retake");
    }else if(action==="inspect-av"){
      const f=film(e,b.film),prior=notes(e.id).find(n=>n.kind==="av"&&n.film===b.film);
      if(prior)result=prior;else{
        const windows=f.job.kind==="render"?f.shots.flatMap(c=>(c.speechLines??[]).map(l=>({shotId:c.shotId,
          startMs:Math.max(c.startMs,c.startMs+l.startMs-(c.sourceStartMs??0)),endMs:Math.min(c.endMs,c.startMs+l.endMs-(c.sourceStartMs??0))})).filter(w=>w.endMs>w.startMs)):
          (f.job.input.manifest.dialogue??[]).map(l=>({startMs:Math.round((l.startSample??l.startSamples??0)/48),endMs:Math.round(((l.startSample??l.startSamples??0)+(l.durationSamples??l.trimSamples??0))/48)})).filter(w=>w.endMs>w.startMs);
        result=put(e.id,b.film,"av",await inspectAV(files.path(f.file),windows));
      }
    }else if(action==="bind-guide"){
      requireValue(e.shots[identifier(b.shotId)],"请选择镜头");
      const m=b.mediaId&&store.media(identifier(b.mediaId));requireValue(!b.mediaId||m?.episodeId===e.id&&m.targetId===b.shotId&&m.slot==="motionGuide","预演不属于此分镜");
      result=store.update(e.id,b.baseEpisodeRevisionId,r=>{r.motionGuides??={};if(m)r.motionGuides[b.shotId]=m.id;else delete r.motionGuides[b.shotId];}).episodeRevisionId;
    }else if(["splice","master","render-guide","ensemble"].includes(action)){
      const shot=e.shots[identifier(b.shotId)];requireValue(shot&&e.episodeRevisionId===b.baseEpisodeRevisionId,"镜头已更新");
      const guide=action==="render-guide",source=store.media(b.source);
      if(!guide)requireValue(source?.slot==="video"&&source.targetId===shot.id&&source.episodeId===e.id,"请选择本镜的视频版本");
      const slot=guide?"motionGuide":"video",key=e.id+":"+shot.id+":"+slot;
      if(running.has(key))throw new Problem(409,"busy","正在处理本镜");
      running.add(key);try{
        let bytes,detail={};
        if(guide){detail.scene=stageSet(b.scene);bytes=await renderReference(detail.scene,shot.revisions.at(-1).durationMs);}
        else if(action==="master")bytes=await finishTake(files.path(source.filename));
        else if(action==="ensemble"){
          const turns = prepareDialogueCues(b.cues, shot, source, store.media);
          const findReview = db.prepare("SELECT doc FROM studio_notes WHERE id=? AND episode=? AND kind='speaker-review'");
          detail.episodeRevisionId = e.episodeRevisionId;
          detail.cues = turns.map(({ line, voice, startMs, endMs, faceBox }) => {
            const lineId = line.id, voiceId = voice.id;
            const { speakerReviewId } = b.cues.find(cue => cue.lineId === lineId);
            if (speakerReviewId !== undefined) {
              const stored = findReview.get(identifier(speakerReviewId), e.id);
              const review = stored && JSON.parse(stored.doc);
              const suggestion = review?.suggestions.find(item => item.lineId === lineId && item.status === "suggested");
              requireValue(review?.shotId === shot.id && review.sourceId === source.id && review.episodeRevisionId === e.episodeRevisionId &&
                suggestion && suggestion.voiceId === voiceId && suggestion.startMs === startMs &&
                ["left", "top", "right", "bottom"].every(key => suggestion.faceBox[key] === faceBox?.[key]),
              "说话人确认与当前时段不一致，请重新核对");
              return { lineId, voiceId, startMs, endMs, faceBox, speakerReviewId, evidenceMs: suggestion.evidenceMs };
            }
            return { lineId, voiceId, startMs, endMs, faceBox };
          });
          bytes = await dialogueEnsemble({ turns, source, files });
        }
        else{
          const patch=store.media(identifier(b.patch));requireValue(patch?.episodeId===e.id&&patch.targetId===shot.id&&["audio","video"].includes(patch.slot),"请选择本镜的替代素材");
          detail={patch:patch.id,startMs:b.startMs,endMs:b.endMs,mode:b.mode};
          bytes=await spliceTake({...detail,source:files.path(source.filename),patch:files.path(patch.filename)});
        }
        const file=await files.save(bytes,"video");
        try{result=transaction(db,()=>{
          requireValue(store.episode(e.id).episodeRevisionId===e.episodeRevisionId,"制作期间剧集已变更");
          const id=randomUUID();store.addMedia({...file,id,episodeId:e.id,targetId:shot.id,slot,origin:"generated",input:guide?detail.scene:source.input,shotRevisionId:shot.revisions.at(-1).id});
          put(e.id,null,"candidate",{mediaId:id,sourceId:source?.id,shotId:shot.id,action,...detail});
          return { id, slot, ...(detail.cues && { cues: detail.cues }) };
        });}catch(err){await files.remove(file.filename);throw err;}
      }finally{running.delete(key);}
    }
    else if(action==="scene-proposal"){
      requireValue(model.info.ready,"请先配置文本导演模型");
      const start=e.order.indexOf(identifier(b.shotId)),count=integer(b.count,1,8,"场次镜头数");
      requireValue(start>=0 && start+count<=e.order.length,"所选场次超过剧集范围");
      const ids=e.order.slice(start,start+count), scene=shortText(b.scene,"场次",80,true);
      const inputs=ids.map(id=>({shotId:id,shot:e.shots[id].revisions.at(-1),previousPlan:e.staging?.[id]}));
      const context=facts(e.projectId).slice(0,40);
      reserve("text",1);
      const draft=await model.generate("你是短剧场次导演。统一设计所选镜头的起止站位、视线、动作、道具去向和机位。遵守剧本与已绑定的参考资产，避免正反打越轴。只引用相关场记，闪回请注明依据。返回 JSON {shots:[{shotId,camera,movement,action,facts,factId,actors:[{name,x,y,endX,endY}]}]}。movement 选固定、推近、拉远、左移或右移。每个位置是0至100的整数，保持给定镜头顺序。无适用场记时 factId 为空。",
        {type:"scene_proposal",scene,shots:inputs,script:e.scripts.at(-1).text.slice(0,16000),continuity:context},3600);
      requireValue(Array.isArray(draft?.shots)&&draft.shots.length===ids.length,"导演场次草案镜头数有误");
      const plans=draft.shots.map((row,i)=>{
        requireValue(row.shotId===ids[i],"导演场次草案镜头顺序有误");
        const fact=context.find(f=>f.id===row.factId);
        requireValue(!row.factId || fact,"草案引用了未知场记");
        return {shotId:ids[i],plan:blocking({...row,scene,inherited:fact?{id:fact.id,text:fact.text,episode:fact.episode}:null})};
      });
      result=put(e.id,null,"proposal",{revision:e.episodeRevisionId,plans,scene});
    }else if(action==="apply-proposal"){
      const proposal=notes(e.id).find(n=>n.id===b.id&&n.kind==="proposal");requireValue(proposal,"找不到场次草案");
      const next=store.update(e.id,proposal.revision,record=>{
        record.staging??={};for(const {shotId,plan} of proposal.plans)record.staging[shotId]=plan;
      });result={revision:next.episodeRevisionId};
    }else if(action==="stage"){
      const shotId=identifier(b.shotId);requireValue(Object.hasOwn(e.shots,shotId),"分镜无效");
      const fact=b.factId && facts(e.projectId).find(row=>row.id===b.factId);
      requireValue(!b.factId || fact,"找不到场记");
      const plan=blocking({...b,inherited:fact?{id:fact.id,text:fact.text,episode:fact.episode}:null});
      result=store.update(e.id,b.baseEpisodeRevisionId,r=>{(r.staging??={})[shotId]=plan;});
      result={revision:result.episodeRevisionId,prompt:stagingPrompt(result,shotId)};
    }else if(action==="fact"){
      const shotId=identifier(b.shotId);requireValue(Object.hasOwn(e.shots,shotId),"请选择场记镜头");
      result=put(e.id,null,"fact",{text:shortText(b.text,"连续性状态",500,true),episodeTitle:e.title,shotId,revision:e.episodeRevisionId,shotTitle:e.shots[shotId].revisions.at(-1).title});
    }else if(action==="rate" || action==="missed"){
      if(action==="rate"){
        const note=notes(e.id).find(n=>n.id===b.issue&&n.kind==="issue");requireValue(note,"找不到画面问题");
        requireValue(["confirmed","false_positive"].includes(b.rating),"请标记判断");
        const next={...note,rating:b.rating};db.prepare("UPDATE studio_notes SET doc=? WHERE id=? AND episode=?").run(JSON.stringify(next),note.id,e.id);result={ok:true};
      }else{
        const f=at(e,b.film,b.ms);result=put(e.id,b.film,"missed",{ms:b.ms,shotId:f.shot.shotId,description:shortText(b.text,"漏查问题",600,true)});
      }
    }else if(action==="scan"||action==="recheck") result=await analyze(e,{...b,action},reserve);
    else if(action==="share"){
      film(e,b.film);const token=randomBytes(32).toString("hex"),expires=Date.now()+integer(b.days??7,1,30,"有效天数")*86400000;
      db.prepare("INSERT INTO studio_shares VALUES(?,?,?,?,0)").run(digest(token),e.id,b.film,expires);
      result={path:"/watch#"+token,expires};
    }else if(action==="revoke"){
      db.prepare("UPDATE studio_shares SET revoked=1 WHERE episode=? AND hash=?").run(e.id,String(b.hash));result={ok:true};
    }else if(action==="link-director"){
      const n=notes(e.id).find(n=>n.id===b.note && ["issue","comment","missed"].includes(n.kind));requireValue(n,"找不到反馈");
      const d=store.draft(identifier(b.draftId));
      requireValue(d.episodeId===e.id && d.reviewContext?.timelineExportId===n.film && d.reviewContext.noteId===n.id,"草案与反馈不匹配");
      db.prepare("UPDATE studio_notes SET doc=? WHERE id=? AND episode=?").run(JSON.stringify({...n,director:{draftId:d.id,taskId:d.taskId}}),n.id,e.id);result={ok:true};
    }else if(action==="resolve"){
      const n=notes(e.id).find(n=>n.id===b.note && n.kind==="comment");requireValue(n,"找不到反馈");
      requireValue(n.film!==b.film,"请选择处理反馈后的交付版本");film(e,b.film);const data={...n,resolvedFilm:b.film};db.prepare("UPDATE studio_notes SET doc=? WHERE episode=? AND id=?").run(JSON.stringify(data),e.id,n.id);
      result={ok:true};
    }else if(action==="lip" || action==="paint" || action==="performance"){
      const shot=e.shots[identifier(b.shotId)];requireValue(shot && e.episodeRevisionId===b.baseEpisodeRevisionId,"镜头版本已变，请刷新");
      const slot={lip:"video",paint:"frame",performance:"speech"}[action];
      const line=slot==="speech" && shot.revisions.at(-1).lines.find(l=>l.id===b.lineId);
      if(slot==="speech")requireValue(line,"请选择当前镜头的对白");
      const source=store.media(line?shot.selectedSpeech?.[line.id]:shot.selected[slot]);
      requireValue(source && source.id===b.source,"请先选用并核对原素材");
      const key=e.id+":"+shot.id+":"+slot;if(running.has(key))throw new Problem(409,"busy","当前镜头正在处理");
      running.add(key);
      try{
        const generate={lip:lipCandidate,paint:paintFrame,performance:performLine}[action];
        const bytes=await generate({b,shot,source,store,files});
        const saved=await files.save(bytes,slot,line?renderer.probeSpeech:undefined);
        try{
          result=transaction(db,()=>{
            const fresh=store.episode(e.id);requireValue(fresh.episodeRevisionId===e.episodeRevisionId,"生成期间镜头已变更，请重新核对");
            const id=randomUUID();
            store.addMedia({...saved,id,episodeId:e.id,targetId:line?.id??shot.id,slot,origin:"generated",input:line?speechInput(e,line):shotInput(e,shot,slot),shotRevisionId:shot.revisions.at(-1).id});
            put(e.id,null,"candidate",{mediaId:id,sourceId:source.id,shotId:shot.id,slot,action,lineId:b.lineId??null,...(action==="paint"?{prompt:b.prompt,rect:b.rect}:{}),...(action==="lip"?{voiceId:b.voice,startMs:b.startMs,faceBox:b.faceBox??null}:{}),...(line?{speed:b.speed,pitch:b.pitch,gain:b.gain}:{})});
            return {id,slot};
          });
        }catch(err){await files.remove(saved.filename);throw err;}
      }finally{running.delete(key);}
    }else throw missing("导演室操作");
    return send(res,200,result);
  }
  async function guest({token,action,req,res,send,body,active}){
    if(!/^[a-f0-9]{64}$/.test(token??""))throw missing("审片链接");
    const grant=db.prepare("SELECT * FROM studio_shares WHERE hash=? AND revoked=0 AND expires>?").get(digest(token),Date.now());
    if(!grant)throw missing("审片链接已失效");
    const e=store.episode(grant.episode);if(!active(e.projectId))throw missing("此成片已归档");
    const f=film(e,grant.film);
    if(action==="play" && req.method==="GET")return files.deliver(req,res,f.file,"video/mp4");
    if(action==="info" && req.method==="GET")return send(res,200,{title:e.title,version:grant.film,expires:grant.expires});
    if(action==="comment-status" && req.method==="POST"){
      const b=await body(req,8192),row=db.prepare("SELECT doc FROM studio_notes WHERE id=? AND episode=? AND film=? AND kind='comment'").get(identifier(b.id),e.id,grant.film);
      if(!row)throw missing("反馈");
      const n=JSON.parse(row.doc);return send(res,200,{ms:n.ms,text:n.description,resolvedFilm:n.resolvedFilm??null});
    }
    if(action==="comment" && req.method==="POST"){
      const b=await body(req,8192), ms=integer(b.ms,0,f.shots.at(-1).endMs-1,"反馈时间"),id=identifier(b.id);
      requireValue(active(e.projectId) && db.prepare("SELECT 1 FROM studio_shares WHERE hash=? AND revoked=0 AND expires>?").get(digest(token),Date.now()),"审片链接已失效");
      const shot=at(e,grant.film,ms).shot,data={ms,shotId:shot.shotId,description:shortText(b.text,"反馈",1000,true),author:shortText(b.author,"署名",60,true)};
      const exists=db.prepare("SELECT doc,episode,film FROM studio_notes WHERE id=?").get(id);
      if(exists){requireValue(exists.episode===e.id&&exists.film===grant.film&&JSON.parse(exists.doc).description===data.description,"反馈编号冲突");}
      else {requireValue(db.prepare("SELECT count(*) AS n FROM studio_notes WHERE film=? AND kind='comment'").get(grant.film).n<1000,"此成片反馈已满");put(e.id,grant.film,"comment",data,id);}
      return send(res,201,{ok:true});
    }
    throw missing("审片操作");
  }
  return {route,guest,runAudit,queueAudit,
    auditCalls(run){
      return {coverage:run.visualAuditUsageVersion===1?"complete":"since-upgrade",...auditTotals.get(run.id)};
    },
    resumeAudit(e,filmId,reserve,runId){
      if(auditJob(filmId)?.status!=="paused")return false;
      queueAudit(e,filmId,reserve,runId);
      return true;
    },
    compare(e,issue,filmId,shotId,reserve){
      const target=film(e,filmId),index=target.shots.findIndex(c=>c.shotId===shotId);
      requireValue(index>=0,"新版缺少待复核镜头");return analyze(e,{action:"recheck",issue,film:filmId,index},reserve);
    },auditStatus:(e,id)=>({job:auditJob(id),issues:notes(e.id).filter(n=>n.film===id&&n.kind==="issue"&&n.rating!=="false_positive")})};
}
