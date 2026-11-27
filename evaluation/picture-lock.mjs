import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server.mjs";

// Run unchanged against v79 with --baseline. No remote service is used.
process.env.STORYPILOT_VOICE_PRESETS = JSON.stringify([{id:"test",label:"本地评测"}]);
const baseline=process.argv.includes("--baseline");
const report={cases:0,captionsApplied:0,linesApplied:0,clarified:0,speechSteps:0,visualSteps:0,rejectedVisualEdits:0,mediaSubmissions:0};
let scenario;
const finish=(decision,message,candidateId)=>({tool:"finish",args:{decision,message,candidateId}});
const model={info:{ready:true},async generate(_,input) {
  const history=input.observations;
  if (!history.length) return {tool:"inspect_shots",args:{shotNumbers:[1,2]}};
  const choices=history.flatMap(row=>row.result.candidate ?? []);
  if (choices.length<2) {
    const visual=Boolean(choices.length)===scenario.visualLast;
    const shot=history[0].result.shots[scenario.index];
    const fields=visual ? {action:"重新拍摄窗外。"} : scenario.speech
      ? {lines:shot.revision.lines.map(row=>({...row,text:scenario.line}))}
      : {subtitles:[{text:scenario.line,startMs:50,endMs:500}]};
    return {tool:"check_patch",args:{label:visual ? "重拍" : "独立轨",operations:[{op:"update",shotId:shot.shotId,fields}]}};
  }
  if (scenario.late && !input.clarification) return finish("clarify","请确认锁定范围");
  const choice=choices.find(c=>c.label==="独立轨" && !c.lockConflict);
  return choice ? finish("propose","保留表演。",choice.id) : finish("clarify","需要允许修改独立轨。");
}};
const dir = await mkdtemp(join(tmpdir(),"storypilot-locks-"));
const app = createApp({dbPath:join(dir,"state.db"),mediaDirectory:dir,model,workerInterval:0,accessConfig:{},
  provider:{ready:true,supports:()=>true,submit(){report.mediaSubmissions++;throw Error("Unexpected media submission");}}});
try {
  app.server.listen(0,"127.0.0.1"); await once(app.server,"listening");
  const origin = "http://127.0.0.1:"+app.server.address().port;
  async function api(path,data) {
    const form = data instanceof FormData;
    const response = await fetch(origin+path,data && {method:"POST",headers:form ? {} : {"Content-Type":"application/json"},
      body:form ? data : JSON.stringify(data)});
    const value = await response.json(); assert.ok(response.ok,JSON.stringify(value)); return value;
  }
  async function runDraft(root,handle) {
    for (let n=0;n<6;n++) await app.production.runOne();
    const draft = await api(root+"/drafts/"+handle.draftId);
    assert.equal(draft.state,"open",draft.error); return draft;
  }
  const clip = new Blob([await readFile(new URL("../scripts/demo-media/placeholder.mp4",import.meta.url))],{type:"video/mp4"});
  const project = await api("/api/projects",{title:"定稿镜头对照",format:"comic"});
  const root = "/api/projects/"+project.id+"/production";
  for (const line of ["账页上少了一笔。","车票的日期是明天。"]) {
    let e = await api(root+"/episodes",{title:line,scriptText:"她递出纸条。\n他转向时钟。"});
    const path = root+"/episodes/"+e.id;
    const person=await api(path+"/assets",{baseEpisodeRevisionId:e.episodeRevisionId,category:"character",name:"小陈"});
    e=await api(path);
    e=await api(root+"/assets/"+person.asset.id+"/voice",{episodeId:e.id,baseEpisodeRevisionId:e.episodeRevisionId,voicePresetId:"test"});
    e = await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,
      operations:["她递出纸条。","他转向时钟。"].map(action=>({op:"insert",fields:{title:action,action,lines:[{speakerAssetId:person.asset.id,text:"原台词"}]}}))});
    for (const key of e.order) {
      const form = new FormData();
      for (const [field,value] of Object.entries({slot:"video",targetId:key,baseEpisodeRevisionId:e.episodeRevisionId})) form.set(field,value);
      form.set("file",clip,"sample.mp4");
      const media = await api(path+"/uploads",form);
      e = await api(root+"/shots/"+key+"/selection",{slot:"video",mediaVersionId:media.id,baseEpisodeRevisionId:e.episodeRevisionId});
    }
    for (const index of [0,1]) for (const late of [false,true]) for (const speech of [false,true]) for (const visualLast of [false,true]) {
      scenario={index,late,speech,visualLast,line:line+"（"+(++report.cases)+"）"};
      const key=e.order[index];
      const locks={lockedShotIds:[key],pictureOnlyShotIds:[key]};
      const start={type:"revision",request:"保留原画面，修改本镜独立轨。",baseEpisodeRevisionId:e.episodeRevisionId,maxVideoRegenerations:1};
      let draft=await runDraft(root,await api(path+"/drafts",{...start,...(!late && locks)}));
      if (late) {
        assert.equal(draft.decision,"clarify");
        const endpoint=root+"/drafts/"+draft.id+"/resume";
        const answer={answer:"保留这镜画面",draftRevisionId:draft.draftRevisionId,maxVideoRegenerations:1,...locks};
        const handle=await api(endpoint,answer);
        if (!baseline) await assert.rejects(api(endpoint,{...answer,pictureOnlyShotIds:[]}),/已有答复/);
        draft=await runDraft(root,handle);
      }
      const original=e.shots[key];
      const candidates=draft.comparison.candidates;
      assert.match(candidates.find(c=>c.label==="重拍").lockConflict,/锁定/);
      if (baseline) {
        assert.equal(draft.decision,"clarify");report.clarified++;continue;
      }
      assert.equal(draft.decision,"propose",JSON.stringify(draft));
      const endpoint=root+"/drafts/"+draft.id;
      const stamp={baseEpisodeRevisionId:e.episodeRevisionId,draftRevisionId:draft.draftRevisionId};
      await assert.rejects(api(endpoint+"/edit",{...stamp,operations:[{op:"update",shotId:key,fields:{durationMs:2700}}]}),/画面已锁定/);
      report.rejectedVisualEdits++;
      const plan=await api(endpoint+"/repair-plan",stamp);
      assert.deepEqual(plan.steps.map(step=>step.kind),speech ? ["speech"] : []);
      report.speechSteps+=plan.steps.filter(step=>step.kind==="speech").length;
      report.visualSteps+=plan.steps.filter(step=>["frame","video"].includes(step.kind)).length;
      e=await api(endpoint+"/apply",stamp);
      assert.deepEqual(e.shots[key].selected,original.selected);
      const saved=e.shots[key].revision;
      assert.equal(saved.action,original.revision.action);
      assert.equal(saved.durationMs,original.revision.durationMs);
      if (speech) {
        assert.equal(saved.lines[0].id,original.revision.lines[0].id);
        assert.equal(saved.lines[0].text,scenario.line);
        assert.deepEqual(saved.subtitles,original.revision.subtitles);
        report.linesApplied++;
      } else {
        const track=await api(root+"/shots/"+key+"/subtitles?episodeId="+e.id);
        assert.equal(track.videoVersionId,original.selected.video);
        assert.equal(track.automatic,false);
        assert.equal(track.subtitles[0].text,scenario.line);
        assert.equal(saved.subtitles[0].text,scenario.line);
        assert.deepEqual(saved.lines,original.revision.lines);
        report.captionsApplied++;
      }
    }
    // A reply may strengthen an earlier picture lock. A prior whole-shot lock survives every reply.
    for (const startWithWhole of [true,false]) {
      const key=e.order[0];
      scenario={index:0,late:true,speech:false,visualLast:false,line:"原稿再核一次。"};
      const parent=await runDraft(root,await api(path+"/drafts",{type:"revision",request:"保留这镜",
        baseEpisodeRevisionId:e.episodeRevisionId,maxVideoRegenerations:1,lockedShotIds:[key],pictureOnlyShotIds:startWithWhole ? [] : [key]}));
      const child=await runDraft(root,await api(root+"/drafts/"+parent.id+"/resume",{
        draftRevisionId:parent.draftRevisionId,answer:"确认定稿",maxVideoRegenerations:1,lockedShotIds:[key],pictureOnlyShotIds:startWithWhole ? [key] : []}));
      assert.equal(child.decision,"clarify");
      assert.ok(child.comparison.candidates.every(c=>c.lockConflict));
      if (!baseline) assert.deepEqual(child.pictureOnlyShotIds,[]);
    }
  }
  assert.equal(report.mediaSubmissions,0);
  console.log(JSON.stringify(report));
} finally {await app.close();await rm(dir,{recursive:true,force:true});}
