import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/server.mjs";
import { makeComposition } from "../src/production/timeline-composition.mjs";
import { simulateTimelineEdit } from "../src/production/timeline-agent.mjs";

const ffmpeg = process.env.STORYPILOT_FFMPEG || "ffmpeg";
const ffprobe = process.env.STORYPILOT_FFPROBE || "ffprobe";
let mediaReady = false;
try {
  for (const program of [ffmpeg, ffprobe]) execFileSync(program, ["-version"], { stdio: "ignore" });
  mediaReady = true;
} catch {}

test("timeline edit limits dialogue gain to the marked clip and preserves other tracks", () => {
  const snapshot = {timelineRevisionId:"base",timeline:{originalGain:100,music:[],cues:[],
    clips:[{clipId:"clip",videoVersionId:"v",sourceInFrame:0,sourceOutFrame:90,originalAudio:"source"}],
    dialogue:[{itemId:"line",clipId:"clip",audioVersionId:"a",offsetSamples:0,trimSamples:48000,gain:100}]}};
  const catalog = [{id:"v",kind:"video",length:100},{id:"a",kind:"audio",length:48000}];
  const media = id => ({episodeId:"e",filename:id+".mp4"});
  const manifest = makeComposition(snapshot,catalog,{id:"e",shots:{}},"验收",1,media,{height:1280,burnCaptions:false});
  const edit = {kind:"dialogue_gain",itemId:"line",gain:70};
  const result = simulateTimelineEdit(manifest,"clip",edit);
  assert.equal(result.manifest.dialogue[0].gain,70);
  assert.equal(result.manifest.dialogue[0].startSamples,manifest.dialogue[0].startSamples);
  assert.deepEqual(result.manifest.clips,manifest.clips);
  assert.equal(result.manifest.originalGain,100);
  assert.equal(manifest.dialogue[0].gain,100);
  assert.throws(() => simulateTimelineEdit(manifest,"clip",{...edit,trimSamples:1}),{code:"timeline_edit_fields"});
  assert.throws(() => simulateTimelineEdit(manifest,"clip",{...edit,itemId:"unknown"}),{code:"timeline_edit_scope"});
});

test("director uses validation feedback, resumes after restart and produces a versioned A/B subtitle candidate", {skip:!mediaReady}, async t => {
  const dir = await mkdtemp(join(tmpdir(),"storypilot-timeline-agent-"));
  let app, origin, snapshot, head, registered, providerSubmissions=0;
  const remote = createServer((req,res) => {
    const value = req.url.endsWith("/state") ? {snapshot:head,media:registered} :
      req.url.includes("?revisionId=") ? snapshot : head;
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify(value));
  });
  remote.listen(0,"127.0.0.1");
  await once(remote,"listening");
  t.after(async () => {
    await app?.close();
    await new Promise(resolve => remote.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const model = {info:{ready:true},async generate(system,{observations,request}) {
    assert.match(system,/inspect_timeline/);
    if (!observations.length) return {tool:"inspect_timeline",args:{}};
    if (request === "Lower the separate dialogue track") {
      if (observations.length === 1) {
        const [line] = observations[0].result.dialogue;
        assert.equal(line.gain,100);
        return {tool:"check_timeline_edit",args:{kind:"dialogue_gain",itemId:line.itemId,gain:65}};
      }
      return {tool:"finish",args:{decision:"propose",candidateId:observations[1].result.candidate.id,message:"降低独立对白轨音量。"}};
    }
    const target = observations[0].result.cues.find(cue => cue.text === "Wait for me");
    assert.ok(target);
    const edit = {kind:"subtitle",cueId:target.cueId};
    if (observations.length === 1) {
      if (request === "Check the timing") return {tool:"finish",args:{decision:"clarify",message:"哪一句需要改？"}};
      return {tool:"check_timeline_edit",args:{...edit,startMs:800,endMs:1800}};
    }
    assert.match(observations[1].result.message,/重叠/);
    if (observations.length === 2) return {tool:"check_timeline_edit",args:{...edit,startMs:750,endMs:1450}};
    const receipt = observations[2].result.candidate;
    assert.equal(receipt.video,0);
    return {tool:"finish",args:{decision:"propose",candidateId:receipt.id,message:"把字幕延后并避开下一句。"}};
  }};
  const provider = {ready:false,submit(){providerSubmissions++;throw Error("Unexpected media generation");}};
  async function launch() {
    app = createApp({dbPath:join(dir,"story.sqlite"),mediaDirectory:join(dir,"media"), model, provider,
      workerInterval:3600000, timelineEnv:{STORYPILOT_TIMELINE_URL:"http://127.0.0.1:"+remote.address().port,
        STORYPILOT_TIMELINE_GATEWAY_KEY:"timeline-agent-fixture-key-local-000"}});
    app.server.listen(0,"127.0.0.1");
    await once(app.server,"listening");
    origin = "http://127.0.0.1:"+app.server.address().port;
  }
  async function api(path, body, status) {
    const request = body instanceof FormData ? {method:"POST",headers:{"Idempotency-Key":"agent-source"},body} :
      body === undefined ? {} : {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)};
    const response=await fetch(origin+path,request);
    const data=await response.json();
    assert.equal(response.status,status??200,JSON.stringify(data));
    return data;
  }
  function jobData(id) {
    return JSON.parse(app.db.prepare("SELECT doc FROM production_tasks WHERE id=?").get(id).doc);
  }
  async function renderUntil(id) {
    for (let n=0;n<30;n++) {
      if (jobData(id).state === "succeeded") return;
      assert.notEqual(jobData(id).state,"failed",jobData(id).error);
      // Drive the same workers without waiting for the production polling interval.
      app.db.prepare("UPDATE production_tasks SET next_at=0 WHERE state='queued'").run();
      await app.production.runOne();
      await app.production.runOne(true);
    }
    assert.fail("Timed out waiting for "+id);
  }
  await launch();
  const input = join(dir,"input.mp4");
  execFileSync(ffmpeg,["-v","error","-f","lavfi","-i","testsrc2=s=180x320:r=30:d=3",
    "-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=3","-c:v","libx264",
    "-pix_fmt","yuv420p","-c:a","aac","-shortest",input]);
  const form = new FormData();
  form.set("file",new Blob([await readFile(input)],{type:"video/mp4"}),"input.mp4");
  const {projectId,episodeId,shotId} = await api("/api/projects/from-video",form,201);
  const root = "/api/projects/"+projectId+"/production";
  const path = root+"/episodes/"+episodeId;
  const episode = await api(path);
  const shot = episode.shots[shotId];
  const voicePath = join(dir,"voice.wav");
  execFileSync(ffmpeg,["-v","error","-f","lavfi","-i","sine=frequency=660:sample_rate=48000:duration=1",voicePath]);
  const voiceUpload = new FormData();
  voiceUpload.set("file",new Blob([await readFile(voicePath)],{type:"audio/wav"}),"voice.wav");
  voiceUpload.set("slot","audio");
  voiceUpload.set("targetId",shotId);
  voiceUpload.set("baseEpisodeRevisionId",episode.episodeRevisionId);
  const voice = await api(path+"/uploads",voiceUpload,201);
  const clip = {clipId:randomUUID(),shotRevisionId:shot.revision.id,videoVersionId:shot.selected.video,
    sourceInFrame:0,sourceOutFrame:90,originalAudio:"source"};
  const cues = [
    {cueId:randomUUID(),clipId:clip.clipId,lineId:null,startMs:100,endMs:600,text:"Wait for me",styleId:"default"},
    {cueId:randomUUID(),clipId:clip.clipId,lineId:null,startMs:1600,endMs:2000,text:"I am here",styleId:"default"}
  ];
  const line = {itemId:randomUUID(),clipId:clip.clipId,lineId:null,audioVersionId:voice.id,
    sourceInSamples:0,offsetSamples:4800,trimSamples:43200,gain:100};
  snapshot = {timelineRevisionId:randomUUID(),hash:"fixture",episodeRevisionId:episode.episodeRevisionId,
    timeline:{clips:[clip],cues,dialogue:[line],music:[],originalGain:100}};
  head = snapshot;
  registered = [{id:clip.videoVersionId,kind:"video",length:90},{id:voice.id,kind:"audio",length:48000}];
  const exportsUrl = path+"/timeline/exports";
  const original = await api(exportsUrl,{timelineRevisionId:snapshot.timelineRevisionId,height:1280,burnCaptions:true},202);
  await renderUntil(original.id);
  const source = exportsUrl+"/"+original.id;
  async function feedback(text) {
    const note = await api(source+"/notes",{requestId:randomUUID(),frame:10,text});
    const start = () => api(source+"/director",{noteId:note.id},202);
    const link = await start();
    assert.deepEqual(await start(),link);
    return {...link,path:root+"/drafts/"+link.draftId};
  }
  const initial = await feedback("Delay the first subtitle, keep the original audio");
  await app.production.runOne();
  await app.production.runOne();
  await app.close();
  app = null;
  await launch();
  await app.production.runOne();
  await app.production.runOne();
  const draft = await api(initial.path);
  assert.equal(draft.state,"staged");
  assert.deepEqual(draft.operations,[]);
  assert.equal(draft.timelineCandidate.kind,"subtitle");
  const trace = await api(initial.path+"/agent-trace");
  assert.deepEqual(trace.turns.map(r=>r.tool),["inspect_timeline","check_timeline_edit","check_timeline_edit","finish"]);
  assert.equal(trace.turns[1].errorCode,"timeline_edit_overlap");
  assert.equal(trace.turns.at(-1).selectedCandidateId,trace.turns[2].candidateId);
  const taskUrl = root+"/tasks/"+draft.repairTaskId;
  await renderUntil(draft.repairTaskId);
  const repair = await api(taskUrl);
  assert.deepEqual(repair.repair.timelineVerification,{kind:"subtitle",sourcePinned:true,protectedTracks:true,providerSubmissions:0});
  assert.equal(providerSubmissions,0);
  const before = jobData(original.id);
  const after = jobData(repair.repair.renderId);
  assert.deepEqual(after.input.manifest.clips,before.input.manifest.clips);
  assert.deepEqual(after.input.manifest.cues[1],before.input.manifest.cues[1]);
  const pcm = job => execFileSync(ffmpeg,["-v","error","-i",join(dir,"media",job.artifacts.mp4),"-vn","-f","s16le","-"],{maxBuffer:1024*1024});
  const raw = pcm(before);
  assert.ok(raw.some(x=>x!==0));
  assert.deepEqual(pcm(after),raw);
  const candidate = exportsUrl+"/"+after.id;
  const srt = await(await fetch(origin+candidate+"/srt")).text();
  assert.match(srt,/00:00:00,766 --> 00:00:01,466\r?\nWait for me/);
  assert.equal((await fetch(origin+candidate+"/play",{headers:{Range:"bytes=0-31"}})).status,206);
  assert.equal((await api(path)).episodeRevisionId,episode.episodeRevisionId);
  if (process.env.STORYPILOT_QA_TIMELINE_AGENT_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(origin + "/timeline?" + new URLSearchParams({ project: projectId, episode: episodeId }));
      await page.getByRole("button", { name:"导出", exact:true }).click();
      await page.locator(".export-job").filter({ hasText: "版本 " + snapshot.timelineRevisionId.slice(0,8) })
        .getByRole("button", { name:"预览成片", exact:true }).click();
      await page.getByText("候选已通过局部改动和受保护轨道检查。", { exact:true }).waitFor();
      await page.getByRole("button", { name:"A 原成片" }).click();
      assert.ok((await page.getByLabel("返工对比").getAttribute("src")).endsWith(source + "/play"));
      await page.getByRole("button", { name:"B 返工候选" }).click();
      assert.ok((await page.getByLabel("返工对比").getAttribute("src")).endsWith(candidate + "/play"));
      assert.ok((await page.getByRole("link", { name:"下载候选字幕" }).getAttribute("href")).endsWith(candidate + "/srt"));
    } finally {
      await browser.close();
    }
  }
  head = {...snapshot,timelineRevisionId:randomUUID()};
  await api(taskUrl+"/adopt-repair",{baseEpisodeRevisionId:episode.episodeRevisionId},409);
  head = snapshot;
  const adopted = await api(taskUrl+"/adopt-repair",{baseEpisodeRevisionId:episode.episodeRevisionId});
  assert.equal(adopted.timelineFilmId,after.id);
  assert.equal(adopted.shots[shotId].selected.video,shot.selected.video);
  await api(taskUrl+"/undo-repair",{baseEpisodeRevisionId:adopted.episodeRevisionId});
  assert.equal((await api(path)).timelineFilmId,before.id);
  const unsure = await feedback("Check the timing");
  await app.production.runOne();
  await app.production.runOne();
  const clarified = await api(unsure.path);
  assert.equal(clarified.decision,"clarify");
  assert.equal(clarified.repairTaskId,undefined);
  const audio = await feedback("Lower the separate dialogue track");
  await renderUntil(audio.taskId);
  const audioDraft = await api(audio.path);
  await renderUntil(audioDraft.repairTaskId);
  const audioTask = await api(root+"/tasks/"+audioDraft.repairTaskId);
  const audioCandidate = jobData(audioTask.repair.renderId);
  assert.deepEqual(audioCandidate.input.manifest.cues,before.input.manifest.cues);
  assert.deepEqual(audioCandidate.input.manifest.clips,before.input.manifest.clips);
  assert.deepEqual(audioCandidate.input.manifest.dialogue,[{...before.input.manifest.dialogue[0],gain:65}]);
  assert.notDeepEqual(pcm(audioCandidate),raw);
  assert.equal(providerSubmissions,0);
});
