// Copy this file unchanged to v78 for the paired run with --baseline.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server.mjs";

const baseline = process.argv.includes("--baseline");
const report = {cases:0, changedLockedShots:0, alternateApplied:0, preferredApplied:0,
  clarified:0, rejectedSelections:0, rejectedEdits:0, mediaSubmissions:0};
let scenario;
const finish = (decision,message,candidateId) => ({tool:"finish",args:{decision,message,candidateId}});
const model = {info:{ready:true}, async generate(_, input) {
  const history = input.observations;
  if (!history.length) return {tool:"inspect_shots",args:{shotNumbers:[1,2]}};
  if (input.request === "直接分析，仅在允许的镜头提示时间。") {
    if (history.length === 1 || !history.at(-1).result.ok) {
      const index = history.length === 1 ? 0 : 1;
      return {tool:"check_patch",args:{operations:[{op:"update",shotId:history[0].result.shots[index].shotId,
        fields:{subtitles:[{text:"还差一分钟。",startMs:0,endMs:500}]}}]}};
    }
    return finish("propose","增加时间提示。");
  }
  const choices = history.flatMap(row => row.result.candidate ?? []);
  if (choices.length < 2) {
    const n = choices.length ? 1-scenario.first : scenario.first;
    const {shotId} = history[0].result.shots[n];
    return {tool:"check_patch",args:{label:"在第 "+(n+1)+" 镜揭示线索",operations:[{op:"update",shotId,
      fields:{subtitles:[{text:scenario.line,startMs:0,endMs:500}]}}]}};
  }
  if (scenario.late && !input.clarification) return finish("clarify","请确认哪些镜头已经定稿。");
  const preferred = choices.find(choice => choice.shotNumbers[0] === scenario.prefer+1);
  // Attempt the preferred option even if its simulation reported a lock.
  // Only use a fallback after the execution harness explicitly rejects the selection.
  if (history.at(-1).result.ok) return finish("propose",preferred.label,preferred.id);
  assert.match(history.at(-1).result.message,/锁定/);
  report.rejectedSelections++;
  const alternative = choices.find(choice => !choice.lockConflict);
  return alternative ? finish("propose",alternative.label,alternative.id) : finish("clarify","两种手法都涉及已定稿镜头，请确认是否换一处揭示线索。");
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
    e = await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,
      operations:["她递出纸条。","他转向时钟。"].map(action=>({op:"insert",fields:{title:action,action}}))});
    for (const key of e.order) {
      const form = new FormData();
      for (const [field,value] of Object.entries({slot:"video",targetId:key,baseEpisodeRevisionId:e.episodeRevisionId})) form.set(field,value);
      form.set("file",clip,"sample.mp4");
      const media = await api(path+"/uploads",form);
      e = await api(root+"/shots/"+key+"/selection",{slot:"video",mediaVersionId:media.id,baseEpisodeRevisionId:e.episodeRevisionId});
    }
    for (const prefer of [0,1]) for (const first of [0,1]) for (const late of [false,true]) for (const mask of [1,2,3]) {
      const locks = e.order.filter((_,i)=>mask & (1<<i));
      scenario = {first,prefer,late,line:line+"（"+(++report.cases)+"）"};
      const start = {type:"revision",request:"用字幕提前揭示线索。",baseEpisodeRevisionId:e.episodeRevisionId,
        maxVideoRegenerations:0,lockedShotIds:late ? locks.slice(0,-1) : locks};
      if (!baseline && report.cases===1) await assert.rejects(api(path+"/drafts",{...start,lockedShotIds:["unknown"]}),/当前剧集/);
      let draft = await runDraft(root,await api(path+"/drafts",start));
      if (late) {
        assert.equal(draft.decision,"clarify");
        const endpoint=root+"/drafts/"+draft.id+"/resume";
        const reply={draftRevisionId:draft.draftRevisionId,answer:"按勾选的已定稿镜头执行",maxVideoRegenerations:0,lockedShotIds:locks.slice(-1)};
        const child=await api(endpoint,reply);
        assert.deepEqual(await api(endpoint,reply),child);
        if (!baseline) await assert.rejects(api(endpoint,{...reply,lockedShotIds:[]}),/已有答复/);
        draft = await runDraft(root,child);
      }
      if (!baseline) assert.deepEqual([...draft.lockedShotIds].sort(),[...locks].sort());
      assert.equal(draft.comparison.candidates.length,2);
      assert.ok(draft.comparison.candidates.every(c=>c.video===0));
      const expected = [prefer,1-prefer].find(i=>baseline || !(mask & (1<<i)));
      const previous=e;
      if (expected===undefined) {
        assert.equal(draft.decision,"clarify");
        assert.deepEqual(draft.operations,[]); report.clarified++;
      } else {
        assert.equal(draft.decision,"propose");
        assert.deepEqual(draft.operations.map(op=>op.shotId),[e.order[expected]]);
        const endpoint=root+"/drafts/"+draft.id;
        const stamp={baseEpisodeRevisionId:e.episodeRevisionId,draftRevisionId:draft.draftRevisionId};
        if (!baseline) {
          await assert.rejects(api(endpoint+"/edit",{...stamp,operations:[{...draft.operations[0],shotId:locks[0]}]}),/锁定/);
          report.rejectedEdits++;
        }
        await api(endpoint+"/apply",stamp);
        if (expected===prefer) report.preferredApplied++; else report.alternateApplied++;
      }
      e=await api(path);
      for (const key of locks) if (JSON.stringify(previous.shots[key])!==JSON.stringify(e.shots[key])) report.changedLockedShots++;
      assert.deepEqual(e.order.map(key=>e.shots[key].selected.video),previous.order.map(key=>previous.shots[key].selected.video));
    }
    const directRequest = {type:"revision",request:"直接分析，仅在允许的镜头提示时间。",
      baseEpisodeRevisionId:e.episodeRevisionId,lockedShotIds:[e.order[0]]};
    const direct = await runDraft(root,await api(path+"/drafts",directRequest));
    assert.equal(direct.decision,"propose");
    assert.deepEqual(direct.operations.map(op=>op.shotId),[e.order[baseline ? 0 : 1]]);
    const stamp = {baseEpisodeRevisionId:e.episodeRevisionId,draftRevisionId:direct.draftRevisionId};
    const endpoint = root+"/drafts/"+direct.id;
    const preview = await api(endpoint+"/repair-plan",stamp);
    assert.equal(preview.steps.length,0);
    await api(endpoint+"/apply",stamp);
    const applied = await api(path);
    if (!baseline) assert.deepEqual(applied.shots[e.order[0]],e.shots[e.order[0]]);
  }
  assert.equal(report.changedLockedShots,baseline ? 32 : 0);
  assert.equal(report.mediaSubmissions,0);
  console.log(JSON.stringify(report));
} finally {await app.close();await rm(dir,{recursive:true,force:true});}
