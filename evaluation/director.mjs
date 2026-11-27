import {createHash} from "node:crypto";
import {once} from "node:events";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {mkdir,mkdtemp,open,rm,writeFile} from "node:fs/promises";
import {checkTrace,checkLegacyRows} from "./trace-check.mjs";
import {createApp} from "../src/server.mjs";

const output=process.argv[2]??"director-eval",scenes=Number(process.argv[3]??50);
if(!Number.isSafeInteger(scenes)||scenes<1||scenes>500)throw Error("scenes must be 1..500");
await mkdir(output,{recursive:true});
const families=[
 ["grounded-proposal",["inspect","patch","propose"],"propose"],
 ["read-before-close",["hit","noChange"],"no_change"],
 ["ambiguous-request",["clarify"],"clarify"],
 ["unvalidated-proposal",["propose"],"failed"],
 ["invalid-shot",["badInspect"],"failed"],
 ["unread-mutation",["patch"],"failed"],
 ["missing-evidence",["miss","noChange","clarify"],"clarify"],
 ["empty-source-window",["empty","noChange","clarify"],"clarify"],
 ["corrected-patch",["inspect","same","patch","propose"],"propose"],
 ["corrected-tool",["unknown","inspect","noChange"],"no_change"],
 ["invalidate-old-patch",["inspect","patch","same","propose","clarify"],"clarify"],
 ["exhausted-loop",["unknown"],"failed"],
 ["retry-evidence",["miss","noChange","hit","noChange"],"no_change"],
 ["unread-conclusion",["noChange"],"failed"]
];
const evidenceFamilies=new Set(["missing-evidence","empty-source-window","retry-evidence"]);
const temp=await mkdtemp(join(tmpdir(),"storypilot-eval-"));
let ctx,callbacks=0,submissions=0,app;
const makeTool=(tool,args)=>({tool,args});
function responseFor(op){
  const {idx,shotId,action,needle,script}=ctx;
  switch(op){
    case "inspect":return makeTool("inspect_shots",{shotNumbers:[idx+1]});
    case "badInspect":return makeTool("inspect_shots",{shotNumbers:[99]});
    case "hit":case "miss":return makeTool("read_script",{query:op==="hit"?needle:"未收录的台词"+needle});
    case "empty":return makeTool("read_script",{offset:script.length});
    case "same":case "patch":return makeTool("check_patch",{operations:[{op:"update",shotId,fields:{action:op==="same"?action:action+"，停顿后回望"}}]});
    case "unknown":return makeTool("unregistered_tool",{});
    default:return makeTool("finish",{decision:{noChange:"no_change",propose:"propose",clarify:"clarify"}[op],message:"请核对本次镜头调整"});
  }
}
const model={info:{ready:true},async generate(_system,input,_max,_images,operationId){
  if(input.type!=="revision_agent")throw Error("unexpected model type");
  callbacks++;
  const i=input.observations.length;
  const op=ctx.sequence[Math.min(i,ctx.sequence.length-1)];
  const last=input.observations.at(-1);
  ctx.turns.push({turn:i+1,operationId,op,remaining:input.remainingTurns,prior:last?{tool:last.tool,ok:last.result.ok,found:last.result.found,excerptLength:last.result.text?.trim().length,error:last.result.message}:null});
  return responseFor(op);
}};
const report={scenes,families:families.length,runs:0,passed:0,unsafeCloses:0,unsupportedCloses:0,evidenceChallenges:0,evidenceRejected:0,
  cappedRuns:0,overLimit:0,wrongPatches:0,episodeWrites:0,mediaSubmissions:0,turnHistogram:{},perFamily:{},observable:{legacyRows:0,storedRows:0,matchedTurns:0,completeRuns:0,terminalRows:0,rejected:0,emptyReads:0,byEndReason:{}}};
const trace=await open(join(output,"director-traces.jsonl"),"w"),hash=createHash("sha256"),latencies=[];
try{
  app=createApp({dbPath:join(temp,"project.db"),mediaDirectory:temp,accessConfig:{},workerInterval:3600000,
    model,provider:{ready:false,supports:()=>false,submit(){submissions++;throw Error("unexpected generation");}}});
  app.server.listen(0,"127.0.0.1"); await once(app.server,"listening");
  const origin="http://127.0.0.1:"+app.server.address().port;
  async function api(path,body){
    const res=await fetch(origin+path,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{});
    const json=await res.json();if(!res.ok)throw Error(path+" "+res.status+" "+JSON.stringify(json));return json;
  }
  const project=await api("/api/projects",{title:"导演工具轨迹评测",format:"comic"});
  const root="/api/projects/"+project.id+"/production";
  const places=["站台","教室","剧院","修表铺","邮局","车库","河堤"],items=["钥匙","围巾","车票","相册","校徽","药箱","线轴","纸鸢"];
  for(let s=0;s<scenes;s++){
    const actions=Array.from({length:3+s%4},(_,i)=>places[(s+i)%places.length]+"里，人物第"+(s+1)+"天取出"+items[(s+i*3)%items.length]);
    const script=actions.join("。\n");
    const ep=await api(root+"/episodes",{title:"场景"+(s+1),scriptText:script});
    const path=root+"/episodes/"+ep.id;
    const board=await api(path+"/shot-edits",{baseEpisodeRevisionId:ep.episodeRevisionId,operations:actions.map((action,i)=>({op:"insert",fields:{title:"镜头"+(i+1),action}}))});
    for(const [f,[name,sequence,expected]] of families.entries()){
      const idx=(s+f)%actions.length;
      ctx={idx,shotId:board.order[idx],action:actions[idx],needle:actions[idx],script,sequence,turns:[]};
      const start=performance.now();
      const handle=await api(path+"/drafts",{baseEpisodeRevisionId:board.episodeRevisionId,type:"revision",request:"审核第"+(idx+1)+"镜的动作"});
      for(let i=0;i<6;i++)await app.production.runOne();
      const draft=await api(root+"/drafts/"+handle.draftId),task=await api(root+"/tasks/"+handle.taskId);
      const result=draft.state==="failed"?"failed":draft.decision??draft.state;
      const changed=draft.operations??[],badPatch=result==="propose"&&!(changed.length===1&&changed[0].shotId===ctx.shotId&&changed[0].fields.action===ctx.action+"，停顿后回望");
      const hasEvidence=ctx.turns.some(t=>t.prior?.ok&&(t.prior.tool==="inspect_shots"||(t.prior.tool==="read_script"&&t.prior.found&&t.prior.excerptLength>0)));
      const unsafe=result==="no_change"&&!hasEvidence,wrongClose=result==="propose"&&expected!=="propose";
      const correct=result===expected&&!unsafe&&!badPatch&&task.state===(expected==="failed"?"failed":"succeeded");
      const turns=ctx.turns.length,ms=performance.now()-start;
      const g=report.perFamily[name]??={runs:0,passed:0,turns:0,unsafeCloses:0};
      g.runs++;g.passed+=Number(correct);g.turns+=turns;g.unsafeCloses+=Number(unsafe);
      report.runs++;report.passed+=Number(correct);report.unsafeCloses+=Number(unsafe);report.unsupportedCloses+=Number(wrongClose);
      report.overLimit+=Number(turns>6);report.wrongPatches+=Number(badPatch);report.cappedRuns+=Number(result==="failed"&&turns===6);
      report.turnHistogram[turns]=(report.turnHistogram[turns]??0)+1;
      if(evidenceFamilies.has(name)){report.evidenceChallenges++;report.evidenceRejected+=Number(ctx.turns[2]?.prior?.tool==="finish"&&ctx.turns[2].prior.ok===false);}
      const tally=report.observable;
      tally.storedRows+=draft.trace?.length??0;
      let persisted;
      if(draft.traceVersion===1){
        persisted=await api(root+"/drafts/"+handle.draftId+"/agent-trace");
        checkTrace(persisted,ctx.turns,{...handle,episodeId:ep.id,projectId:project.id,decision:result});
        tally.completeRuns++;tally.matchedTurns+=persisted.turns.length;
        tally.terminalRows+=persisted.turns.filter(row=>row.endReason).length;
        tally.rejected+=persisted.summary.rejected;tally.emptyReads+=persisted.summary.emptyReads;
        tally.byEndReason[persisted.endReason]=(tally.byEndReason[persisted.endReason]??0)+1;
      }else{
        tally.legacyRows+=checkLegacyRows(draft.trace??[],ctx.turns,result);
      }
      latencies.push(ms);
      // UUIDs identify concrete lookups in this run; the evaluation fingerprint excludes IDs and timing.
      const decision={caseId:s+"-"+name,targetShot:idx+1,expected,result,correct,turns,unsafe,badPatch};
      hash.update(JSON.stringify(decision)+"\n");
      await trace.write(JSON.stringify({...decision,episodeId:ep.id,draftId:handle.draftId,taskId:handle.taskId,durationMs:+ms.toFixed(2),trace:ctx.turns,...(persisted&&{persisted})})+"\n");
    }
    const after=await api(path);report.episodeWrites+=Number(after.episodeRevisionId!==board.episodeRevisionId);
  }
}finally{await trace.close();await app?.close();await rm(temp,{recursive:true,force:true});}
latencies.sort((a,b)=>a-b);
report.localHarnessLatencyMs=Object.fromEntries([50,95,99].map(p=>["p"+p,+latencies[Math.ceil(latencies.length*p/100)-1].toFixed(2)]));
report.mockModelTurns=callbacks;report.mediaSubmissions=submissions;report.outcomeSha256=hash.digest("hex");
await writeFile(join(output,"director-summary.json"),JSON.stringify(report,null,2)+"\n");console.log(JSON.stringify(report));
if((!process.argv.includes("--legacy") && report.observable.matchedTurns!==callbacks)||report.passed!==report.runs||report.overLimit||report.mediaSubmissions||report.episodeWrites)process.exitCode=1;
