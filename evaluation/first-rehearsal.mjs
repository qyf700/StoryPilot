import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {copyFile,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp} from "../src/server.mjs";

const previous=process.argv.includes("--v92");
const automatic=process.argv.includes("--auto-source");
const v93=process.argv.includes("--v93");
const withBrowser=process.argv.includes("--browser");
const dir=await mkdtemp(join(tmpdir(),"storypilot-first-voice-"));
let browser;
const model={info:{ready:true},async generate(_,input){
  const history=input.observations;
  if (!history.length) return {tool:"inspect_shots",args:{shotNumbers:[1]}};
  if (history.some(row=>row.tool==="check_patch" && row.result.ok)) return {tool:"finish",args:{decision:"propose",message:"保留画面，缩短对白。"}};
  const shot=history[0].result.shots[0];
  const lines=shot.revision.lines.map((row,i)=>i===0 ? {...row,text:"带上票。"} : row);
  return {tool:"check_patch",args:{label:"改词",operations:[{op:"update",shotId:shot.shotId,fields:{lines}}]}};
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
  const project=await api("/api/projects",{title:"第一次桌读",format:"comic"});
  const root="/api/projects/"+project.id+"/production";
  for (const withVideo of automatic ? [true] : [false,true]) {
    const texts=["上车时记得把车票带上。","走吧。","嘘"];
    let ep=await api(root+"/episodes",{title:withVideo ? "已选视频" : "分镜卡",scriptText:"小陈在站台催同伴上车。"});
    const path=root+"/episodes/"+ep.id;
    const stamp=()=>({baseEpisodeRevisionId:ep.episodeRevisionId});
    const person=await api(path+"/assets",{...stamp(),category:"character",name:"小陈"});
    ep=await api(path);
    ep=await api(path+"/shot-edits",{...stamp(),operations:[{op:"insert",fields:{title:"站台",action:"车门将闭。",durationMs:4000,
      ...(withVideo && !automatic && {audioMode:"selectedVoice"}),lines:texts.map(text=>({text,speakerAssetId:person.asset.id,gapMs:200}))}}]});
    const shotId=ep.order[0];
    const sourceFile=new URL("../scripts/demo-media/placeholder.mp4",import.meta.url);
    async function selectVideo(bytes) {
      const form=new FormData();
      for(const [k,v] of Object.entries({...stamp(),slot:"video",targetId:shotId})) form.set(k,v);
      form.set("file",new Blob([bytes],{type:"video/mp4"}),"clip.mp4");
      const media=await api(path+"/uploads",form);
      ep=await api(root+"/shots/"+shotId+"/selection",{...stamp(),slot:"video",mediaVersionId:media.id});
      return media.id;
    }
    const silentId=withVideo && await selectVideo(await readFile(sourceFile));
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

    if (automatic) {
      const voicedFile=join(dir,"source-with-sound.mp4");
      execFileSync("ffmpeg",["-v","error","-i",sourceFile.pathname,"-f","lavfi","-i","aevalsrc=0.2*sin(2*PI*(460*t+47*t*t)):s=24000:d=4",
        "-map","0:v","-map","1:a","-t","4","-c:v","copy","-c:a","aac",voicedFile]);
      await selectVideo(await readFile(voicedFile));
      const duplicate=await Promise.all([api(path+"/rough-cuts",stamp()),api(path+"/rough-cuts",stamp())]);
      assert.equal(duplicate[0].id,duplicate[1].id);
      const voiced=await rough(), output=await decode(voiced.url+"/play","voiced");
      const input=execFileSync("ffmpeg",["-v","error","-i",voicedFile,"-map","0:a","-ac","1","-ar","24000","-f","s16le","pipe:1"]);
      const correlation=similarity(input.subarray(24000,144000),output.subarray(24000,144000));
      assert.ok(correlation>0.99);
      assert.equal(voiced.job.roughMetrics.speechCalls,0);
      if (v93) {
        assert.equal(voiced.shot.sourceVoiceChoice,undefined);
        const unavailable=await fetch(origin+voiced.url+"/source-voice",{method:"POST",
          headers:{"content-type":"application/json"},body:JSON.stringify({...stamp(),shotId})});
        assert.equal(unavailable.status,404);
      } else {
        assert.equal(voiced.shot.sourceVoiceChoice,true);
        const route=voiced.url+"/source-voice";
        const [first,repeated]=await Promise.all([api(route,{...stamp(),shotId}),api(route,{...stamp(),shotId})]);
        assert.equal(first.id,repeated.id);
        const draftPath=root+"/drafts/"+first.id, version={...stamp(),draftRevisionId:first.draftRevisionId};
        let page;
        if (withBrowser) {
          const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
          browser??=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
          page=await browser.newPage();await page.goto(origin+"/?project="+project.id+"&episode="+ep.id);
          await page.getByRole("button",{name:"播放有声粗剪",exact:true}).first().click();
          const started=page.waitForResponse(r=>r.url()===origin+draftPath+"/audition");
          await page.getByRole("button",{name:"对听原声与逐句配音",exact:true}).click();await started;
        }
        const pair=await api(draftPath+"/audition",version);
        assert.ok(pair.sourceComparison);
        await app.production.runOne(true);
        const pathToTake=root+"/exports/"+pair.taskId+"/play?take=";
        const before=await decode(pathToTake+"before","source-before");
        const after=await decode(pathToTake+"after","source-after");
        assert.ok(similarity(before,output)>0.999);
        assert.ok(Math.abs(similarity(after,output))<0.2);
        assert.equal((await api(path)).episodeRevisionId,ep.episodeRevisionId);
        if (page) {
          await page.reload();
          await page.getByRole("button",{name:"对听原稿与候选",exact:true}).click();
          await page.getByRole("heading",{name:"当前粗剪 · 视频原声"}).waitFor();
          await page.keyboard.press("Escape");
          const applied=page.waitForResponse(r=>r.url()===origin+draftPath+"/apply");
          await page.getByRole("button",{name:"应用草案",exact:true}).click();
          assert.equal((await applied).status(),200);
          ep=await api(path);await page.close();
        } else ep=await api(draftPath+"/apply",version);
        assert.equal(ep.shots[shotId].revision.audioMode,"selectedVoice");
        const adopted=await rough(), actual=await decode(adopted.url+"/play","source-adopted");
        assert.ok(similarity(after,actual)>0.999);
        assert.equal(adopted.job.roughMetrics.speechCalls,0);
        const refused=await fetch(origin+route,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...stamp(),shotId})});
        assert.equal(refused.status,409);
        console.log(JSON.stringify({beforeMatch:similarity(before,output),candidateToOriginal:similarity(after,output),
          candidateToAdopted:similarity(after,actual),additionalSynthesis:adopted.job.roughMetrics.speechCalls,staleStatus:refused.status}));
        ep=await api(path+"/shot-edits",{...stamp(),operations:[{op:"update",shotId,fields:{audioMode:null}}]});
      }
      ep=await api(root+"/shots/"+shotId+"/selection",{...stamp(),slot:"video",mediaVersionId:silentId});
      console.log(JSON.stringify({sourceTrack:"present",sourceCorrelation:correlation,localReads:voiced.job.roughMetrics.speechCalls,duplicateTasks:0}));
    }
    const initial=await rough();
    const frames=initial.shot.speech;
    const gaps=frames.map((cue,i)=>cue.startMs-(frames[i-1]?.endMs ?? 0));
    assert.deepEqual(gaps,(previous || v93) ? [0,0,0] : [200,200,200]);
    assert.deepEqual(frames.map(c=>[c.startMs,c.endMs,c.text]),initial.shot.subtitles.map(c=>[c.startMs,c.endMs,c.text]));
    const pcm=await decode(initial.url+"/play","first");
    const streams=JSON.parse(execFileSync("ffprobe",["-v","error","-show_entries","stream=codec_type","-of","json",join(dir,"first.mp4")])).streams;
    assert.deepEqual(streams.map(x=>x.codec_type),["video","audio","subtitle"]);
    const embedded=execFileSync("ffmpeg",["-v","error","-i",join(dir,"first.mp4"),"-map","0:s","-f","srt","pipe:1"],{encoding:"utf8"});
    const stampSrt=ms=>"00:00:"+String(Math.floor(ms/1000)).padStart(2,"0")+","+String(ms%1000).padStart(3,"0");
    const peakAmplitude=(from,to)=>{
      let peak=0;
      for(let byte=from*48;byte<to*48;byte+=2) peak=Math.max(peak,Math.abs(pcm.readInt16LE(byte)));
      return peak;
    };
    for (const cue of frames) {
      assert.ok(embedded.includes(stampSrt(cue.startMs)+" --> "+stampSrt(cue.endMs)));
      assert.ok(peakAmplitude(cue.startMs,cue.endMs)>500);
    }
    const peaks=previous || v93 ? [] : frames.map(c=>peakAmplitude(c.startMs-170,c.startMs-30));
    console.log(JSON.stringify({withVideo,gaps,slots:frames.map(c=>c.endMs-c.startMs),measured:initial.shot.sharedTiming?.length ?? 0,speechCalls:initial.job.roughMetrics.speechCalls,peaks}));
    if(previous || v93) continue;
    if(!withVideo && process.argv.includes("--save-demo")) {
      await copyFile(join(dir,"first.mp4"),new URL("../examples/first-rehearsal-before.mp4",import.meta.url));
    }
    assert.ok(peaks.every(peak=>peak<20));
    assert.ok(initial.shot.sharedTiming.some(row=>row.naturalMs>row.slotMs));
    assert.equal(initial.job.roughMetrics.speechCalls,3);
    const formDraft={...stamp(),type:"revision",request:"保留分镜，缩短台词",lockedShotIds:[shotId],pictureOnlyShotIds:[shotId]};
    let handle;
    if(withBrowser){
      const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
      browser??=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
      const page=await browser.newPage();
      await page.goto(origin+"/?project="+project.id+"&episode="+ep.id);
      await page.getByRole("button",{name:"播放有声粗剪",exact:true}).first().click();
      await page.getByRole("button",{name:"带整组对白给导演改词"}).click();
      assert.ok((await page.getByLabel("制作目标").inputValue()).includes("3400 毫秒"));
      const posted=page.waitForResponse(r=>r.url()===origin+path+"/drafts" && r.request().method()==="POST");
      await page.getByRole("button",{name:"分析剧情修改"}).click();
      handle=await (await posted).json();
      await page.close();
    } else handle=await api(path+"/drafts",formDraft);
    for(let i=0;i<6;i++) await app.production.runOne();
    const draftPath=root+"/drafts/"+handle.draftId;
    const proposal=await api(draftPath);
    assert.equal(proposal.decision,"propose",JSON.stringify(proposal));
    const ver={...stamp(),draftRevisionId:proposal.draftRevisionId};
    const h=await api(draftPath+"/audition",ver);await app.production.runOne(true);
    const audition=await api(root+"/tasks/"+h.taskId);
    assert.equal(audition.state,"succeeded",audition.error);
    assert.equal(audition.sharedTiming.after.filter(c=>c.naturalMs<=c.slotMs).length,3);
    const preview=await decode(root+"/exports/"+h.taskId+"/play?take=after","audition");
    ep=await api(draftPath+"/apply",ver);
    const reel=await rough(), adopted=await decode(reel.url+"/play","adopted");
    assert.deepEqual(reel.shot.sharedTiming,audition.sharedTiming.after);
    const agreement=similarity(preview,adopted);
    assert.ok(agreement>0.99);
    assert.equal(reel.job.roughMetrics.speechCalls,0);
    if(!withVideo && process.argv.includes("--save-demo")) {
      await copyFile(join(dir,"adopted.mp4"),new URL("../examples/first-rehearsal-adopted.mp4",import.meta.url));
    }
    if(withVideo) {
      ep=await api(path+"/shot-edits",{...stamp(),operations:[{op:"update",shotId,fields:{audioMode:null}}]});
      const auto=await rough();
      console.log("无音轨视频切回自动模式",JSON.stringify(auto.shot.speech.map((c,i,a)=>c.startMs-(a[i-1]?.endMs ?? 0))));
    }
    if(automatic){
      // Do not infer a missing track from quiet samples. An actual silent track is a valid authored choice.
      const file=join(dir,"quiet-source.mp4");
      execFileSync("ffmpeg",["-v","error","-i",sourceFile.pathname,"-f","lavfi","-i","anullsrc=r=24000:cl=mono",
        "-map","0:v","-map","1:a","-t","4","-c:v","copy","-c:a","aac",file]);
      await selectVideo(await readFile(file));
      const quiet=await rough(), quietPcm=await decode(quiet.url+"/play","quiet");
      assert.equal(quiet.job.roughMetrics.speechCalls,0);assert.ok(quietPcm.every(b=>b===0));
      const cold=await api(root+"/episodes",{title:"从剧本开始",scriptText:"小陈：上车时记得把车票带上。\n小陈：走吧。\n小陈：嘘"});
      const coldPath=root+"/episodes/"+cold.id;
      await api(coldPath+"/rough-cuts",{baseEpisodeRevisionId:cold.episodeRevisionId});await app.production.runOne(true);
      const board=await api(coldPath);
      console.log(JSON.stringify({coldShots:board.order.length,characters:Object.values(board.assets).filter(a=>a.category==="character").length,
        editableLines:board.order.reduce((n,key)=>n+board.shots[key].revision.lines.length,0)}));
    }
    console.log(JSON.stringify({withVideo,agreement,adoptedFits:3,directorFixtureTurns:proposal.trace.length,cachedSpeechCalls:reel.job.roughMetrics.speechCalls}));
  }
} finally {await browser?.close();await app.close();await rm(dir,{recursive:true,force:true});}
