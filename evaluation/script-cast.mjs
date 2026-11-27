import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp} from "../src/server.mjs";

const extend = process.argv.includes("--extend");
const oldExtend = process.argv.includes("--v98");
const timed = process.argv.includes("--timed");
const oldTiming = process.argv.includes("--v96");
const grouped = process.argv.includes("--shot-headings");
const oldHeadings = process.argv.includes("--v95");
const baseline = process.argv.includes("--v94");
const dir = await mkdtemp(join(tmpdir(),"storypilot-cast-"));
let browser, calls = 0;
function unexpected() { calls++; throw Error("Unexpected provider call"); }
const app = createApp({dbPath:join(dir,"project.db"),mediaDirectory:dir,workerInterval:0,
  model:{info:{ready:false},generate:unexpected},provider:{ready:false,supports:()=>false,submit:unexpected}});
try {
  app.server.listen(0,"127.0.0.1");
  await once(app.server,"listening");
  const origin = "http://127.0.0.1:"+app.server.address().port;
  async function api(path,body,headers={}) {
    const r = await fetch(origin+path, body && {method:"POST",headers:{"Content-Type":"application/json",...headers},body:JSON.stringify(body)});
    const result = await r.json(); assert.ok(r.ok, JSON.stringify(result)); return result;
  }
  const fixedTotal = process.argv.includes("--fixed-total-probe");
  const fixture = extend ? "镜头：站台（4秒）\n小陈：票呢？\n镜头：检票口（2秒）\n阿宁：车票一直放在我外套的口袋里。\n小陈：快把车票拿出来。\n镜头：列车进站（1秒）" : timed ? "镜头：站台两人同框（8秒）\n小陈：票呢？\n镜头：检票口特写（2秒）\n阿宁：车票一直放在我外套的口袋里。" : grouped ? "镜头：站台两人同框\n小陈：带票了吗？\n动作：阿宁掏出车票。\n阿宁：带了。\n小陈：走吧。\n镜头：检票口特写\n阿宁：给你。" : "小陈：上车时记得把车票带上。\n小陈：走吧。\n小陈：嘘";
  const scriptText = fixedTotal ? fixture.replace("站台（4秒）","站台（8秒）") : fixture;
  const project = await api("/api/projects/from-script",{title:"站台",scriptText},{"Idempotency-Key":randomUUID()});
  const root = "/api/projects/"+project.project.id+"/production";
  const ep = root+"/episodes/"+project.episodeId;
  let board = await api(ep);
  async function rough() {
    const submit = ()=>api(ep+"/rough-cuts",{baseEpisodeRevisionId:board.episodeRevisionId});
    const [a,b] = await Promise.all([submit(),submit()]);
    assert.equal(a.id,b.id);
    await app.production.runOne(true);
    const job = await api(root+"/tasks/"+a.id); assert.equal(job.state,"succeeded",job.error);
    const url = origin+root+"/exports/"+job.id+"/play";
    const res = await fetch(url); assert.equal(res.status,200);
    const bytes = Buffer.from(await res.arrayBuffer()), file = join(dir,a.id+".mp4");
    await writeFile(file,bytes);
    const streams = execFileSync("ffprobe",["-v","error","-show_entries","stream=codec_name","-of","csv=p=0",file],{encoding:"utf8"}).trim().split("\n");
    assert.deepEqual(streams,["h264","aac","mov_text"]);
    const pcm = execFileSync("ffmpeg",["-v","error","-i",file,"-map","0:a","-ac","1","-ar","8000","-f","s16le","pipe:1"]);
    const subs = execFileSync("ffmpeg",["-v","error","-i",file,"-map","0:s","-f","srt","pipe:1"],{encoding:"utf8"});
    return {job,bytes,url,pcm,subs,file};
  }
  function peak(pcm,from,to) {
    let max=0;
    for(let i=from*16;i<to*16;i+=2) max=Math.max(max,Math.abs(pcm.readInt16LE(i)));
    return max;
  }
  const first = await rough();
  board = await api(ep);
  const roles = Object.values(board.assets).filter(a=>a.category==="character");
  const rows = board.order.flatMap(id=>board.shots[id].revision.lines);
  if (extend) {
    const id = board.order[1], original = board.shots[id].revision.lines;
    // Leave a deliberate pause between turns before the measured rehearsal.
    const lines = original.map((row,i)=>({...row,gapMs:i*250}));
    board = await api(ep+"/shot-edits",{baseEpisodeRevisionId:board.episodeRevisionId,
      operations:[{op:"update",shotId:id,fields:{lines}}]});
    const before = await rough();
    const url = root+"/exports/"+before.job.id;
    const manifest = await api(url+"/manifest");
    const timing = manifest.shots[1].sharedTiming;
    assert.equal(timing.length,2);
    const natural = timing.map(row=>row.naturalMs);
    const duration = natural.reduce((sum,n)=>sum+n,250);
    assert.ok(duration>2000);
    const oldVersion=board.episodeRevisionId;
    const {chromium} = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
    browser = await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
    const page = await browser.newPage();
    await page.goto(origin+"/?project="+project.project.id+"&episode="+project.episodeId);
    await page.locator('[data-do="play-rough"][data-id="'+before.job.id+'"]').click();
    await page.getByRole("heading",{name:"录音前优先改词"}).waitFor();
    const accept = page.getByRole("button",{name:"按自然读速延长到 "+duration+" ms"});
    assert.equal(await accept.count(),oldExtend ? 0 : 1);
    console.log(JSON.stringify({originalMs:2000,natural,requiredMs:duration,overruns:manifest.recordingPriority.length,available:await accept.count()}));
    if (!oldExtend) {
      const saved = page.waitForResponse(r=>r.url()===origin+url+"/extend-dialogue");
      await accept.click();
      assert.equal((await saved).status(),200);
      board = await api(ep);
      assert.deepEqual(board.shots[id].revision.lines,lines);
      assert.equal(board.shots[id].revision.durationMs,duration);
      const stale = await fetch(origin+url+"/extend-dialogue",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({shotId:id,baseEpisodeRevisionId:oldVersion})});
      assert.equal(stale.status,409);
      assert.deepEqual((await api(url+"/manifest")).dialogueExtensions,[]);
      const after = await rough();
      const accepted = await api(root+"/exports/"+after.job.id+"/manifest");
      assert.deepEqual(accepted.recordingPriority,[]);
      assert.equal(accepted.shots[1].sharedTiming[1].startMs-accepted.shots[1].sharedTiming[0].slotMs,250);
      assert.equal(after.job.roughMetrics.renderedShots,1);
      assert.equal(after.job.roughMetrics.reusedShots,2);
      assert.ok(after.subs.includes(lines[0].text) && after.subs.includes(lines[1].text));
      assert.ok(Math.abs(after.pcm.length/16-((fixedTotal ? 9000 : 5000)+duration))<100);
      assert.ok(peak(after.pcm,fixedTotal ? 8000 : 4000,fixedTotal ? 8600 : 4600)>1000);
      assert.deepEqual(Buffer.from(await (await fetch(before.url)).arrayBuffer()),before.bytes);
      if(process.argv.includes("--save-demo")) {
        await writeFile(new URL("../examples/natural-dialogue-before.mp4",import.meta.url),before.bytes);
        await writeFile(new URL("../examples/natural-dialogue.mp4",import.meta.url),after.bytes);
      }
      console.log(JSON.stringify({afterMs:duration,remaining:0,metrics:after.job.roughMetrics,stale:stale.status,providerCalls:calls}));
      if (fixedTotal) {
        const firstMs = 8000-(duration-2000);
        board = await api(ep+"/shot-edits",{baseEpisodeRevisionId:board.episodeRevisionId,
          operations:[{op:"update",shotId:board.order[0],fields:{durationMs:firstMs}}]});
        const budget = await rough();
        const m = await api(root+"/exports/"+budget.job.id+"/manifest");
        assert.deepEqual(m.recordingPriority,[]);
        assert.deepEqual(m.shots.map(shot=>shot.durationMs),[firstMs,duration,1000]);
        assert.ok(Math.abs(budget.pcm.length/16-11000)<100);
        console.log(JSON.stringify({manualFixedTotalMs:11000,firstMs,remainingRisks:m.recordingPriority.length}));
      }
    }
  } else if (timed) {
    const durations = board.order.map(id=>board.shots[id].revision.durationMs);
    assert.deepEqual(durations,oldTiming ? [5000,5000] : [8000,2000]);
    const cut = durations[0]/1000;
    function frame(at) {
      return execFileSync("ffmpeg",["-v","error","-ss",String(at),"-i",first.file,"-map","0:v:0",
        "-frames:v","1","-f","hash","-hash","sha256","pipe:1"],{encoding:"utf8"}).trim();
    }
    assert.equal(frame(1),frame(cut-0.1));
    assert.notEqual(frame(cut-0.1),frame(cut));
    assert.match(first.subs,new RegExp("00:00:0"+cut+",000 --> 00:00:10,000"));
    assert.ok(peak(first.pcm,cut*1000,cut*1000+1000)>1000);
    const riskList = async job=>(await api(root+"/exports/"+job.id+"/manifest")).recordingPriority ?? [];
    const risk = (await riskList(first.job)).find(row=>row.shotNumber===2);
    console.log(JSON.stringify({durations,cut,first:first.job.roughMetrics,risk:risk && [risk.naturalMs,risk.slotMs]}));
    if (!oldTiming) {
      assert.ok(risk.naturalMs>risk.slotMs && risk.slotMs===2000);
      const {chromium} = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
      browser = await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
      const page = await browser.newPage();
      await page.goto(origin+"/?project="+project.project.id+"&episode="+project.episodeId);
      await page.getByRole("button",{name:"播放有声粗剪",exact:true}).first().click();
      await page.getByRole("heading",{name:"录音前优先改词"}).waitFor();
      await page.getByText(/第 2 镜.*自然朗读.*2000 ms/).first().waitFor();
      await page.keyboard.press("Escape");
      await page.locator('[data-do="shot"][data-id="'+board.order[1]+'"]').first().click();
      const edit = page.locator('form[data-form="shot"]');
      await edit.locator('[name="lineText"]').fill("在这。");
      const saved = page.waitForResponse(r=>r.url()===origin+ep+"/shot-edits");
      await edit.getByRole("button",{name:"保存镜头"}).click();
      assert.equal((await saved).status(),200);
      board = await api(ep);
      const second = await rough();
      assert.deepEqual(await riskList(second.job),[]);
      assert.match(second.subs,/00:00:08,000 --> 00:00:10,000\s+在这。/u);
      assert.deepEqual(second.job.roughMetrics,{renderedShots:1,reusedShots:1,speechCalls:1});
      assert.deepEqual(Buffer.from(await (await fetch(first.url)).arrayBuffer()),first.bytes);
      if(process.argv.includes("--save-demo")) await writeFile(new URL("../examples/timed-cut.mp4",import.meta.url),second.bytes);
      console.log(JSON.stringify({revised:second.job.roughMetrics,remainingRisks:0,providerCalls:calls}));
    }
  } else if (grouped) {
    const ids = rows.map(row=>row.id);
    assert.equal(roles.length,2);
    assert.deepEqual(rows.map(row=>board.assets[row.speakerAssetId].name),["小陈","阿宁","小陈","阿宁"]);
    assert.equal(board.order.length,oldHeadings ? 7 : 2);
    assert.equal(board.tasks.length,1);
    const length = first.pcm.length / 16000;
    assert.ok(Math.abs(length - (oldHeadings ? 35 : 10)) < 0.1);
    console.log(JSON.stringify({shots:board.order.length,seconds:length,rows:rows.length,first:first.job.roughMetrics}));
    if (!oldHeadings) {
      assert.deepEqual(board.order.map(id=>board.shots[id].revision.title),["站台两人同框","检票口特写"]);
      assert.match(board.shots[board.order[0]].revision.action,/阿宁掏出车票/);
      const {chromium} = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
      browser = await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
      const page = await browser.newPage();
      await page.goto(origin+"/?project="+project.project.id+"&episode="+project.episodeId);
      const edit = page.locator('form[data-form="shot"]');
      assert.equal(await edit.locator("[data-dialogue-line]").count(),3);
      await edit.locator('[name="gapMs"]').nth(1).fill("600");
      const saved = page.waitForResponse(r=>r.url()===origin+ep+"/shot-edits");
      await edit.getByRole("button",{name:"保存镜头"}).click();
      assert.equal((await saved).status(),200);
      board = await api(ep);
      assert.deepEqual(board.order.flatMap(id=>board.shots[id].revision.lines.map(row=>row.id)),ids);
      const second = await rough();
      const timestamps = [...second.subs.matchAll(/00:00:(\d{2}),(\d{3}) --> 00:00:(\d{2}),(\d{3})/gu)]
        .map(m=>[Number(m[1])*1000+Number(m[2]),Number(m[3])*1000+Number(m[4])]);
      assert.equal(timestamps.length,4);
      assert.equal(timestamps[1][0]-timestamps[0][1],600);
      assert.equal(timestamps[3][0],5000);
      assert.ok(peak(second.pcm,timestamps[0][1]+80,timestamps[1][0]-80)<40);
      for(const [start,end] of timestamps) assert.ok(peak(second.pcm,start,end)>1000);
      assert.equal(second.job.roughMetrics.reusedShots,1);
      assert.equal(second.job.roughMetrics.renderedShots,1);
      assert.deepEqual(Buffer.from(await (await fetch(first.url)).arrayBuffer()),first.bytes);
      if(process.argv.includes("--save-demo")) await writeFile(new URL("../examples/shot-headings.mp4",import.meta.url),second.bytes);
      console.log(JSON.stringify({timestamps,edited:second.job.roughMetrics,providerCalls:calls}));
    }
  } else {
    assert.equal(board.order.length,3);
    assert.equal(board.tasks.length,1);
    assert.equal(roles.length,baseline ? 0 : 1);
    assert.equal(rows.length,baseline ? 0 : 3);
    assert.ok(peak(first.pcm,50,750)>1000);
    console.log(JSON.stringify({shots:board.order.length,characters:roles.length,boundLines:rows.length,first:first.job.roughMetrics}));
    if (!baseline) {
      assert.equal(new Set(rows.map(row=>row.id)).size,3);
      assert.ok(rows.every(row=>row.speakerAssetId===roles[0].id));
      const {chromium} = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE ?? "playwright");
      browser = await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});
      const page = await browser.newPage();
      await page.goto(origin+"/?project="+project.project.id+"&episode="+project.episodeId);
      const edit = page.locator('form[data-form="shot"]');
      const row = edit.locator("[data-dialogue-line]");
      assert.equal(await row.locator('[name="speakerAssetId"]').inputValue(),roles[0].id);
      await row.locator('[name="lineText"]').fill("带上票。");
      await row.locator('[name="gapMs"]').fill("800");
      const save = page.waitForResponse(r=>r.url()===origin+ep+"/shot-edits");
      await edit.getByRole("button",{name:"保存镜头"}).click();
      assert.equal((await save).status(),200);
      board = await api(ep);
      const changed = board.shots[board.order[0]].revision;
      assert.equal(changed.dialogue,"带上票。");
      assert.deepEqual(changed.lines,[{...rows[0],text:"带上票。",gapMs:800}]);
      const second = await rough();
      assert.deepEqual(second.job.roughMetrics,{renderedShots:1,reusedShots:2,speechCalls:1});
      assert.match(second.subs,/00:00:00,800 --> 00:00:05,000\s+带上票。/u);
      assert.ok(peak(second.pcm,50,750)<20);
      assert.ok(peak(second.pcm,850,2000)>1000);
      assert.deepEqual(Buffer.from(await (await fetch(first.url)).arrayBuffer()),first.bytes);
      if (process.argv.includes("--save-demo")) {
        await writeFile(new URL("../examples/script-cast-first.mp4",import.meta.url),first.bytes);
        await writeFile(new URL("../examples/script-cast-edited.mp4",import.meta.url),second.bytes);
      }
      console.log(JSON.stringify({leadingSilenceMs:800,edited:second.job.roughMetrics,oldCutPreserved:true,providerCalls:calls}));
    }
  }
  assert.equal(calls,0);
} finally { await browser?.close(); await app.close(); await rm(dir,{recursive:true,force:true}); }
