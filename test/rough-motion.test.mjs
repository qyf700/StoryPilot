import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.mjs";

const source = fileURLToPath(new URL("./fixtures/motion-source.mp4", import.meta.url));
function ff(...args) {
  return execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args], {maxBuffer: 4 * 1024 * 1024});
}
function frames(path) {
  return ff("-i", path, "-map", "0:v", "-f", "framemd5", "-").toString().split("\n")
    .filter(line => line.startsWith("0,")).map(line => line.split(",").at(-1).trim());
}
const pcm = path => ff("-i", path, "-map", "0:a", "-ac", "1", "-ar", "24000", "-f", "s16le", "-");

test("selected motion and source sound survive a timed local closeup and mixed-shot rework", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sp-rough-motion-"));
  let externalCalls = 0, browser;
  function external() { externalCalls++; throw Error("unexpected external call"); }
  const app = createApp({dbPath:join(dir, "project.db"), mediaDirectory:dir, workerInterval:25,
    provider:{ready:false,supports:()=>false,submit:external},model:{info:{ready:false},generate:external}});
  t.after(async () => { await browser?.close(); await app.close(); await rm(dir, {recursive:true, force:true}); });
  app.server.listen(0, "127.0.0.1"); await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function request(path, data, expected) {
    const multi = data instanceof FormData;
    const response = await fetch(origin + path, data ? {method:"POST",
      headers:multi ? {} : {"Content-Type":"application/json","Idempotency-Key":randomUUID()},
      body:multi ? data : JSON.stringify(data)} : {});
    const value = await response.json();
    if (expected) assert.equal(response.status, expected, JSON.stringify(value));
    else assert.ok(response.ok, JSON.stringify(value));
    return value;
  }
  const project = await request("/api/projects/from-script", {title:"站台提示", scriptText:"店员：提示音响了吗？"});
  const prod = "/api/projects/" + project.project.id + "/production", ep = prod + "/episodes/" + project.episodeId;
  let board = await request(ep);
  const based = fields => ({...fields, episodeId:project.episodeId, baseEpisodeRevisionId:board.episodeRevisionId});
  const edit = async ops => { board = await request(ep + "/shot-edits", based({operations:ops})); };
  await edit([{op:"insert", fields:{title:"站台提示",action:"店员确认提示牌。",durationMs:5000,audioMode:"original"}}]);
  const shot = board.order[0], path = prod + "/shots/" + shot;
  async function uploadAndSelect(id, slot, file, type) {
    const data = new FormData();
    for (const [k,v] of Object.entries(based({slot,targetId:id}))) data.set(k,v);
    data.set("file",new Blob([await readFile(file)],{type}), "sample");
    const media = await request(ep + "/uploads", data, 201);
    board = await request(prod + "/shots/" + id + "/selection", based({slot,mediaVersionId:media.id}));
    return media.id;
  }
  const video = await uploadAndSelect(shot, "video", source, "video/mp4");
  async function cut(name) {
    let task = await request(ep + "/rough-cuts", based({}), 202);
    const until = Date.now() + 45000;
    while (task.state !== "succeeded") {
      assert.notEqual(task.state, "failed", task.error); assert.ok(Date.now() < until, "rough cut timed out");
      await new Promise(r => setTimeout(r, 50)); task = await request(prod + "/tasks/" + task.id);
    }
    const url = origin + prod + "/exports/" + task.id;
    const range = await fetch(url + "/play", {headers:{Range:"bytes=0-31"}});
    assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength,32);
    const response = await fetch(url + "/download"); assert.ok(response.ok);
    const file = join(dir, name + ".mp4"), bytes = Buffer.from(await response.arrayBuffer());
    await writeFile(file, bytes);
    return {file, bytes, task, url, frames:frames(file), pcm:pcm(file)};
  }
  const a = await cut("rough");
  assert.equal(a.frames.length,150);
  assert.ok(new Set(a.frames).size >= 115, "expected at least 115 distinct source frames");
  // Correlate with the original synthetic recording, including the timing of the original speech.
  const expectedAudio = ff("-i", source, "-t", "5", "-map", "0:a", "-ac", "1", "-ar", "24000", "-f", "s16le", "-");
  let dot = 0, powerA = 0, powerB = 0;
  for (let i = 0; i < expectedAudio.length; i += 2) {
    const x = a.pcm.readInt16LE(i), y = expectedAudio.readInt16LE(i);
    dot += x*y; powerA += x*x; powerB += y*y;
  }
  const correlation = dot / Math.sqrt(powerA * powerB);
  assert.ok(correlation > 0.98, "expected source audio, correlation " + correlation);
  const detail = {videoVersionId:video,startMs:3000,endMs:5000,x:100,y:50};
  const closeup = path + "/rough-closeup", initialRevision = board.episodeRevisionId;
  await request(closeup, based({...detail,endMs:6000}),400);
  await request(closeup, based({...detail,videoVersionId:randomUUID()}),409);
  const instruction = "保留前3秒，最后两秒给右边的店员一个特写";
  const plan = text => request(closeup+"-preview", based({videoVersionId:video,instruction:text}));
  assert.deepEqual(await plan(instruction),{action:"crop",startMs:3000,endMs:5000,x:100,y:50});
  assert.equal((await plan("把没拍到的车门补出来")).action,"review");
  assert.equal((await plan("保留前4秒，最后两秒给右边的店员一个特写")).action,"review");
  assert.equal((await request(ep)).episodeRevisionId, initialRevision);
  let page;
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const {chromium} = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
    page = await browser.newPage();
    await page.goto(origin + "/?" + new URLSearchParams({project:project.project.id,episode:board.id,shot}));
    await page.getByRole("button",{name:"从原片做粗剪特写"}).click();
    const form = page.locator('form[data-form="rough-closeup"]');
    await form.getByLabel("修改要求").fill(instruction);
    await form.getByRole("button",{name:"预览修改范围"}).click();
    await form.getByText(/预计新增视频生成 0 秒/).waitFor();
    assert.equal(await form.getByLabel("水平位置（左到右）").inputValue(),"100");
    await Promise.all([page.waitForResponse(r=>r.url().endsWith("/rough-cuts") && r.ok()),
      form.getByRole("button",{name:"保存并生成粗剪"}).click()]);
    await page.close();
    board = await request(ep);
  } else board = await request(closeup, based(detail));
  assert.deepEqual(board.shots[shot].roughCloseup, detail);
  await request(closeup, {...based(detail),baseEpisodeRevisionId:initialRevision},409);
  const b = await cut("closeup");
  assert.equal(b.frames.length,150);
  assert.deepEqual(b.frames.slice(0,90),a.frames.slice(0,90));
  const changed = b.frames.filter((hash,i)=>hash !== a.frames[i]).length;
  assert.equal(changed,60);
  function tiny(file, filter) {
    return ff("-i",file,"-t","5","-map","0:v:0","-vf",filter+",scale=18:32:flags=area","-pix_fmt","gray","-f","rawvideo","-");
  }
  function meanError(actual, expected, start = 0) {
    assert.equal(actual.length,expected.length);
    let sum = 0;
    for (let i=start; i<actual.length; i++) sum += Math.abs(actual[i]-expected[i]);
    return sum/(actual.length-start);
  }
  const sourceError = meanError(tiny(a.file,"fps=30"),tiny(source,"fps=30"));
  const zoomError = meanError(tiny(b.file,"fps=30"),tiny(source,"fps=30,crop=360:640:360:320"),90*18*32);
  assert.ok(sourceError<2 && zoomError<2,"rough and closeup must match the requested source regions");
  assert.deepEqual(b.pcm, a.pcm);
  assert.deepEqual(Buffer.from(await (await fetch(a.url+"/play")).arrayBuffer()), a.bytes);
  if (process.env.STORYPILOT_QA_MOTION_OUTPUT) {
    for (const [name,film] of [["rough",a],["closeup",b]]) await writeFile(join(process.env.STORYPILOT_QA_MOTION_OUTPUT,name+".mp4"),film.bytes);
  }
  const audioCut = "最后一次停顿时切右侧特写";
  const pause = await plan(audioCut);
  assert.equal(pause.anchor,"audio-pause");assert.equal(pause.pauseCount,2);assert.equal(pause.x,100);
  assert.ok(Math.abs(pause.startMs-3630)<=2);
  assert.ok(Math.abs((await plan("第一次停顿时切右侧特写")).startMs-2208)<=2);
  if(browser){
    const page=await browser.newPage();
    await page.goto(origin+"/?"+new URLSearchParams({project:project.project.id,episode:board.id,shot}));
    await page.getByRole("button",{name:"调整粗剪特写"}).click();
    const form=page.locator('form[data-form="rough-closeup"]');
    await form.getByLabel("修改要求").fill(audioCut);
    await form.getByRole("button",{name:"预览修改范围"}).click();
    await form.getByText(/原声音轨检出 2 处停顿/).waitFor();
    await form.getByLabel("试听原声切点").waitFor();
    await Promise.all([page.waitForResponse(r=>r.url().endsWith("/rough-cuts")&&r.ok()),form.getByRole("button",{name:"保存并生成粗剪"}).click()]);
    await page.close();board=await request(ep);
  }else board=await request(closeup,based({...detail,startMs:pause.startMs}));
  const audioFilm=await cut("audio-pause");
  const firstDifference=audioFilm.frames.findIndex((f,i)=>f!==a.frames[i]);
  assert.equal(firstDifference,109);assert.deepEqual(audioFilm.pcm,a.pcm);
  t.diagnostic(JSON.stringify({pauseMs:pause.startMs,firstDifference,unchangedFrames:firstDifference,changedFrames:audioFilm.frames.length-firstDifference}));
  if(process.env.STORYPILOT_QA_MOTION_OUTPUT)await writeFile(join(process.env.STORYPILOT_QA_MOTION_OUTPUT,"audio-pause.mp4"),audioFilm.bytes);
  const afterDialogue = "店员说完“提示灯亮了”以后切特写";
  assert.equal((await plan(afterDialogue)).action,"review");
  const captions = [{text:"店员：提示灯亮了！",startMs:310,endMs:1410},
    {text:"提示灯亮了。",startMs:1810,endMs:3210}];
  const beforeCaptions = board.episodeRevisionId;
  board = await request(path+"/subtitles",based({subtitles:captions}));
  await request(closeup+"-preview",{...based({videoVersionId:video,instruction:afterDialogue}),baseEpisodeRevisionId:beforeCaptions},409);
  const tasksBeforeChoice = board.tasks.length;
  const choices = await plan(afterDialogue);
  assert.equal(choices.action,"choose");
  assert.deepEqual(choices.candidates.map(c=>c.startMs),[1410,3210]);
  assert.equal((await request(ep)).tasks.length,tasksBeforeChoice);
  const chosenDetail = {...detail,startMs:3210};
  if (browser) {
    page = await browser.newPage();
    await page.goto(origin + "/?" + new URLSearchParams({project:project.project.id,episode:board.id,shot}));
    await page.getByRole("button",{name:"调整粗剪特写"}).click();
    const form = page.locator('form[data-form="rough-closeup"]');
    await form.getByLabel("修改要求").fill(afterDialogue);
    await form.getByRole("button",{name:"预览修改范围"}).click();
    await form.getByText("这句字幕出现多次，请选择要在哪一句之后切特写。").waitFor();
    await form.getByRole("button",{name:"保存并生成粗剪"}).click();
    await form.getByRole("alert").filter({hasText:"请先选择要使用的字幕时间"}).waitFor();
    await form.getByRole("button",{name:/00:01.810–00:03.210/}).click();
    assert.equal(await form.getByLabel("特写起点（毫秒）").inputValue(),"3210");
    await Promise.all([page.waitForResponse(r=>r.url().endsWith("/rough-cuts") && r.ok()),
      form.getByRole("button",{name:"保存并生成粗剪"}).click()]);
    await page.close();
    board = await request(ep);
  } else board = await request(closeup,based(chosenDetail));
  assert.deepEqual(board.shots[shot].roughCloseup,chosenDetail);
  const dialogueFilm = await cut("dialogue-cut");
  const firstChanged = dialogueFilm.frames.findIndex((hash,i)=>hash!==a.frames[i]);
  assert.equal(firstChanged,97);
  assert.ok(dialogueFilm.frames.slice(firstChanged).every((hash,i)=>hash!==a.frames[i+firstChanged]));
  assert.deepEqual(dialogueFilm.pcm,a.pcm);
  if (process.env.STORYPILOT_QA_MOTION_OUTPUT) await writeFile(join(process.env.STORYPILOT_QA_MOTION_OUTPUT,"dialogue-cut.mp4"),dialogueFilm.bytes);
  t.diagnostic(JSON.stringify({cueEndsMs:[1410,3210],selectedEndMs:3210,firstChangedFrame:firstChanged,
    pictureCutMs:firstChanged*1000/30,unchangedFrames:firstChanged,changedFrames:150-firstChanged,originalSoundIdentical:true}));
  board = await request(path+"/subtitles",based({subtitles:[captions[1]]}));
  assert.deepEqual(await plan(afterDialogue),{action:"crop",anchor:"subtitle",startMs:3210,endMs:5000});
  board = await request(closeup,based(detail));
  await cut("clock-cut-restored");
  await edit([{op:"insert",afterShotId:shot,fields:{title:"舱外",action:"飞船远去",dialogue:"回家吧。",durationMs:1000}}]);
  const still = join(dir,"red.png");
  ff("-f","lavfi","-i","color=red:s=180x320","-frames:v","1","-threads","1",still);
  await uploadAndSelect(board.order[1],"frame",still,"image/png");
  const mixed = await cut("mixed");
  assert.deepEqual(mixed.task.roughMetrics,{renderedShots:1,reusedShots:1,speechCalls:1});
  assert.deepEqual(mixed.frames.slice(0,150),b.frames);
  assert.ok(mixed.pcm.subarray(5*48000).some(byte=>byte!==0));
  const red = ff("-ss","5.3","-i",mixed.file,"-frames:v","1","-vf","crop=8:8:176:316,scale=1:1","-pix_fmt","rgb24","-f","rawvideo","-");
  assert.ok(red[0]>230 && red[1]<16 && red[2]<16);
  // Nonzero source in, clipping a stored effect, then resetting it must preserve the other shot.
  board = await request(path+"/trim",based({videoVersionId:video,startMs:2000,endMs:4000}));
  const trimmed = await cut("trim");
  assert.equal(trimmed.frames.length,90);
  assert.deepEqual(trimmed.task.roughMetrics,{renderedShots:1,reusedShots:1,speechCalls:0});
  assert.deepEqual(trimmed.frames.slice(60),mixed.frames.slice(150));
  board = await request(closeup,based({videoVersionId:video,reset:true}));
  const restored = await cut("restored");
  assert.deepEqual(restored.frames.slice(0,30),trimmed.frames.slice(0,30));
  assert.ok(restored.frames.slice(30,60).every((hash,i)=>hash!==trimmed.frames[30+i]));
  assert.deepEqual(restored.pcm,trimmed.pcm);
  // Switching takes must invalidate the old source trim, closeup and cached video.
  board = await request(closeup,based({...detail,startMs:3000,endMs:4000}));
  await edit([{op:"update",shotId:shot,fields:{audioMode:null,dialogue:"收到。"}}]);
  const noAudio = join(dir,"silent-video.mp4");
  ff("-i",source,"-t","1","-map","0:v:0","-an","-c:v","copy",noAudio);
  await uploadAndSelect(shot,"video",noAudio,"video/mp4");
  assert.equal(board.shots[shot].roughCloseup,undefined);
  assert.equal(board.shots[shot].trim,undefined);
  await request(closeup,based(detail),409);
  const silentTake = await cut("silent-source-with-local-voice");
  assert.ok(silentTake.frames.length < 80 && silentTake.frames.length >= 60);
  assert.deepEqual(silentTake.task.roughMetrics,{renderedShots:1,reusedShots:1,speechCalls:1});
  assert.ok(silentTake.pcm.subarray(0,48000).some(byte => byte !== 0));
  await edit([{op:"update",shotId:shot,fields:{audioMode:"mute"}}]);
  const muted = await cut("muted");
  assert.ok(muted.pcm.subarray(0,40000).every(byte => byte === 0));
  assert.deepEqual(muted.task.roughMetrics,{renderedShots:1,reusedShots:1,speechCalls:0});
  // An archived v61 task with the same episode revision must remain playable.
  app.db.prepare("UPDATE production_tasks SET doc=json_remove(doc,'$.input.manifest.motionRecipe') WHERE id=?").run(muted.task.id);
  const migrated = await cut("upgraded");
  assert.notEqual(migrated.task.id,muted.task.id);
  assert.deepEqual(Buffer.from(await (await fetch(muted.url+"/play")).arrayBuffer()),muted.bytes);
  assert.equal(externalCalls,0);
  t.diagnostic(JSON.stringify({frames:a.frames.length,distinct:new Set(a.frames).size,unchanged:90,changed,sourceAudioCorrelation:correlation,sourceError,zoomError,
    identicalAudio:a.pcm.equals(b.pcm),mixedEdit:trimmed.task.roughMetrics,externalCalls}));
});

test("pause candidates exclude a silent clip and pauses outside the retained source range", async t=>{
  const {createRenderer}=await import("../src/production/render.mjs");
  const renderer=createRenderer();
  const folder=await mkdtemp(join(tmpdir(),"sp-audio-evidence-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const range={startMs:0,endMs:1000};
  for(const [name,audio] of [["silent","anullsrc=r=16000"],["steady","sine=frequency=500:sample_rate=16000"]]){
    const path=join(folder,name+".wav");
    ff("-f","lavfi","-i",audio,"-t","1",path);
    assert.deepEqual(await renderer.audioPauses(path,range),[]);
  }
  assert.deepEqual(await renderer.audioPauses(source,{startMs:2300,endMs:3500}),[]);
  assert.deepEqual(await renderer.audioPauses(source,{startMs:2300,endMs:5000}),[3630]);
});
