import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { createApp } from "../src/server.mjs";

const exec = promisify(execFile);
const source = resolve(process.argv[2] ?? fileURLToPath(new URL("./demo-media/photo-studio", import.meta.url)));
const destination = resolve(process.argv[3] ?? "photo-studio-preview");
const ffmpeg = process.env.STORYPILOT_FFMPEG || "ffmpeg";
const ffprobe = process.env.STORYPILOT_FFPROBE || "ffprobe";
const shots = [
  { title: "关门前", action: "夜里，阿禾在照相馆的抽屉里发现一张没登记的合照。", text: "快十二点了。怎么还有一张没登记的合照？", speaker: 0 },
  { title: "红色印章", action: "阿禾翻过合照，辨认出相纸背面的红印。", text: "这枚红印，是爸爸关店那天才用的。", speaker: 0 },
  { title: "门外来客", action: "银发访客老周隔着雨中的玻璃门叫住阿禾。", text: "阿禾，先别关灯。我来还一张照片。", speaker: 1 },
  { title: "同一枚印章", action: "老周递来另一张带同样印章的相片。", text: "看清日期。明天这个时候，别给任何人开门。", speaker: 1 },
  { title: "明天的日期", action: "阿禾在灯下辨认出相片背面的明天的日期。", text: "十一月二十六号……可今天才二十五号。", speaker: 0 },
  { title: "窗上的人影", action: "老周已经离开。玻璃窗上却浮现另一个人影。", text: "老周？门外那个影子……是谁？", speaker: 0 }
];
const revisedLine = "明晚十一点五十七分。听见敲门声也别开。";
const temp = await mkdtemp(join(tmpdir(), "storypilot-photo-studio-"));
const clipDurationMs = 6000;
const voices = await Promise.all(Array.from({ length: 7 }, (_, i) =>
  readFile(join(source, "voice-" + (i + 1) + ".wav")).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  })));
if (voices.some(Boolean) && !voices.every(Boolean)) throw new Error("有声样片需要全部七个语音文件");
const hasSpeech = voices.every(Boolean);
const requests = [];
const provider = {
  ready: hasSpeech,
  supports: kind => kind === "speech",
  async submit(job) {
    assert.equal(job.kind, "speech");
    assert.equal(job.input.text, revisedLine);
    requests.push(job.kind);
    return job.id;
  },
  async status() { return { status: "succeeded" }; },
  async download() { return voices[6]; }
};
const model = {
  info: { ready: true }, fingerprint: "photo-studio-scripted-review",
  async generate(_prompt, input) {
    assert.equal(input.type, "revision_agent");
    if (!input.observations.length) return { tool: "inspect_shots", args: { shotNumbers: [4] } };
    if (input.observations.length === 1) {
      const { shotId, revision } = input.observations[0].result.shots[0];
      const fields = hasSpeech ? { lines: revision.lines.map(line => ({ ...line, text: revisedLine })) } :
        { subtitles: [{ startMs: 700, endMs: 4900, text: revisedLine }] };
      return { tool: "check_patch", args: { operations: [{ op: "update", shotId, fields }] } };
    }
    return { tool: "finish", args: { decision: "propose", message: "只修改老周在第四镜头说的时间。" } };
  }
};

let app;
const start = Date.now();
try {
  await mkdir(destination, { recursive: true });
  const panels = [[2,2,392,641], [401,2,403,641], [810,2,405,641],
    [2,648,392,641], [401,648,403,641], [810,648,405,641]];
  for (const [index, [x, y, width, height]] of panels.entries()) {
    const filter = [
      "crop=" + width + ":" + height + ":" + x + ":" + y + ":exact=1",
      "scale=720:1280:force_original_aspect_ratio=increase",
      "crop=720:1280",
      "zoompan=z='1.015+on*0.0004':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=180:s=720x1280:fps=30",
      "setsar=1", "fade=t=in:st=0:d=0.28", "fade=t=out:st=5.76:d=0.24"
    ].join(",");
    await exec(ffmpeg, ["-v", "error", "-nostdin", "-i", join(source, "storyboard.png"), "-filter_threads", "1",
      "-vf", filter, "-frames:v", "180", "-an", "-c:v", "libx264", "-threads", "2", "-preset", "fast",
      "-crf", "20", "-pix_fmt", "yuv420p", join(temp, "shot-" + index + ".mp4")], { windowsHide: true });
  }
  process.env.STORYPILOT_VOICE_PRESETS = JSON.stringify([{ id: "a", label: "阿禾" }, { id: "z", label: "老周" }]);
  if (process.env.STORYPILOT_QA_FOUR_TRACK === "1") process.env.STORYPILOT_SPEECH_LINE_PRICE = "0.25";
  app = createApp({ dbPath: ":memory:", mediaDirectory: join(temp, "media"), accessConfig: {}, provider, model, workerInterval: 20 });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;

  async function request(path, body, status = 200, key) {
    const form = body instanceof FormData;
    const headers = body && !form ? { "Content-Type": "application/json" } : {};
    if (key) headers["Idempotency-Key"] = key;
    const response = await fetch(origin + path, { method: body ? "POST" : "GET", headers,
      body: form ? body : body && JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, path + ": " + JSON.stringify(result));
    return result;
  }
  async function until(path, state) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const value = await request(path);
      if (value.state === state) return value;
      if (value.state === "failed") throw new Error(value.error);
      await wait(100);
    }
    throw new Error("等待任务超时 " + path);
  }
  const project = await request("/api/projects", { title: "《明日照相馆》", format: "comic" }, 201);
  const prefix = "/api/projects/" + project.id + "/production";
  let episode = await request(prefix + "/episodes", { title: "《明日照相馆》", scriptText: shots.map(shot => shot.action).join("\n") }, 201);
  const episodePath = prefix + "/episodes/" + episode.id;
  const based = input => ({ ...input, baseEpisodeRevisionId: episode.episodeRevisionId });
  const roles = [];
  for (const [name, voicePresetId] of [["阿禾", "a"], ["老周", "z"]]) {
    const result = await request(episodePath + "/assets", based({ name, category: "character" }), 201);
    roles.push(result.asset.id);
    episode = await request(prefix + "/assets/" + result.asset.id + "/voice",
      { episodeId: episode.id, baseEpisodeRevisionId: result.episodeRevisionId, voicePresetId });
  }
  episode = await request(episodePath + "/shot-edits", based({ operations: shots.map(({ title, action, text, speaker }) => ({
    op: "insert", fields: { title, action, quote: action, durationMs: clipDurationMs,
      ...(hasSpeech ? { lines: [{ speakerAssetId: roles[speaker], text, gapMs: 700 }] } :
        { subtitles: [{ startMs: 700, endMs: 4900, text }] }) }
  })) }));
  async function upload(bytes, mime, slot, targetId) {
    const form = new FormData();
    for (const [key, value] of Object.entries(based({ slot, targetId }))) form.set(key, value);
    form.set("file", new Blob([bytes], { type: mime }), slot + (slot === "video" ? ".mp4" : ".wav"));
    return request(episodePath + "/uploads", form, 201);
  }
  for (const [index, shotId] of episode.order.entries()) {
    const target = prefix + "/shots/" + shotId + "/selection";
    const video = await upload(await readFile(join(temp, "shot-" + index + ".mp4")), "video/mp4", "video", shotId);
    episode = await request(target, based({ slot: "video", mediaVersionId: video.id }));
    if (hasSpeech) {
      const lineId = episode.shots[shotId].revision.lines[0].id;
      const audio = await upload(voices[index], "audio/wav", "speech", lineId);
      episode = await request(target, based({ slot: "speech", lineId, mediaVersionId: audio.id }));
    }
  }
  if (process.env.STORYPILOT_QA_FOUR_TRACK === "1") {
    assert.ok(hasSpeech, "四轨返工验收需要七个配音文件");
    const endpoint = episodePath + "/timeline";
    const {snapshot} = await request(endpoint);
    // Retain an independently edited subtitle to detect accidental storyboard reassembly.
    const firstCue = snapshot.timeline.cues[0];
    const edit = await fetch(origin + endpoint, {method:"PATCH", headers:{"Content-Type":"application/json","Idempotency-Key":randomUUID()},
      body:JSON.stringify({baseEpisodeRevisionId:snapshot.episodeRevisionId,baseTimelineRevisionId:snapshot.timelineRevisionId,
        commands:[{type:"setCue",cueId:firstCue.cueId,cue:{...firstCue,styleId:"highlight"}}]})});
    assert.equal(edit.status,200,await edit.text());
    const {snapshot:original} = await request(endpoint);
    const exports = endpoint + "/exports";
    const first = await request(exports,{timelineRevisionId:original.timelineRevisionId,height:1280,burnCaptions:true},202);
    await until(exports + "/" + first.id, "succeeded");
    const frame = 3 * 180 + 30;
    const note = await request(exports+"/"+first.id+"/notes",{requestId:randomUUID(),frame,text:"第四镜头老周把警告改为："+revisedLine});
    const link = await request(exports+"/"+first.id+"/director",{noteId:note.id},202);
    const draftPath = prefix+"/drafts/"+link.draftId;
    const draft = await until(draftPath,"open");
    const input = based({draftRevisionId:draft.draftRevisionId,timelineFilm:true});
    const over = await request(draftPath+"/repair-plan",{...input,budgetMinor:1});
    assert.ok(over.blockers.some(row=>row.reason.includes("超过")));
    const plan = await request(draftPath+"/repair-plan",{...input,budgetMinor:100});
    assert.deepEqual(plan.blockers,[]);
    assert.deepEqual(plan.steps.map(s=>s.kind),["speech"]);
    assert.equal(plan.impact.reusedVideo.length,6);
    const receipt = await request(prefix+"/generation-plans/"+plan.planId+"/submit",{acknowledgeEstimate:true},202,plan.planId);
    const taskPath = prefix+"/tasks/"+receipt.tasks[0].id;
    const task = await until(taskPath,"succeeded");
    assert.deepEqual(requests,["speech"]);
    episode = await request(taskPath+"/adopt-repair", based({}));
    const adopted = (await request(endpoint)).snapshot;
    assert.deepEqual(adopted.timeline.clips.map(c=>c.videoVersionId),original.timeline.clips.map(c=>c.videoVersionId));
    assert.equal(adopted.timeline.cues[0].styleId,"highlight");
    assert.equal(adopted.timeline.cues.find(c=>c.lineId===original.timeline.dialogue[3].lineId).text,revisedLine);
    for (const [index,id] of [first.id,task.repair.renderId].entries()) {
      const response = await fetch(origin+exports+"/"+id+"/mp4");
      assert.equal(response.status,200);
      const file=join(destination,"Tomorrow-Photo-Studio-four-track-"+(index ? "B" : "A")+".mp4");
      await writeFile(file,Buffer.from(await response.arrayBuffer()));
      const {stdout}=await exec(ffprobe,["-v","error","-select_streams","v:0","-show_entries","stream=nb_frames","-of","csv=p=0",file]);
      assert.equal(Number(stdout.trim()),1080);
    }
    await request(taskPath+"/undo-repair", based({}));
    assert.deepEqual((await request(endpoint)).snapshot.timeline,original.timeline);
    console.log(JSON.stringify({shots:6,seconds:36,videoSubmissions:0,speechSubmissions:1,framesPerFilm:1080,
      budgetMinor:100,remainingMinor:plan.remainingMinor,restoredOriginal:true}));
  } else {
  const baseline = episode;
  const draftPlan = await request(episodePath + "/export-plans", based({ format: "mp4" }));
  assert.deepEqual(draftPlan.blockers, []);
  const first = await request(prefix + "/export-plans/" + draftPlan.planId + "/submit",
    { acknowledgedIssueIds: draftPlan.review.map(issue => issue.id) }, 202, randomUUID());
  async function saveRender(id, filename) {
    const root = prefix + "/exports/" + id;
    const path = join(destination, filename);
    const response = await fetch(origin + root + "/download");
    assert.equal(response.status, 200);
    await writeFile(path, Buffer.from(await response.arrayBuffer()));
    const { stdout } = await exec(ffprobe, ["-v", "error",
      "-show_entries", "stream=codec_name,width,height:format=duration", "-of", "json", path]);
    const info = JSON.parse(stdout);
    assert.deepEqual(info.streams.map(item => item.codec_name), ["h264", "aac", "mov_text"]);
    assert.equal(info.streams[0].width, 720);
    assert.equal(info.streams[0].height, 1280);
    assert.ok(Math.abs(Number(info.format.duration) - 36) <= 0.08);
    return request(root + "/timeline");
  }
  await until(prefix + "/tasks/" + first.exportId, "succeeded");
  const timeline = await saveRender(first.exportId, "Tomorrow-Photo-Studio-v1.mp4");
  const initialMs = Date.now() - start;
  const target = timeline.shots[3];
  const started = Date.now();
  const review = await request(prefix + "/exports/" + first.exportId + "/review", based({
    shotId: target.shotId, timeMs: target.startMs + 950, lineId: target.lines[0]?.lineId,
    request: "第四镜头老周把警告改为：" + revisedLine
  }), 202);
  const reviewPath = prefix + "/drafts/" + review.draftId;
  const draft = await until(reviewPath, "open");
  const plan = await request(reviewPath + "/repair-plan", based({ draftRevisionId: draft.draftRevisionId, previewFilm: true }));
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.steps.map(step => step.kind), hasSpeech ? ["speech"] : []);
  const submitted = await request(prefix + "/generation-plans/" + plan.planId + "/submit", {
    [plan.estimatedCost.status === "estimated" ? "acknowledgeEstimate" : "acknowledgeUnknownCost"]: true
  }, 202, randomUUID());
  const taskPath = prefix + "/tasks/" + submitted.tasks[0].id;
  const candidate = await until(taskPath, "succeeded");
  assert.equal((await request(episodePath)).episodeRevisionId, baseline.episodeRevisionId);
  const candidateTimeline = await saveRender(candidate.repair.renderId, "Tomorrow-Photo-Studio-v2.mp4");
  assert.deepEqual(candidateTimeline.shots.map(shot => [shot.startMs, shot.endMs]),
    timeline.shots.map(shot => [shot.startMs, shot.endMs]));
  episode = await request(taskPath + "/adopt-repair", based({}));
  assert.ok(episode.order.every(id => episode.shots[id].selected.video === baseline.shots[id].selected.video));
  if (hasSpeech) assert.equal(candidateTimeline.shots[3].lines[0].text, revisedLine);
  const undo = await request(taskPath + "/undo-repair", based({}));
  assert.equal(undo.renderId, first.exportId);
  assert.deepEqual((await request(episodePath)).shots, baseline.shots);
  console.log(JSON.stringify({ shots: shots.length, seconds: 36, speech: hasSpeech, firstFilmMs: initialMs,
    reviewToAdoptionAndUndoMs: Date.now() - started, reusedVideos: shots.length,
    repairMediaRequests: requests, candidateMetrics: candidate.metrics, billedProvider: null }, null, 2));
  }
} finally {
  await app?.close();
  await rm(temp, { recursive: true, force: true });
}
