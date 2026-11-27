import assert from "node:assert/strict";
import test from "node:test";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp} from "../src/server.mjs";
import {directorTrace,directorMetrics} from "../src/production/director-trace.mjs";

test("legacy and mixed records stay partial and never export legacy summary text",()=>{
  const legacy={id:"a",taskId:"x",state:"open",trace:[{tool:"inspect_shots",ok:true,summary:"private legacy text"}]};
  assert.equal(directorTrace(legacy,"p").coverage,"unavailable");
  const mixed={...legacy,trace:[...legacy.trace,{turn:2,tool:"finish",outcome:"clarify",endReason:"clarify",modelMs:1,summary:"private text"}]};
  assert.equal(directorTrace(mixed,"p").coverage,"partial");
  assert.ok(!JSON.stringify(directorTrace(mixed,"p")).includes("private"));
  const stats=directorMetrics([legacy,mixed],"p");
  assert.equal(stats.incomplete,2);assert.equal(stats.modelLatency.count,1);
  assert.equal(directorMetrics([legacy],"p").modelLatency.p95Ms,null);
});

test("director observation survives restart and lease takeover, separates gateway failure and checks project access",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"storypilot-observe-"));
  const failureText="private network details", script="private script line",request="private review instruction";
  let app,origin,release,entered,hold=false,offline=false,calls=[];
  const model={info:{ready:true},async generate(_sys,input,_limit,_images,operationId){
    calls.push(operationId);
    if(offline)throw Error(failureText);
    if(hold){hold=false;entered();await new Promise(resolve=>{release=resolve;});}
    return input.observations.length?{tool:"finish",args:{decision:"no_change",message:"private actor message"}}:
      {tool:"read_script",args:{offset:0}};
  }};
  async function launch(){
    app=createApp({dbPath:join(dir,"db.sqlite"),mediaDirectory:dir,model,accessConfig:{},workerInterval:3600000});
    app.server.listen(0,"127.0.0.1");await once(app.server,"listening");origin="http://127.0.0.1:"+app.server.address().port;
  }
  t.after(async()=>{release?.();await app?.close();await rm(dir,{recursive:true,force:true});});
  async function api(path,body){
    const r=await fetch(origin+path,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{});
    assert.ok(r.ok,r.status+" "+path);return r.json();
  }
  await launch();
  const project=await api("/api/projects",{title:"观测验收",format:"comic"});
  const other=await api("/api/projects",{title:"另一个项目",format:"comic"});
  const root="/api/projects/"+project.id+"/production";
  const ep=await api(root+"/episodes",{title:"重启",scriptText:script});
  const path=root+"/episodes/"+ep.id;
  const create=()=>api(path+"/drafts",{baseEpisodeRevisionId:ep.episodeRevisionId,type:"revision",request});
  const h=await create(), tracePath=root+"/drafts/"+h.draftId+"/agent-trace";
  assert.equal((await api(tracePath)).coverage,"in_progress");
  const leaseEntered=new Promise(resolve=>{entered=resolve;});hold=true;
  const old=app.production.runOne();await leaseEntered;
  app.db.prepare("UPDATE production_tasks SET lease_until=0 WHERE id=?").run(h.taskId);
  await app.production.runOne();release();await old;
  assert.equal(calls[0],calls[1]);
  const partial=await api(tracePath);assert.equal(partial.turns.length,1);
  await app.close();await launch();assert.deepEqual(await api(tracePath),partial);
  await app.production.runOne();
  const done=await api(tracePath);assert.equal(done.endReason,"no_change");
  assert.deepEqual(done.turns.map(s=>s.tool),["read_script","finish"]);assert.equal(done.coverage,"complete");
  assert.equal(done.summary.committedTurns,2);assert.equal(calls.length,3);
  assert.equal((await fetch(origin+tracePath.replace(project.id,other.id))).status,404);
  assert.equal((await fetch(origin+(path+"/director-metrics").replace(project.id,other.id))).status,404);
  offline=true;const failed=await create();await app.production.runOne();
  const ft=await api(root+"/drafts/"+failed.draftId+"/agent-trace");
  assert.equal(ft.coverage,"complete");assert.equal(ft.endReason,"model_error");assert.equal(ft.turns[0].ok,false);
  assert.ok(![script,request,failureText,"private actor message"].some(text=>JSON.stringify([ft,done]).includes(text)));
  const stats=await api(path+"/director-metrics");
  assert.equal(stats.completed,2);assert.equal(stats.turns,3);assert.equal(stats.modelLatency.count,3);
  assert.equal(stats.byTool.none.errors,1);assert.deepEqual(stats.recent.map(r=>r.traceId),[failed.taskId,h.taskId]);
  assert.ok(stats.modelLatency.p95Ms>=stats.modelLatency.p50Ms);
});
