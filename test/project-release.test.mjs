import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.mjs";

async function fixture(t) {
  const app=createApp({dbPath:":memory:",workerInterval:0});
  app.server.listen(0,"127.0.0.1");
  await once(app.server,"listening");t.after(()=>app.close());
  const root="http://127.0.0.1:"+app.server.address().port;
  async function api(path,body,expected=200,headers={}) {
    const res=await fetch(root+path,{method:body?"POST":"GET",headers:{"Content-Type":"application/json",...headers},body:body && JSON.stringify(body)});
    const value=await res.json();assert.equal(res.status,expected,JSON.stringify(value));return value;
  }
  const {project,episodeId}=await api("/api/projects/from-script",{title:"测试项目",scriptText:"两个人在窗口递照片。"},201,{"Idempotency-Key":randomUUID()});
  return {app,api,base:"/api/projects/"+project.id,episodeId,id:project.id};
}

test("project state, stale previews, trash and restore preserve prior drafts",async t=>{
  const {api,base,id,episodeId}=await fixture(t);
  const first=await api(base+"/lifecycle");
  assert.equal(first.episodes,1);
  await api(base+"/production/episodes",{title:"下一集",scriptText:"关窗。"},201);
  await api(base+"/lifecycle",{action:"archive",token:first.token},409);
  const preview=await api(base+"/lifecycle");
  const archived=await api(base+"/lifecycle",{action:"archive",token:preview.token});
  assert.equal((await api("/api/projects")).length,0);
  assert.equal((await api("/api/projects?state=archived"))[0].id,id);
  await api(base+"/production/episodes/"+episodeId,undefined,404);
  const deleted=await api(base+"/lifecycle",{action:"trash",token:archived.token});
  assert.equal((await api("/api/projects?state=trashed"))[0].id,id);
  await api(base+"/lifecycle",{action:"restore",token:deleted.token});
  assert.equal((await api(base+"/production/episodes/"+episodeId)).script.text,"两个人在窗口递照片。");
});

test("acceptance ties two independent ratings to frozen footage, preserves history and validates participant metrics",async t=>{
  const {app,api,base,episodeId}=await fixture(t);
  const path=base+"/acceptance",filmId=randomUUID(),shotId=randomUUID();
  const input={id:filmId,episodeId,kind:"render",state:"succeeded",input:{manifest:{episodeRevisionId:randomUUID(),shots:[{shotId,title:"递照片",durationMs:6000}]}}};
  app.db.prepare("INSERT INTO production_tasks(id,episode_id,kind,state,next_at,doc) VALUES(?,?,?,?,0,?)")
    .run(filmId,episodeId,"render","succeeded",JSON.stringify(input));
  const quality={type:"quality",filmId,shotId,round:"first",person:"A",offsetMs:5200,evidence:"样片 5.2s",checks:{
    identity:true,scene:true,action:true,speech:true,captions:true}};
  await api(path,{...quality,id:randomUUID(),offsetMs:6000},400);
  await api(path,{...quality,id:randomUUID(),filmId:randomUUID()},400);
  for(const person of ["A","B"])await api(path,{...quality,id:randomUUID(),person},201);
  const corrected={...quality,person:"B",checks:{...quality.checks,action:false},id:randomUUID()};
  await api(path,corrected,201);await api(path,corrected,201);
  await api(path,{...corrected,offsetMs:0},409);
  const trial={type:"trial",person:"C",id:randomUUID(),firstSec:540,repairSec:80,waitSec:750,firstDone:true,repairDone:true,assisted:false};
  await api(path,trial,201);
  const result=await api(path);
  assert.equal(result.summary.firstReviewDisagreements,1);assert.equal(result.summary.agreedUsableFirstShots,0);
  assert.equal(result.summary.doubleReviewedFirstShots,1);assert.equal(result.records.length,4);
  assert.equal(result.summary.medianFirstActiveSec,540);
  assert.equal(result.summary.independentCompletions,1);
});

test("public uploads require source and rights, legacy local upload stays readable",async()=>{
  const {Readable}=await import("node:stream");
  const {readUpload}=await import("../src/production/media.mjs");
  async function request(fields) {
    const form=new FormData();
    form.set("file",new Blob(["fixture"]),"clip");
    for(const [key,value] of Object.entries(fields))form.set(key,value);
    const serialized=new Response(form);
    const req=Readable.from([Buffer.from(await serialized.arrayBuffer())]);
    req.headers={"content-type":serialized.headers.get("content-type")};
    return req;
  }
  await assert.rejects(readUpload(await request({}),true),/使用授权/);
  await assert.rejects(readUpload(await request({rights:"licensed",source:" "}),true),/素材来源/);
  const source={rights:"licensed",source:"fixture permit #2"};
  assert.deepEqual((await readUpload(await request(source),true)).declaration,source);
  assert.equal((await readUpload(await request({}),false)).declaration,null);
});
