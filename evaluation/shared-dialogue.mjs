import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp} from "../src/server.mjs";

const family=process.argv.includes("--family");
const secondLine=family ? "走吧。" : "走！！！";
const prior=process.argv.includes("--prior");
const dir=await mkdtemp(join(tmpdir(),"storypilot-pair-"));
process.env.STORYPILOT_VOICE_PRESETS=JSON.stringify([{id:"test",label:"测试"}]);
let directorCalls=0,browser;
const model={info:{ready:true},async generate(_,input){
  directorCalls++;
  const history=input.observations;
  if (!history.length) return {tool:"inspect_shots",args:{shotNumbers:[1]}};
  if (input.request.includes("联合改词")) {
    assert.equal(input.maxVideoRegenerations,undefined);
    assert.ok(input.shots[0].pictureLocked);
    const shot=history[0].result.shots[0];
    if (history.some(row=>row.tool==="check_patch" && row.result.ok)) return {tool:"finish",args:{decision:"propose",message:"保留画面与录音。"}};
    const fields={lines:shot.revision.lines.map((row,i)=>i<2 ? {...row,text:["票！","走。"][i]} : row)};
    return {tool:"check_patch",args:{label:"缩短对白",operations:[{op:"update",shotId:shot.shotId,fields}]}};
  }
  if (history.some(row=>row.tool==="check_patch" && row.result.ok)) {
    return {tool:"finish",args:{decision:"propose",message:"改为催促离开。"}};
  }
  const shot=history[0].result.shots[0];
  return {tool:"check_patch",args:{label:"保留画面",operations:[{op:"update",shotId:shot.shotId,fields:{
    lines:shot.revision.lines.map((line,i)=>i===1 ? {...line,text:secondLine} : line)
  }}]}};
}};
const app=createApp({dbPath:join(dir,"state.db"),mediaDirectory:dir,model,workerInterval:0,accessConfig:{},
  provider:{ready:false,supports:()=>false,submit(){throw Error("unexpected media submission");}}});
try {
  app.server.listen(0,"127.0.0.1");await once(app.server,"listening");
  const origin="http://127.0.0.1:"+app.server.address().port;
  async function api(path,data){
    const form=data instanceof FormData;
    const res=await fetch(origin+path,data && {method:"POST",headers:form ? {} : {"content-type":"application/json"},body:form ? data : JSON.stringify(data)});
    const result=await res.json();assert.ok(res.ok,JSON.stringify(result));return result;
  }
  const project=await api("/api/projects",{title:"同镜双句排时",format:"comic"});
  const root="/api/projects/"+project.id+"/production";
  let ep=await api(root+"/episodes",{title:"车门",scriptText:"小陈叫住同伴，又催他上车。"});
  const path=root+"/episodes/"+ep.id;
  const stamp=()=>({baseEpisodeRevisionId:ep.episodeRevisionId});
  const person=await api(path+"/assets",{...stamp(),category:"character",name:"小陈"});
  ep=await api(path);
  ep=await api(root+"/assets/"+person.asset.id+"/voice",{...stamp(),episodeId:ep.id,voicePresetId:"test"});
  ep=await api(path+"/shot-edits",{...stamp(),operations:[{op:"insert",fields:{title:"车门",durationMs:3000,action:"车门将闭。",
    lines:[family ? "妈" : "别！","明天。","来了。"].map(text=>({text,speakerAssetId:person.asset.id,gapMs:200}))}}]});
  const shotId=ep.order[0];
  const raw=Buffer.alloc(19200*2);
  for (let j=0;j<19200;j++) raw.writeInt16LE(Math.round(5700*Math.sin(2*Math.PI*(750*j/24000+190*(j/24000)**2))),2*j);
  const audio=execFileSync("ffmpeg",["-v","error","-f","s16le","-ar","24000","-ac","1","-i","pipe:0","-f","wav","pipe:1"],{input:raw});
  const video=await readFile(new URL("../scripts/demo-media/placeholder.mp4",import.meta.url));
  for (const [slot,bytes,name,mime] of [["video",video,"clip.mp4","video/mp4"],["speech",audio,"last.wav","audio/wav"]]){
    const targetId=slot==="video" ? shotId : ep.shots[shotId].revision.lines[2].id;
    const form=new FormData();
    for (const [k,v] of Object.entries({...stamp(),slot,targetId})) form.set(k,v);
    form.set("file",new Blob([bytes],{type:mime}),name);
    const media=await api(path+"/uploads",form);
    ep=await api(root+"/shots/"+shotId+"/selection",{...stamp(),slot,lineId:targetId,mediaVersionId:media.id});
  }
  async function rough(){
    const handle=await api(path+"/rough-cuts",stamp());await app.production.runOne(true);
    const job=await api(root+"/tasks/"+handle.id);assert.equal(job.state,"succeeded",job.error);
    const url=root+"/exports/"+job.id;
    return {job,url,shot:(await api(url+"/manifest")).shots[0]};
  }
  async function decode(url,name){
    const res=await fetch(origin+url);assert.ok(res.ok);
    const file=join(dir,name+".mp4");await writeFile(file,Buffer.from(await res.arrayBuffer()));
    return execFileSync("ffmpeg",["-v","error","-i",file,"-map","0:a","-ac","1","-ar","24000","-f","s16le","pipe:1"]);
  }
  function similarity(a,b){
    let dot=0,aa=0,bb=0;
    for(let i=0;i<a.length;i+=2){const x=a.readInt16LE(i),y=b.readInt16LE(i);dot+=x*y;aa+=x*x;bb+=y*y;}
    return dot/Math.sqrt(aa*bb);
  }
  const original=await rough();
  const draftHandle=await api(path+"/drafts",{...stamp(),type:"revision",request:"保留画面，第二句改成催促离开。",lockedShotIds:[shotId],pictureOnlyShotIds:[shotId]});
  for(let i=0;i<6;i++) await app.production.runOne();
  const draftUrl=root+"/drafts/"+draftHandle.draftId;
  const draft=await api(draftUrl);assert.equal(draft.decision,"propose",JSON.stringify(draft));
  const draftStamp={...stamp(),draftRevisionId:draft.draftRevisionId};
  const handle=await api(draftUrl+"/audition",draftStamp);await app.production.runOne(true);
  const audition=await api(root+"/tasks/"+handle.taskId);assert.equal(audition.state,"succeeded",audition.error);
  const take=await decode(root+"/exports/"+handle.taskId+"/play?take=after","take");
  ep=await api(draftUrl+"/apply",draftStamp);
  const adopted=await rough();
  const cut=await decode(adopted.url+"/play","adopted");
  assert.ok(similarity(take,cut)>0.99);
  assert.ok(similarity(raw.subarray(2400,34000),cut.subarray(2200*48+2400,2200*48+34000))>0.98);
  const timing=adopted.shot.speech.map(c=>[c.startMs,c.endMs]);
  assert.deepEqual(adopted.shot.subtitles.map(c=>[c.startMs,c.endMs]),timing);
  assert.deepEqual(adopted.shot.pendingVoices.map(c=>[c.startMs,c.endMs]),timing.slice(0,2));
  assert.equal(timing[1][0]-timing[0][1],200);
  assert.equal(timing[2][0],2200);
  const srt=execFileSync("ffmpeg",["-v","error","-i",join(dir,"adopted.mp4"),"-map","0:s","-f","srt","pipe:1"]).toString();
  const vtt=await (await fetch(origin+adopted.url+"/subtitles")).text();
  const seconds=(timing[0][1]/1000).toFixed(3).padStart(6,"0");
  assert.ok(srt.includes("00:00:"+seconds.replace(".",",")) && vtt.includes("00:00:"+seconds));
  if (prior) assert.equal(adopted.shot.sharedTiming,undefined);
  else {
    const pair=adopted.shot.sharedTiming;assert.equal(pair.length,2);
    assert.equal(pair.filter(r=>r.naturalMs<=r.beforeMs).length,1);
    assert.equal(pair.filter(r=>r.naturalMs<=r.slotMs).length,2);
    assert.deepEqual(audition.sharedTiming.after,pair);
    assert.deepEqual(audition.sharedTiming.before,original.shot.sharedTiming);
    if(process.argv.includes("--browser")){
      const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
      browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
      const page=await browser.newPage();await page.goto(origin+"/?project="+project.id+"&episode="+ep.id);
      await page.getByRole("button",{name:"播放有声粗剪",exact:true}).first().click();
      await page.getByText("原片两句共用 1600 ms，2/2 句可按自然语速读完。",{exact:true}).waitFor();
    }
  }
  ep=await api(path+"/shot-edits",{...stamp(),operations:[{op:"update",shotId,fields:{framing:"近景"}}]});
  const reused=await rough();assert.equal(reused.job.roughMetrics.speechCalls,0);
  assert.deepEqual(reused.shot.speech,adopted.shot.speech);
  assert.deepEqual(reused.shot.sharedTiming,adopted.shot.sharedTiming);
  ep=await api(root+"/shots/"+shotId+"/trim",{...stamp(),episodeId:ep.id,videoVersionId:ep.shots[shotId].selected.video,startMs:500,endMs:2900});
  const trimmed=await rough();
  assert.equal(trimmed.shot.speech[1].startMs+500,timing[1][0]);
  assert.equal(trimmed.shot.speech[0].offsetMs,300);
  if (!prior) assert.equal(trimmed.shot.sharedTiming[0].fullyVisible,false);
  const trimmedPcm=await decode(trimmed.url+"/play","trimmed");
  const sample = (pcm,ms)=>pcm.subarray(ms*48,(ms+400)*48);
  const trimAgreement=similarity(sample(cut,timing[1][0]),sample(trimmedPcm,timing[1][0]-500));
  assert.ok(trimAgreement>0.98);

  const selectedVideo=ep.shots[shotId].selected.video;
  const trim=async(endMs)=>api(root+"/shots/"+shotId+"/trim",{...stamp(),episodeId:ep.id,videoVersionId:selectedVideo,startMs:0,endMs});
  ep=await trim(3000);
  const captions=[{startMs:100,endMs:1100,text:"站台广播"}];
  ep=await api(path+"/shot-edits",{...stamp(),operations:[{op:"update",shotId,fields:{subtitles:captions}}]});
  const authored=await rough();
  assert.equal(authored.shot.sharedTiming,undefined);
  assert.deepEqual(authored.shot.subtitles,captions);
  const [one,two,last]=ep.shots[shotId].revision.lines;
  const lines=[{...one,text:"妈"},{...two,text:"走吧。"},{text:"嘘",speakerAssetId:one.speakerAssetId,gapMs:200},last];
  ep=await api(path+"/shot-edits",{...stamp(),operations:[{op:"update",shotId,fields:{durationMs:4000,subtitles:[],lines}}]});
  ep=await trim(4000);
  const triple=await rough();
  if (prior || process.argv.includes("--v91")) assert.equal(triple.shot.sharedTiming,undefined);
  else {
    assert.equal(triple.shot.sharedTiming.length,3);
    assert.ok(triple.shot.sharedTiming.every(row=>row.naturalMs<=row.slotMs));
    assert.equal(triple.job.roughMetrics.speechCalls,3);
    const speech=triple.shot.speech;
    assert.deepEqual(speech.map(c=>[c.startMs,c.endMs]),triple.shot.subtitles.map(c=>[c.startMs,c.endMs]));
    assert.deepEqual(speech.map((c,i)=>c.startMs-(speech[i-1]?.endMs ?? 0)),[200,200,200,200]);
    assert.equal(speech[3].startMs,3200);
    const pcm=await decode(triple.url+"/play","triple");
    assert.ok(similarity(raw.subarray(2400,34000),pcm.subarray(3200*48+2400,3200*48+34000))>0.99);
    const change=async fields=>api(path+"/shot-edits",{...stamp(),operations:[{op:"update",shotId,fields}]});
    ep=await change({framing:"全景"});
    const cached=await rough();
    assert.equal(cached.job.roughMetrics.speechCalls,0);
    assert.deepEqual(cached.shot.sharedTiming,triple.shot.sharedTiming);
    const revised=ep.shots[shotId].revision.lines.map((row,i)=>i===0 ? {...row,text:"上车时记得把车票带上。"} : row);
    ep=await change({lines:revised});
    const over=await rough();
    assert.ok(over.shot.sharedTiming.some(row=>row.naturalMs>row.slotMs));
    if (browser) {
      const page=await browser.newPage();await page.goto(origin+"/?project="+project.id+"&episode="+ep.id);
      await page.getByRole("button",{name:"播放有声粗剪",exact:true}).first().click();
      await page.getByRole("button",{name:"带整组对白给导演改词"}).click();
      const field=page.getByLabel("制作目标");
      const goal=await field.inputValue();
      for (const row of revised.slice(0,3)) assert.ok(goal.includes(row.text));
      assert.ok(goal.includes("2400 毫秒"));
      assert.equal(await field.evaluate(el=>el.form.elements.videoLimit.value),"");
      const posted=page.waitForResponse(response=>response.url()===origin+path+"/drafts" && response.request().method()==="POST");
      await page.getByRole("button",{name:"分析剧情修改"}).click();
      const request=await (await posted).json();
      for(let i=0;i<6;i++) await app.production.runOne();
      const endpoint=root+"/drafts/"+request.draftId;
      const proposal=await api(endpoint);
      assert.equal(proposal.decision,"propose",JSON.stringify(proposal));
      const version={...stamp(),draftRevisionId:proposal.draftRevisionId};
      const h=await api(endpoint+"/audition",version);await app.production.runOne(true);
      const tested=await api(root+"/tasks/"+h.taskId);
      assert.ok(tested.sharedTiming.before.some(r=>r.naturalMs>r.slotMs));
      assert.equal(tested.sharedTiming.after.filter(r=>r.slotMs>=r.naturalMs).length,3);
      const preview=await decode(root+"/exports/"+h.taskId+"/play?take=after","joint-preview");
      ep=await api(endpoint+"/apply",version);
      const film=await rough();
      assert.deepEqual(film.shot.sharedTiming,tested.sharedTiming.after);
      const final=await decode(film.url+"/play","joint-film");
      assert.ok(similarity(preview,final)>0.99);
      console.log("联合改词采用",JSON.stringify({calls:proposal.trace.length,correlation:similarity(preview,final)}));
    }
    // Two separately timed runs must preserve the selected recording between them.
    ep=await change({lines:[revised[0],revised[1],last,revised[2],{text:"啊？",speakerAssetId:one.speakerAssetId,gapMs:100}]});
    const separated=await rough();
    const groups=Map.groupBy(separated.shot.sharedTiming,r=>r.group);
    assert.equal(groups.size,2);
    for (const rows of groups.values()) assert.equal(rows.reduce((s,r)=>s+r.beforeMs-r.slotMs,0),0);
    const anchor=separated.shot.speech.find(row=>row.recordingId);
    const before=separated.shot.sharedTiming.slice(0,2);
    assert.equal(anchor.startMs,600+before.reduce((s,r)=>s+r.beforeMs,0));
    const anchoredPcm=await decode(separated.url+"/play","separated");
    assert.ok(similarity(raw.subarray(2400,34000),anchoredPcm.subarray(anchor.startMs*48+2400,anchor.startMs*48+34000))>0.99);
    ep=await change({audioMode:"selectedVoice",lines:revised.slice(0,3)});
    const newScene=await rough();
    console.log("全部待录镜头实测行数",newScene.shot.sharedTiming?.length ?? 0);
    console.log("全部待录镜头",JSON.stringify(newScene.shot.speech.map(c=>[c.text,c.startMs,c.endMs])));
  }
  const tripleSlots=triple.shot.speech.slice(0,3).map(c=>c.slotMs);
  assert.equal(tripleSlots.reduce((a,b)=>a+b),2400);
  console.log(JSON.stringify({prior,family,tripleSlots,tripleOverruns:(await api(triple.url+"/manifest")).recordingPriority.map(c=>[c.text,c.naturalMs,c.slotMs]),trimAgreement,original:original.shot.sharedTiming,adopted:adopted.shot.sharedTiming,timing,
    cachedSpeechCalls:reused.job.roughMetrics.speechCalls,directorFixtureCalls:directorCalls,
    agreement:similarity(take,cut),thirdRecording:similarity(raw.subarray(2400,34000),cut.subarray(2200*48+2400,2200*48+34000)),
    secondStartAfterTrimSourceMs:trimmed.shot.speech[1].startMs+500},null,2));
} finally {await browser?.close();await app.close();await rm(dir,{recursive:true,force:true});}
