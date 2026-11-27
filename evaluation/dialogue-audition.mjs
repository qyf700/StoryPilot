import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server.mjs";

// Run unchanged against v80 with --baseline. No remote service is used.
process.env.STORYPILOT_VOICE_PRESETS = JSON.stringify([{id:"test",label:"本地评测"}]);
const missingTarget=process.argv.includes("--unrecorded-target");
const priorTarget=process.argv.includes("--prior-target");
const ranked=[], measuredMissing=[];
const partial=missingTarget || process.argv.includes("--partial-audition");
const priorPartial=process.argv.includes("--prior-partial");
const adoptedAgreement=[];
const recorded=process.argv.includes("--recorded");
const borrowMix=process.argv.includes("--borrow-mix");
const episodeMix=borrowMix || process.argv.includes("--episode-mix");
const priorMix=process.argv.includes("--prior-mix");
const mixes=[];
function correlation(a,b) {
  let dot=0,aa=0,bb=0;
  for (let i=0;i<a.length;i+=2) {
    const x=a.readInt16LE(i),y=b.readInt16LE(i);
    dot+=x*y;aa+=x*x;bb+=y*y;
  }
  return dot/Math.sqrt(aa*bb) || 0;
}
const oldAudio=process.argv.includes("--prior-recordings");
const pacingTest=process.argv.includes("--pacing");
const priorPacing=process.argv.includes("--prior-pacing");
const pacingChecks=[];
const recordingChecks={original:0,retained:0,gaps:0};
function tone(i,t) {
  return Math.round(5700*Math.sin(2*Math.PI*((330+i*210)*t+190*t*t)));
}
function recording(i) {
  const pcm=Buffer.alloc(19200*2);
  for(let j=0;j<19200;j++) pcm.writeInt16LE(tone(i,j/24000),j*2);
  return execFileSync("ffmpeg",["-loglevel","error","-f","s16le","-ar","24000","-ac","1","-i","pipe:0","-f","wav","pipe:1"],{input:pcm});
}
function matchesTone(pcm,line,trimMs) {
  let dot=0,x2=0,y2=0;
  for(let j=9600;j<14400;j++) {
    const x=tone(line,j/24000),y=pcm.readInt16LE(((200+1000*line-trimMs)*24+j)*2);
    dot+=x*y;x2+=x*x;y2+=y*y;
  }
  return dot/Math.sqrt(x2*y2) > 0.96;
}
const splitTest=process.argv.includes("--caption-split");
const rewriteTest=process.argv.includes("--rewrite");
const priorRewrite=process.argv.includes("--prior-rewrite");
const measuredRewrites=[];
let rewriteCalls=0,negativeCalls=0,negativeText;
const browserTest=process.argv.includes("--browser");
const baseline=process.argv.includes("--baseline");
const report={cases:0,playablePairs:0,matchingPictures:0,differentVoices:0,applied:0,discarded:0,mediaSubmissions:0};
let scenario, browser;
const finish=(decision,message,candidateId)=>({tool:"finish",args:{decision,message,candidateId}});
const model={info:{ready:true},async generate(_,input) {
  if (input.type==="speak_with_caption") {
    if (negativeText) {negativeCalls++;return {text:negativeText};}
    rewriteCalls++;
    return {text:input.text.includes("账") ? "咦" : "哦"};
  }
  if (input.type==="shorten_dialogue") {
    if (negativeText) {negativeCalls++;return {text:negativeText};}
    rewriteCalls++;
    assert.ok(input.targetMs===800 && input.naturalMs>input.targetMs);
    return {text:input.text.includes("账") ? "少一笔。" : "明天的票。"};
  }
  const history=input.observations;
  if (!history.length) return {tool:"inspect_shots",args:{shotNumbers:[1,2]}};
  const choices=history.flatMap(row=>row.result.candidate ?? []);
  if (choices.length<2) {
    const visual=choices.length===0;
    const shot=history[0].result.shots[scenario.index];
    const fields=visual ? {action:"重新拍摄窗外。"} : {lines:shot.revision.lines.map((row,i)=>recorded && i!==1 ? row : {...row,text:scenario.line})};
    return {tool:"check_patch",args:{label:visual ? "重拍" : "独立轨",operations:[{op:"update",shotId:shot.shotId,fields}]}};
  }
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
      operations:["她递出纸条。","他转向时钟。"].map((action,i)=>({op:"insert",fields:{title:action,action,...(missingTarget && {durationMs:3000}),lines:(recorded ? ["等等。",missingTarget ? (i ? "少一笔。" : "我们必须赶上明天最早的那班车。") : "是这张吗？","走吧。"] : ["原台词"]).map(text=>({speakerAssetId:person.asset.id,text,gapMs:recorded ? 200 : 0}))}}))});
    for (const key of e.order) {
      const form = new FormData();
      for (const [field,value] of Object.entries({slot:"video",targetId:key,baseEpisodeRevisionId:e.episodeRevisionId})) form.set(field,value);
      form.set("file",clip,"sample.mp4");
      const media = await api(path+"/uploads",form);
      e = await api(root+"/shots/"+key+"/selection",{slot:"video",mediaVersionId:media.id,baseEpisodeRevisionId:e.episodeRevisionId});
      if (recorded) {
        for (const [i,row] of e.shots[key].revision.lines.entries()) {
          if(partial && i===(missingTarget ? 1 : 2)) continue;
          const upload=new FormData();
          for (const [field,value] of Object.entries({slot:"speech",targetId:row.id,baseEpisodeRevisionId:e.episodeRevisionId})) upload.set(field,value);
          upload.set("file",new Blob([recording(i)],{type:"audio/wav"}),"take.wav");
          const voice=await api(path+"/uploads",upload);
          e=await api(root+"/shots/"+key+"/selection",{slot:"speech",lineId:row.id,mediaVersionId:voice.id,baseEpisodeRevisionId:e.episodeRevisionId});
        }
        if (e.order.indexOf(key)) e=await api(root+"/shots/"+key+"/trim",{episodeId:e.id,videoVersionId:media.id,
          baseEpisodeRevisionId:e.episodeRevisionId,startMs:500,endMs:2900});
      }
    }
    let rankedPage;
    if(missingTarget){
      async function rough(){
        const job=await api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId});
        await app.production.runOne(true);
        const task=await api(root+"/tasks/"+job.id);
        assert.equal(task.state,"succeeded",task.error);
        const manifest=await api(root+"/exports/"+job.id+"/manifest");
        return {risks:manifest.recordingPriority??[],calls:task.roughMetrics.speechCalls};
      }
      const first=await rough();
      e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"update",shotId:e.order[0],fields:{framing:"中景"}}]});
      const again=await rough();
      assert.deepEqual(again.risks,first.risks);assert.equal(again.calls,0);
      ranked.push(first.risks.map(row=>[row.shotNumber,row.naturalMs,row.slotMs]));
      if(priorTarget) assert.equal(first.risks.length,0);
      else {
        assert.equal(first.risks.length,2);assert.equal(first.risks[0].shotNumber,1);
        assert.ok(first.risks[0].naturalMs>first.risks[1].naturalMs);
        if(browserTest && !browser){
          const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
          browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
          rankedPage=await browser.newPage();await rankedPage.goto(origin+"/?project="+project.id+"&episode="+e.id);
          await rankedPage.getByRole("button",{name:"播放有声粗剪",exact:true}).first().click();
          await rankedPage.getByRole("button",{name:"带入导演改词目标"}).first().click();
          assert.match(await rankedPage.getByLabel("制作目标").inputValue(),/800 毫秒/);
        }
      }
    }
    let adoptedPcm;
    for (const index of [0,1]) {
      scenario={index,line};
      report.cases++;
      const key=e.order[index],locks={lockedShotIds:[key],pictureOnlyShotIds:[key]};
      let draft;
      if(rankedPage && index===0){
        const response=rankedPage.waitForResponse(r=>r.url()===origin+path+"/drafts" && r.request().method()==="POST");
        await rankedPage.getByRole("button",{name:"分析剧情修改"}).click();
        draft=await runDraft(root,await (await response).json());
        assert.equal(draft.maxVideoRegenerations,0);
      } else draft=await runDraft(root,await api(path+"/drafts",{type:"revision",request:"原画面上改一句对白。",baseEpisodeRevisionId:e.episodeRevisionId,maxVideoRegenerations:1,...locks}));
      assert.equal(draft.decision,"propose");
      const endpoint=root+"/drafts/"+draft.id;
      const stamp={baseEpisodeRevisionId:e.episodeRevisionId,draftRevisionId:draft.draftRevisionId};
      if (baseline) {
        const response=await fetch(origin+endpoint+"/audition",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(stamp)});
        assert.equal(response.status,404);
        continue;
      }
      let page;
      if(rankedPage && index===0){page=rankedPage;await page.reload();await page.getByRole("button",{name:"生成本镜对白试听"}).click();}
      else if (browserTest && report.cases===1) {
        const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
        browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
        page=await browser.newPage();
        await page.goto(origin+"/?project="+project.id+"&episode="+e.id);
        await page.getByRole("button",{name:"生成本镜对白试听"}).click();
      }
      let [pair,duplicate]=await Promise.all([api(endpoint+"/audition",stamp),api(endpoint+"/audition",stamp)]);
      assert.deepEqual(pair,duplicate);
      assert.equal((await api(path+"/tasks")).filter(t=>t.kind==="dialogue-audition" && t.draftId===draft.id).length,1);
      await app.production.runOne(true);
      let job=await api(root+"/tasks/"+pair.taskId);
      assert.equal(job.state,"succeeded",job.error);
      if(missingTarget){
        measuredMissing.push(job.pacing?.naturalMs??null);
        if(priorTarget){assert.equal(job.pacing,undefined);await api(endpoint+"/discard",{});continue;}
      }
      if(partial && !priorPartial && page && !pacingTest){
        // The previous release persisted an audition handle without mix counts.
        app.db.prepare("UPDATE production_drafts SET doc=json_remove(doc,'$.audition.voiceMix') WHERE id=?").run(draft.id);
        await page.reload();
        await page.getByRole("button",{name:"用已选录音重新试听"}).click();
        const fresh=await api(endpoint+"/audition",{...stamp,refreshMix:true});
        assert.notEqual(fresh.taskId,pair.taskId);
        const historical=await fetch(origin+root+"/exports/"+pair.taskId+"/play?take=before");
        assert.equal(historical.status,200);await historical.arrayBuffer();
        await app.production.runOne(true);
        pair=fresh;
        job=await api(root+"/tasks/"+pair.taskId);
        assert.equal(job.state,"succeeded",job.error);
        assert.equal((await api(path+"/tasks")).filter(t=>t.kind==="dialogue-audition" && t.draftId===draft.id).length,2);
      }
      if(partial && !priorPartial) assert.deepEqual(pair.voiceMix,{before:{recorded:2,temporary:1},after:{recorded:missingTarget ? 2 : 1,temporary:missingTarget ? 1 : 2}});
      const comparePacing=pacingTest && !priorPacing && !rewriteTest;
      if (pacingTest) {
        const extra=await fetch(origin+root+"/exports/"+pair.taskId+"/play?take=borrow");
        if (priorPacing) {assert.equal(extra.status,400);assert.equal(job.pacing,undefined);}
        else {
          assert.equal(extra.status,200);
          assert.equal(job.pacing.slotMs,800);
          assert.equal(job.pacing.borrowMs,200);
          assert.ok(job.pacing.naturalMs>1000);
          pacingChecks.push(job.pacing);
        }
        await extra.arrayBuffer();
      }
      if (page) {
        await page.reload();
        await page.getByRole("button",{name:"对听原稿与候选"}).click();
        if (recorded && !oldAudio) await page.locator("dialog").getByText(partial ? /原稿：已选录音 2 句，临时朗读 1 句/ : /原稿：已选录音/).waitFor();
        const players=page.locator("dialog video");
        for (let i=0;i<(comparePacing ? 3 : 2);i++) await players.nth(i).evaluate(v=>v.play());
        assert.equal(await players.first().evaluate(v=>v.paused),true);
        if (comparePacing) {
          await page.getByRole("button",{name:"将借用停顿保存到草案"}).click();
          await page.locator("dialog").waitFor({state:"hidden"});
        } else await page.getByRole("button",{name:"关闭",exact:true}).click();
      }
      let shortJob;
      if (rewriteTest) {
        const keep=line.includes("账") ? "一笔" : "明天";
        const request={...stamp,taskId:pair.taskId,keep,captionSplit:splitTest};
        if (priorRewrite) {
          const res=await fetch(origin+endpoint+"/short-dialogue",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(request)});
          assert.equal(res.status,404);
        } else {
          if (page) {
            await page.getByRole("button",{name:"对听原稿与候选"}).click();
            await page.getByLabel("短稿必留词（可选）").fill(keep);
            await page.getByRole("button",{name:splitTest ? /原句留作字幕/ : /让导演写短稿/}).click();
            await page.locator("dialog").waitFor({state:"hidden"});
          }
          const requests=await Promise.all([api(endpoint+"/short-dialogue",request),api(endpoint+"/short-dialogue",request)]);
          assert.deepEqual(requests[0],requests[1]);
          await app.production.runOne();
          await app.production.runOne(true);
          shortJob=await api(root+"/tasks/"+requests[0].taskId);
          assert.equal(shortJob.state,"succeeded",shortJob.error);
          if (splitTest) {
            assert.equal(shortJob.clueCaption,line);
            assert.ok(shortJob.pacing.naturalMs<=800,JSON.stringify(shortJob.pacing));
            const captions=await fetch(origin+root+"/exports/"+shortJob.id+"/subtitles");
            assert.ok((await captions.text()).includes(line));
          } else assert.ok(shortJob.shortText.includes(keep));
          assert.ok(shortJob.pacing.naturalMs<job.pacing.naturalMs);
          measuredRewrites.push([line,job.pacing.naturalMs,shortJob.shortText,shortJob.pacing.naturalMs]);
          if (page) {
            await page.reload();await page.getByRole("button",{name:"对听原稿与候选"}).click();
            await page.locator("dialog video").last().evaluate(v=>v.play());
            if (splitTest) await page.waitForFunction(line=>[...[...document.querySelectorAll("dialog video")].at(-1).textTracks[0].cues ?? []].some(c=>c.text===line),line);
            await page.getByRole("button",{name:"将短稿保存到草案"}).click();
            await page.locator("dialog").waitFor({state:"hidden"});
          }
        }
      }
      const hashes=[];
      for (const side of (shortJob ? ["before","after","short"] : comparePacing ? ["before","after","borrow"] : ["before","after"])) {
        const res=await fetch(origin+root+"/exports/"+(side==="short" ? shortJob.id+"/play" : pair.taskId+"/play?take="+side));
        assert.equal(res.status,200);
        const filename=join(dir,side+".mp4");await writeFile(filename,Buffer.from(await res.arrayBuffer()));
        function decode(args) {
          return execFileSync("ffmpeg",["-loglevel","error","-nostdin","-i",filename,...args,"pipe:1"],{maxBuffer:16000000});
        }
        if (splitTest && side==="short") {
          const srt = decode(["-map","0:s:0","-f","srt"]).toString();
          assert.ok(srt.includes(line));
        }
        const pcm=decode(["-map","0:a:0","-ac","1","-ar","24000","-f","s16le"]);
        assert.ok(pcm.some(value=>value>0));
        if (!index && ((episodeMix && side===(borrowMix ? "borrow" : "short")) || (partial && side==="after"))) adoptedPcm=pcm;
        if (recorded) {
          const trim=index ? 500 : 0;
          const matches=[0,1,2].map(i=>matchesTone(pcm,i,trim));
          if (side==="before") recordingChecks.original+=matches.filter(Boolean).length;
          else {
            if (side==="borrow" || side==="short") assert.ok(matches[0] && (partial || matches[2]));
            else recordingChecks.retained+=Number(matches[0])+Number(matches[2]);
            assert.equal(matches[1],false);
          }
          // Check the centre of the 200 ms gap before the changed line.
          let peak=0;
          for(let i=(1050-trim)*24;i<(1150-trim)*24;i++) peak=Math.max(peak,Math.abs(pcm.readInt16LE(i*2)));
          if (peak<30 && !["borrow","short"].includes(side)) recordingChecks.gaps++;
        }
        hashes.push({audio:createHash("sha256").update(pcm).digest("hex"),video:decode(["-map","0:v:0","-f","framemd5"]).toString()});
      }
      assert.equal(hashes[0].video,hashes[1].video);report.matchingPictures++;
      assert.notEqual(hashes[0].audio,hashes[1].audio);report.differentVoices++;
      assert.deepEqual((await api(path)).shots,e.shots);report.playablePairs++;
      if (comparePacing) {
        assert.equal(hashes[2].video,hashes[1].video);
        assert.notEqual(hashes[2].audio,hashes[1].audio);
        const saved = page ? await api(endpoint) : await api(endpoint+"/borrow-pause",{...stamp,taskId:pair.taskId});
        assert.equal((await api(endpoint+"/borrow-pause",{...stamp,taskId:pair.taskId})).draftRevisionId,saved.draftRevisionId);
        stamp.draftRevisionId=saved.draftRevisionId;
        assert.ok(saved.audition.borrowed);
        const again=await api(endpoint+"/borrow-pause",{...stamp,taskId:pair.taskId});
        assert.equal(again.draftRevisionId,stamp.draftRevisionId);
        assert.equal(again.operations[0].fields.lines[2].gapMs,0);
        if (index) {
          const restored=await api(endpoint+"/borrow-pause",{...stamp,taskId:pair.taskId,keepOriginal:true});
          assert.equal(restored.operations[0].fields.lines[2].gapMs,200);
          await assert.rejects(api(endpoint+"/borrow-pause",{...stamp,taskId:pair.taskId}),/草案已更新/);
          stamp.draftRevisionId=restored.draftRevisionId;
        }
        assert.deepEqual((await api(path)).shots,e.shots);
      }
      if (shortJob) {
        assert.equal(hashes[2].video,hashes[1].video);
        assert.notEqual(hashes[2].audio,hashes[1].audio);
        const selected=page ? await api(endpoint) : await api(endpoint+"/use-short-dialogue",{...stamp,taskId:pair.taskId,shortTaskId:shortJob.id});
        const duplicate=await api(endpoint+"/use-short-dialogue",{...stamp,taskId:pair.taskId,shortTaskId:shortJob.id});
        assert.equal(duplicate.draftRevisionId,selected.draftRevisionId);
        stamp.draftRevisionId=selected.draftRevisionId;
        const lines=selected.operations[0].fields.lines;
        assert.equal(lines[1].text,shortJob.shortText);
        if (splitTest) assert.deepEqual(selected.operations[0].fields.subtitles.map(c=>[c.startMs,c.endMs,c.text]),[[200,1000,"等等。"],[1200,2000,line],[2200,partial && !missingTarget ? 5000 : 3000,"走吧。"]]);
        assert.deepEqual(lines[0],e.shots[key].revision.lines[0]);
        assert.deepEqual(lines[2],e.shots[key].revision.lines[2]);
        assert.deepEqual((await api(path)).shots,e.shots);
      }
      if (index) {
        await api(endpoint+"/discard",{});report.discarded++;
        assert.deepEqual((await api(path)).shots,e.shots);
      } else {
        if (page) {
          const response=page.waitForResponse(res=>res.url()===origin+endpoint+"/apply");
          await page.getByRole("button",{name:"应用草案",exact:true}).click();
          assert.equal((await response).status(),200);
          e=await api(path);
        } else e=await api(endpoint+"/apply",stamp);
        if (comparePacing) assert.equal(e.shots[key].revision.lines[2].gapMs,0);
        if (splitTest) assert.equal(e.shots[key].revision.subtitles[1].text,line);
        if (partial && !comparePacing && !rewriteTest) {
          const reel=await api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId});
          await app.production.runOne(true);
          const result=await fetch(origin+root+"/exports/"+reel.id+"/play");
          assert.equal(result.status,200);
          const file=join(dir,"adopted.mp4");
          await writeFile(file,Buffer.from(await result.arrayBuffer()));
          const pcm=execFileSync("ffmpeg",["-v","error","-i",file,"-map","0:a","-ac","1","-ar","24000","-f","s16le","pipe:1"]);
          const similarity=correlation(adoptedPcm,pcm.subarray(0,adoptedPcm.length));
          adoptedAgreement.push(+similarity.toFixed(4));
          if (!priorPartial) assert.ok(similarity>0.98);
        }
        report.applied++;
        assert.equal(e.shots[key].revision.lines[recorded ? 1 : 0].text,shortJob?.shortText ?? line);
      }
    }
    if (pacingTest && !priorPacing && !partial && report.cases===4) {
      const index=1,key=e.order[index];
      for (const noGap of [false,true]) {
        if (noGap) {
          const lines=e.shots[key].revision.lines.map((r,i)=>i===2 ? {...r,gapMs:0} : r);
          e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"update",shotId:key,fields:{lines}}]});
        }
        scenario={index,line:noGap ? "这一次没有停顿可以借用。" : "a"};
        const check=await runDraft(root,await api(path+"/drafts",{type:"revision",request:"检验停顿边界",baseEpisodeRevisionId:e.episodeRevisionId,
          maxVideoRegenerations:1,lockedShotIds:[key],pictureOnlyShotIds:[key]}));
        const endpoint=root+"/drafts/"+check.id;
        const stamp={baseEpisodeRevisionId:e.episodeRevisionId,draftRevisionId:check.draftRevisionId};
        const h=await api(endpoint+"/audition",stamp);
        await app.production.runOne(true);
        const job=await api(root+"/tasks/"+h.taskId);
        assert.equal(job.state,"succeeded",job.error);
        if (noGap) assert.equal(job.pacing?.borrowMs ?? 0,0);
        else {assert.ok(job.pacing.naturalMs<=800);assert.equal(job.pacing.borrowMs,0);}
        if (rewriteTest && !priorRewrite && noGap) {
          for (const keep of ["停顿",""]) {
            negativeText=keep ? "走吧。" : "9876543210";
            const req=await api(endpoint+"/short-dialogue",{...stamp,taskId:h.taskId,keep});
            await app.production.runOne();
            if (!keep) await app.production.runOne(true);
            const short=await api(root+"/tasks/"+req.taskId);
            if (keep) {assert.equal(short.state,"failed");assert.match(short.error,/遗漏/);}
            else {assert.equal(short.state,"succeeded",short.error);assert.ok(short.pacing.naturalMs>=job.pacing.naturalMs);}
            await assert.rejects(api(endpoint+"/use-short-dialogue",{...stamp,taskId:h.taskId,shortTaskId:req.taskId}),/尚未验证/);
            assert.equal((await api(endpoint)).draftRevisionId,stamp.draftRevisionId);
          }
          if (splitTest) {
            negativeText="少一笔。";
            const request=await api(endpoint+"/short-dialogue",{...stamp,taskId:h.taskId,captionSplit:true});
            await app.production.runOne();await app.production.runOne(true);
            const candidate=await api(root+"/tasks/"+request.taskId);
            assert.ok(candidate.pacing.naturalMs>candidate.pacing.slotMs && candidate.pacing.naturalMs<job.pacing.naturalMs);
            await assert.rejects(api(endpoint+"/use-short-dialogue",{...stamp,taskId:h.taskId,shortTaskId:request.taskId}),/仍超时/);
            assert.equal((await api(endpoint)).draftRevisionId,stamp.draftRevisionId);
          }
          negativeText=null;
        }
        await assert.rejects(api(endpoint+"/borrow-pause",{...stamp,taskId:h.taskId}),/没有可借用/);
      }
    }
    if (priorTarget) continue;
    if (recorded && !oldAudio) {
      // The first shot now has revised text but still references its old performance.
      scenario={index:0,line:"过期的录音需要复核。"};
      const key=e.order[0];
      const draft=await runDraft(root,await api(path+"/drafts",{type:"revision",request:"核对录音已过期的镜头。",baseEpisodeRevisionId:e.episodeRevisionId,
        maxVideoRegenerations:1,lockedShotIds:[key],pictureOnlyShotIds:[key]}));
      const handle=await api(root+"/drafts/"+draft.id+"/audition",{baseEpisodeRevisionId:e.episodeRevisionId,draftRevisionId:draft.draftRevisionId});
      assert.equal(handle.recorded,false);
      await app.production.runOne(true);
      assert.equal((await api(root+"/tasks/"+handle.taskId)).state,"succeeded");
    }
    if (episodeMix) {
      const target=e.order[0];
      for (const trim of [0,500]) {
        if (trim) {
          e=await api(root+"/shots/"+target+"/trim",{episodeId:e.id,videoVersionId:e.shots[target].selected.video,
            baseEpisodeRevisionId:e.episodeRevisionId,startMs:trim,endMs:2900});
          e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"reorder",order:[...e.order].reverse()}]});
        }
        const reel=await api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId});
        assert.equal((await api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId})).id,reel.id);
        await app.production.runOne(true);
        const result=await api(root+"/tasks/"+reel.id);
        assert.equal(result.state,"succeeded",result.error);
        const manifest=await api(root+"/exports/"+reel.id+"/manifest");
        const shot=manifest.shots.find(item=>item.shotId===target);
        const offsetMs=manifest.shots[0]===shot ? 0 : manifest.shots[0].durationMs;
        const file=join(dir,"episode.mp4");
        const video=await fetch(origin+root+"/exports/"+reel.id+"/play");
        assert.equal(video.status,200);
        await writeFile(file,Buffer.from(await video.arrayBuffer()));
        const decode=args=>execFileSync("ffmpeg",["-loglevel","error","-i",file,...args,"pipe:1"]);
        const audio=decode(["-map","0:a:0","-ac","1","-ar","24000","-f","s16le"]).subarray(offsetMs*48);
        const subtitle=shot.subtitles.find(c=>c.text===line);
        assert.equal(subtitle.startMs,1200-trim);
        const srt=decode(["-map","0:s:0","-f","srt"]).toString();
        assert.ok(srt.includes(line));
        const startError=shot.speech[1].startMs-subtitle.startMs;
        const neighbors=[0,2].filter(i=>matchesTone(audio,i,trim)).length;
        const clip=(pcm,ms)=>pcm.subarray(ms*48,(ms+500)*48);
        const agreement=correlation(clip(adoptedPcm,1200),clip(audio,1200-trim));
        const nextError=shot.speech[2].startMs-(2200-trim);
        const slotMs=shot.speech[1].slotMs;
        mixes.push({line,trim,offsetMs,startError,nextError,slotMs,neighbors,agreement:+agreement.toFixed(4),localSpeechCalls:result.roughMetrics.speechCalls});
        if (!priorMix) {
          assert.equal(startError,0);
          assert.equal(nextError,0);
          assert.equal(slotMs,borrowMix ? 1000 : 800);
          if (borrowMix) assert.equal(subtitle.endMs,2200-trim);
          assert.equal(neighbors,partial && !missingTarget ? 1 : 2);
          assert.ok(agreement>0.98,JSON.stringify(mixes.at(-1)));
          assert.equal(shot.speech[1].recordingId,null);
        }
      }
      if (borrowMix && !priorMix) {
        const lines=e.shots[target].revision.lines.map((row,i)=>i===2 ? {...row,gapMs:120} : row);
        e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"update",shotId:target,fields:{lines}}]});
        const reel=await api(path+"/rough-cuts",{baseEpisodeRevisionId:e.episodeRevisionId});
        await app.production.runOne(true);
        const manifest=await api(root+"/exports/"+reel.id+"/manifest");
        const speech=manifest.shots.find(item=>item.shotId===target).speech;
        assert.equal(speech[1].slotMs,missingTarget ? 880 : 800);
        assert.equal(speech[2].startMs,missingTarget ? 1700 : 1620);
      }
    }
  }
  assert.equal(report.mediaSubmissions,0);
  if (recorded && !priorTarget) {
    assert.equal(recordingChecks.original,oldAudio || priorPartial ? 0 : partial ? 8 : 12);
    assert.equal(recordingChecks.retained,oldAudio || priorPartial ? 0 : partial && !missingTarget ? 4 : 8);
    if (!oldAudio && !priorPartial) assert.equal(recordingChecks.gaps,8);
  }
  if (rewriteTest && !priorTarget) assert.equal(rewriteCalls,priorRewrite ? 0 : 4);
  console.log(JSON.stringify({...report,...(missingTarget && {ranked,measuredMissing}),...(partial && {adoptedAgreement}),...(episodeMix && {mixes}),...(rewriteTest && {rewriteCalls,negativeCalls,measuredRewrites}),...(pacingTest && {pacingChecks}),...(recorded && {recordingChecks})}));
} finally {await browser?.close();await app.close();await rm(dir,{recursive:true,force:true});}
