import assert from "node:assert/strict";
import test from "node:test";
import {once} from "node:events";
import {createServer} from "node:http";
import {randomUUID} from "node:crypto";
import {readFile,mkdtemp} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {createApp} from "../src/server.mjs";
import {createAccess} from "../src/access.mjs";
import {createInvitations} from "../src/invitations.mjs";
import {directSpeech} from "../src/production/speech.mjs";
import {callLedger} from "../src/production/call-ledger.mjs";

test("direct speech stages one response and recovers the receipt after reopening SQLite",async t=>{
  const bytes=await readFile(new URL("../scripts/demo-media/placeholder.wav",import.meta.url));
  let requests=0;
  const server=createServer(async(req,res)=>{
    assert.equal(req.url,"/v1/audio/speech");assert.equal(req.headers.authorization,"Bearer test");
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)),{model:"test-voice-model",voice:"alloy",input:"请回头。",response_format:"mp3"});
    requests++;res.writeHead(200,{"x-request-id":"test-receipt"});res.end(bytes);
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>server.close());
  const path=join(await mkdtemp(join(tmpdir(),"sp-voice-")),"test.sqlite");
  const env={STORYPILOT_TTS_API_KEY:"test",STORYPILOT_TTS_MODEL:"test-voice-model",STORYPILOT_TTS_BASE_URL:"http://127.0.0.1:"+server.address().port+"/v1"};
  let db=new DatabaseSync(path);const job={id:randomUUID(),input:{text:"请回头。",voiceBinding:{presetId:"alloy"}}};
  let calls=0;const sent=()=>{calls++;};
  await directSpeech(db,env).submit(job,[],sent);db.close();
  db=new DatabaseSync(path);t.after(()=>db.close());const provider=directSpeech(db,env);
  assert.equal(provider.receipt(job.id),"test-receipt");assert.equal(await provider.submit(job,[],sent),"test-receipt");
  assert.equal(calls,1);assert.equal(requests,1);assert.equal((await provider.status("test-receipt")).status,"succeeded");
  assert.deepEqual(await provider.download("test-receipt"),bytes);provider.release(job.id);
  assert.equal(provider.receipt(job.id),undefined);
});

test("operator reset is single use, disable revokes sessions, enable does not restore old sessions",async t=>{
  const config={inviteMode:"managed",publicOrigin:"",inviteCode:""};
  const app=createApp({dbPath:":memory:",accessConfig:config,workerInterval:0});
  app.server.listen(0,"127.0.0.1");await once(app.server,"listening");t.after(()=>app.close());
  const root="http://127.0.0.1:"+app.server.address().port;
  const admin=createAccess(app.db,config), username="creator",password="demo-password-1";
  const post=(path,input)=>fetch(root+"/api/auth/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});
  const user=async cookie=>(await (await fetch(root+"/api/session",{headers:{cookie}})).json()).user;
  function cookie(response){assert.equal(response.status,200);return response.headers.get("set-cookie").split(";")[0];}
  const first=cookie(await post("register",{username,password,inviteCode:createInvitations(app.db).create().token}));
  const {token}=admin.manage("recover",username), next="demo-password-2";
  const attempts=await Promise.all([post("reset",{username,password:next,token}),post("reset",{username,password:next,token})]);
  assert.deepEqual(attempts.map(x=>x.status).sort(),[200,401]);assert.equal(await user(first),null);
  assert.equal((await post("login",{username,password})).status,401);
  const second=cookie(await post("login",{username,password:next}));
  admin.manage("disable",username);assert.equal(await user(second),null);
  assert.equal((await post("login",{username,password:next})).status,401);
  admin.manage("enable",username);assert.equal(await user(second),null);
  assert.equal((await post("login",{username,password:next})).status,200);
});

test("per-submission totals include retries and standalone calls, with independent currencies and budget checks",async t=>{
  const app=createApp({dbPath:":memory:",workerInterval:0});
  app.server.listen(0,"127.0.0.1");await once(app.server,"listening");t.after(()=>app.close());
  const res=await fetch("http://127.0.0.1:"+app.server.address().port+"/api/projects/from-script",{method:"POST",
    headers:{"Content-Type":"application/json","Idempotency-Key":randomUUID()},body:JSON.stringify({title:"核账",scriptText:"推开门。"})});
  assert.equal(res.status,201);const {project,episodeId}=await res.json(),id=project.id;
  const ledger=callLedger(app.db),taskId=randomUUID(),quote={status:"estimated",currency:"CNY",amount:0.4};
  const job={id:taskId,input:{},kind:"video",state:"succeeded",timing:{providerSubmissions:2},
    submissions:[{attempt:1,receipt:"remote-1",quote},{attempt:2,receipt:"remote-2",quote}]};
  app.db.prepare("INSERT INTO production_tasks(id,episode_id,kind,state,next_at,doc) VALUES(?,?,?,?,?,?)")
    .run(taskId,episodeId,job.kind,job.state,0,JSON.stringify(job));
  ledger.budget(id,{currency:"CNY",limitMinor:100,previousMinor:null});
  assert.equal(ledger.report(id).pending,2);
  assert.throws(()=>ledger.authorize(id,"CNY",quote),/超过预算/);
  for(const attempt of [1,2]){
    const input={taskId,attempt,currency:"CNY",reference:"测试-"+attempt,actualMinor:10};
    ledger.save(id,input);ledger.save(id,input);
    assert.throws(()=>ledger.save(id,{...input,actualMinor:20}),/已核账/);
    assert.throws(()=>ledger.save("other",input),/本项目/);
  }
  assert.deepEqual(ledger.report(id).totals,{CNY:20});assert.equal(ledger.report(id).pending,0);
  ledger.authorize(id,"CNY",quote);
  assert.throws(()=>ledger.authorize(id,"CNY",{status:"unknown"}),/配置/);
});
