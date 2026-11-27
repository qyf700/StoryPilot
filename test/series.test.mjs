import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {createApp} from "../src/server.mjs";
import {createRenderer} from "../src/production/render.mjs";
import {spliceTake,finishTake,inspectAV,renderReference,dialogueEnsemble} from "../src/production/studio-media.mjs";
import {stageSet} from "../src/production/virtual-set.mjs";
import {ltxRetake} from "../src/production/retake.mjs";

const ff=(...args)=>execFileSync("ffmpeg",["-nostdin","-loglevel","error","-y",...args],{maxBuffer:24e6});
const tmp=async t=>{const d=await mkdtemp(join(tmpdir(),"storypilot-series-"));t.after(()=>rm(d,{recursive:true,force:true}));return d;};
const camera={x:0,z:-280,yaw:0,height:160,lens:36};
const geometry={from:camera,to:{...camera,x:80,yaw:-10},subjects:[{name:"甲",kind:"人",pose:"抬手",start:{x:-30,z:60},end:{x:60,z:50}}]};
const sample=new URL("../scripts/demo-media/placeholder.mp4",import.meta.url);

test("series requires task-bound confirmation when the supplier receipt is missing", async t => {
  for (const key of ["STORYPILOT_IMAGE_PRICE", "STORYPILOT_VIDEO_SECOND_PRICE"]) {
    const previous = process.env[key];
    process.env[key] = "0.10";
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const [video, image] = await Promise.all([readFile(sample), readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]);
  const submissions = new Map();
  let loseReceipt = true;
  const provider = { ready: true, supports: () => true,
    async submit(job) {
      submissions.set(job.id, job.kind);
      if (job.kind === "video" && loseReceipt) {
        loseReceipt = false;
        throw Error("替身已收到生成请求，响应前连接断开");
      }
      return job.id;
    },
    async status() { return { status: "succeeded" }; },
    async download(id) { return submissions.get(id) === "video" ? video : image; } };
  const { app, root, api, p, prefix } = await setup(t, { provider });
  const series = prefix + "/series/", production = prefix + "/production", episode = production + "/episodes/" + p.episodeId;
  const initial = await api(episode);
  const edited = await api(episode + "/shot-edits", { baseEpisodeRevisionId: initial.episodeRevisionId,
    operations: [{ op: "insert", fields: { title: "展示照片", action: "员工双手递出照片", durationMs: 5000 } }] });
  const plan = await api(series + "plan", { requestId: randomUUID(), goal: "确认回执丢失后的媒体续跑",
    skill: "mystery", budgetMinor: 120, count: 1, episodeIds: [edited.id] });
  const postContinue = data => fetch(root + series + "continue", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ run: plan.id, ...data }) });
  async function reach(states) {
    for (let index = 0; index < 100; index++) {
      app.production.series.tick(() => true, () => {});
      const run = (await api(series + "state")).runs[0];
      if (states.includes(run.state)) return run;
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
    }
    assert.fail("整剧未达到预期状态");
  }
  await api(series + "start", { run: plan.id });
  const paused = await reach(["paused"]);
  const originalJobId = paused.episodes[0].job;
  const job = await api(production + "/tasks/" + originalJobId);
  const failed = job.repair.steps.find(step => step.kind === "video");
  assert.equal(failed.state, "submissionUnknown");
  assert.equal((await api(production + "/tasks/" + failed.taskId)).providerJobId, undefined);
  assert.equal(submissions.size, 2);
  const ordinary = await postContinue({});
  const afterOrdinary = ordinary.ok ? await reach(["done","paused"]) : (await api(series + "state")).runs[0];
  t.diagnostic(JSON.stringify({ ordinaryContinueStatus: ordinary.status, state: afterOrdinary.state,
    mediaSubmissions: submissions.size, spentMinor: afterOrdinary.spent }));
  assert.equal(ordinary.status, 400);
  assert.equal(afterOrdinary.state, "paused");
  assert.match(afterOrdinary.error, /未收到供应商任务号/);
  assert.equal(afterOrdinary.pendingSubmissionTaskId, originalJobId);
  assert.deepEqual(afterOrdinary.jobs, [originalJobId]);
  assert.equal(afterOrdinary.spent, 60);
  assert.equal(submissions.size, 2);
  assert.equal((await postContinue({ confirmResubmitTaskId: randomUUID() })).status, 400);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: edited.id }));
      const confirm = page.getByRole("button", { name: "核对后重新提交（可能重复计费）" });
      await confirm.waitFor();
      assert.equal(await page.getByRole("button", { name: "已核对，继续" }).count(), 0);
      const acted = page.waitForResponse(response => response.url() === root + series + "continue");
      await confirm.click();
      const response = await acted;
      assert.equal(response.status(), 200);
      assert.equal(response.request().postDataJSON().confirmResubmitTaskId, originalJobId);
    } finally { await browser.close(); }
  } else assert.equal((await postContinue({ confirmResubmitTaskId: originalJobId })).status, 200);
  assert.equal((await postContinue({ confirmResubmitTaskId: originalJobId })).status, 200);
  const done = await reach(["done", "paused"]);
  assert.equal(done.state, "done", done.error);
  assert.notEqual(done.episodes[0].job, originalJobId);
  assert.equal(done.jobs.length, 2);
  assert.equal(done.spent, 120);
  assert.equal(submissions.size, 4);
  const playback = await fetch(root + production + "/exports/" + done.episodes[0].film + "/play", { headers: { Range: "bytes=0-31" } });
  assert.equal(playback.status, 206);
});

async function verifySeriesRecovery(t, mode) {
  for (const key of ["STORYPILOT_IMAGE_PRICE", "STORYPILOT_VIDEO_SECOND_PRICE"]) {
    const previous = process.env[key];
    process.env[key] = "0.10";
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const [video, image] = await Promise.all([readFile(sample), readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]);
  const calls = new Map(), downloads = [], queries = [];
  const queryFailure = mode === "query", renderFailure = mode === "render";
  const provider = { ready: true, supports: () => true,
    async submit(job) { calls.set(job.id, job.kind); return job.id; },
    async status(id) {
      if (calls.get(id) === "video") {
        queries.push(id);
        if (queryFailure && id === queries[0] && queries.length <= 4) throw Error("本地替身查询超时");
      }
      return { status: "succeeded" };
    },
    async download(id) {
      if (calls.get(id) !== "video") return image;
      downloads.push(id);
      if (mode === "download" && downloads.length === 1) throw Error("本地替身断开下载");
      return video;
    } };
  const renderInputs = [];
  let renderer;
  if (renderFailure) {
    const actual = createRenderer();
    renderer = { ...actual, async render(...args) {
      renderInputs.push(args[1]);
      if (renderInputs.length === 1) throw Error("本地故障注入：样片合成中断");
      return actual.render(...args);
    } };
  }
  const { app, root, api, p, prefix } = await setup(t, { provider, renderer });
  const series = prefix + "/series/", production = prefix + "/production", episode = production + "/episodes/" + p.episodeId;
  const original = await api(episode);
  const edited = await api(episode + "/shot-edits", { baseEpisodeRevisionId: original.episodeRevisionId,
    operations: [{ op: "insert", fields: { title: "展示旧照", action: "老周拿起照片", durationMs: 5000 } }] });
  const plan = await api(series + "plan", { requestId: randomUUID(), goal: "从已有供应商任务恢复制作",
    skill: "mystery", budgetMinor: 120, count: 1, episodeIds: [edited.id] });
  async function reach(states) {
    for (let index = 0; index < 100; index++) {
      app.production.series.tick(() => true, () => {});
      const run = (await api(series + "state")).runs[0];
      if (states.includes(run.state)) return run;
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
    }
    assert.fail("整剧未达到预期状态");
  }
  await api(series + "start", { run: plan.id });
  const paused = await reach(["paused"]);
  const jobId = paused.episodes[0].job;
  const task = id => api(production + "/tasks/" + id);
  const failed = await task(jobId);
  const frame = failed.repair.steps.find(step => step.kind === "frame");
  const failedVideo = failed.repair.steps.find(step => step.kind === "video");
  assert.equal(failedVideo.state, queryFailure ? "submissionUnknown" : renderFailure ? "succeeded" : "downloadFailed");
  assert.deepEqual(failedVideo.allowedActions, renderFailure ? [] : [mode]);
  if (renderFailure) {
    assert.equal(failed.repair.renderState, "failed");
    assert.equal(failed.repair.canRetryRender, true);
  }
  const receipt = (await task(failedVideo.taskId)).providerJobId;
  assert.equal(receipt, queries[0]);
  assert.equal(queries.length, queryFailure ? 3 : 1);
  assert.equal(paused.pendingSubmissionTaskId, undefined);
  assert.equal(calls.size, 2);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: edited.id }));
      const acted = page.waitForResponse(response => response.url() === root + series + "continue");
      await page.getByRole("button", { name: "已核对，继续" }).click();
      assert.equal((await acted).status(), 200);
    } finally { await browser.close(); }
  } else await api(series + "continue", { run: plan.id });
  const done = await reach(["done", "paused"]);
  assert.equal(done.state, "done", done.error);
  t.diagnostic(JSON.stringify({ mode, sameProductionTask: done.episodes[0].job === jobId, sameProviderReceipt: downloads.at(-1) === receipt,
    sameRenderTask: renderFailure ? done.episodes[0].film === failed.repair.renderId : undefined,
    renderAttempts: renderFailure ? renderInputs.length : undefined,
    originalReceiptQueries: queries.filter(id => id === receipt).length, mediaSubmissions: calls.size, spentMinor: done.spent }));
  assert.equal(done.episodes[0].job, jobId);
  assert.deepEqual(downloads, mode === "download" ? [receipt, receipt] : [receipt]);
  assert.deepEqual(queries, queryFailure ? Array(5).fill(receipt) : [receipt]);
  assert.equal(calls.size, 2);
  assert.equal(done.spent, 60);
  const final = await api(production + "/exports/" + done.episodes[0].film + "/manifest");
  assert.equal(final.shots[0].frameVersionId, frame.resultVersionId);
  assert.equal(final.shots[0].videoVersionId, (await task(failedVideo.taskId)).resultVersionId);
  assert.equal((await task(jobId)).repair.steps.find(step => step.kind === "video").taskId, failedVideo.taskId);
  if (renderFailure) {
    assert.equal(done.episodes[0].film, failed.repair.renderId);
    assert.equal(renderInputs.length, 2);
    assert.deepEqual(renderInputs[1], renderInputs[0]);
  }
  const playback = await fetch(root + production + "/exports/" + done.episodes[0].film + "/play", { headers: { Range: "bytes=0-31" } });
  assert.equal(playback.status, 206);
}

test("series continues a failed download using the original provider receipt", t => verifySeriesRecovery(t, "download"));
test("series resumes provider status polling using the original receipt", t => verifySeriesRecovery(t, "query"));
test("series retries a failed composition with the same render and generated assets", t => verifySeriesRecovery(t, "render"));

async function verifyReferenceRecovery(t, mode) {
  for (const key of ["STORYPILOT_IMAGE_PRICE", "STORYPILOT_VIDEO_SECOND_PRICE"]) {
    const previous = process.env[key];
    process.env[key] = "0.10";
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const [video, image] = await Promise.all([readFile(sample), readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]);
  const submissions = new Map();
  const queries = [], downloads = [];
  const provider = { ready: true, supports: () => true,
    async submit(job, refs) {
      const receipt = "receipt-" + job.id;
      submissions.set(receipt, { kind: job.kind, refs: refs.map(ref => ref.versionId) });
      return receipt;
    },
    async status(receipt) {
      if (submissions.get(receipt).kind === "referenceImage") {
        queries.push(receipt);
        if (mode === "query" && queries.length <= 3) throw Error("本地替身参考图查询超时");
      }
      return { status: "succeeded" };
    },
    async download(receipt) {
      const { kind } = submissions.get(receipt);
      if (kind === "referenceImage") {
        downloads.push(receipt);
        if (mode === "download" && downloads.length === 1) throw Error("本地替身参考图下载中断");
      }
      return kind === "video" ? video : image;
    } };
  const model = { info: { ready: true, vision: false }, async generate(_, input) {
    if (input.type === "series_outline") return {
      cast: [{ name: "老周", category: "character", description: "圆眼镜、深色外套" }],
      episodes: ["收到旧照", "寻找底片"].map((title, i) => ({ title, summary: title, hook: "是谁拍的？",
        continuity: "保持圆眼镜和外套", dependsOn: i ? [i] : [] }))
    };
    assert.equal(input.type, "series_screenplay");
    return { script: input.target.summary, shots: [{ title: input.target.title, action: "老周拿起照片",
      durationMs: 5000, assetIds: [input.assets.find(asset => asset.name === "老周").id] }] };
  } };
  const { app, root, api, p, prefix } = await setup(t, { provider, model });
  const series = prefix + "/series/", production = prefix + "/production";
  const plan = await api(series + "plan", { requestId: randomUUID(), goal: "跨集采用同一角色参考图",
    skill: "mystery", count: 2, budgetMinor: 130 });
  const task = id => api(production + "/tasks/" + id);
  async function reach(states) {
    for (let i = 0; i < 90; i++) {
      await app.production.series.writeNext(() => true, () => {});
      app.production.series.tick(() => true, () => {});
      const run = (await api(series + "state")).runs[0];
      if (states.includes(run.state)) return run;
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
    }
    assert.fail("整剧未达到预期状态");
  }
  await api(series + "start", { run: plan.id });
  const paused = await reach(["paused"]);
  const { id: assetId, job: referenceId } = paused.cast[0];
  const failed = await task(referenceId);
  assert.equal(failed.state, mode === "query" ? "submissionUnknown" : "downloadFailed");
  assert.ok(failed.providerJobId);
  assert.equal(paused.pendingSubmissionTaskId, undefined);
  assert.equal(paused.spent, 10);
  assert.equal(submissions.size, 1);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: paused.episodes[0].id }));
      const continued = page.waitForResponse(response => response.url() === root + series + "continue");
      await page.getByRole("button", { name: "已核对，继续" }).click();
      assert.equal((await continued).status(), 200);
    } finally { await browser.close(); }
  } else await api(series + "continue", { run: plan.id });

  const finished = await reach(["done", "paused"]);
  const resumed = await task(referenceId);
  const selected = await Promise.all(finished.episodes.map(async episode =>
    (await api(production + "/episodes/" + episode.id)).assets[assetId].selected));
  const referenceSubmissions = [...submissions.values()].filter(call => call.kind === "referenceImage");
  t.diagnostic(JSON.stringify({ mode, finalState: finished.state, sameReferenceTask: finished.cast[0].job === referenceId,
    referenceSubmissions: referenceSubmissions.length, referenceQueries: queries.length, referenceDownloads: downloads.length,
    episodesReusingReference: selected.filter(id => id && id === resumed.resultVersionId).length,
    totalSubmissions: submissions.size, spentMinor: finished.spent }));
  assert.equal(finished.state, "done", finished.error);
  assert.equal(finished.cast[0].job, referenceId);
  assert.equal(resumed.state, "succeeded");
  assert.deepEqual(queries, Array(mode === "query" ? 4 : 1).fill(failed.providerJobId));
  assert.deepEqual(downloads, Array(mode === "download" ? 2 : 1).fill(failed.providerJobId));
  assert.ok(resumed.resultVersionId);
  assert.deepEqual(selected, Array(2).fill(resumed.resultVersionId));
  assert.equal(referenceSubmissions.length, 1);
  assert.equal(submissions.size, 5);
  assert.equal(finished.spent, 130);
  for (const { refs } of [...submissions.values()].filter(call => call.kind === "frame")) {
    assert.deepEqual(refs, [resumed.resultVersionId]);
  }
  for (const { film } of finished.episodes) {
    const playback = await fetch(root + production + "/exports/" + film + "/play", { headers: { Range: "bytes=0-31" } });
    assert.equal(playback.status, 206);
    assert.equal((await playback.arrayBuffer()).byteLength, 32);
  }
}

test("series reuses the shared reference receipt after a failed download", t => verifyReferenceRecovery(t, "download"));
test("series reuses the shared reference receipt after query retries are exhausted", t => verifyReferenceRecovery(t, "query"));

test("series can replace a stale trial that was waiting for a manual decision", async t => {
  for (const key of ["STORYPILOT_IMAGE_PRICE", "STORYPILOT_VIDEO_SECOND_PRICE"]) {
    const previous = process.env[key];
    process.env[key] = "0.10";
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const [video, image] = await Promise.all([readFile(sample), readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]);
  const calls = new Map();
  const provider = { ready: true, supports: () => true,
    async submit(job) { calls.set(job.id, job.kind); return job.id; },
    async status() { return { status: "succeeded" }; },
    async download(id) { return calls.get(id) === "video" ? video : image; } };
  const { app, root, api, p, prefix } = await setup(t, { provider });
  const series = prefix + "/series/", production = prefix + "/production", episode = production + "/episodes/" + p.episodeId;
  const initial = await api(episode);
  const before = await api(episode + "/shot-edits", { baseEpisodeRevisionId: initial.episodeRevisionId,
    operations: [{ op: "insert", fields: { title: "查看照片", action: "拿起照片", durationMs: 5000 } }] });
  const plan = await api(series + "plan", { requestId: randomUUID(), goal: "修改试拍分镜后继续",
    skill: "mystery", budgetMinor: 120, count: 1, episodeIds: [before.id], trial: true });
  async function reach(states) {
    for (let index = 0; index < 90; index++) {
      app.production.series.tick(() => true, () => {});
      const run = (await api(series + "state")).runs[0];
      if (states.includes(run.state)) return run;
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
    }
    assert.fail("整剧未达到预期状态");
  }
  const post = (url, body) => fetch(root + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const manifest = id => api(production + "/exports/" + id + "/manifest");
  await api(series + "start", { run: plan.id });
  const waiting = await reach(["paused"]);
  assert.match(waiting.error, /请审看并采用后继续/);
  const old = waiting.episodes[0], savedTrial = await manifest(old.trialFilm);
  const edited = await api(episode + "/shot-edits", { baseEpisodeRevisionId: before.episodeRevisionId, operations: [
    { op: "update", shotId: before.order[0], fields: { action: "翻到有红印的一面" } }
  ] });
  const rejected = await post(production + "/tasks/" + old.job + "/adopt-repair", { baseEpisodeRevisionId: edited.episodeRevisionId });
  assert.equal(rejected.status, 409);
  const resumed = await post(series + "continue", { run: plan.id });
  t.diagnostic(JSON.stringify({ staleAdoptionStatus: rejected.status, continueStatus: resumed.status, mediaSubmissions: calls.size }));
  assert.equal(resumed.status, 200);
  const queued = await resumed.json();
  assert.equal(queued.episodes[0].staleFilm, old.trialFilm);
  assert.equal(queued.episodes[0].job, undefined);
  assert.equal(queued.episodes[0].trialFilm, undefined);
  assert.equal(queued.spent, 60);
  assert.equal(calls.size, 2);

  const second = await reach(["paused"]);
  assert.match(second.error, /请审看并采用后继续/);
  const next = second.episodes[0], currentTrial = await manifest(next.trialFilm);
  assert.notEqual(next.trialFilm, old.trialFilm);
  assert.equal(currentTrial.episodeRevisionId, edited.episodeRevisionId);
  assert.deepEqual(await manifest(old.trialFilm), savedTrial);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: before.id }));
      assert.equal(await page.getByRole("link", { name: "回看旧样片" }).getAttribute("href"),
        production + "/exports/" + old.trialFilm + "/play");
      assert.equal(await page.getByRole("link", { name: "播放样片", exact: true }).getAttribute("href"),
        production + "/exports/" + next.trialFilm + "/play");
    } finally { await browser.close(); }
  }
  await api(production + "/tasks/" + next.job + "/adopt-repair", { baseEpisodeRevisionId: edited.episodeRevisionId });
  await api(series + "continue", { run: plan.id });
  const finished = await reach(["done", "paused"]);
  assert.equal(finished.state, "done", finished.error);
  assert.equal((await manifest(finished.episodes[0].film)).shots[0].videoVersionId, currentTrial.shots[0].videoVersionId);
  assert.equal(finished.spent, 120);
  assert.equal(calls.size, 4);
  const play = await fetch(root + production + "/exports/" + finished.episodes[0].film + "/play", { headers: { Range: "bytes=0-31" } });
  assert.equal(play.status, 206);
});

test("series pauses when a ready candidate predates the latest storyboard and resumes within budget", async t => {
  for (const key of ["STORYPILOT_IMAGE_PRICE", "STORYPILOT_VIDEO_SECOND_PRICE"]) {
    const previous = process.env[key];
    process.env[key] = "0.10";
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const [clip, image] = await Promise.all([readFile(sample), readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]);
  const calls = new Map();
  const provider = { ready: true, supports: () => true,
    async submit(job) { calls.set(job.id, job.kind); return job.id; },
    async status() { return { status: "succeeded" }; },
    async download(id) { return calls.get(id) === "video" ? clip : image; } };
  const { app, root, api, p, prefix } = await setup(t, { provider });
  const series = prefix + "/series/", production = prefix + "/production", episode = production + "/episodes/" + p.episodeId;
  const before = await api(episode);
  const scripted = await api(episode + "/shot-edits", { baseEpisodeRevisionId: before.episodeRevisionId,
    operations: [{ op: "insert", fields: { title: "拍摄桌面照片", action: "老周拿起照片", durationMs: 5000 } }] });
  const plan = await api(series + "plan", { requestId: randomUUID(), goal: "核对已合成样片的分镜版本",
    skill: "mystery", budgetMinor: 100, count: 1, episodeIds: [scripted.id] });
  const tick = () => app.production.series.tick(() => true, () => {});
  const state = async () => (await api(series + "state")).runs[0];
  async function ready(jobId) {
    for (let index = 0; index < 90; index++) {
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
      const job = await api(production + "/tasks/" + jobId);
      assert.notEqual(job.state, "failed", job.error);
      if (job.state === "succeeded") return job.repair.renderId;
    }
    assert.fail("候选样片未完成");
  }
  await api(series + "start", { run: plan.id });
  tick();
  const oldFilm = await ready((await state()).episodes[0].job);
  const manifestPath = id => production + "/exports/" + id + "/manifest";
  const oldManifest = await api(manifestPath(oldFilm));
  const edited = await api(episode + "/shot-edits", { baseEpisodeRevisionId: scripted.episodeRevisionId,
    operations: [{ op: "update", shotId: scripted.order[0], fields: { title: "展示照片红印", action: "老周翻到带红印的一面" } }] });
  tick();
  const paused = await state();
  t.diagnostic(JSON.stringify({ phase: paused.state, readySeconds: paused.metrics.seconds,
    oldFilmRegistered: paused.episodes[0].film === oldFilm, mediaSubmissions: calls.size }));
  assert.equal(paused.state, "paused");
  assert.match(paused.error, /分镜或素材版本已变化/);
  assert.equal(paused.metrics.seconds, 0);
  assert.equal(paused.episodes[0].staleFilm, oldFilm);
  assert.equal(paused.episodes[0].film, undefined);
  assert.equal(calls.size, 2);
  const playback = id => fetch(root + production + "/exports/" + id + "/play", { headers: { Range: "bytes=0-31" } });
  assert.equal((await playback(oldFilm)).status, 206);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: scripted.id }));
      await page.getByText(/分镜或素材版本已变化/).first().waitFor();
      assert.equal(await page.getByRole("link", { name: "回看旧样片" }).getAttribute("href"),
        production + "/exports/" + oldFilm + "/play");
      assert.equal(await page.getByRole("button", { name: "采用并登记本集样片" }).count(), 0);
    } finally { await browser.close(); }
  }
  await api(series + "continue", { run: plan.id });
  tick();
  const insufficient = await state();
  assert.equal(insufficient.state, "paused");
  assert.match(insufficient.error, /剩余媒体预算不足/);
  assert.equal(calls.size, 2);
  await api(series + "budget", { run: plan.id, previousMinor: 100, budgetMinor: 120 });
  await api(series + "continue", { run: plan.id });
  tick();
  const newFilm = await ready((await state()).episodes[0].job);
  tick();
  const complete = await state();
  assert.equal(complete.state, "done");
  assert.equal(complete.episodes[0].film, newFilm);
  assert.notEqual(newFilm, oldFilm);
  const newManifest = await api(manifestPath(newFilm));
  assert.equal(newManifest.episodeRevisionId, edited.episodeRevisionId);
  assert.equal(newManifest.shots[0].shotRevisionId, edited.shots[edited.order[0]].revision.id);
  assert.deepEqual(await api(manifestPath(oldFilm)), oldManifest);
  assert.equal((await playback(newFilm)).status, 206);
  assert.equal(calls.size, 4);
});

test("series pauses before visual review when trial source frames are short and reuses the accepted shot", async t => {
  for (const key of ["STORYPILOT_IMAGE_PRICE", "STORYPILOT_VIDEO_SECOND_PRICE"]) {
    const original = process.env[key];
    process.env[key] = "0.10";
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const folder = await tmp(t), short = join(folder, "short-picture.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=s=180x320:r=30:d=1", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
    "-t", "5", "-map", "0:v:0", "-map", "1:a:0", "-threads", "2", "-c:v", "libx264", "-c:a", "aac", short);
  const [shortVideo, video, image] = await Promise.all([readFile(short), readFile(sample),
    readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]);
  const submissions = new Map();
  let firstVideo = true, modelCalls = 0;
  const provider = {
    ready: true, supports: () => true,
    async submit(job) {
      submissions.set(job.id, job.kind === "video" ? (firstVideo ? shortVideo : video) : image);
      if (job.kind === "video") firstVideo = false;
      return job.id;
    },
    async status() { return { status: "succeeded" }; },
    async download(id) { return submissions.get(id); }
  };
  const model = { info: { ready: true, vision: true }, async generate(_, input) {
    modelCalls++;
    assert.equal(input.type, "studio_cut_review");
    return { issues: [] };
  } };
  const { app, root, api, p, prefix } = await setup(t, { model, provider });
  const series = prefix + "/series/", production = prefix + "/production";
  const episode = production + "/episodes/" + p.episodeId;
  const original = await api(episode);
  const edited = await api(episode + "/shot-edits", { baseEpisodeRevisionId: original.episodeRevisionId,
    operations: ["展示照片", "接过照片", "发现红印"].map(title => ({ op: "insert", fields: { title, action: title, durationMs: 5000 } })) });
  const plan = await api(series + "plan", { requestId: randomUUID(), goal: "检查画面是否覆盖源出点", skill: "mystery",
    budgetMinor: 400, count: 1, episodeIds: [edited.id], trial: true, audit: true, repairOnce: true });
  await api(series + "start", { run: plan.id });
  async function advanceUntil(predicate) {
    for (let index = 0; index < 120; index++) {
      app.production.series.tick(() => true, () => {});
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
      await app.production.studio.runAudit(() => true);
      const run = (await api(series + "state")).runs[0];
      if (predicate(run)) return run;
    }
    assert.fail("整剧计划未到达预期状态");
  }
  const paused = await advanceUntil(run => run.state === "paused" || run.episodes[0].trialDone);
  const pilot = await api(production + "/exports/" + paused.episodes[0].trialFilm + "/manifest");
  assert.deepEqual(pilot.trialVideoEvidence.map(row => [row.decodedFrames, row.requiredFrames, row.status]),
    [[30, 150, "short"], [150, 150, "covered"]]);
  const beforeDecision = await api(episode);
  t.diagnostic(JSON.stringify({ phase: paused.state, selectedVideos: beforeDecision.order.filter(id => beforeDecision.shots[id].selected.video).length,
    modelCalls, mediaSubmissions: submissions.size }));
  assert.equal(paused.state, "paused");
  assert.match(paused.error, /第 1 镜.*30 帧.*150 帧/);
  assert.ok(beforeDecision.order.every(id => !beforeDecision.shots[id].selected.video));
  assert.equal(modelCalls, 0);
  assert.equal(submissions.size, 4);

  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      const pilotFilm = paused.episodes[0].trialFilm;
      await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: edited.id }));
      await page.getByText(/第 1 镜可用 30 帧，需 150 帧/).first().waitFor();
      await page.getByRole("link", { name: "打开剧集" }).click();
      await page.locator("#task-" + pilotFilm).getByRole("button", { name: "播放试拍" }).click();
      await page.getByRole("dialog").getByText(/可用 30 帧，源出点需要 150 帧/).waitFor();
    } finally { await browser.close(); }
  }
  const earlyResume = await fetch(root + series + "continue", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ run: plan.id }) });
  assert.equal(earlyResume.status, 400);
  const pilotTask = production + "/tasks/" + paused.episodes[0].job;
  await api(pilotTask + "/trial-feedback", { usableShotIds: [edited.order[1]], note: "仅采用画面覆盖的第二镜" });
  await api(pilotTask + "/adopt-repair", { baseEpisodeRevisionId: beforeDecision.episodeRevisionId });
  await api(series + "continue", { run: plan.id });
  const completed = await advanceUntil(run => ["done", "paused"].includes(run.state));
  assert.equal(completed.state, "done", completed.error);
  const film = await api(production + "/exports/" + completed.episodes[0].film + "/manifest");
  assert.deepEqual(film.shots.map(shot => shot.shotId), edited.order);
  assert.equal(film.shots[1].videoVersionId, pilot.shots[1].videoVersionId);
  assert.notEqual(film.shots[0].videoVersionId, pilot.shots[0].videoVersionId);
  assert.equal(submissions.size, 8);
  assert.equal((await fetch(root + production + "/exports/" + completed.episodes[0].film + "/play",
    { headers: { Range: "bytes=0-31" } })).status, 206);
});

test("segment editing preserves audible original, changes only interval content, and a 3D take moves",async t=>{
  const d=await tmp(t),a=join(d,"a.mp4"),b=join(d,"b.mp4"),out=join(d,"out.mp4");
  for(const [file,color,tone] of [[a,"red",440],[b,"blue",880]])ff("-f","lavfi","-i","color="+color+":s=100x150:r=30:d=3","-f","lavfi","-i","sine=frequency="+tone+":duration=3","-c:v","libx264","-c:a","aac",file);
  await writeFile(out,await spliceTake({source:a,patch:b,startMs:1000,endMs:2000,mode:"video"}));
  const at=(file,sec)=>ff("-ss",String(sec),"-i",file,"-frames:v","1","-vf","scale=1:1","-pix_fmt","rgb24","-f","rawvideo","pipe:1");
  for(const [sec,band] of [[0.5,0],[1.5,2],[2.5,0]])assert.ok(at(out,sec)[band]>215);
  const decoded=file=>ff("-i",file,"-vn","-f","s16le","pipe:1");assert.deepEqual(decoded(a),decoded(out));
  await writeFile(out,await spliceTake({source:a,patch:b,startMs:1000,endMs:2000,mode:"audio"}));
  for(const sec of [0.5,1.5,2.5])assert.deepEqual(at(a,sec),at(out,sec));
  assert.notDeepEqual(decoded(a),decoded(out));
  const guide=join(d,"guide.mp4");await writeFile(guide,await renderReference(stageSet(geometry),1600));
  const frame=sec=>ff("-ss",sec,"-i",guide,"-frames:v","1","-f","framemd5","pipe:1").toString().trim().split("\n").at(-1);
  assert.notEqual(frame("0.1"),frame("1.1"));const result=await inspectAV(guide,[{startMs:0,endMs:800}]);assert.ok(result.findings.some(f=>f.kind.includes("无声")));
  await writeFile(out,await finishTake(a));assert.equal(execFileSync("ffprobe",["-v","error","-select_streams","v:0","-show_entries","stream=width","-of","csv=p=0",out]).toString().trim(),"1080");
});
test("two speakers receive separate tracked regions and distinct speech windows",async t=>{
  const dir=await tmp(t),file=n=>join(dir,n),runner=file("engine.sh");
  ff("-f","lavfi","-i","color=gray:s=160x120:d=3:r=30","-c:v","libx264",file("s.mp4"));
  for(const [id,f] of [["a",440],["b",660]])ff("-f","lavfi","-i","sine=frequency="+f+":duration=0.6",file(id+".wav"));
  await writeFile(runner,'#!/bin/sh\nffmpeg -v error -y -i "$1" -vf hue=s=0,drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill -an -c:v libx264 "$3"\n',{mode:0o700});
  const key=process.env.STORYPILOT_LIP_EXEC;process.env.STORYPILOT_LIP_EXEC=runner;
  t.after(()=>{if(key===undefined)delete process.env.STORYPILOT_LIP_EXEC;else process.env.STORYPILOT_LIP_EXEC=key;});
  const lines=["a","b"].map(n=>({id:n,speakerAssetId:n})),cues=[{lineId:"a",startMs:200,faceBox:{left:10,top:20,right:60,bottom:80}},
    {lineId:"b",startMs:1500,faceBox:{left:80,top:20,right:140,bottom:80}}];
  const bytes=await dialogueEnsemble({b:{cues},source:{filename:"s.mp4",durationMs:3000},shot:{revisions:[{lines}],selectedSpeech:{a:"a",b:"b"}},
    store:{media:id=>({id,slot:"speech",durationMs:600,filename:id+".wav"})},files:{path:file}});
  await writeFile(file("result.mp4"),bytes);
  const rgb=(sec,x)=>ff("-ss",sec,"-i",file("result.mp4"),"-frames:v","1","-vf","crop=10:10:"+x+":40,scale=1:1","-pix_fmt","rgb24","-f","rawvideo","pipe:1");
  for(const [sec,x,blue] of [["0.5",30,true],["0.5",100,false],["1.8",30,false],["1.8",100,true]]){
    const pixel=rgb(sec,x);assert.equal(pixel[2]>pixel[0]+85,blue);
  }
});
test("LTX v2 retains provider receipt and signed transfer credentials stay scoped",async t=>{
  const d=await tmp(t),src=join(d,"in.mp4");await writeFile(src,Buffer.from("fixture"));
  const calls=[],provider=ltxRetake("test",async(url,o)=>{
    calls.push({url,auth:o.headers?.Authorization});if(url.endsWith("/v1/upload"))return Response.json({storage_uri:"ltx://clip",upload_url:"https://storage.example/upload",required_headers:{"x-check":"1"}});
    if(url.endsWith("/upload")){assert.equal(o.method,"PUT");return new Response();}
    if(url.endsWith("/v2/retake")){assert.deepEqual(JSON.parse(o.body),{video_uri:"ltx://clip",start_time:1,duration:2,mode:"replace_video",prompt:"抬手"});return Response.json({id:"tx-a"});}
    if(url.endsWith("/tx-a"))return Response.json({status:"completed",result:{video_url:"https://storage.example/out"}});
    return new Response("video");
  });
  let submits=0;assert.equal(await provider.submit({retake:{startMs:1000,endMs:3000,mode:"video",prompt:"抬手"}},[{path:src}],()=>submits++),"tx-a");
  assert.equal((await provider.status("tx-a")).status,"succeeded");assert.equal((await provider.download("tx-a")).toString(),"video");assert.equal(submits,1);assert.ok(calls.filter(c=>c.url.includes("storage.example")).every(c=>!c.auth));
});
function apiClient(root){
  return async function(path,body,headers={}){
    const r=await fetch(root+path,{method:body?"POST":"GET",headers:body instanceof FormData?headers:{"content-type":"application/json",...headers},body:body?(body instanceof FormData?body:JSON.stringify(body)):undefined});
    const v=await r.json();assert.ok(r.ok,JSON.stringify(v));return v;
  };
}
async function setup(t,options={}){
  const dir=await tmp(t),app=createApp({dbPath:":memory:",mediaDirectory:dir,workerInterval:0,
    model:{info:{ready:true,vision:false},async generate(_,v){
      if(v.type==="series_outline")return {episodes:Array.from({length:v.count},(_,i)=>({title:"照相馆 "+(i+1),summary:["收到旧照片","照片被撕破","闪回照片完整时"][i%3],hook:"谁拍的？",continuity:"照片",dependsOn:i?[i]:[]}))};
      if(v.type==="series_screenplay")return {script:v.target.summary,shots:[{title:v.target.title,action:v.target.summary,durationMs:5000}]};
      throw Error("unexpected call");
    }},...options});
  app.server.listen(0,"127.0.0.1");await once(app.server,"listening");const root="http://127.0.0.1:"+app.server.address().port;t.after(()=>app.db.isOpen && app.close());
  const api=apiClient(root);
  const p=await api("/api/projects/from-script",{title:"明日照相馆",scriptText:"雨夜，老周接过照片。"}, {"Idempotency-Key":randomUUID()});
  return {app,root,api,p,dir,prefix:"/api/projects/"+p.project.id};
}
test("worker writes outstanding episodes after approval and pauses without a media quote",async t=>{
  const {app,api,prefix}=await setup(t),series=prefix+"/series/";
  const r=await api(series+"plan",{requestId:randomUUID(),goal:"连载测试",skill:"dialogue",budgetMinor:0,count:4});
  await api(series+"start",{run:r.id});
  for(let i=0;i<5;i++)await app.production.series.writeNext(()=>true,()=>{});
  let latest=(await api(series+"state")).runs[0];assert.ok(latest.episodes.every(x=>x.id));assert.equal(latest.state,"queued");
  app.production.series.tick(()=>true,()=>{});latest=(await api(series+"state")).runs[0];
  assert.equal(latest.state,"paused");assert.equal(latest.jobs.length,0);
  assert.equal((await api(series+"budget",{run:r.id,previousMinor:0,budgetMinor:500})).budget,500);
});
test("four quoted takes pin their source, independent task IDs, and individual prices",async t=>{
  const old=process.env.STORYPILOT_DRAFT_VIDEO_SECOND_PRICE;process.env.STORYPILOT_DRAFT_VIDEO_SECOND_PRICE="0.2";
  t.after(()=>{if(old===undefined)delete process.env.STORYPILOT_DRAFT_VIDEO_SECOND_PRICE;else process.env.STORYPILOT_DRAFT_VIDEO_SECOND_PRICE=old;});
  const {app,api,prefix,p}=await setup(t,{provider:{ready:true,supports:()=>true}}),ep=prefix+"/production/episodes/"+p.episodeId;
  let e=await api(ep);e=await api(ep+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"insert",fields:{title:"回头",action:"回头看",durationMs:5000}}]});
  const shotId=e.order[0],fd=new FormData();
  for(const [k,v] of Object.entries({slot:"frame",targetId:shotId,baseEpisodeRevisionId:e.episodeRevisionId,source:"fixture",rights:"original"}))fd.set(k,v);
  fd.set("file",new Blob([await readFile(new URL("../scripts/demo-media/placeholder.png",import.meta.url))],{type:"image/png"}),"frame.png");
  const m=await api(ep+"/uploads",fd);
  e=await api(prefix+"/production/shots/"+shotId+"/selection",{episodeId:e.id,baseEpisodeRevisionId:e.episodeRevisionId,slot:"frame",mediaVersionId:m.id});
  const quote=await api(prefix+"/studio/"+e.id+"/quote-takes",{shotId,baseEpisodeRevisionId:e.episodeRevisionId,count:4});
  assert.equal(quote.estimatedCost.amount,4);
  const path=prefix+"/production/generation-plans/"+quote.id+"/submit",key={"Idempotency-Key":randomUUID()};
  const submission=await api(path,{acknowledgeEstimate:true},key);assert.equal(new Set(submission.tasks.map(t=>t.id)).size,4);
  assert.deepEqual(submission,await api(path,{acknowledgeEstimate:true},key));
  for(const {id} of submission.tasks){
    const job=JSON.parse(app.db.prepare("SELECT doc FROM production_tasks WHERE id=?").get(id).doc);
    assert.equal(job.input.refs.at(-1),m.id);assert.equal(job.input.frozenQuote.amount,1);
  }
});
test("three-episode series persists approvals, renders playable films, checks dependencies and counters",async t=>{
  const {app,api,prefix,p,root}=await setup(t),series=prefix+"/series/",prod=prefix+"/production";
  const plan={requestId:randomUUID(),goal:"明日照相馆三集",skill:"mystery",budgetMinor:0,count:3};
  let r=await api(series+"plan",plan);assert.equal((await api(series+"plan",plan)).id,r.id);
  for(let i=1;i<=3;i++)r=await api(series+"write",{run:r.id,number:i});
  assert.equal((await api(series+"write",{run:r.id,number:1})).episodes[0].id,r.episodes[0].id);
  for(const item of r.episodes){
    const path=prod+"/episodes/"+item.id,e=await api(path),id=e.order[0];
    const data=new FormData();for(const [k,v] of Object.entries({slot:"video",targetId:id,baseEpisodeRevisionId:e.episodeRevisionId,source:"验收素材",rights:"original"}))data.set(k,v);
    data.set("file",new Blob([await readFile(sample)],{type:"video/mp4"}),"clip.mp4");
    const m=await api(path+"/uploads",data);await api(prod+"/shots/"+id+"/selection",{episodeId:e.id,slot:"video",mediaVersionId:m.id,baseEpisodeRevisionId:e.episodeRevisionId});
  }
  await api(series+"start",{run:r.id});
  for(let i=0;i<45;i++){
    app.production.series.tick(()=>true,()=>{});app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");await app.production.runOne();await app.production.runOne(true);
    r=(await api(series+"state")).runs[0];assert.notEqual(r.state,"paused",r.error);if(r.state==="done")break;
  }
  assert.equal(r.state,"done");assert.equal(r.jobs.length,3);assert.equal(r.metrics.humanDecisions,1);assert.equal(r.metrics.actualPerMinuteMinor,null);
  for(const item of r.episodes){const played=await fetch(root+prod+"/exports/"+item.film+"/play");assert.equal(played.status,200);assert.ok((await played.arrayBuffer()).byteLength>1000);}
  let e=await api(prod+"/episodes/"+r.episodes[0].id);
  await api(prod+"/episodes/"+e.id+"/script-versions",{baseEpisodeRevisionId:e.episodeRevisionId,text:"第一集的新事实"});
  r=(await api(series+"state")).runs[0];assert.deepEqual(r.affected,[2,3]);
});

if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1")test("browser creates a series, edits a skill and renders a camera reference",async t=>{
  const {root,api,prefix,p}=await setup(t),ep=prefix+"/production/episodes/"+p.episodeId;
  let e=await api(ep);e=await api(ep+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"insert",fields:{title:"试镜",action:"镜头横移",durationMs:2000}}]});
  const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
  const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH,args:["--no-sandbox"]});t.after(()=>browser.close());
  const pg=await browser.newPage(),errors=[];pg.on("pageerror",err=>errors.push(err.message));
  await pg.goto(root+"/studio?"+new URLSearchParams({project:p.project.id,episode:e.id}));
  await pg.getByRole("link",{name:"整剧与镜头制作"}).click();
  await pg.getByText("保存自己的创作流程",{exact:true}).click();
  await pg.getByLabel("名称",{exact:true}).fill("雨夜悬疑");await pg.getByLabel("编剧和分镜规则").fill("先建立我方视角");
  await pg.getByRole("button",{name:"保存流程",exact:true}).click();await pg.waitForFunction(()=>Array.from(document.querySelectorAll("#skill option")).some(o=>o.textContent==="雨夜悬疑"));
  await pg.getByLabel("创作目标").fill("三集照片谜题");await pg.getByRole("button",{name:"建立整剧计划"}).click();
  await pg.getByText("照相馆 3",{exact:true}).waitFor();
  await pg.getByRole("button",{name:"空间预演",exact:true}).click();await pg.getByRole("button",{name:"生成动态参考"}).click();
  await pg.getByRole("button",{name:"绑定到视频生成"}).click();await pg.getByText("已完成。",{exact:true}).waitFor();
  assert.ok((await api(ep)).motionGuides[e.order[0]]);
  await pg.getByRole("button",{name:"片段重拍与选片",exact:true}).click();await pg.getByLabel("同镜候选数量").waitFor();
  assert.deepEqual(errors,[]);
});

async function verifySeriesVisualAudit(t, mode, registerAfterBilling = false) {
  for (const key of ["STORYPILOT_IMAGE_PRICE", "STORYPILOT_VIDEO_SECOND_PRICE"]) {
    const previous = process.env[key];
    process.env[key] = "0.10";
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const [video, image] = await Promise.all([readFile(sample), readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]);
  const media = new Map(), visualAttempts = [], repairCalls = [];
  let auditRepairedFilm = false, failRepair = false;
  const provider = { ready: true, supports: () => true,
    async submit(job) { media.set(job.id, job.kind); return job.id; },
    async status() { return { status: "succeeded" }; },
    async download(id) { return media.get(id) === "video" ? video : image; } };
  const model = { info: { ready: true, vision: true }, async generate(_, input, __, pictures) {
    if (input.type === "visual_review") {
      repairCalls.push(input.type);
      if(failRepair)throw Error("本地返工模型中断");
      assert.ok(pictures.length);
      return { findings: [] };
    }
    if (input.type === "revision_agent") {
      repairCalls.push(input.type);
      if(failRepair)throw Error("本地返工模型中断");
      const { shotId } = input.reviewContext;
      if (!input.observations.length) return { tool: "inspect_shots", args: { shotNumbers: [input.reviewContext.shotNumber] } };
      if (input.observations.length === 1) return { tool: "check_patch", args: {
        operations: [{ op: "update", shotId, fields: { videoPrompt: "接住照片后停顿一下" } }]
      } };
      return { tool: "finish", args: { decision: "propose", message: "局部调整本镜动作" } };
    }
    assert.equal(input.type, "studio_cut_review");
    assert.ok(pictures.length >= 3);
    const start = input.points.find(point => point.role === "本镜开始").ms;
    visualAttempts.push(start);
    if (mode === "interrupt" && start === 5000 && visualAttempts.length === 2) throw Error("本地替身审片中断");
    const description = start === 0 ? "第一镜道具方向变化" : "第二镜人物站位不一致";
    return { issues: mode !== "interrupt" && !auditRepairedFilm ? [{ description, indices: [pictures.length - 2, pictures.length - 1] }] : [] };
  } };
  const dbPath=mode==="interrupt"?join(await tmp(t),"audit.db"):":memory:";
  let {app,dir,root,api,p,prefix}=await setup(t,{model,provider,dbPath});
  const series = prefix + "/series/", production = prefix + "/production", episode = production + "/episodes/" + p.episodeId;
  const studio = prefix + "/studio/" + p.episodeId + "/";
  const e = await api(episode);
  await api(episode + "/shot-edits", { baseEpisodeRevisionId: e.episodeRevisionId, operations: ["接过照片", "查看底片"].map(title =>
    ({ op: "insert", fields: { title, action: "老周在暗房" + title, durationMs: 5000 } })) });
  const plan = await api(series + "plan", { requestId: randomUUID(), goal: "从剩余镜头恢复整集审片",
    skill: "mystery", count: 1, episodeIds: [e.id], budgetMinor: 120, audit: true });
  async function reachTerminal() {
    for (let i = 0; i < 100; i++) {
      app.production.series.tick(() => true, () => {});
      const run = (await api(series + "state")).runs[0];
      if (["done", "paused"].includes(run.state)) return run;
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
      await app.production.studio.runAudit(() => true);
    }
    assert.fail("整剧未达到预期状态");
  }
  await api(series + "start", { run: plan.id });
  const paused = await reachTerminal();
  assert.equal(paused.state, "paused");
  assert.deepEqual(visualAttempts, [0, 5000]);
  const original = await api(studio + "state"), audit = original.auditJobs[0];
  assert.equal(audit.status, mode === "interrupt" ? "paused" : "done");
  const firstScan = original.notes.find(note => note.film === audit.film && note.kind === "scan" && note.index === 0);
  assert.ok(firstScan?.id);
  const playback = await fetch(root + production + "/exports/" + audit.film + "/play", { headers: { Range: "bytes=0-31" } });
  assert.equal(playback.status, 206);
  assert.equal((await playback.arrayBuffer()).byteLength, 32);
  if (mode === "repair" || mode === "reuse") {
    const finding = original.notes.find(note => note.kind === "issue" && note.index === 0 && note.film === audit.film);
    const reviewPath = production + "/exports/" + audit.film + "/review";
    const base = await api(episode);
    const reviewBody = { baseEpisodeRevisionId: base.episodeRevisionId, shotId: finding.shotId,
      timeMs: finding.ms, request: finding.description, studioNoteId: finding.id, inspectImages: true };
    const rejected = await fetch(root + reviewPath, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reviewBody) });
    assert.equal(rejected.status, 409);
    let handle;
    if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
      const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
      const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
      try {
        const page = await browser.newPage();
        await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: e.id }));
        await page.getByRole("link", { name: "复核本版审片问题" }).click();
        await page.getByLabel("成片版本").waitFor();
        const repairButton = page.locator(`button[data-repair="${finding.id}"]`);
        t.diagnostic(JSON.stringify({ phase: "before", reviewResponse: rejected.status, prematureRepairButton: await repairButton.count(),
          baselineAction: Boolean(paused.pendingAudit?.baselineTaskId), directorCalls: repairCalls.length, mediaSubmissions: media.size }));
        assert.equal(await repairButton.count(), 0);
        await page.getByRole("link", { name: "整剧与镜头制作" }).click();
        await page.getByRole("button", { name: "采用样片素材作为返工基线" }).click();
        await page.waitForURL(url => url.pathname === "/studio" && url.searchParams.get("film") === audit.film);
        const accepted = page.waitForResponse(response => response.url() === root + reviewPath);
        await repairButton.click();
        const review = await accepted;
        assert.equal(review.status(), 202);
        handle = await review.json();
      } finally { await browser.close(); }
    } else {
      assert.equal(paused.pendingAudit?.baselineTaskId, paused.episodes[0].job);
      const adopted = await api(production + "/tasks/" + paused.pendingAudit.baselineTaskId + "/adopt-repair", {
        baseEpisodeRevisionId: base.episodeRevisionId });
      handle = await api(reviewPath, { ...reviewBody, baseEpisodeRevisionId: adopted.episodeRevisionId });
    }
    if (mode === "repair") {
      const premature = await fetch(root + series + "delivery", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ run: plan.id, number: 1, film: audit.film }) });
      t.diagnostic(JSON.stringify({ phase: "audit-paused", deliveryStatus: premature.status }));
      assert.equal(premature.status, 400);
      assert.equal((await api(series + "state")).runs[0].episodes[0].acceptedFilm, undefined);
    }
    assert.equal(media.size, 4);
    const adopted = await api(episode);
    assert.notEqual(adopted.episodeRevisionId, base.episodeRevisionId);
    const [target, untouched] = adopted.order;
    const draftPath = production + "/drafts/" + handle.draftId;
    const currentReview={...reviewBody,baseEpisodeRevisionId:adopted.episodeRevisionId};
    assert.deepEqual(await api(reviewPath,currentReview),handle);
    assert.equal(repairCalls.length,0);
    if(mode==="reuse"){
      // A draft queued in v55 has its issue link but no frozen plan attribution.
      app.db.prepare("UPDATE production_drafts SET doc=json_remove(doc,'$.planRepair') WHERE id=?").run(handle.draftId);
    }
    for (let i = 0; i < 12; i++) await app.production.runOne();
    const draft = await api(draftPath);
    assert.equal(draft.state, "open", draft.error);
    assert.deepEqual(draft.reviewContext.scope, [target]);
    assert.equal(draft.reviewContext.exportId, audit.film);
    assert.deepEqual(draft.operations.map(op => op.shotId), [target]);
    const quote = await api(draftPath + "/repair-plan", { baseEpisodeRevisionId: adopted.episodeRevisionId,
      draftRevisionId: draft.draftRevisionId, previewFilm: true });
    assert.deepEqual(quote.blockers, []);
    assert.deepEqual(quote.steps.map(step => [step.kind, step.targetId]), [["video", target]]);
    const submitted = await api(production + "/generation-plans/" + quote.planId + "/submit", { acknowledgeEstimate: true },
      { "Idempotency-Key": randomUUID() });
    let task;
    for (let i = 0; i < 40; i++) {
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();
      await app.production.runOne(true);
      task = await api(production + "/tasks/" + submitted.tasks[0].id);
      if (["succeeded", "failed"].includes(task.state)) break;
    }
    assert.equal(task.state, "succeeded", task.error);
    const repairedManifest = await api(production + "/exports/" + task.repair.renderId + "/manifest");
    assert.equal(repairedManifest.shots.find(shot => shot.shotId === untouched).videoVersionId, adopted.shots[untouched].selected.video);
    assert.notEqual(repairedManifest.shots.find(shot => shot.shotId === target).videoVersionId, adopted.shots[target].selected.video);
    const repairedPlayback = await fetch(root + production + "/exports/" + task.repair.renderId + "/play", { headers: { Range: "bytes=0-31" } });
    assert.equal(repairedPlayback.status, 206);
    assert.equal((await repairedPlayback.arrayBuffer()).byteLength, 32);
    assert.equal(media.size, 5);
    assert.deepEqual(repairCalls, ["visual_review", "revision_agent", "revision_agent", "revision_agent"]);
    const final = (await api(series + "state")).runs[0];
    assert.equal(final.state, "paused");
    assert.equal(final.episodes[0].acceptedFilm, undefined);
    const counts={coverage:"complete",visual:{attempts:1,failed:0},director:{attempts:3,failed:0}};
    t.diagnostic(JSON.stringify({observed:repairCalls,report:final.metrics.repairAgentCalls??null}));
    assert.deepEqual(final.metrics.repairAgentCalls,counts);
    if(mode==="repair"){
      const readCounts=async id=>(await api(series+"state")).runs.find(row=>row.id===id).metrics.repairAgentCalls;
      const other=await api(series+"plan",{requestId:randomUUID(),goal:"独立计划",skill:"mystery",count:1,episodeIds:[e.id],budgetMinor:0});
      const zero={coverage:"complete",visual:{attempts:0,failed:0},director:{attempts:0,failed:0}};
      assert.deepEqual(await readCounts(other.id),zero);
      const independent={...currentReview,studioNoteId:undefined,inspectImages:false,run:plan.id};
      const standalone=await api(reviewPath,independent);
      for(let i=0;i<3;i++)await app.production.runOne();
      assert.equal((await api(production+"/drafts/"+standalone.draftId)).state,"open");
      assert.equal(repairCalls.length,7);
      assert.deepEqual(await readCounts(plan.id),counts);
      const second=original.notes.find(note=>note.kind==="issue" && note.index===1 && note.film===audit.film);
      const secondReview={...currentReview,studioNoteId:second.id,request:second.description,shotId:second.shotId,timeMs:second.ms};
      failRepair=true;
      const failed=await api(reviewPath,secondReview);
      await app.production.runOne();await app.production.runOne();
      assert.equal((await api(production+"/drafts/"+failed.draftId)).state,"failed");
      assert.deepEqual(await readCounts(plan.id),{coverage:"complete",visual:{attempts:2,failed:1},director:{attempts:4,failed:1}});
      failRepair=false;
      const retried=await api(reviewPath,{...secondReview,inspectImages:false});
      assert.notEqual(retried.draftId,failed.draftId);
      for(let i=0;i<3;i++)await app.production.runOne();
      assert.equal((await api(production+"/drafts/"+retried.draftId)).state,"open");
      assert.deepEqual(await readCounts(plan.id),{coverage:"complete",visual:{attempts:2,failed:1},director:{attempts:7,failed:1}});
      assert.deepEqual(await readCounts(other.id),zero);
      app.db.prepare("UPDATE series_runs SET doc=json_remove(doc,'$.repairUsageVersion') WHERE id=?").run(other.id);
      assert.equal((await readCounts(other.id)).coverage,"since-upgrade");
      if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1"){
        const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
        const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
        try{
          const page=await browser.newPage();
          const originalCalls=repairCalls.length;
          // Restore the v55 shape: the source note still has the draft handle.
          app.db.prepare("UPDATE production_drafts SET doc=json_remove(doc,'$.studioNoteId','$.planRepair') WHERE id=?").run(handle.draftId);
          await page.goto(root+"/studio?"+new URLSearchParams({project:p.project.id,episode:e.id,film:audit.film,tab:"整集审片"}));
          for(const [note,draftId,staged] of [[finding,handle.draftId,true],[second,retried.draftId,false]]){
            const row=page.locator("article").filter({has:page.locator('button[data-repair="'+note.id+'"]')});
            await row.waitFor();
            const open=row.getByRole("link",{name:"打开返工草案"});
            t.diagnostic(JSON.stringify({issue:note.index+1,links:await open.count(),expectedDraft:draftId}));
            assert.equal(await open.count(),1);
            await open.click();
            const panel=page.locator("#draft-area");
            await panel.getByRole("link",{name:"返回原审片问题"}).waitFor();
            assert.equal(new URL(page.url()).searchParams.get("draft"),draftId);
            await page.reload();
            await panel.getByText(note.description,{exact:true}).waitFor();
            if(staged){
              await panel.getByText("已提交局部返工",{exact:true}).waitFor();
              await panel.getByText(/草案内容/).click();
              await panel.getByText("接住照片后停顿一下",{exact:true}).waitFor();
              assert.equal(await panel.locator('form[data-form="draft"]').count(),0);
            }else{
              const form=panel.locator('form[data-form="draft"]');
              assert.equal(await form.getAttribute("data-id"),draftId);
              await form.locator("summary").first().click();
              const prompt=form.getByLabel("视频动作");
              await prompt.fill("在暗房停顿后再递出照片");
              page.once("dialog",dialog=>dialog.dismiss());
              await panel.getByRole("link",{name:"返回原审片问题"}).click();
              assert.equal(await prompt.inputValue(),"在暗房停顿后再递出照片");
              const saved=page.waitForResponse(resp=>resp.url()===root+production+"/drafts/"+draftId+"/edit");
              await form.getByRole("button",{name:"保存草案"}).click();assert.equal((await saved).status(),200);
              assert.equal((await api(production+"/drafts/"+draftId)).operations[0].fields.videoPrompt,"在暗房停顿后再递出照片");
            }
            await panel.getByRole("link",{name:"返回原审片问题"}).click();
            await page.waitForFunction(id=>document.activeElement?.id==="note-"+id,note.id);
            assert.equal(await page.getByLabel("成片版本").inputValue(),audit.film);
          }
          const invalid=await fetch(root+draftPath+"?episodeId="+randomUUID());
          assert.equal(invalid.status,404);
          await page.goto(root+"/?"+new URLSearchParams({project:p.project.id,episode:e.id,draft:randomUUID()}));
          await page.locator("#draft-area").getByText("找不到本集的指定草案。").waitFor();
          assert.equal(await page.locator('#draft-area form').count(),0);
          assert.equal(repairCalls.length,originalCalls);
        }finally{await browser.close();}
      }
    }
    t.diagnostic(JSON.stringify({ phase: "repaired", visualCalls: 1, directorCalls: 3, addedMediaSubmissions: media.size - 4,
      reusedVideos: 1, playback: repairedPlayback.status, seriesState: final.state }));
    if (mode === "reuse") {
      assert.equal(final.metrics.submissions, 4);
      const repairedId = task.repair.renderId;
      await api(production + "/tasks/" + task.id + "/adopt-repair", { baseEpisodeRevisionId: adopted.episodeRevisionId });
      auditRepairedFilm = true;
      await api(studio + "queue-audit", { film: repairedId });
      for (let i = 0; i < 2; i++) await app.production.studio.runAudit(() => true);
      const reviewed = await api(studio + "state");
      assert.equal(reviewed.auditJobs.find(job => job.film === repairedId).status, "done");
      const evidence = reviewed.notes.filter(note => note.kind === "scan" && note.film === repairedId);
      assert.equal(evidence.length, 2);
      assert.equal(visualAttempts.length, 4);
      const renderCount = () => app.db.prepare("SELECT count(*) AS n FROM production_tasks WHERE kind='render' AND episode_id=?").get(e.id).n;
      const priorRenders = renderCount();
      let seriesPage;
      if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
        const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
        const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
        t.after(() => browser.close());
        seriesPage = await browser.newPage();
        await seriesPage.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: e.id }));
        const continued = seriesPage.waitForResponse(response => response.url() === root + series + "continue");
        await seriesPage.getByRole("button", { name: "已核对，继续" }).click();
        assert.equal((await continued).status(), 200);
      } else await api(series + "continue", { run: plan.id });
      const delivered = await reachTerminal();
      const item = delivered.episodes[0];
      t.diagnostic(JSON.stringify({ phase: "continued", state: delivered.state, sameRepairedFilm: item.film === repairedId,
        extraRenders: renderCount() - priorRenders, extraVisualCalls: visualAttempts.length - 4, extraMediaSubmissions: media.size - 5 }));
      assert.equal(delivered.state, "done", delivered.error);
      // The replacement film was reviewed independently in the director room.
      assert.deepEqual(delivered.metrics.visualAuditCalls,{coverage:"complete",attempts:2,failed:0,retries:0});
      assert.equal(item.film, repairedId);
      assert.equal(item.job, task.id);
      assert.equal(item.staleFilm, audit.film);
      const first = paused.metrics.firstFullPlayback;
      t.diagnostic(JSON.stringify({ phase: "first-full", observed: first ?? null, beforeReviewCompleted: true }));
      assert.equal(first?.renderId, audit.film);
      const start = paused.events.find(event => event.message === "授权按媒体预算顺序制作");
      const firstRender = JSON.parse(app.db.prepare("SELECT doc FROM production_tasks WHERE id=?").get(audit.film).doc);
      assert.equal(first.elapsedMs, firstRender.timing.since - Date.parse(start.time));
      assert.deepEqual(delivered.metrics.firstFullPlayback, first);
      if (seriesPage) {
        await seriesPage.reload();
        await seriesPage.getByText("局部返工 · 画面分析 1 次（失败 0 次），导演 Agent 3 次（失败 0 次）",{exact:true}).waitFor();
        const link = seriesPage.getByRole("link", { name: "播放首个整集样片" });
        await link.waitFor();
        assert.equal(new URL(await link.getAttribute("href"), root).pathname, production + "/exports/" + audit.film + "/play");
        await seriesPage.getByText("从启动整剧到首个整集样片 " + (first.elapsedMs / 1000).toFixed(1) + " 秒", {exact:false}).waitFor();
      }
      assert.equal(item.acceptedFilm, undefined);
      assert.equal(renderCount(), priorRenders);
      assert.equal(visualAttempts.length, 4);
      assert.equal(media.size, 5);
      assert.equal(delivered.spent, paused.spent);
      const saved = await api(studio + "state");
      assert.deepEqual(saved.notes.filter(note => note.kind === "scan" && note.film === repairedId), evidence);
      async function registerDelivery() {
        if (seriesPage) {
          await seriesPage.reload();
          const response = seriesPage.waitForResponse(res => res.url() === root + series + "delivery");
          await seriesPage.getByRole("button", { name: "采用并登记本集样片" }).click();
          assert.equal((await response).status(), 200);
        } else await api(series + "delivery", { run: plan.id, number: 1, film: repairedId });
        assert.equal((await api(series + "state")).runs[0].episodes[0].acceptedFilm, repairedId);
      }
      if (!registerAfterBilling) await registerDelivery();
      const ledgerPath = production + "/call-ledger";
      const { calls } = await api(ledgerPath);
      const originalCalls = calls.filter(call => call.parentId === paused.episodes[0].job);
      const repairCallsUsed = calls.filter(call => call.parentId === task.id);
      assert.equal(originalCalls.length, 4);
      assert.equal(repairCallsUsed.length, 1);
      async function bill(call) {
        return api(ledgerPath + "/bill", { taskId: call.taskId, attempt: call.attempt, currency: "CNY",
          actualMinor: call.kind === "video" ? 50 : 10, reference: "local-test-" + call.taskId });
      }
      for (const call of originalCalls) await bill(call);
      const metrics = async () => (await api(series + "state")).runs[0].metrics;
      const partial = await metrics();
      if (seriesPage && !registerAfterBilling) {
        await seriesPage.reload();
        await seriesPage.getByText(/媒体已核账 4\/5 次 · 已采用 10 秒 · 每采用分钟媒体实付 待完整账单/).waitFor();
      }
      await bill(repairCallsUsed[0]);
      if (registerAfterBilling) {
        const before = await metrics();
        t.diagnostic(JSON.stringify({ phase: "all-billed-before-delivery", settled: before.settled,
          acceptedSeconds: before.acceptedSeconds, acceptedPerMinuteMinor: before.acceptedPerMinuteMinor }));
        assert.deepEqual([before.settled, before.acceptedSeconds, before.acceptedPerMinuteMinor], [5, 0, null]);
        if (seriesPage) {
          await seriesPage.reload();
          await seriesPage.getByText(/媒体已核账 5\/5 次 · 已采用 0 秒 · 每采用分钟媒体实付 待登记交付版/).waitFor();
        }
        await registerDelivery();
      }
      const complete = await metrics();
      t.diagnostic(JSON.stringify({ seconds: complete.acceptedSeconds, projectCalls: calls.length,
        planEstimateMinor: delivered.spent, partial: [partial.settled, partial.submissions, partial.acceptedPerMinuteMinor],
        complete: [complete.settled, complete.submissions, complete.acceptedPerMinuteMinor] }));
      assert.equal(complete.acceptedSeconds, 10);
      assert.equal(delivered.spent, 120);
      assert.deepEqual([partial.settled, partial.submissions, partial.acceptedPerMinuteMinor], [4, 5, null]);
      assert.deepEqual([complete.settled, complete.submissions, complete.acceptedPerMinuteMinor], [5, 5, 1020]);

      if (seriesPage) {
        await seriesPage.reload();
        await seriesPage.getByText(/媒体已核账 5\/5 次 · 已采用 10 秒 · 每采用分钟媒体实付 10\.20 CNY/).waitFor();
      }

      // Version 45 records the adopted repair on the episode only.
      const legacy = JSON.parse(app.db.prepare("SELECT doc FROM series_runs WHERE id=?").get(plan.id).doc);
      delete legacy.startedAt;
      legacy.jobs = legacy.jobs.filter(id => id !== task.id);
      app.db.prepare("UPDATE series_runs SET doc=? WHERE id=?").run(JSON.stringify(legacy), plan.id);
      assert.deepEqual(await metrics(), complete);
      // A legacy render with no reliable completion timestamp must not receive an estimate.
      delete firstRender.timing;
      app.db.prepare("UPDATE production_tasks SET doc=? WHERE id=?").run(JSON.stringify(firstRender), audit.film);
      assert.equal((await metrics()).firstFullPlayback, null);
    }
    return;
  }
  if (mode === "findings") {
    const findings = original.notes.filter(note => note.film === audit.film && note.kind === "issue");
    assert.equal(findings.length, 2);
    assert.ok(findings.every(note => !note.rating));
    const seriesPage = root + "/series?" + new URLSearchParams({ project: p.project.id, episode: e.id });
    let page, browser;
    if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
      const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
      browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
      t.after(() => browser.close());
      page = await browser.newPage();
      await page.goto(seriesPage);
    }
    const attempt = async () => {
      if (!page) return (await fetch(root + series + "continue", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ run: plan.id }) })).status;
      const response = page.waitForResponse(result => result.url() === root + series + "continue");
      await page.getByRole("button", { name: "已核对，继续" }).click();
      return (await response).status();
    };
    const unreviewedStatus = await attempt();
    const unreviewed = await reachTerminal();
    t.diagnostic(JSON.stringify({ phase: "unreviewed", response: unreviewedStatus, state: unreviewed.state,
      reviewedFindings: 0, findings: findings.length, visualAttempts: visualAttempts.length, mediaSubmissions: media.size }));
    assert.equal(unreviewedStatus, 400);
    assert.equal(unreviewed.state, "paused");
    assert.equal(unreviewed.episodes[0].film, undefined);

    if (page) {
      await page.getByRole("link", { name: "复核本版审片问题" }).click();
      await page.waitForURL(url => url.pathname === "/studio" && url.searchParams.get("film") === audit.film);
      assert.equal(await page.getByRole("button", { name: "整集审片", exact: true }).getAttribute("aria-pressed"), "true");
      assert.equal(await page.getByLabel("成片版本").inputValue(), audit.film);
      const action = page.waitForResponse(result => result.url() === root + studio + "rate");
      await page.locator(`button[data-rate="${findings[0].id}"][data-value="confirmed"]`).click();
      assert.equal((await action).status(), 200);
      await page.getByRole("link", { name: "整剧与镜头制作" }).click();
    } else await api(studio + "rate", { issue: findings[0].id, rating: "confirmed" });
    const partiallyReviewedStatus = await attempt();
    assert.equal(partiallyReviewedStatus, 400);
    assert.equal((await reachTerminal()).state, "paused");
    await api(studio + "rate", { issue: findings[1].id, rating: "false_positive" });
    assert.equal(await attempt(), 200);
    const done = await reachTerminal();
    t.diagnostic(JSON.stringify({ phase: "reviewed", partiallyReviewedStatus, state: done.state, reviewedFindings: 2,
      sameFilm: done.episodes[0].film === audit.film, visualAttempts: visualAttempts.length, mediaSubmissions: media.size }));
    assert.equal(done.state, "done");
    assert.equal(done.episodes[0].film, audit.film);
    assert.equal(done.spent, paused.spent);
    assert.equal(media.size, 4);
    assert.deepEqual(visualAttempts, [0, 5000]);
    return;
  }
  assert.match(paused.error, /视觉审查中断/);
  await app.close();
  app=createApp({dbPath,mediaDirectory:dir,workerInterval:0,model,provider});
  t.after(()=>app.close());
  app.server.listen(0,"127.0.0.1");await once(app.server,"listening");
  root="http://127.0.0.1:"+app.server.address().port;api=apiClient(root);
  const restarted=(await api(series+"state")).runs.find(run=>run.id===plan.id);
  assert.deepEqual(restarted.metrics.visualAuditCalls,paused.metrics.visualAuditCalls);
  assert.equal(audit.completed, 1);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(root + "/series?" + new URLSearchParams({ project: p.project.id, episode: e.id }));
      await page.getByText("逐镜审片调用 2 次，失败 1 次，同镜重试 0 次",{exact:true}).waitFor();
      const continued = page.waitForResponse(response => response.url() === root + series + "continue");
      await page.getByRole("button", { name: "已核对，继续" }).click();
      assert.equal((await continued).status(), 200);
    } finally { await browser.close(); }
  } else await api(series + "continue", { run: plan.id });
  const done = await reachTerminal();
  const finalStudio = await api(studio + "state");
  const completed = finalStudio.auditJobs.find(job => job.film === audit.film);
  t.diagnostic(JSON.stringify({ state: done.state, sameProduction: done.episodes[0].job === paused.episodes[0].job,
    sameFilm: done.episodes[0].film === audit.film, completed: completed.completed, visualAttempts, mediaSubmissions: media.size, spentMinor: done.spent }));
  assert.equal(done.state, "done", done.error);
  assert.equal(done.episodes[0].job, paused.episodes[0].job);
  assert.equal(done.episodes[0].film, audit.film);
  assert.equal(completed.status, "done");
  assert.equal(completed.completed, 2);
  assert.deepEqual(visualAttempts, [0, 5000, 5000]);
  t.diagnostic(JSON.stringify({observed:visualAttempts,paused:paused.metrics.visualAuditCalls??null,finished:done.metrics.visualAuditCalls??null}));
  assert.deepEqual(paused.metrics.visualAuditCalls,{coverage:"complete",attempts:2,failed:1,retries:0});
  assert.deepEqual(done.metrics.visualAuditCalls,{coverage:"complete",attempts:3,failed:1,retries:1});
  const other=await api(series+"plan",{requestId:randomUUID(),goal:"另一计划",skill:"mystery",count:1,episodeIds:[e.id],budgetMinor:0});
  const metrics=async run=>(await api(series+"state")).runs.find(row=>row.id===run).metrics.visualAuditCalls;
  assert.deepEqual(await metrics(other.id),{coverage:"complete",attempts:0,failed:0,retries:0});
  await api(studio+"queue-audit",{film:audit.film});
  assert.equal(await app.production.studio.runAudit(()=>true),false);
  assert.deepEqual(await metrics(plan.id),done.metrics.visualAuditCalls);
  app.db.prepare("UPDATE series_runs SET doc=json_remove(doc,'$.visualAuditUsageVersion') WHERE id=?").run(other.id);
  assert.equal((await metrics(other.id)).coverage,"since-upgrade");
  assert.deepEqual(finalStudio.notes.find(note => note.id === firstScan.id), firstScan);
  assert.ok(done.events.some(event => event.human && event.message === "已确认继续审查本版剩余镜头"));
  assert.equal(media.size, 4);
  assert.equal(done.spent, paused.spent);
}

test("series continues an interrupted visual audit from the first unfinished shot", t => verifySeriesVisualAudit(t, "interrupt"));
test("series requires explicit review of findings on the exact film before continuing", t => verifySeriesVisualAudit(t, "findings"));
test("series adopts an audited baseline in place and opens a one-shot repair", t => verifySeriesVisualAudit(t, "repair"));
test("series continues with an adopted and audited repair without rerendering", t => verifySeriesVisualAudit(t, "reuse"));
test("series counts only registered delivery footage after repair adoption", t => verifySeriesVisualAudit(t, "reuse", true));

test("director spends once on the flagged pilot, compares evidence and reuses the approved take",async t=>{
  const prices=["STORYPILOT_IMAGE_PRICE","STORYPILOT_VIDEO_SECOND_PRICE"];
  for(const key of prices){const old=process.env[key];process.env[key]="0.1";t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});}
  const files=new Map();let reviews=0;
  const model={info:{ready:true,vision:true},async generate(_,input,__ ,images){
    assert.ok(images.length>=3);
    if(input.type==="studio_recheck")return {issues:[],verdict:"resolved",reason:"新片中道具在正确一侧",comparisonIndices:[0,images.length-1]};
    assert.equal(input.type,"studio_cut_review");return {issues:reviews++===0?[{description:"照片在错误的手上",indices:[0,1]}]:[]};
  }};
  const provider={ready:true,supports:()=>true,async submit(job){files.set(job.id,job.kind);return job.id;},async status(){return {status:"succeeded"};},
    async download(id){return readFile(files.get(id)==="video"?sample:new URL("../scripts/demo-media/placeholder.png",import.meta.url));}};
  const {app,api,prefix,p}=await setup(t,{model,provider});
  const path=prefix+"/production/episodes/"+p.episodeId;let e=await api(path);
  e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"insert",fields:{title:"照片",action:"老周接住照片",durationMs:5000}}]});
  const run=await api(prefix+"/series/plan",{requestId:randomUUID(),goal:"测试有界返工",skill:"mystery",budgetMinor:65,count:1,episodeIds:[e.id],audit:true,trial:true,repairOnce:true});
  await api(prefix+"/series/start",{run:run.id});let r,raised=false;
  for(let i=0;i<150;i++){
    app.production.series.tick(()=>true,()=>{});await app.production.series.writeNext(()=>true,()=>{});
    app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");await app.production.runOne();await app.production.runOne(true);await app.production.studio.runAudit(()=>true);
    r=(await api(prefix+"/series/state")).runs[0];
    if(r.state==="paused"&&!raised){
      assert.match(r.error,/返工超过剩余预算/);assert.equal(r.jobs.length,1);
      await api(prefix+"/series/budget",{run:r.id,previousMinor:65,budgetMinor:150});
      await api(prefix+"/series/continue",{run:r.id});raised=true;continue;
    }
    assert.notEqual(r.state,"paused",r.error);if(r.state==="done")break;
  }
  assert.equal(raised,true);assert.equal(r.state,"done");assert.equal(r.jobs.length,3);assert.equal(r.spent,120);
  assert.equal(r.episodes[0].repair.verified,true);assert.deepEqual([...files.values()].sort(),["frame","frame","video","video"]);
  const item=r.episodes[0],latest=await api(path);
  await api(prefix+"/production/tasks/"+item.job+"/adopt-repair",{baseEpisodeRevisionId:latest.episodeRevisionId});
  await api(prefix+"/series/delivery",{run:r.id,number:1,film:item.film});
  r=(await api(prefix+"/series/state")).runs[0];assert.equal(r.metrics.acceptedSeconds,5);
});

if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1")test("series progress follows the worker without clearing an in-progress plan", async t=>{
  const {app,root,api,prefix,p}=await setup(t);
  const plan=await api(prefix+"/series/plan",{requestId:randomUUID(),goal:"跟踪首集制作",skill:"dialogue",count:1,budgetMinor:0});
  await api(prefix+"/series/start",{run:plan.id});
  const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
  const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  await page.goto(root+"/series?"+new URLSearchParams({project:p.project.id,episode:p.episodeId}));
  const draft="下一集的悬念写到一半";
  await page.getByLabel("创作目标").fill(draft);
  await page.getByLabel("媒体预算", {exact:false}).first().fill("17.25");
  await page.getByText("或使用已有分镜，按勾选顺序制作").click();
  const selected=page.locator('input[name=ep][value="'+p.episodeId+'"]');
  await selected.check();
  let failedReads=0;
  await page.route("**/series/state", async route=>{
    if(!failedReads++){
      await route.fulfill({status:503,contentType:"application/json",body:JSON.stringify({message:"测试临时中断"})});
    }else await route.continue();
  });
  await app.production.series.writeNext(()=>true,()=>{});
  app.production.series.tick(()=>true,()=>{});
  assert.equal((await api(prefix+"/series/state")).runs[0].state,"paused");
  const paused=page.getByRole("button",{name:"已核对，继续"});
  const retryNotice=page.getByText("进度更新暂时失败，正在重试。").waitFor({timeout:6000}).then(()=>true,()=>false);
  let arrived=true;
  try { await paused.waitFor({timeout:6500}); } catch { arrived=false; }
  await page.unroute("**/series/state");
  await page.getByRole("button",{name:"刷新进度"}).click();
  await page.getByText("已完成。",{exact:true}).waitFor();
  const preserved=await page.getByLabel("创作目标").inputValue()===draft;
  t.diagnostic(JSON.stringify({automaticPause:arrived,draftSurvivesRefresh:preserved}));
  assert.ok(arrived);assert.ok(preserved);assert.ok(failedReads>=2);assert.ok(await retryNotice);
  assert.equal(await page.locator("#progress-error").textContent(),"");
  assert.equal(await page.getByLabel("媒体预算", {exact:false}).first().inputValue(),"17.25");
  assert.ok(await selected.isChecked());
  assert.equal(await page.locator('input[name=ep]').count(),2);
  await page.reload();
  await page.getByLabel("创作目标").waitFor();
  assert.equal(await page.getByLabel("创作目标").inputValue(),draft);
  assert.ok(await selected.isChecked());
  await page.getByRole("button",{name:"建立整剧计划"}).click();
  await page.getByRole("heading",{name:draft,exact:true}).waitFor();
  assert.equal(await page.getByLabel("创作目标").inputValue(),"");
  const saved=(await api(prefix+"/series/state")).runs.find(run=>run.goal===draft);
  assert.deepEqual(saved.episodes.map(ep=>ep.id),[p.episodeId]);
  assert.equal(saved.budget,1725);
});

test("concurrent series outline requests share one generation and can retry after failure", async t=>{
  let attempts=0,rejectOutline=true;
  const model={info:{ready:true},async generate(_,input){
    assert.equal(input.type,"series_outline");
    attempts++;
    await new Promise(resolve=>setTimeout(resolve,150));
    if(rejectOutline)throw new Error("本地大纲生成失败");
    return {episodes:[{title:"暗房",summary:"两人找到底片",hook:"谁拍的？",continuity:"底片",dependsOn:[]}]};
  }};
  const {api,root,prefix,p}=await setup(t,{model});
  const body={requestId:randomUUID(),goal:"追查底片来源",count:1,budgetMinor:0,skill:"mystery"};
  const post=(project=prefix)=>fetch(root+project+"/series/plan",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)
  });
  const failed=await Promise.all([post(),post()]);
  assert.ok(failed.every(r=>!r.ok));
  assert.equal((await api(prefix+"/series/state")).runs.length,0);
  const failureCalls=attempts;
  rejectOutline=false;
  const responses=await Promise.all(Array.from({length:8},()=>post()));
  assert.ok(responses.every(r=>r.ok));
  const runs=await Promise.all(responses.map(r=>r.json()));
  const successfulCalls=attempts-failureCalls;
  assert.equal(new Set(runs.map(r=>r.id)).size,1);
  assert.equal(runs[0].project,p.project.id);
  const storedPlans=(await api(prefix+"/series/state")).runs.length;
  assert.equal(storedPlans,1);
  assert.equal((await api(prefix+"/series/plan",body)).id,body.requestId);
  t.diagnostic(JSON.stringify({failureCalls,successfulCalls,requestsOnRetry:8,plans:storedPlans,replayCalls:attempts-failureCalls-successfulCalls}));
  assert.equal(failureCalls,1);
  assert.equal(successfulCalls,1);
  assert.equal(attempts,2);
});

test("an in-flight series outline is isolated by project and independent requests proceed",async t=>{
  const entered=Promise.withResolvers(),finish=Promise.withResolvers();
  let calls=0;
  const {api,prefix,root}=await setup(t,{model:{info:{ready:true},async generate(_,input){
    calls++;
    if(input.goal==="第一份计划"){entered.resolve();await finish.promise;}
    return {episodes:[{title:input.goal,summary:"追查底片",hook:"谁拍的？",continuity:"底片",dependsOn:[]}]};
  }}});
  const other=await api("/api/projects/from-script",{title:"另一项目",scriptText:"剧本"}, {"Idempotency-Key":randomUUID()});
  const body={requestId:randomUUID(),goal:"第一份计划",count:1,budgetMinor:0,skill:"mystery"};
  const first=api(prefix+"/series/plan",body);
  await entered.promise;
  try{
    const collision=await fetch(root+"/api/projects/"+other.project.id+"/series/plan",{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)
    });
    assert.equal(collision.status,404);
    const second=await api(prefix+"/series/plan",{...body,goal:"独立计划",requestId:randomUUID()});
    assert.equal(second.goal,"独立计划");
  }finally{finish.resolve();await first;}
  assert.equal(calls,2);
});

test("series screenplay coalesces concurrent writers and retries failed generation",async t=>{
  let calls=0,fail=true;
  const {api,prefix,root}=await setup(t,{model:{info:{ready:true},async generate(_,input){
    if(input.type==="series_outline")return {episodes:[{title:"暗房",summary:"寻找底片",hook:"谁拍的？",dependsOn:[]}]};
    assert.equal(input.type,"series_screenplay");
    calls++;
    await new Promise(resolve=>setTimeout(resolve,120));
    if(fail)throw Error("本地编剧中断");
    return {script:"两人找到底片",shots:[{title:"暗房",action:"交接底片",durationMs:5000}]};
  }}});
  const run=await api(prefix+"/series/plan",{requestId:randomUUID(),goal:"追踪底片",count:1,budgetMinor:0,skill:"mystery"});
  const write=()=>fetch(root+prefix+"/series/write",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({run:run.id,number:1})});
  const failed=await Promise.all([write(),write()]);
  assert.ok(failed.every(response=>!response.ok));
  assert.ok(!(await api(prefix+"/series/state")).runs[0].episodes[0].id);
  const failureCalls=calls;fail=false;
  const results=await Promise.all(Array.from({length:8},()=>write()));
  assert.ok(results.every(response=>response.ok));
  const ids=new Set((await Promise.all(results.map(response=>response.json()))).map(result=>result.episodes[0].id));
  const successCalls=calls-failureCalls;
  assert.equal((await write()).status,200);
  t.diagnostic(JSON.stringify({failureCalls,successCalls,episodes:ids.size,replayCalls:calls-failureCalls-successCalls}));
  assert.deepEqual([failureCalls,successCalls,ids.size,calls],[1,1,1,2]);
});

test("series screenplay worker reuses an in-flight manual draft under its current lease",async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let calls=0;
  const {app,api,prefix,root}=await setup(t,{model:{info:{ready:true},async generate(_,input){
    if(input.type==="series_outline")return {episodes:[{title:"暗房",summary:"寻找底片",hook:"谁拍的？",dependsOn:[]}]};
    calls++;entered.resolve();await release.promise;
    return {script:"交接底片",shots:[{title:"暗房",action:"接住底片",durationMs:5000}]};
  }}});
  const run=await api(prefix+"/series/plan",{requestId:randomUUID(),goal:"追查线索",count:1,budgetMinor:0,skill:"mystery"});
  const post=()=>fetch(root+prefix+"/series/write",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({run:run.id,number:1})});
  const manual=post();
  await entered.promise;
  await api(prefix+"/series/start",{run:run.id});
  const worker=app.production.series.writeNext(()=>true,()=>{});
  try{assert.equal((await post()).status,400);}finally{release.resolve();await Promise.all([manual,worker]);}
  const stored=(await api(prefix+"/series/state")).runs[0];
  t.diagnostic(JSON.stringify({handoffCalls:calls,state:stored.state}));
  assert.equal(stored.state,"queued");
  assert.ok(stored.episodes[0].id);assert.equal(calls,1);
});

test("series screenplay rejects a late result from a replaced worker lease",async t=>{
  const gates=[Promise.withResolvers(),Promise.withResolvers()];
  const starts=[Promise.withResolvers(),Promise.withResolvers()];
  let calls=0;
  const {app,api,prefix}=await setup(t,{model:{info:{ready:true},async generate(_,input){
    if(input.type==="series_outline")return {episodes:[{title:"暗房",summary:"寻找底片",hook:"谁拍的？",dependsOn:[]}]};
    const i=calls++;starts[i].resolve();await gates[i].promise;
    return {script:"编剧版本"+i,shots:[{title:"暗房",action:"举起底片",durationMs:5000}]};
  }}});
  const run=await api(prefix+"/series/plan",{requestId:randomUUID(),goal:"辨认照片",count:1,budgetMinor:0,skill:"mystery"});
  await api(prefix+"/series/start",{run:run.id});
  const next=()=>app.production.series.writeNext(()=>true,()=>{});
  const state=async()=>(await api(prefix+"/series/state")).runs[0];
  const old=next();
  await starts[0].promise;
  app.db.prepare("UPDATE series_runs SET doc=json_set(doc,'$.expires',0) WHERE id=?").run(run.id);
  await next();
  assert.equal((await state()).state,"paused");
  await api(prefix+"/series/continue",{run:run.id});
  const fresh=next();
  try{
    assert.equal(calls,2);
    gates[0].resolve();await old;
    const active=await state();
    assert.equal(active.state,"writing_busy");assert.ok(!active.episodes[0].id);
  }finally{for(const gate of gates)gate.resolve();await Promise.all([old,fresh]);}
  const done=await state();
  assert.equal(done.state,"queued");
  const episode=await api(prefix+"/production/episodes/"+done.episodes[0].id);
  assert.equal(episode.scriptHistory.at(-1).text,"编剧版本1");
});

test("series screenplay requires its predecessors and rejects stale continuity", async t=>{
  const inputs=[],entered=Promise.withResolvers(),finish=Promise.withResolvers();
  let hold=false;
  const {api,prefix,root,p}=await setup(t,{model:{info:{ready:true},async generate(_,input){
    if(input.type==="series_outline")return {episodes:["雨夜","重逢","插叙"].map((title,i)=>({
      title,summary:title+"的线索",hook:"谁拿走了照片？",dependsOn:i===1?[1]:[]
    }))};
    inputs.push(input);
    if(hold){entered.resolve();await finish.promise;}
    return {script:"剧本"+input.target.number,shots:[{title:"照片",action:"递出照片",durationMs:5000}]};
  }}});
  const run=await api(prefix+"/series/plan",{requestId:randomUUID(),goal:"追查旧照片",count:3,budgetMinor:0,skill:"mystery"});
  const write=number=>fetch(root+prefix+"/series/write",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({run:run.id,number})});
  const state=async()=>(await api(prefix+"/series/state")).runs[0];
  const early=await write(2);
  t.diagnostic(JSON.stringify({prematureStatus:early.status,screenplayCalls:inputs.length,saved:!!(await state()).episodes[1].id}));
  assert.equal(early.status,409);assert.match((await early.json()).message,/第 1 集/);assert.equal(inputs.length,0);
  assert.ok(!(await state()).episodes[1].id);
  let page;
  if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1"){
    const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
    const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});t.after(()=>browser.close());
    page=await browser.newPage();await page.goto(root+"/series?"+new URLSearchParams({project:p.project.id,episode:p.episodeId}));
    await page.getByText("请先编写第 1 集").waitFor();
    assert.equal(await page.locator('button[data-act="write"][data-n="2"]').isDisabled(),true);
    assert.equal(await page.locator('button[data-act="write"][data-n="3"]').isEnabled(),true);
  }
  assert.equal((await write(3)).status,200);
  assert.equal((await write(1)).status,200);
  if(page){await page.reload();await page.locator('button[data-act="write"][data-n="2"]:enabled').waitFor();}
  const ep=prefix+"/production/episodes/"+(await state()).episodes[0].id;
  hold=true;
  const inFlight=write(2);
  await entered.promise;
  try{await api(ep+"/script-versions",{baseEpisodeRevisionId:(await api(ep)).episodeRevisionId,text:"照片已经交给林舟"});}
  finally{hold=false;finish.resolve();}
  assert.equal((await inFlight).status,409);assert.ok(!(await state()).episodes[1].id);
  assert.equal((await write(2)).status,200);
  assert.equal(inputs.at(-1).inherited[0].script,"照片已经交给林舟");
  assert.equal(inputs.at(-1).inherited.length,1);
  assert.equal((await state()).episodes.filter(x=>x.id).length,3);
});

test("series reviews saved sequels before starting production",async t=>{
  const inputs=[];
  const {app,api,prefix,root,p}=await setup(t,{model:{info:{ready:true},async generate(_,input){
    if(input.type==="series_outline")return {episodes:["底片","接头","插叙"].map((title,i)=>({title,summary:"照片线索",hook:"谁拍的？",dependsOn:i===1?[1]:[]}))};
    inputs.push(input);
    return {script:"剧本："+(input.inherited[0]?.script??input.target.title),shots:[{title:"交接",action:"递出照片",durationMs:5000}]};
  }}});
  const series=prefix+"/series/",prod=prefix+"/production";
  const run=await api(series+"plan",{requestId:randomUUID(),goal:"追查底片",count:3,budgetMinor:0,skill:"mystery"});
  const body={run:run.id},state=async()=>(await api(series+"state")).runs[0];
  const post=(action,extra)=>fetch(root+series+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...body,...extra})});
  for(const number of [1,2,3])await api(series+"write",{...body,number});
  const ids=(await state()).episodes.map(ep=>ep.id),path=prod+"/episodes/"+ids[0];
  const edit=async text=>api(path+"/script-versions",{baseEpisodeRevisionId:(await api(path)).episodeRevisionId,text});
  await edit("老周烧掉底片");
  const changed=await state(),start=await post("start");
  t.diagnostic(JSON.stringify({affected:changed.affected,start:start.status,state:(await state()).state}));
  assert.deepEqual(changed.affected,[2]);assert.equal(start.status,409);
  app.production.series.tick(()=>true,()=>{});
  assert.equal((await state()).jobs.length,0);assert.equal(inputs.length,3);
  const ticket=()=>state().then(r=>r.episodes[1].continuityReview.token);
  const first=await ticket();await edit("林舟带走底片");
  assert.equal((await post("keep-script",{number:2,token:first})).status,409);
  let page;
  if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1"){
    const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
    const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});t.after(()=>browser.close());
    page=await browser.newPage();await page.goto(root+"/series?"+new URLSearchParams({project:p.project.id,episode:p.episodeId}));
    await page.getByText("第 1 集已改动，请复核第 2 集").waitFor();
    assert.ok(await page.getByRole("button",{name:"按预算启动整剧"}).isDisabled());
    const saved=page.waitForResponse(r=>r.url()===root+series+"keep-script");
    await page.getByRole("button",{name:"保留本集稿件"}).click();assert.equal((await saved).status(),200);
  }else await api(series+"keep-script",{...body,number:2,token:await ticket()});
  assert.deepEqual((await state()).affected,[]);assert.equal(inputs.length,3);
  assert.equal((await state()).episodes[1].id,ids[1]);
  await edit("林舟归还了底片");
  if(page){
    await page.reload();
    const rewritten=page.waitForResponse(r=>r.url()===root+series+"rewrite-script");
    await page.getByRole("button",{name:"按最新前集重写"}).click();assert.equal((await rewritten).status(),200);
  }else await api(series+"rewrite-script",{...body,number:2,token:await ticket()});
  const updated=await state();
  assert.deepEqual(updated.affected,[]);
  assert.equal(inputs.length,4);assert.equal(inputs.at(-1).inherited[0].script,"林舟归还了底片");
  assert.notEqual(updated.episodes[1].id,ids[1]);assert.equal((await api(prod+"/episodes/"+ids[1])).id,ids[1]);
  assert.equal(updated.episodes[2].id,ids[2]);
  const prior=await api(path),shot=prior.order[0],upload=new FormData();
  const episode=await api(path+"/shot-edits",{baseEpisodeRevisionId:prior.episodeRevisionId,
    operations:[{op:"update",shotId:shot,fields:{action:"林舟把底片还给老周"}}]});
  for(const [k,v] of Object.entries({slot:"video",targetId:shot,baseEpisodeRevisionId:episode.episodeRevisionId,source:"本地验收",rights:"original"}))upload.set(k,v);
  upload.set("file",new Blob([await readFile(sample)],{type:"video/mp4"}),"clip.mp4");
  const media=await api(path+"/uploads",upload);
  await api(prod+"/shots/"+shot+"/selection",{episodeId:episode.id,slot:"video",mediaVersionId:media.id,baseEpisodeRevisionId:episode.episodeRevisionId});
  assert.equal((await api(series+"start",body)).state,"queued");
  app.production.series.tick(()=>true,()=>{});
  const producing=await state();
  assert.equal(producing.state,"waiting",producing.error);
  assert.equal(producing.jobs.length,1);
});

test("series reports actual agent attempts, retries and joined requests by stage",async t=>{
  const calls={series_outline:0,series_screenplay:0};
  const {app,api,root,prefix,p}=await setup(t,{model:{info:{ready:true},async generate(_,input){
    const attempt=++calls[input.type];
    await new Promise(resolve=>setTimeout(resolve,120));
    if(attempt===1)throw Error("本地生成失败");
    if(input.type==="series_outline")return {episodes:[{title:"底片",summary:"暗房交接",hook:"谁来了？",dependsOn:[]}]};
    return {script:"暗房交接",shots:[{title:"底片",action:"递出底片",durationMs:5000}]};
  }}});
  const plan={requestId:randomUUID(),goal:"寻找照片",count:1,skill:"mystery",budgetMinor:0};
  const write={run:plan.requestId,number:1};
  const submit=(action,input)=>fetch(root+prefix+"/series/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});
  for(const [action,input,parallel] of [["plan",plan,3],["write",write,4]]){
    const failed=await Promise.all([submit(action,input),submit(action,input)]);
    assert.ok(failed.every(response=>!response.ok));
    const success=await Promise.all(Array.from({length:parallel},()=>submit(action,input)));
    assert.ok(success.every(response=>response.ok));
    assert.equal((await submit(action,input)).status,200);
  }
  assert.deepEqual(calls,{series_outline:2,series_screenplay:2});
  const report=(await api(prefix+"/series/state")).runs[0].metrics.agentCalls;
  t.diagnostic(JSON.stringify({observed:calls,reported:report??null}));
  assert.deepEqual(report,{coverage:"complete",
    outline:{attempts:2,failed:1,retries:1,joined:3},screenplay:{attempts:2,failed:1,retries:1,joined:4}});
  if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1"){
    const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
    const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});t.after(()=>browser.close());
    const page=await browser.newPage();await page.goto(root+"/series?"+new URLSearchParams({project:p.project.id,episode:p.episodeId}));
    await page.getByText("大纲调用 2 次，失败 1 次，重试 1 次，并发复用 3 次",{exact:true}).waitFor();
    await page.getByText("编剧调用 2 次，失败 1 次，重试 1 次，并发复用 4 次",{exact:true}).waitFor();
  }
  const existing=await api(prefix+"/series/plan",{...plan,requestId:randomUUID(),episodeIds:[p.episodeId]});
  const state=async id=>(await api(prefix+"/series/state")).runs.find(run=>run.id===id).metrics.agentCalls;
  const zero={attempts:0,failed:0,retries:0,joined:0};
  assert.deepEqual(await state(existing.id),{coverage:"complete",outline:zero,screenplay:zero});
  app.db.prepare("UPDATE series_runs SET doc=json_remove(doc,'$.writingUsageVersion') WHERE id=?").run(existing.id);
  assert.deepEqual(await state(existing.id),{coverage:"since-upgrade",outline:zero,screenplay:zero});
  assert.deepEqual(await state(plan.requestId),report);
});

test("automatic pilot selects goal coverage within budget and renders the selected shots",async t=>{
  for(const name of ["STORYPILOT_IMAGE_PRICE","STORYPILOT_VIDEO_SECOND_PRICE"]){
    const prev=process.env[name];process.env[name]="0.10";
    t.after(()=>{if(prev===undefined)delete process.env[name];else process.env[name]=prev;});
  }
  const titles=["店牌空镜","窗外空镜","主角进门","两位相似角色交接照片","翻看相册","闪回时换装"];
  const naturalTitles=["值班室门口挂着交接班的牌子","展板上写着“双人同框”","姐妹并肩走入画面","楼梯间空镜","只拍手：哥哥把信封塞到妹妹手里","路灯熄灭"];
  const naturalGoal="想看两姐妹一起入画，信封最后到了谁手里";
  const [video,image]=await Promise.all([readFile(sample),readFile(new URL("../scripts/demo-media/placeholder.png",import.meta.url))]);
  for(const [budget,expected,legacy,goal="核对相似角色与闪回换装",board=titles] of [[120,[3,5],false,naturalGoal,naturalTitles],[120,[4,6],false],[60,[4],false],[60,[6],false,"核对闪回造型"],[59,[],false],[120,[1,2],true]]){
    const receipts=new Map();let calls=0;
    const provider={ready:true,supports:()=>true,async submit(job){receipts.set(job.id,job.kind);return job.id;},
      async status(){return {status:"succeeded"};},async download(id){return receipts.get(id)==="video"?video:image;}};
    const {app,api,p,prefix,root}=await setup(t,{provider,model:{info:{ready:true},async generate(){calls++;throw Error("unexpected text call");}}});
    const ep=prefix+"/production/episodes/"+p.episodeId,series=prefix+"/series/";
    let e=await api(ep);
    e=await api(ep+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:board.map(title=>
      ({op:"insert",fields:{title,action:title,durationMs:5000}}))});
    const run=await api(series+"plan",{requestId:randomUUID(),goal,skill:"mystery",count:1,episodeIds:[e.id],trial:true,budgetMinor:budget});
    if(legacy)app.db.prepare("UPDATE series_runs SET doc=json_remove(doc,'$.pilotStrategy') WHERE id=?").run(run.id);
    if(run.pilotStrategy && !legacy && expected.length){
      const preview=await api(series+"preview-pilot",{run:run.id,number:1});
      assert.deepEqual(preview.shots.map(s=>s.number),expected);
      if(expected.length===2 && process.env.STORYPILOT_QA_STUDIO_BROWSER==="1"){
        const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
        const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
        try{
          const page=await browser.newPage();await page.goto(root+"/series?"+new URLSearchParams({project:p.project.id,episode:e.id}));
          await page.getByRole("button",{name:"预览本集试拍选镜"}).click();
          await page.getByText("第 "+expected[1]+" 镜 · "+board[expected[1]-1],{exact:false}).first().waitFor();
        }finally{await browser.close();}
      }
      assert.equal(app.db.prepare("SELECT count(*) AS n FROM production_tasks").get().n,0);
      assert.equal((await api(series+"state")).runs[0].spent,0);assert.equal(receipts.size,0);assert.equal(calls,0);
    }
    await api(series+"start",{run:run.id});app.production.series.tick(()=>true,()=>{});
    const state=async()=>(await api(series+"state")).runs[0];
    let result=await state();
    const job=result.jobs[0]&&JSON.parse(app.db.prepare("SELECT doc FROM production_tasks WHERE id=?").get(result.jobs[0]).doc);
    const picks=(job?.input.trialShotIds??[]).map(id=>e.order.indexOf(id)+1);
    t.diagnostic(JSON.stringify({budget,legacy,picks,spent:result.spent,textCalls:calls}));
    assert.deepEqual(picks,expected);assert.equal(result.spent,60*expected.length);assert.equal(calls,0);
    if(!expected.length){assert.equal(result.state,"paused");assert.equal(result.jobs.length,0);continue;}
    if(legacy)continue;
    const choice=result.episodes[0].pilotSelection;
    assert.deepEqual(choice.shots.map(s=>s.number),picks);assert.equal(choice.costMinor,result.spent);
    if(expected.length===1)continue;
    for(let i=0;i<100 && result.state!=="paused";i++){
      app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
      await app.production.runOne();await app.production.runOne(true);
      app.production.series.tick(()=>true,()=>{});result=await state();
    }
    assert.equal(result.state,"paused",result.error);
    const film=result.episodes[0].trialFilm,base=prefix+"/production/exports/"+film;
    const manifest=await api(base+"/manifest");
    assert.deepEqual(manifest.shots.map(row=>row.episodeShotNumber),expected);
    const play=await fetch(root+base+"/play",{headers:{Range:"bytes=0-31"}});
    assert.equal(play.status,206);assert.equal((await play.arrayBuffer()).byteLength,32);
    assert.equal(receipts.size,4);
    if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1"){
      const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
      const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
      try{
        const page=await browser.newPage();await page.goto(root+"/series?"+new URLSearchParams({project:p.project.id,episode:e.id}));
        await page.getByText("第 "+expected[0]+" 镜 · "+board[expected[0]-1],{exact:false}).first().waitFor();
        await page.getByText("第 "+expected[1]+" 镜 · "+board[expected[1]-1],{exact:false}).first().waitFor();
      }finally{await browser.close();}
    }
  }
});

test("pilot planner uses asset bindings, excludes blocked shots and combines fractional quotes",async()=>{
  const {selectPilot}=await import("../src/production/pilot-selection.mjs");
  const order=["a","b","c","d"];
  const e={order,assets:{key:{id:"key",name:"铜钥匙",category:"prop"}},shots:{}};
  for(const id of order)e.shots[id]={revisions:[{title:id,action:"举起手",assetIds:id==="d"?["key"]:[]}]};
  const quote=({order:[id]})=>({blockers:id==="a"?[{reason:"缺素材"}]:[],review:[],
    costs:[{kind:"frame",quote:{status:id==="b"?"unknown":"estimated",quantity:1,unitPrice:0.004,amount:0.004}}]});
  const result=selectPilot(e,"请确认铜钥匙",1,quote);
  assert.deepEqual(result.shots.map(s=>s.id),["c","d"]);
  assert.deepEqual(result.matches,["目标素材：铜钥匙"]);assert.equal(result.costMinor,1);
  const strict=selectPilot(e,"请确认铜钥匙",1,quote,true);
  assert.deepEqual(strict.shots.map(s=>s.id),["d"]);assert.equal(strict.costMinor,1);
  const over=selectPilot(e,"请确认铜钥匙",0,quote,true);
  assert.match(over.reason,/超过剩余预算/);assert.deepEqual(over.shots,[]);
  const unknown=selectPilot(e,"核对镜头气氛",1,quote,true);
  assert.match(unknown.reason,/未识别/);assert.equal(unknown.costMinor,0);
});

test("pilot chooses the filmed action over lettering and respects an explicitly excluded goal",async()=>{
  const {selectPilot}=await import("../src/production/pilot-selection.mjs");
  const actions=["展板贴着“递给队长”的海报，值班员独坐","不要两人同框。镜头只拍地面","两名演员肩并肩走近",
    "柜员把号牌放进顾客掌心","门牌写着“暂停交接”。两位选手随后同框"];
  const order=actions.map((_,i)=>String(i+1));
  const episode={order,assets:{},shots:Object.fromEntries(order.map((id,i)=>[id,{revisions:[{action:actions[i]}]}]))};
  const quote=()=>({blockers:[],review:[],costs:[{kind:"frame",quote:{status:"estimated",quantity:1,unitPrice:.5,amount:.5}}]});
  const one=selectPilot(episode,"不要两人同框，只核对道具到了谁手里",50,quote);
  assert.deepEqual(one.shots.map(s=>s.number),[4]);
  const both=selectPilot(episode,"一起入画，物件到了谁手里",100,quote);
  assert.deepEqual(both.shots.map(s=>s.number),[3,4]);
  const signAndAction=selectPilot({...episode,order:["5"]},"同框",50,quote);
  assert.deepEqual(signAndAction.shots[0].reasons,["多人同镜"]);
});

test("target-only pilot pauses before spending and resumes on the amended shot without filler", async t=>{
  for(const key of ["STORYPILOT_IMAGE_PRICE","STORYPILOT_VIDEO_SECOND_PRICE"]){
    const prev=process.env[key];process.env[key]="0.10";
    t.after(()=>{if(prev===undefined)delete process.env[key];else process.env[key]=prev;});
  }
  const [video,image]=await Promise.all([readFile(sample),readFile(new URL("../scripts/demo-media/placeholder.png",import.meta.url))]);
  const jobs=new Map();
  const provider={ready:true,supports:()=>true,async submit(job){jobs.set(job.id,job.kind);return job.id;},
    async status(){return {status:"succeeded"};},async download(id){return jobs.get(id)==="video"?video:image;}};
  const {app,api,p,prefix,root}=await setup(t,{provider,model:{info:{ready:false},generate(){throw Error("unexpected model call");}}});
  const series=prefix+"/series/",path=prefix+"/production/episodes/"+p.episodeId;
  let e=await api(path);
  e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:["空码头","白墙"].map(title=>({op:"insert",fields:{title,action:title,durationMs:5000}}))});
  const goal="核对信封交接";
  let run;
  if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1"){
    const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
    const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
    try{
      const page=await browser.newPage();await page.goto(root+"/series?"+new URLSearchParams({project:p.project.id,episode:e.id}));
      await page.locator("#goal").fill(goal);await page.locator("#budget").fill("1.20");
      await page.getByText("或使用已有分镜，按勾选顺序制作").click();await page.locator('input[name="ep"][value="'+e.id+'"]').check();
      await page.locator("#targetsOnly").check();await page.getByRole("button",{name:"建立整剧计划"}).click();
      await page.getByRole("button",{name:"预览本集试拍选镜"}).click();await page.getByText(/目标试拍将暂停/).waitFor();
      run=(await api(series+"state")).runs[0];
    }finally{await browser.close();}
  }else run=await api(series+"plan",{requestId:randomUUID(),goal,skill:"mystery",count:1,budgetMinor:120,episodeIds:[e.id],trial:true,targetsOnly:true});
  const pick=await api(series+"preview-pilot",{run:run.id,number:1});
  assert.equal(pick.costMinor,0);assert.deepEqual(pick.shots,[]);assert.match(pick.reason,/没有命中/);
  const tick=()=>app.production.series.tick(()=>true,()=>{});
  const state=async()=>(await api(series+"state")).runs[0];
  await api(series+"start",{run:run.id});tick();
  const paused=await state();assert.equal(paused.state,"paused");assert.equal(paused.spent,0);
  assert.deepEqual(paused.jobs,[]);assert.equal(app.db.prepare("SELECT count(*) n FROM production_tasks").get().n,0);
  assert.equal(jobs.size,0);assert.equal(paused.targetsOnly,true);
  e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"update",shotId:e.order[1],fields:{action:"妹妹接过信封"}}]});
  await api(series+"continue",{run:run.id});tick();
  let result=await state();assert.deepEqual(result.episodes[0].pilotSelection.shots.map(s=>s.number),[2]);assert.equal(result.spent,60);
  for(let i=0;i<100 && result.state!=="paused";i++){
    app.db.exec("UPDATE production_tasks SET next_at=CASE WHEN kind='repair' THEN 1 ELSE 0 END");
    await app.production.runOne();await app.production.runOne(true);tick();result=await state();
  }
  const film=prefix+"/production/exports/"+result.episodes[0].trialFilm;
  assert.deepEqual((await api(film+"/manifest")).shots.map(s=>s.episodeShotNumber),[2]);
  const play=await fetch(root+film+"/play",{headers:{Range:"bytes=0-31"}});
  assert.equal(play.status,206);assert.equal((await play.arrayBuffer()).byteLength,32);assert.equal(jobs.size,2);
});
