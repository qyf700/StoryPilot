import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:http";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {mkdtemp,writeFile,copyFile,rm,readFile} from "node:fs/promises";
import {createApp} from "../src/server.mjs";
import {paintFrame,lipCandidate} from "../src/production/studio-media.mjs";
import {stagingPrompt} from "../src/production/blocking.mjs";

const ff=args=>execFileSync("ffmpeg",["-hide_banner","-loglevel","error","-y","-filter_threads","1",...args]);
const src=new URL("../scripts/demo-media/",import.meta.url);
function env(t,k,v){const old=process.env[k];process.env[k]=v;t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});}
async function fixture(t,privateMode=false){
  const dir=await mkdtemp(join(tmpdir(),"storypilot-studio-"));
  const calls=[];
  const model={info:{ready:true,vision:true},async generate(_,v,__ ,images){
    calls.push(v.type);
    if(v.type==="scene_proposal")return {shots:v.shots.map(({shotId})=>({shotId,camera:"推近",action:"接住照片",facts:"照片在右手",actors:[{name:"老周",x:20,y:45,endX:40,endY:45}]}))};
    assert.ok(images.length>=3 && images.every(p=>p.startsWith("data:image/jpeg")));
    return {issues:v.type==="studio_recheck"?[]:[{description:"道具位置变化",indices:[0,1]}],verdict:"resolved",comparisonIndices:[0,images.length-1],reason:"新版相邻帧中道具同侧"};
  }};
  const app=createApp({dbPath:":memory:",mediaDirectory:dir,workerInterval:0,model,...(privateMode?{accessConfig:{inviteCode:"test-only-invitation-0123456789"}}:{})});
  app.server.listen(0,"127.0.0.1");await once(app.server,"listening");t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const root="http://127.0.0.1:"+app.server.address().port;
  let cookie="";
  if(privateMode){
    const response=await fetch(root+"/api/auth/register",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({username:"review-owner",password:"test-password-1234",inviteCode:"test-only-invitation-0123456789"})});
    assert.equal(response.status,200);cookie=response.headers.getSetCookie()[0].split(";")[0];
  }
  async function api(path,body,status=200,headers={}){
    const r=await fetch(root+path,{method:body?"POST":"GET",headers:{"Content-Type":"application/json",cookie,...headers},body:body?JSON.stringify(body):undefined});
    const value=await r.json();assert.equal(r.status,status,JSON.stringify(value));return value;
  }
  const {project,episodeId}=await api("/api/projects/from-script",{title:"照片",scriptText:"老周递照片。小陈接住。"},201,{"Idempotency-Key":randomUUID()});
  const prod="/api/projects/"+project.id+"/production",ep=prod+"/episodes/"+episodeId,room="/api/projects/"+project.id+"/studio/"+episodeId;
  const e=await api(ep),edited=await api(ep+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:["递照片","接照片"].map(action=>({op:"insert",fields:{title:action,action,durationMs:1000}}))});
  const makeFilm=async(kind="render",manifestShots)=>{
    const id=randomUUID(),filename=id+".mp4";
    await copyFile(new URL("../examples/Tomorrow-Photo-Studio-four-track-A.mp4",import.meta.url),join(dir,filename));
    const shots=manifestShots??edited.order.map((shotId,i)=>({shotId,number:i+1,title:"测试镜头",durationMs:1000,startFrame:i*30,endFrame:(i+1)*30}));
    const j={id,episodeId,kind,state:"succeeded",createdAt:new Date().toISOString(),filename,artifacts:{mp4:filename},
      input:{manifest:kind==="render"?{format:"mp4",shots}:{clips:shots,durationFrames:60}}};
    app.db.prepare("INSERT INTO production_tasks(id,episode_id,kind,state,next_at,doc) VALUES(?,?,?,?,?,?)").run(id,episodeId,kind,j.state,0,JSON.stringify(j));return id;
  };
  return {root,app,room,prod,ep,episodeId,project,edited,api,makeFilm,calls,dir};
}
test("continuous scene planning, cross-episode flashback, review, comparison and revoked screening",async t=>{
  const {api,room,ep,prod,app,project,edited,makeFilm,calls,root}=await fixture(t);
  const [first,second]=edited.order;
  const fact=await api(room+"/fact",{shotId:first,text:"照片尚未撕破"});
  const p=await api(room+"/scene-proposal",{shotId:first,count:2,scene:"照相馆"});
  await api(room+"/apply-proposal",{id:p.id});await api(room+"/apply-proposal",{id:p.id},409);
  const planned=await api(ep);
  assert.match(stagingPrompt(planned,second),/接上镜末位 老周\(40,45\)/);
  const sequel=await api(prod+"/episodes",{title:"闪回",scriptText:"老周翻出照片。"},201);
  const next=await api(prod+"/episodes/"+sequel.id+"/shot-edits",{baseEpisodeRevisionId:sequel.episodeRevisionId,operations:[{op:"insert",fields:{title:"旧照",action:"翻照片",durationMs:1000}}]});
  const nextRoom="/api/projects/"+project.id+"/studio/"+sequel.id;
  assert.equal((await api(nextRoom+"/state")).facts.length,1);
  const linked=await api(nextRoom+"/stage",{shotId:next.order[0],baseEpisodeRevisionId:next.episodeRevisionId,scene:"往事",actors:[],factId:fact.id});
  assert.match(linked.prompt,/照片尚未撕破/);
  const film=await makeFilm(),newFilm=await makeFilm("timeline-export");
  await api(room+"/queue-audit",{film});
  await app.production.studio.runAudit(()=>true);
  assert.equal((await api(room+"/state")).auditJobs[0].completed,1);
  await app.production.studio.runAudit(()=>true);
  assert.equal((await api(room+"/state")).auditJobs[0].status,"done");
  const scan=await api(room+"/scan",{film,index:1});await api(room+"/scan",{film,index:1});
  assert.equal(calls.filter(v=>v==="studio_cut_review").length,2);
  const issue=scan.issueIds[0];await api(room+"/rate",{issue,rating:"confirmed"});
  await api(room+"/missed",{film,ms:1100,text:"灯光偏蓝"});
  const checked=await api(room+"/recheck",{film:newFilm,index:1,issue});assert.equal(checked.verdict,"resolved");
  assert.deepEqual(checked.comparison.map(p=>p.film),[film,newFilm]);
  const share=await api(room+"/share",{film,days:1}),token=share.path.split("#")[1],guest="/screening/"+token;
  assert.equal((await api(guest+"/info")).version,film);
  const ranged=await fetch(root+guest+"/play",{headers:{Range:"bytes=0-31"}});assert.equal(ranged.status,206);assert.equal((await ranged.arrayBuffer()).byteLength,32);
  const id=randomUUID(),comment={id,text:"请调整这里的道具",author:"审片人",ms:1200};await api(guest+"/comment",comment,201);await api(guest+"/comment",comment,201);
  const state=await api(room+"/state");assert.equal(state.notes.filter(n=>n.kind==="comment").length,1);
  await api(room+"/resolve",{note:id,film:newFilm});assert.equal((await api(guest+"/comment-status",{id})).resolvedFilm,newFilm);
  await api(room+"/revoke",{hash:state.shares[0].hash});await api(guest+"/info",undefined,404);
  assert.equal((await fetch(root+guest+"/play")).status,404);
  assert.ok(app.db);
});
test("a performed line can be selected, and a screening comment opens exactly one scoped repair",async t=>{
  const {api,room,ep,prod,edited,makeFilm,root,episodeId}=await fixture(t);
  const person=await api(ep+"/assets",{baseEpisodeRevisionId:edited.episodeRevisionId,category:"character",name:"小陈"},201);
  let e=await api(ep);
  e=await api(ep+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"insert",fields:{title:"独白",action:"小陈接过照片",durationMs:5000,lines:[{speakerAssetId:person.asset.id,text:"我接到了。"}]}}]});
  const shotId=e.order.find(id=>e.shots[id].revision.title==="独白"),lineId=e.shots[shotId].revision.lines[0].id;
  async function uploadAndSelect(slot,target,name,mime){
    const fd=new FormData();
    for(const [k,v] of Object.entries({slot,targetId:target,baseEpisodeRevisionId:e.episodeRevisionId,source:"录制样本",rights:"original"}))fd.set(k,v);
    fd.set("file",new Blob([await readFile(new URL(name,src))],{type:mime}),name);
    const r=await fetch(root+ep+"/uploads",{method:"POST",body:fd}),m=await r.json();assert.equal(r.status,201,JSON.stringify(m));
    e=await api(prod+"/shots/"+shotId+"/selection",{episodeId,baseEpisodeRevisionId:e.episodeRevisionId,slot,lineId,mediaVersionId:m.id});return m;
  }
  const voice=await uploadAndSelect("speech",lineId,"placeholder.wav","audio/wav");
  const performance=await api(room+"/performance",{shotId,lineId,source:voice.id,baseEpisodeRevisionId:e.episodeRevisionId,speed:125,pitch:2,gain:-3});
  const versions=await api(prod+"/shots/"+shotId+"/versions?episodeId="+episodeId+"&slot=speech&lineId="+lineId);
  const changed=versions.find(v=>v.id===performance.id);assert.ok(changed.durationMs>0 && changed.durationMs<voice.durationMs);
  e=await api(prod+"/shots/"+shotId+"/selection",{episodeId,baseEpisodeRevisionId:e.episodeRevisionId,slot:"speech",lineId,mediaVersionId:performance.id});
  assert.equal(e.shots[shotId].selectedSpeech[lineId],performance.id);
  const video=await uploadAndSelect("video",shotId,"placeholder.mp4","video/mp4");
  const film=await makeFilm("render",[{shotId,shotRevisionId:e.shots[shotId].revision.id,number:1,title:"独白",durationMs:video.durationMs,videoVersionId:video.id,audioVersionId:null}]);
  const share=await api(room+"/share",{film}),id=randomUUID(),request="照片拿反了",timeMs=800;
  await api("/screening/"+share.path.split("#")[1]+"/comment",{id,text:request,ms:timeMs,author:"剪辑"},201);
  const body={shotId,studioNoteId:id,baseEpisodeRevisionId:e.episodeRevisionId,timeMs,request};
  const handle=await api(prod+"/exports/"+film+"/review",body,202);
  assert.deepEqual(await api(prod+"/exports/"+film+"/review",body,202),handle);
  assert.equal((await api(room+"/state")).notes.find(n=>n.id===id).director.draftId,handle.draftId);
});
test("a guest can see only the pinned film on an invitation deployment; archive and expiry close access",async t=>{
  const {root,api,room,prod,makeFilm,app,project}=await fixture(t,true);
  const film=await makeFilm(),grant=await api(room+"/share",{film,days:1}),token=grant.path.split("#")[1];
  const url=root+"/screening/"+token;
  assert.equal((await fetch(url+"/info")).status,200);
  assert.equal((await fetch(root+prod+"/call-ledger")).status,401);
  assert.equal((await fetch(root+room+"/state")).status,401);
  const lifecycle="/api/projects/"+project.id+"/lifecycle";
  await api(lifecycle,{action:"archive",token:(await api(lifecycle)).token});
  assert.equal((await fetch(url+"/info")).status,404);
  await api(lifecycle,{action:"restore",token:(await api(lifecycle)).token});
  app.db.prepare("UPDATE studio_shares SET expires=0").run();assert.equal((await fetch(url+"/play")).status,404);
});
test("masked compositor preserves outside pixels and lip adapter preserves source duration with target audio",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"storypilot-media-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const files={path:name=>join(dir,name)};
  const red=files.path("red.png"),blue=files.path("blue.png");for(const [c,p] of [["red",red],["blue",blue]])ff(["-f","lavfi","-i","color="+c+":s=64x64","-frames:v","1",p]);
  let graph;
  const model=createServer(async(req,res)=>{
    const p=req.url;
    if(p==="/upload/image"){for await(const _ of req){}res.end(JSON.stringify({name:"in.png"}));}
    else if(p==="/prompt"){let data="";for await(const chunk of req)data+=chunk;graph=JSON.parse(data).prompt;res.end('{"prompt_id":"paint1"}');}
    else if(p==="/history/paint1")res.end(JSON.stringify({paint1:{outputs:{8:{images:[{filename:"out.png"}]}}}}));
    else res.end(await readFile(blue));
  });
  model.listen(0,"127.0.0.1");await once(model,"listening");t.after(()=>model.close());
  env(t,"STORYPILOT_COMFY_URL","http://127.0.0.1:"+model.address().port);env(t,"STORYPILOT_INPAINT_CHECKPOINT","test");
  const painted=await paintFrame({files,source:{filename:"red.png"},b:{prompt:"选区变为蓝色",rect:{x:8,y:8,w:16,h:16}}});
  assert.equal(graph["3"].inputs.text,"选区变为蓝色");await writeFile(files.path("out.png"),painted);
  const pixels=file=>ff(["-i",file,"-pix_fmt","rgb24","-f","rawvideo","pipe:1"]);
  const before=pixels(red),after=pixels(files.path("out.png"));let changed=0;
  for(let y=0;y<64;y++)for(let x=0;x<64;x++){const at=(y*64+x)*3;
    if(x>=8&&x<24&&y>=8&&y<24){if(after[at+2]>200)changed++;}else assert.deepEqual(after.subarray(at,at+3),before.subarray(at,at+3));}
  assert.equal(changed,256);
  const runner=files.path("adapter.sh");await writeFile(runner,'#!/bin/sh\ncp "$1" "$3"\n',{mode:0o700});env(t,"STORYPILOT_LIP_EXEC",runner);
  ff(["-f","lavfi","-i","color=gray:s=96x128:r=30:d=2","-c:v","libx264",files.path("src.mp4")]);
  ff(["-f","lavfi","-i","sine=frequency=440:duration=0.5",files.path("line.wav")]);
  const candidate=await lipCandidate({b:{lineId:"line",voice:"wav",startMs:500},shot:{revisions:[{lines:[{id:"line"}]}],selectedSpeech:{line:"wav"}},
    source:{filename:"src.mp4",durationMs:2000},files,store:{media:()=>({id:"wav",slot:"speech",filename:"line.wav",durationMs:500})}});
  await writeFile(files.path("lip.mp4"),candidate);
  const info=JSON.parse(execFileSync("ffprobe",["-v","error","-show_entries","stream=codec_type,duration","-of","json",files.path("lip.mp4")])).streams;
  assert.ok(info.some(s=>s.codec_type==="audio"));assert.ok(Math.abs(Number(info.find(s=>s.codec_type==="video").duration)-2)<0.04);
});

if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1")test("director room and independent screening browser workflow",async t=>{
  const {root,api,room,ep,prod,project,episodeId,edited,makeFilm}=await fixture(t);
  const film=await makeFilm();
  const form=new FormData();
  for(const [k,v] of Object.entries({baseEpisodeRevisionId:edited.episodeRevisionId,targetId:edited.order[0],slot:"frame",source:"测试图片",rights:"original"}))form.set(k,v);
  form.set("file",new Blob([await readFile(new URL("placeholder.png",src))],{type:"image/png"}),"frame.png");
  const up=await fetch(root+ep+"/uploads",{method:"POST",body:form});assert.equal(up.status,201);
  const sel=await api(prod+"/shots/"+edited.order[0]+"/selection",{episodeId,baseEpisodeRevisionId:edited.episodeRevisionId,mediaVersionId:(await up.json()).id,slot:"frame"});
  assert.ok(sel);
  const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
  const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,headless:true,args:["--no-sandbox"]});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:720}}),errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.goto(root+"/studio?"+new URLSearchParams({project:project.id,episode:episodeId}));
  const btn=n=>page.getByRole("button",{name:n,exact:true});
  await btn("查看本镜关键帧").click();await page.getByText("当前关键帧",{exact:true}).waitFor();
  await btn("导演规划整场").click();await btn("采用整场调度草案").click();
  await page.getByText("已采用场次草案，可以预演并预检关键帧。").waitFor();
  await btn("播放同场预演").click();await btn("停止").click();
  await btn("跨集场记").click();await page.getByLabel("记录此镜结束时的状态").fill("照片已撕开");await btn("存入项目场记").click();
  await page.getByText(/递照片 · 照片已撕开/).waitFor();
  await btn("首帧局改").click();
  const canvas=page.locator("#image");await page.waitForFunction(()=>document.querySelector("#image")?.onpointerdown);
  const box=await canvas.boundingBox();await page.mouse.move(box.x+box.width*.1,box.y+box.height*.1);
  await page.mouse.down();await page.mouse.move(box.x+box.width*.6,box.y+box.height*.7,{steps:4});await page.mouse.up();
  await page.locator("#overlay").setInputFiles({name:"fixture.png",mimeType:"image/png",buffer:await readFile(new URL("placeholder.png",src))});
  await page.locator("#source").fill("测试原创");await btn("合成局部候选").click();await btn("采用此候选").click();await page.getByText("已采用候选。").waitFor();
  await btn("分享与反馈").click();await btn("生成 7 天审片链接").click();
  const link=await page.locator("#shareUrl a").getAttribute("href");
  const guest=await browser.newPage();await guest.goto(root+link);
  await guest.locator("video").evaluate(v=>new Promise(r=>{if(v.readyState>=1)r();else v.addEventListener("loadedmetadata",r,{once:true});}));
  await guest.getByLabel("署名").fill("独立审片人");await guest.getByLabel("当前时间点的反馈").fill("请查看这张照片");
  await guest.getByRole("button",{name:"在播放位置留言"}).click();await guest.getByText("反馈已保存").waitFor();
  const state=await api(room+"/state");assert.ok(state.notes.some(n=>n.description==="请查看这张照片"&&n.film===film));
  await btn("撤销链接").click();await page.getByText("链接已撤销。").waitFor();await guest.reload();await guest.getByText(/审片链接已失效/).waitFor();
  assert.deepEqual(errors,[]);
});
