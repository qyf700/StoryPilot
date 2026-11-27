import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync } from "node:zlib";
import { createRoughCache } from "../src/production/rough-cache.mjs";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/server.mjs";
import { createFiles } from "../src/production/media.mjs";
import { buildScriptBoard, createRoughRenderer, scriptRoughShots, roughManifest, sharedDialogueDurations } from "../src/production/rough-cut.mjs";

test("local rough cut keeps dialogue, silence and saved captions distinct", () => {
  const operations = scriptRoughShots("场景：旧照相馆\n老周：谁敲门？怎么不说话？\n有人低声说：“是我。”");
  assert.deepEqual(operations.map(op => op.fields.dialogue), ["","谁敲门？怎么不说话？","是我。"]);
  const shots = Object.fromEntries(operations.map(({fields},i) => [i,{id:i,selected:{},revisions:[{
    ...fields,assetIds:[],id:"v"+i,audioMode:i===2?"mute":null,subtitles:i===1?[{text:"敲门声",startMs:200,endMs:600}]:[]
  }]}]));
  const result = roughManifest({id:"episode",order:[0,1,2],shots,assets:{},episodeRevisionId:"v1"},()=>null);
  assert.deepEqual(result.shots.map(s=>s.speech.map(c=>c.text)),[[],["谁敲门？怎么不说话？"],[]]);
  assert.equal(result.shots[1].subtitles[0].text,"敲门声");
});

test("cold casting reuses known identities and leaves ambiguous or unstructured text editable", () => {
  const named = {id:"n",category:"character",name:"小陈",aliases:["阿陈","同学"],voiceBinding:"existing"};
  const other = {id:"o",category:"character",name:"阿宁",aliases:["小陈","同学"]};
  const prop = {id:"p",category:"prop",name:"火箭"};
  const text = ["场景：站台","小陈：第一句。","阿陈：第二句。","同学：哪一位？","火箭：快走！",
    "音效：铃声","有人低声说：“是我。”","火箭："+"字".repeat(501),"旁白：天亮了。"].join("\n");
  const board = {scripts:[{id:"s",text}],assets:{n:named,o:other,p:prop},shots:{},order:[]};
  buildScriptBoard(board);
  const revisions = board.order.map(id=>board.shots[id].revisions[0]);
  const names = revisions.map(r=>board.assets[r.lines[0]?.speakerAssetId]?.name);
  assert.deepEqual(names,[undefined,"小陈","小陈",undefined,"火箭",undefined,undefined,undefined,"旁白"]);
  assert.equal(Object.keys(board.assets).length,5);
  assert.equal(board.assets.n.voiceBinding,"existing");
  assert.ok(revisions.every(r=>!r.assetIds.length));
  assert.equal(revisions[3].dialogue,"哪一位？");
  assert.equal(revisions[7].dialogue.length,501);
  assert.equal(revisions[5].dialogue,"");
});

test("explicit shot headings group alternating roles and preserve exact source boundaries", () => {
  const make = text => {
    const board = {scripts:[{id:"script",text}],assets:{},shots:{},order:[]};
    buildScriptBoard(board);
    return board.order.map(id => board.shots[id].revisions[0]);
  };
  const span = "镜头：两人同框\r\n  阿宁：走。\r\n\r\n小陈：等等。";
  const shots = make("场景：站台\r\n"+span+"\r\n场景：车厢。\r\n阿宁：晚了。\r\nSHOT: 空站台");
  assert.equal(shots.length,5);
  assert.deepEqual(shots[1].lines.map(x=>x.text),["走。","等等。"]);
  assert.equal(shots[1].evidence.quote,span);
  assert.equal(shots[1].title,"两人同框");
  assert.equal(shots[3].lines[0].speakerAssetId,shots[1].lines[0].speakerAssetId);
  assert.equal(make("镜头：站台\n"+"阿宁：走。\n".repeat(24)).length,1);
  assert.equal(make("镜头：站台\n"+"阿宁：走。\n".repeat(25)).length,26);
});

test("script timing applies only to explicit heading suffixes and retains source evidence", () => {
  function board(text) {
    const e = {scripts:[{id:"s",text}], order:[], shots:{}, assets:{}};
    buildScriptBoard(e);
    return e.order.map(id=>e.shots[id].revisions[0]);
  }
  const source = "镜头：空站台（1.25秒）\n动作：灯亮。";
  const shots = board(source+"\nSHOT: Door (0.5s)\nAmy: In 8s.\n镜头：时钟（8秒后）\n镜头：钟面（120秒）");
  assert.deepEqual(shots.map(s=>s.durationMs),[1250,500,5000,120000]);
  assert.equal(shots[0].action,"空站台\n灯亮。");
  assert.equal(shots[0].evidence.quote,source);
  assert.equal(shots[1].title,"Door");
  assert.equal(shots[1].lines[0].text,"In 8s.");
  for(const length of ["0","-1","121","0.499","1.0002"]) assert.throws(()=>board("镜头：站台（"+length+"秒）"),/0.5–120/);
});

test("rough cut renders the pinned still and preserves a silent shot", async t => {
  const dir = await mkdtemp(join(tmpdir(),"storypilot-rough-image-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const files = createFiles(dir);
  execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=red:s=180x320","-frames:v","1","-threads","1",files.path("chosen.png")]);
  const shot={title:"窗外",action:"远处的红灯",durationMs:1000,speech:[],image:{id:"chosen"},subtitles:[]};
  const path=files.path(await createRoughRenderer().render(files,{shots:[shot]},id=>{
    assert.equal(id,"chosen");return {filename:"chosen.png"};
  },""));
  const pixel=execFileSync("ffmpeg",["-v","error","-ss","0.5","-i",path,"-map","0:v","-frames:v","1",
    "-vf","crop=8:8:176:316,scale=1:1","-pix_fmt","rgb24","-f","rawvideo","pipe:1"]);
  assert.ok(pixel[0]>230 && pixel[1]<15 && pixel[2]<15);
  const sound=execFileSync("ffmpeg",["-v","error","-i",path,"-map","0:a","-f","s16le","pipe:1"]);
  assert.ok(sound.length>=48000 && sound.every(byte=>byte===0));
});

test("cold screenplay renders offline speech, survives restart and preserves both edited cuts", async t => {
  const dir = await mkdtemp(join(tmpdir(),"storypilot-rough-test-"));
  let app, root, count = 0, page;
  async function start(workerInterval = 25) {
    app = createApp({dbPath:join(dir,"project.db"),mediaDirectory:dir,workerInterval,
      provider:{ready:false,supports:()=>false,submit(){count++;throw Error("unexpected media call");}},
      model:{info:{ready:false},generate(){count++;throw Error("unexpected model call");}}});
    app.server.listen(0,"127.0.0.1"); await once(app.server,"listening");
    root = "http://127.0.0.1:"+app.server.address().port;
  }
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  await start();
  const post = (path,body,headers={}) => fetch(root+path,{method:"POST",headers:{"Content-Type":"application/json",...headers},body:JSON.stringify(body)});
  const json = async r => {const value=await r.json(); assert.ok(r.ok,JSON.stringify(value));return value;};
  const input = {title:"雨夜照相馆",scriptText:"老周：谁把照片放在门口？\n小林：是我，照片背面有一个日期。"};
  const since = performance.now();
  const project = await json(await post("/api/projects/from-script",input,{"Idempotency-Key":randomUUID()}));
  const prefix = "/api/projects/"+project.project.id+"/production";
  const ep = prefix+"/episodes/"+project.episodeId;
  const get = async path => json(await fetch(root+path));
  const cold = await get(ep);
  assert.deepEqual(cold.order,[]);
  const submit = revision => post(ep+"/rough-cuts",{baseEpisodeRevisionId:revision});
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER==="1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});t.after(()=>browser.close());
    page = await browser.newPage();
    await page.goto(root+"/?"+new URLSearchParams({project:project.project.id,episode:project.episodeId}));
    await page.getByRole("button",{name:"从剧本拆镜并生成有声粗剪"}).click();
    await page.getByRole("button",{name:"生成有声粗剪",exact:true}).waitFor();
  }
  const pair = await Promise.all([submit(cold.episodeRevisionId),submit(cold.episodeRevisionId)]);
  const first = await json(pair[0]);assert.equal((await json(pair[1])).id, first.id);
  let board = await get(ep);
  assert.equal(board.order.length,2);assert.equal(board.tasks.length,1);
  const regular = await json(await post(ep+"/export-plans",{baseEpisodeRevisionId:board.episodeRevisionId,format:"mp4"}));
  assert.equal(regular.blockers.filter(b=>b.reason==="缺少选用视频").length,2);
  const waitPlayable = async taskId => {
    const deadline = Date.now()+20000;
    while(Date.now()<deadline) {
      const job=await get(prefix+"/tasks/"+taskId);
      if(job.state==="succeeded")return;
      assert.notEqual(job.state,"failed",job.error);
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.fail("render did not finish");
  };
  const readFilm = async (taskId, name) => {
    const base = prefix+"/exports/"+taskId;
    const job = await get(prefix+"/tasks/"+taskId);
    assert.equal(job.state,"succeeded",job.error);
    const response = await fetch(root+base+"/download");assert.equal(response.status,200);
    const bytes = Buffer.from(await response.arrayBuffer());const path=join(dir,name);
    await writeFile(path,bytes);
    const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-show_streams","-of","json",path]));
    assert.deepEqual(probe.streams.map(s=>s.codec_name),["h264","aac","mov_text"]);
    const pcm=execFileSync("ffmpeg",["-v","error","-i",path,"-map","0:a","-ar","8000","-ac","1","-f","s16le","pipe:1"]);
    const speechAt = seconds => {
      const start=seconds*16000, data=pcm.subarray(start,start+16000);
      let peak=0;for(let i=0;i+1<data.length;i+=2)peak=Math.max(peak,Math.abs(data.readInt16LE(i)));
      assert.ok(peak>1000,"audible speech at "+seconds);
    };
    const subs=execFileSync("ffmpeg",["-v","error","-i",path,"-map","0:s:0","-f","srt","pipe:1"],{encoding:"utf8"});
    const range=await fetch(root+base+"/play",{headers:{Range:"bytes=0-31"}});
    assert.equal(range.status,206);assert.equal((await range.arrayBuffer()).byteLength,32);
    return { bytes, pcm, subs, speechAt, frames:Number(probe.streams[0].nb_frames),duration:Number(probe.streams[1].duration),path };
  };
  await waitPlayable(first.id);
  const play = await fetch(root+prefix+"/exports/"+first.id+"/play",{headers:{Range:"bytes=0-31"}});
  assert.equal(play.status,206);await play.arrayBuffer();
  const elapsed=Math.round(performance.now()-since);
  assert.deepEqual((await get(prefix+"/tasks/"+first.id)).roughMetrics,{renderedShots:2,reusedShots:0,speechCalls:2});
  const a = await readFilm(first.id,"initial.mp4");
  assert.equal(a.frames,300);assert.ok(Math.abs(a.duration-10)<0.05);a.speechAt(0);a.speechAt(5);
  assert.match(a.subs,/00:00:05,000 --> 00:00:10,000/);assert.match(a.subs,/谁把照片放在门口/);
  const fields = {dialogue:"别出声，门外还有人。",durationMs:3000};
  if (page) {
    await page.reload();await page.getByRole("button",{name:"播放有声粗剪"}).click();
    await page.locator("dialog video").evaluate(async video=>{video.muted=true;await video.play();video.pause();});
    await page.keyboard.press("Escape");
    const editor=page.locator('form[data-form="shot"]');
    await editor.locator('[name="dialogue"]').fill(fields.dialogue);
    await editor.locator('[name="durationMs"]').fill(String(fields.durationMs));
    await Promise.all([page.waitForResponse(r=>r.url().endsWith("/shot-edits") && r.ok()),
      editor.getByRole("button",{name:"保存镜头"}).click()]);
    board=await get(ep);
  } else board=await json(await post(ep+"/shot-edits",{baseEpisodeRevisionId:board.episodeRevisionId,operations:[{op:"update",shotId:board.order[0],fields}]}));
  assert.equal(board.shots[board.order[0]].revision.durationMs,3000);
  await app.close();await start(0);
  const next=await json(await submit(board.episodeRevisionId));assert.notEqual(first.id,next.id);
  assert.equal((await submit(randomUUID())).status,409);
  await app.close();await start();await waitPlayable(next.id);
  const reuse = (await get(prefix+"/tasks/"+next.id)).roughMetrics;
  assert.deepEqual(reuse,{renderedShots:1,reusedShots:1,speechCalls:1});
  const b=await readFilm(next.id,"edited.mp4");
  assert.equal(b.frames,240);assert.ok(Math.abs(b.duration-8)<0.05);b.speechAt(0);b.speechAt(3);
  const frame = (film,at) => execFileSync("ffmpeg",["-v","error","-ss",String(at),"-i",film.path,"-map","0:v:0","-frames:v","1","-f","hash","-hash","sha256","pipe:1"]).toString();
  assert.notEqual(frame(a,4),frame(a,6));
  assert.equal(frame(b,4),frame(a,6));
  assert.notDeepEqual(b.pcm.subarray(0,16000),a.pcm.subarray(0,16000));
  assert.match(b.subs,/00:00:03,000 --> 00:00:08,000/);assert.match(b.subs,/别出声，门外还有人/);
  assert.equal((await json(await submit(board.episodeRevisionId))).id,next.id);
  assert.deepEqual(Buffer.from(await (await fetch(root+prefix+"/exports/"+first.id+"/play")).arrayBuffer()),a.bytes);
  assert.equal((await get(ep)).tasks.length,2);assert.equal(count,0);
  if (page) {
    await page.goto(root+"/?"+new URLSearchParams({project:project.project.id,episode:project.episodeId}));
    await page.getByText("本次合成 1 镜 · 复用 1 镜 · 本地朗读 1 次",{exact:true}).waitFor();
    await page.close();
  }
  const update = async operations => {
    board = await json(await post(ep+"/shot-edits",{baseEpisodeRevisionId:board.episodeRevisionId,operations}));
    const job = await json(await submit(board.episodeRevisionId));await waitPlayable(job.id);
    return get(prefix+"/tasks/"+job.id);
  };
  const firstShot=board.order[0],secondShot=board.order[1];
  const captionsOnly = await update([{op:"update",shotId:firstShot,fields:{
    subtitles:[{text:"门外传来脚步声",startMs:200,endMs:900}]
  }}]);
  assert.deepEqual(captionsOnly.roughMetrics,{renderedShots:0,reusedShots:2,speechCalls:0});
  const cues = await (await fetch(root+prefix+"/exports/"+captionsOnly.id+"/subtitles")).text();
  assert.match(cues,/00:00:00.200 --> 00:00:00.900/);assert.match(cues,/门外传来脚步声/);
  app.db.prepare("UPDATE rough_cut_segments SET checksum='damaged' WHERE episode_id=? AND shot_id=?")
    .run(project.episodeId,secondShot);
  const recovered = await update([{op:"update",shotId:firstShot,fields:{framing:"特写"}}]);
  assert.deepEqual(recovered.roughMetrics,{renderedShots:1,reusedShots:1,speechCalls:1});
  const moved=await update([{op:"reorder",order:[secondShot,firstShot]}]);
  assert.deepEqual(moved.roughMetrics,{renderedShots:2,reusedShots:0,speechCalls:2});
  const saved = app.db.prepare("SELECT COUNT(*) AS n FROM rough_cut_segments WHERE episode_id=?").get(project.episodeId);
  assert.equal(saved.n,2);
  // A v60 task can share the current episode revision. Keep it playable, but
  // do not use it to satisfy a request for the new casting recipe.
  app.db.prepare("UPDATE production_tasks SET doc=json_remove(doc,'$.input.manifest.voiceRecipe') WHERE id=?").run(moved.id);
  const upgraded=await json(await submit(board.episodeRevisionId));
  assert.notEqual(upgraded.id,moved.id);
  await waitPlayable(upgraded.id);
  assert.equal((await json(await submit(board.episodeRevisionId))).id,upgraded.id);
  assert.equal((await fetch(root+prefix+"/exports/"+moved.id+"/play")).status,200);
  if (process.env.STORYPILOT_QA_ROUGH_SAMPLE) await copyFile(b.path,process.env.STORYPILOT_QA_ROUGH_SAMPLE);
  t.diagnostic(JSON.stringify({firstPlayableMs:elapsed,initialSeconds:a.duration,editedSeconds:b.duration,initialFrames:a.frames,editedFrames:b.frames,externalCalls:count}));
});

test("cast rehearsal gives two speakers distinct PCM for identical words and reuses unaffected takes", async t => {
  const dir = await mkdtemp(join(tmpdir(),"storypilot-cast-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const script = "老周：是我。\n小林：是我。\n老周：是我。";
  const shots = Object.fromEntries(scriptRoughShots(script).map(({fields},i)=>["s"+i,{
    id:"s"+i,selected:{},revisions:[{...fields,id:"v"+i,assetIds:[],durationMs:2000}]
  }]));
  const episode = {id:"ep",scripts:[{text:script}],order:Object.keys(shots),shots,assets:{
    lin:{category:"character",name:"小林"},zhou:{category:"character",name:"老周"}
  }};
  const files = createFiles(dir), saved = new Map();
  const renderer = createRoughRenderer(process.env,{
    get:(_,id,key)=>saved.get(id)?.key===key ? saved.get(id) : null,
    put:(_,id,key,video,pcm)=>saved.set(id,{key,video,pcm})
  });
  const render = ()=>renderer.renderCut(files,roughManifest(episode,()=>null),()=>null,"",episode.id);
  assert.deepEqual((await render()).metrics,{renderedShots:3,reusedShots:0,speechCalls:3});
  assert.deepEqual(saved.get("s0").pcm,saved.get("s2").pcm);
  assert.notDeepEqual(saved.get("s0").pcm,saved.get("s1").pcm);
  // Reassign the last line through the existing structured dialogue editor.
  shots.s2.revisions.push({...shots.s2.revisions[0],id:"recast",lines:[{speakerAssetId:"lin",text:"是我。"}]});
  assert.deepEqual((await render()).metrics,{renderedShots:1,reusedShots:2,speechCalls:1});
  assert.deepEqual(saved.get("s1").pcm,saved.get("s2").pcm);
});

test("older segment cache retains audio and verifies newly cached pacing", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE rough_cut_segments (
    episode_id TEXT, shot_id TEXT, signature TEXT, checksum TEXT, video BLOB, audio BLOB,
    PRIMARY KEY(episode_id,shot_id)) WITHOUT ROWID`);
  const video = Buffer.from("clip"), pcm = Buffer.from([1,2,3,4]);
  const packed = deflateRawSync(pcm);
  const checksum = createHash("sha256").update(video).update(packed).digest("hex");
  db.prepare("INSERT INTO rough_cut_segments VALUES (?,?,?,?,?,?)").run("ep","shot","v89",checksum,video,packed);
  const cache = createRoughCache(db);
  const old = await cache.get("ep","shot","v89",2);
  assert.deepEqual(old.pcm,pcm);
  assert.deepEqual(old.timing,[]);
  const timing = [{lineId:"line",naturalMs:2868,slotMs:800}];
  await cache.put("ep","shot","v90",video,pcm,timing);
  assert.deepEqual((await createRoughCache(db).get("ep","shot","v90",2)).timing,timing);
  db.exec("UPDATE rough_cut_segments SET timing='[]'");
  assert.equal(await cache.get("ep","shot","v90",2),null);
});

test("shared dialogue timing matches exhaustive millisecond allocation across 2048 fixed cases", () => {
  let state=91;
  const sample=limit=>{
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    return Math.floor(state/2**32*limit);
  };
  for(let i=0;i<2048;i++){
    const initial=[34+sample(1250),34+sample(1250)];
    const natural=[1+sample(1650),1+sample(1650)];
    const total=initial[0]+initial[1];
    const cost=slots=>{
      if(slots.some((n,k)=>n<34 || (initial[k]>=natural[k] && n<natural[k]))) return Infinity;
      return Math.max(1,...natural.map((ms,k)=>ms/slots[k]));
    };
    let optimal=cost(initial);
    for(let n=34;n<=total-34;n++) optimal=Math.min(optimal,cost([n,total-n]));
    const actual=sharedDialogueDurations(initial,natural);
    assert.equal(actual[0]+actual[1],total);
    assert.equal(cost(actual),optimal);
    if(cost(initial)===1) assert.deepEqual(actual,initial);
  }
});

test("multi-line timing matches all legal three-line splits and protects already fitting lines",()=>{
  for (let i=0;i<1024;i++) {
    const initial=[34+i%13,34+(i*7)%15,34+(i*11)%17];
    const natural=[25+(i*3)%87,24+(i*13)%69,29+(i*17)%81];
    const total=initial.reduce((a,b)=>a+b);
    const cost=slots=>slots.some((ms,k)=>ms<34 || (natural[k]<=initial[k] && ms<natural[k]))
      ? Infinity : Math.max(1,...slots.map((ms,k)=>natural[k]/ms));
    let best=cost(initial);
    for (let a=34;a<=total-68;a++) for(let b=34;b<=total-a-34;b++) best=Math.min(best,cost([a,b,total-a-b]));
    const actual=sharedDialogueDurations(initial,natural);
    assert.equal(actual.reduce((a,b)=>a+b),total);
    assert.equal(cost(actual),best);
  }
});

test("fractional rough cuts keep frame boundaries, dialogue and cache entries aligned", async t => {
  const dir = await mkdtemp(join(tmpdir(), "storypilot-fractional-cut-"));
  function external() { assert.fail("rough cut should stay local"); }
  const app = createApp({
    dbPath: join(dir, "project.db"), mediaDirectory: dir, workerInterval: 0,
    provider: { ready: false, supports: () => false, submit: external },
    model: { info: { ready: false }, generate: external }
  });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function api(path, data) {
    const form = data instanceof FormData;
    const response = await fetch(origin + path, data && {
      method: "POST",
      headers: form ? {} : { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: form ? data : JSON.stringify(data)
    });
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  }
  const ff = (...args) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args]);
  const scriptText = Array.from({ length: 10 }, (_, i) => "镜头：站台空镜" + (i + 1) + "（0.51秒）").join("\n");
  const project = await api("/api/projects/from-script", { title: "站台切点", scriptText });
  const prod = "/api/projects/" + project.project.id + "/production";
  const ep = prod + "/episodes/" + project.episodeId;
  let board = await api(ep);
  const sourceBase = board.episodeRevisionId;
  const based = fields => ({ episodeId: project.episodeId, baseEpisodeRevisionId: board.episodeRevisionId, ...fields });

  async function render(baseEpisodeRevisionId = board.episodeRevisionId) {
    const submit = () => api(ep + "/rough-cuts", { baseEpisodeRevisionId });
    const [first, duplicate] = await Promise.all([submit(), submit()]);
    assert.equal(first.id, duplicate.id);
    await app.production.runOne(true);
    const task = await api(prod + "/tasks/" + first.id);
    assert.equal(task.state, "succeeded", task.error);
    return task;
  }
  const original = await render(sourceBase);
  board = await api(ep);
  assert.deepEqual(board.order.map(id => board.shots[id].revision.durationMs), Array(10).fill(510));
  const path = task => prod + "/exports/" + task.id + "/play";
  async function download(task) {
    const response = await fetch(origin + path(task));
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  }
  async function inspect(task) {
    const file = join(dir, task.id + ".mp4");
    await writeFile(file, await download(task));
    return file;
  }
  function assertFrameClock(file) {
    const { streams: [track], frames } = JSON.parse(execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_frames", "-show_streams",
      "-show_entries", "frame=best_effort_timestamp:stream=time_base,nb_frames,duration", "-of", "json", file
    ]));
    t.diagnostic(JSON.stringify({ frames: Number(track.nb_frames), videoSeconds: Number(track.duration) }));
    assert.equal(frames.length, 153);
    assert.equal(Number(track.duration), 5.1);
    const [num, den] = track.time_base.split("/").map(Number);
    assert.ok(frames.every((frame, i) => frame.best_effort_timestamp * num * 30 === i * den));
  }
  const originalFile = await inspect(original);
  assertFrameClock(originalFile);

  // Existing exports must stay readable, and a request on their original
  // pre-boarding revision should produce one replacement on the new recipe.
  app.db.prepare("UPDATE production_tasks SET doc=json_remove(doc,'$.input.manifest.timingRecipe') WHERE id=?").run(original.id);
  const upgraded = await render(sourceBase);
  assert.notEqual(upgraded.id, original.id);
  assert.deepEqual(upgraded.roughMetrics, { renderedShots: 0, reusedShots: 10, speechCalls: 0 });

  const id = board.order[7];
  const video = join(dir, "tone.mp4");
  ff("-f", "lavfi", "-i", "color=lime:s=180x320:r=30:d=1",
    "-f", "lavfi", "-i", "sine=frequency=750:sample_rate=24000:duration=1",
    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", video);
  const data = new FormData();
  for (const [key, value] of Object.entries(based({ slot: "video", targetId: id }))) data.set(key, value);
  data.set("file", new Blob([await readFile(video)], { type: "video/mp4" }), "tone.mp4");
  const media = await api(ep + "/uploads", data);
  board = await api(prod + "/shots/" + id + "/selection", based({ slot: "video", mediaVersionId: media.id }));
  board = await api(prod + "/shots/" + id + "/subtitles", based({
    subtitles: [{ startMs: 0, endMs: 510, text: "站台提示音" }]
  }));

  function assertAlignment(file, startMs, endFrame) {
    const pixels = ff("-i", file, "-map", "0:v:0", "-vf", "crop=8:8:176:316,scale=1:1",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1");
    const green = [];
    for (let i = 0; i < pixels.length; i += 3) {
      if (pixels[i + 1] > 200 && pixels[i] < 50 && pixels[i + 2] < 50) green.push(i / 3);
    }
    assert.deepEqual(green, Array.from({ length: endFrame - 107 }, (_, i) => 107 + i));
    const subtitles = ff("-i", file, "-map", "0:s:0", "-f", "srt", "pipe:1").toString("utf8");
    const clock = ms => "00:00:0" + Math.floor(ms / 1000) + "," + String(ms % 1000).padStart(3, "0");
    assert.ok(subtitles.includes(clock(startMs) + " --> " + clock(startMs + 510)));
    const audioSeconds = Number(execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0", file
    ]));
    assert.ok(Math.abs(audioSeconds - (startMs + 3 * 510) / 1000) < 0.001);
    const pcm = ff("-i", file, "-map", "0:a:0", "-ar", "24000", "-f", "s16le", "pipe:1");
    function peak(fromMs, toMs) {
      let max = 0;
      for (let i = fromMs * 48; i < toMs * 48; i += 2) max = Math.max(max, Math.abs(pcm.readInt16LE(i)));
      return max;
    }
    assert.ok(peak(startMs - 60, startMs - 20) < 100);
    assert.ok(peak(startMs + 20, startMs + 55) > 1500);
    assert.ok(peak(startMs + 455, startMs + 490) > 1500);
    assert.ok(peak(startMs + 535, startMs + 575) < 100);
  }
  const voicedBase = board.episodeRevisionId;
  const voiced = await render();
  assert.deepEqual(voiced.roughMetrics, { renderedShots: 1, reusedShots: 9, speechCalls: 0 });
  const voicedFile = await inspect(voiced);
  assertFrameClock(voicedFile);
  assertAlignment(voicedFile, 3570, 122);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(origin + "/?" + new URLSearchParams({ project: project.project.id, episode: project.episodeId }));
      await page.locator("#task-" + voiced.id).getByRole("button", { name: "播放有声粗剪", exact: true }).click();
      await page.waitForFunction(() => {
        const video = document.querySelector("dialog[open] video");
        return video?.readyState >= 1 && video.textTracks[0]?.cues?.length > 0;
      });
      const range = await page.locator("dialog[open] video").evaluate(video => {
        const cue = video.textTracks[0].cues[0];
        return [video.duration, cue.startTime, cue.endTime];
      });
      assert.deepEqual(range, [5.1, 3.57, 4.08]);
    } finally {
      await browser.close();
    }
  }

  board = await api(ep + "/shot-edits", based({
    operations: [{ op: "update", shotId: board.order[0], fields: { durationMs: 520 } }]
  }));
  const retimed = await render();
  assert.deepEqual(retimed.roughMetrics, { renderedShots: 6, reusedShots: 4, speechCalls: 0 });
  const retimedFile = await inspect(retimed);
  assertFrameClock(retimedFile);
  assertAlignment(retimedFile, 3580, 123);
  app.db.prepare("UPDATE production_tasks SET doc=json_remove(doc,'$.input.manifest.timingRecipe') WHERE id=?").run(voiced.id);
  assert.equal((await render(voicedBase)).id, voiced.id);
  assert.deepEqual(await download(voiced), await readFile(voicedFile));
  assert.deepEqual(await download(original), await readFile(originalFile));
});

