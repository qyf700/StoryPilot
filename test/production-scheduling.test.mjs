import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { createApp } from "../src/server.mjs";

test("episode overlaps independent shots, waits for each new frame, and resumes two failed downloads independently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "storypilot-scheduling-"));
  const image = await readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url));
  const video = await readFile(new URL("../scripts/demo-media/placeholder.mp4", import.meta.url));
  const entries = [];
  const remote = new Map();
  let finishNewJobs = false;
  let peakInFlight = 0;
  const renderAttempts = [];
  const provider = {
    ready: true,
    pollIntervalMs: 50,
    async submit(job) {
      const entry = { job, status: finishNewJobs ? "succeeded" : "running", downloadFails: false, downloads: 0 };
      entries.push(entry);
      remote.set(job.id, entry);
      peakInFlight = Math.max(peakInFlight, entries.filter(item => item.status === "running").length);
      return job.id;
    },
    async status(id) {
      return { status: remote.get(id).status };
    },
    async download(id, kind) {
      const entry = remote.get(id);
      entry.downloads++;
      if (entry.downloadFails) throw new Error("fixture download interrupted");
      return kind === "frame" ? image : video;
    }
  };
  const renderer = {
    ready: true,
    async render(files, manifest) {
      renderAttempts.push(manifest);
      if (renderAttempts.length === 1) throw new Error("fixture render interrupted");
      await writeFile(files.path("fixture-film.mp4"), video);
      return "fixture-film.mp4";
    }
  };
  let app;
  try {
    app = createApp({ dbPath: ":memory:", mediaDirectory: directory, accessConfig: {}, provider, renderer, workerInterval: 15 });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const request = async (path, body, expected = 200, key) => {
      const response = await fetch(origin + path, {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: body ? { "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }) } : {}
      });
      const value = await response.json();
      assert.equal(response.status, expected, JSON.stringify(value));
      return value;
    };
    const until = async (check, label) => {
      const deadline = Date.now() + 12_000;
      do {
        const found = await check();
        if (found) return found;
        await wait(45);
      } while (Date.now() < deadline);
      assert.fail(label);
    };
    const project = await request("/api/projects", { title: "并行制作验收", format: "comic" }, 201);
    const root = "/api/projects/" + project.id + "/production";
    let episode = await request(root + "/episodes", { title: "三镜头", scriptText: "三个独立镜头。" }, 201);
    const episodePath = root + "/episodes/" + episode.id;
    const based = fields => ({ ...fields, baseEpisodeRevisionId: episode.episodeRevisionId });
    episode = await request(episodePath + "/shot-edits", based({ operations: ["A", "B", "C"].map(shot => ({
      op: "insert", fields: { action: shot, title: shot, videoPrompt: shot, durationMs: 5000 }
    })) }));
    const plan = await request(episodePath + "/episode-production", based({}));
    assert.deepEqual(plan.blockers, []);
    const response = await request(root + "/generation-plans/" + plan.planId + "/submit", {
      [plan.estimatedCost.status === "estimated" ? "acknowledgeEstimate" : "acknowledgeUnknownCost"]: true
    }, 202, "episode-two-slots");
    const main = root + "/tasks/" + response.tasks[0].id;
    const snapshot = () => request(main);
    assert.equal(await until(() => entries.length === 2, "independent frames should overlap"), true);
    assert.equal(peakInFlight, 2);
    assert.deepEqual(entries.map(entry => [entry.job.kind, entry.job.input.action]), [["frame", "A"], ["frame", "B"]]);

    entries[0].downloadFails = true;
    entries[0].status = "succeeded";
    const firstFailure = await until(async () => {
      const state = await snapshot();
      return state.state === "failed" && state;
    }, "failed frame should pause new submissions");
    assert.deepEqual(firstFailure.repair.steps.map(step => step.state),
      ["downloadFailed", undefined, "providerRunning", undefined, undefined, undefined]);
    entries[1].downloadFails = true;
    entries[1].status = "succeeded";
    const secondFailure = await until(async () => {
      const state = await snapshot();
      return state.repair.steps[2].state === "downloadFailed" && state;
    }, "already submitted sibling should report its own failure");
    assert.equal(entries.length, 2);
    const resume = (step, key) => request(main + "/resume", based({ stepId: step.taskId, mode: "download" }), 202, key);
    entries[1].downloadFails = false;
    await resume(secondFailure.repair.steps[2], "resume-frame-b");
    const recoveredSibling = await until(async () => {
      const state = await snapshot();
      return state.state === "failed" && state.repair.steps[2].state === "succeeded" && state;
    }, "recovering one frame should still wait for the other");
    assert.equal(entries.length, 2);
    const originalB = recoveredSibling.repair.steps[2].resultVersionId;
    entries[0].downloadFails = false;
    finishNewJobs = true;
    const [retry, duplicate] = await Promise.all([
      resume(recoveredSibling.repair.steps[0], "resume-frame-a"), resume(recoveredSibling.repair.steps[0], "resume-frame-a")
    ]);
    assert.deepEqual(retry, duplicate);
    const failedRender = await until(async () => {
      const state = await snapshot();
      return state.repair.canRetryRender && state;
    }, "all media is available and only the renderer failed");
    assert.equal(failedRender.error, "fixture render interrupted");
    assert.ok(failedRender.repair.steps.every(step => step.state === "succeeded"));
    assert.equal(failedRender.metrics.providerSubmissions, 6);
    assert.equal(failedRender.metrics.playableMs, null);
    assert.deepEqual((await request(episodePath)).playbackMilestones, { firstTrial: null, firstFull: null });

    const renderId = failedRender.repair.renderId;
    const renderTask = root + "/tasks/" + renderId;
    await request(renderTask + "/retry", { mode: "render" }, 409);
    await request(main + "/resume", based({ stepId: failedRender.repair.steps[0].taskId, mode: "render" }), 409, "wrong-render-id");
    await request(main + "/resume", { baseEpisodeRevisionId: "old", stepId: renderId, mode: "render" }, 409, "stale-render-retry");
    const retryRender = () => request(main + "/resume", based({ stepId: renderId, mode: "render" }), 202, "resume-render");
    const [renderRetry, renderDuplicate] = await Promise.all([retryRender(), retryRender()]);
    assert.deepEqual(renderRetry, renderDuplicate);
    assert.equal(renderRetry.resumedTaskId, renderId);

    const completed = await until(async () => {
      const state = await snapshot();
      return state.state === "succeeded" && state;
    }, "render-only retry should generate a candidate film");
    assert.deepEqual(await retryRender(), renderRetry);
    assert.equal(completed.repair.renderId, renderId);
    assert.equal(completed.metrics.providerSubmissions, 6);
    assert.ok(completed.metrics.playableMs > 0);
    assert.equal(renderAttempts.length, 2);
    assert.deepEqual(renderAttempts[0], renderAttempts[1]);
    assert.equal(entries.length, 6);
    assert.equal(completed.metrics.providerSubmissions, 6);
    assert.equal(completed.metrics.complete, true);
    assert.equal(completed.metrics.elapsedMs, completed.metrics.playableMs);
    assert.deepEqual(entries.slice(0, 2).map(entry => entry.downloads), [2, 2]);
    assert.equal(completed.repair.steps[2].resultVersionId, originalB);
    const frameByAction = Object.fromEntries(["A", "B", "C"].map((action, index) =>
      [action, completed.repair.steps[index * 2].resultVersionId]));
    for (const { job } of entries.filter(entry => entry.job.kind === "video")) {
      assert.equal(job.input.frameVersionId, frameByAction[job.input.motion]);
    }
    assert.deepEqual(renderAttempts[1].shots.map(shot => shot.frameVersionId), Object.values(frameByAction));
    const staged = await request(episodePath);
    assert.equal(staged.playbackMilestones.firstFull.renderId, renderId);
    assert.ok(staged.playbackMilestones.firstFull.elapsedMs >= completed.metrics.playableMs);
    assert.deepEqual(staged.order.map(id => staged.shots[id].selected), [{}, {}, {}]);
    const adopted = await request(main + "/adopt-repair", based({}));
    assert.deepEqual(adopted.order.map(id => adopted.shots[id].selected.frame), Object.values(frameByAction));
    const timelineResponse = await fetch(origin + root + "/exports/" + renderId + "/timeline");
    assert.equal(timelineResponse.status, 200);
    const timeline = await timelineResponse.json();
    assert.equal(timeline.candidate, false);
    assert.deepEqual(timeline.shots.map(shot => shot.shotId), adopted.order);
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
