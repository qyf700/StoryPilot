import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp} from "../src/server.mjs";

const prior=process.argv.includes("--prior");
const dir=await mkdtemp(join(tmpdir(),"storypilot-partial-"));
const app=createApp({dbPath:join(dir,"test.db"),mediaDirectory:dir,workerInterval:0,accessConfig:{},
  model:{info:{ready:false}},provider:{ready:false}});
const report={renders:0,expectedTakes:0,matchedTakes:0,localReads:0,completedTakes:0};
let browser;
const wave=(i,j)=>Math.round(6000*Math.sin(2*Math.PI*((310+170*i)*j/24000+165*(j/24000)**2)));
const fixtures=[0,1,2].map(i=>{
  const pcm=Buffer.alloc(19200*2);
  for(let j=0;j<19200;j++) pcm.writeInt16LE(wave(i,j),j*2);
  return execFileSync("ffmpeg",["-v","error","-f","s16le","-ar","24000","-ac","1","-i","pipe:0","-f","wav","pipe:1"],{input:pcm});
});
function measured(pcm,i,trim) {
  let dot=0,xx=0,yy=0;
  const start=(200+i*1000-trim)*24;
  for(let j=7200;j<12000;j++){
    const x=wave(i,j),y=pcm.readInt16LE((start+j)*2);
    dot+=x*y;xx+=x*x;yy+=y*y;
  }
  return dot/Math.sqrt(xx*yy)>0.96;
}
try {
  app.server.listen(0,"127.0.0.1");await once(app.server,"listening");
  const origin="http://127.0.0.1:"+app.server.address().port;
  const api=async(path,data)=>{
    const form=data instanceof FormData;
    const r=await fetch(origin+path,data && {method:"POST",headers:form?{}:{"Content-Type":"application/json"},body:form?data:JSON.stringify(data)});
    const result=await r.json();assert.ok(r.ok,JSON.stringify(result));return result;
  };
  const project=await api("/api/projects",{title:"逐句补录",format:"comic"});
  const root="/api/projects/"+project.id+"/production";
  const clip=await readFile(new URL("../scripts/demo-media/placeholder.mp4",import.meta.url));
  for (const missing of [[0],[1],[2],[0,2]]) {
    let e=await api(root+"/episodes",{title:"录音排练",scriptText:"他打开车门。"});
    const path=root+"/episodes/"+e.id;
    const {asset}=await api(path+"/assets",{baseEpisodeRevisionId:e.episodeRevisionId,category:"character",name:"小陈"});
    e=await api(path);
    e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"insert",fields:{
      title:"上车",action:"他打开车门。",durationMs:3000,lines:["别动。","看我。","走吧。"].map(text=>({speakerAssetId:asset.id,text,gapMs:200}))}}]});
    const key=e.order[0], lines=e.shots[key].revision.lines;
    async function select(slot,targetId,bytes,name,mime) {
      const form=new FormData();
      for(const [field,value] of Object.entries({slot,targetId,baseEpisodeRevisionId:e.episodeRevisionId}))form.set(field,value);
      form.set("file",new Blob([bytes],{type:mime}),name);
      const media=await api(path+"/uploads",form);
      e=await api(root+"/shots/"+key+"/selection",{slot,lineId:slot==="speech"?targetId:undefined,mediaVersionId:media.id,baseEpisodeRevisionId:e.episodeRevisionId});
      return media.id;
    }
    async function render() {
      const job=await api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId});
      assert.equal((await api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId})).id,job.id);
      await app.production.runOne(true);
      const result=await api(root+"/tasks/"+job.id);
      assert.equal(result.state,"succeeded",result.error);
      const url=root+"/exports/"+job.id;
      const m=await api(url+"/manifest");
      const r=await fetch(origin+url+"/play");assert.equal(r.status,200);
      const file=join(dir,"reel.mp4");await writeFile(file,Buffer.from(await r.arrayBuffer()));
      const pcm=execFileSync("ffmpeg",["-v","error","-i",file,"-map","0:a","-ar","24000","-ac","1","-f","s16le","pipe:1"]);
      return {shot:m.shots[0],pcm,calls:result.roughMetrics.speechCalls};
    }
    const video=await select("video",key,clip,"clip.mp4","video/mp4");
    for(const [i,line] of lines.entries()) if(!missing.includes(i)) await select("speech",line.id,fixtures[i],"tone.wav","audio/wav");
    for(const trim of [0,300]) {
      if(trim) e=await api(root+"/shots/"+key+"/trim",{episodeId:e.id,baseEpisodeRevisionId:e.episodeRevisionId,videoVersionId:video,startMs:trim,endMs:2800});
      const {shot,pcm,calls}=await render();
      report.renders++;report.localReads+=calls;
      if(!prior){
        assert.deepEqual(shot.pendingVoices.map(v=>v.lineId),missing.map(i=>lines[i].id));
        assert.deepEqual(shot.pendingVoices.map(v=>v.startMs),missing.map(i=>200+1000*i));
        assert.equal(calls,missing.length);
      }
      for(const i of [0,1,2]){
        const match=measured(pcm,i,trim);
        if(!missing.includes(i)){report.expectedTakes++;report.matchedTakes+=Number(match);if(!prior)assert.ok(match);}
        else if(!prior){
          const begin=Math.max(0,200+1000*i-trim)*24;
          const end=(1000+1000*i-trim)*24;
          let peak=0;for(let j=begin;j<Math.min(end,pcm.length/2);j++)peak=Math.max(peak,Math.abs(pcm.readInt16LE(j*2)));
          assert.ok(!match && peak>500,"缺录行应有临时对白");
        }
      }
      if(!browser && !prior && process.argv.includes("--browser")){
        const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE??"playwright");
        browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
        const page=await browser.newPage();await page.goto(origin+"/?project="+project.id+"&episode="+e.id);
        await page.getByRole("button",{name:"播放有声粗剪",exact:true}).first().click();
        await page.getByText("部分配音镜头待补录（1 句）").click();
        await page.getByText(/第 1 镜 · 别动。 · 原片 0.20–1.00 秒/).waitFor();
        await page.locator("dialog video").evaluate(v=>v.play());
      }
    }
    if(!prior && missing.length===2){
      async function edit(updated){
        e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"update",shotId:key,fields:{lines:updated}}]});
      }
      await edit(lines.map((line,i)=>i===2 ? {...line,text:"走吧，我们出发。"} : line));
      const {shot}=await render();
      const windows=shot.pendingVoices.map(v=>v.endMs-v.startMs);
      assert.ok(windows[1]>windows[0]);
      assert.equal(windows[0]+windows[1],1600);
      await edit(lines.map((line,i)=>i===0 ? {...line,gapMs:2800} : line));
      await assert.rejects(api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId}),/剩余时长不足/);
      await edit(lines);
    }
    for(const i of missing)await select("speech",lines[i].id,fixtures[i],"tone.wav","audio/wav");
    const full=await render();assert.equal(full.calls,0);assert.ok(!full.shot.pendingVoices?.length);
    for(const i of [0,1,2]){assert.ok(measured(full.pcm,i,300));report.completedTakes++;}
    if(!prior && missing.length===1 && missing[0]===1){
      const changed=lines.map((line,i)=>i===1 ? {...line,text:"别回来。"} : line);
      changed.push({text:"把门关好。",speakerAssetId:asset.id,gapMs:0});
      e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"update",shotId:key,fields:{durationMs:4500,lines:changed}}]});
      const {shot,pcm}=await render();
      assert.deepEqual(shot.pendingVoices.map(v=>[v.needsRetake,v.visible]),[[true,true],[false,false]]);
      assert.ok(measured(pcm,0,300) && measured(pcm,2,300));
      assert.ok(!measured(pcm,1,300));
    }
  }
  console.log(JSON.stringify(report));
} finally {await browser?.close();await app.close();await rm(dir,{recursive:true,force:true});}
