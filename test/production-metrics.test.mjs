import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { playbackMilestonesMarkup } from "../public/creator.mjs";
import { reviewDraftMarkup } from "../public/review.mjs";
import { makeProvider } from "../src/production/media.mjs";
import { createRenderer } from "../src/production/render.mjs";
import { createApp } from "../src/server.mjs";

const renderer = createRenderer();
const run = promisify(execFile);
const generationDelayMs = 160;
const downloadDelayMs = 70;

test("production metrics measure first playable and a reviewed one-shot repair through HTTP and FFmpeg",
  { skip: !renderer.ready && "requires FFmpeg and FFprobe", timeout: 30_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "storypilot-metrics-"));
    const image = await readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url));
    const clip = await readFile(new URL("../scripts/demo-media/placeholder.mp4", import.meta.url));
    const submissions = [];
    const remote = new Map();
    const gateway = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/jobs") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { kind } = JSON.parse(Buffer.concat(chunks));
        const id = "fixture-" + (submissions.length + 1);
        submissions.push(kind);
        remote.set(id, { kind, readyAt: Date.now() + generationDelayMs });
        return res.end(JSON.stringify({ jobId: id }));
      }
      const [, , id, action] = req.url.split("/");
      const job = remote.get(id);
      if (!job) return res.writeHead(404).end();
      if (action !== "result") return res.end(JSON.stringify({
        status: Date.now() >= job.readyAt ? "succeeded" : "running"
      }));
      await wait(downloadDelayMs);
      res.end(job.kind === "frame" ? image : clip);
    });
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    const provider = makeProvider({ STORYPILOT_MEDIA_URL: "http://127.0.0.1:" + gateway.address().port });
    provider.pollIntervalMs = 30;

    const lines = ["小陈走向窗边。", "门口的灯忽然亮起。"];
    let characterId;
    const visualCalls = [], directorCalls = [];
    const model = { info: { ready: true, vision: true }, fingerprint: "local-model-fixture",
      async generate(_system, input, _maxTokens, images) {
      if (input.type === "storyboard") return { operations: lines.map((quote, index) => ({
        op: "insert", fields: { title: quote, action: quote, quote, durationMs: 5000,
          ...(index === 0 && { assetIds: [characterId], useCharacterAngles: true }) }
      })) };
      if (input.type === "visual_review") {
        visualCalls.push({ evidence: input.evidence, images });
        const evidenceIndex = input.evidence.findIndex(source => source.view === "side");
        return { findings: [
          { evidenceIndex: 0, certainty: "uncertain", observation: "抽帧中的人物轮廓需要核对" },
          { evidenceIndex, certainty: "uncertain", observation: "侧面参考图展示了人物轮廓" }
        ] };
      }
      assert.equal(input.type, "revision_agent");
      directorCalls.push(input);
      const target = input.reviewContext;
      assert.equal(target.shotNumber, 1);
      if (!input.observations.length) return { tool: "inspect_shots", args: { shotNumbers: [1] } };
      if (input.observations.length === 1) return { tool: "check_patch", args: {
        operations: [{ op: "update", shotId: target.shotId, fields: { videoPrompt: "走到窗边后停顿" } }]
      } };
      assert.deepEqual(input.observations[1].result.steps.map(step => step.kind), ["video"]);
      return { tool: "finish", args: { decision: "propose", message: "只调整第一个镜头的动作节奏。" } };
    } };
    let app, origin;
    t.after(async () => {
      try { await app?.close(); }
      finally {
        await new Promise(resolve => gateway.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    });
    async function launch() {
      app = createApp({ dbPath: join(directory, "test.sqlite"), accessConfig: {}, workerInterval: 15, model, provider, renderer });
      app.server.listen(0, "127.0.0.1");
      await once(app.server, "listening");
      origin = "http://127.0.0.1:" + app.server.address().port;
    }
    await launch();
    async function request(path, body, expected = 200, key) {
      const response = await fetch(origin + path, body ? {
        method: "POST", body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }) }
      } : {});
      const value = await response.json();
      assert.equal(response.status, expected, JSON.stringify(value));
      return value;
    }
    async function until(path, state) {
      for (let attempt = 0; attempt < 250; attempt++) {
        const snapshot = await request(path);
        if (snapshot.state === state) return snapshot;
        assert.notEqual(snapshot.state, "failed", JSON.stringify(snapshot));
        await wait(40);
      }
      assert.fail("Timed out waiting for " + state + " at " + path);
    }
    const project = await request("/api/projects", { title: "首片与局部返工验收", format: "comic" }, 201);
    const root = "/api/projects/" + project.id + "/production";
    let episode = await request(root + "/episodes", { title: "窗边", scriptText: lines.join("\n") }, 201);
    const episodePath = root + "/episodes/" + episode.id;
    const based = fields => ({ ...fields, baseEpisodeRevisionId: episode.episodeRevisionId });
    const taskPath = id => root + "/tasks/" + id;
    async function submit(plan, key) {
      assert.deepEqual(plan.blockers, []);
      return request(root + "/generation-plans/" + plan.planId + "/submit", {
        [plan.estimatedCost.status === "estimated" ? "acknowledgeEstimate" : "acknowledgeUnknownCost"]: true
      }, 202, key);
    }
    async function verifyPlayback(id) {
      const response = await fetch(origin + root + "/exports/" + id + "/play");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "video/mp4");
      const output = join(directory, id + ".mp4");
      await writeFile(output, Buffer.from(await response.arrayBuffer()));
      const { stdout } = await run(process.env.STORYPILOT_FFPROBE || "ffprobe", ["-v", "error", "-show_entries", "stream=codec_name",
        "-of", "csv=p=0", output]);
      assert.deepEqual(stdout.trim().split(/\s+/), ["h264", "aac"]);
    }
    const created = await request(episodePath + "/assets", based({ category: "character", name: "小陈" }), 201);
    characterId = created.asset.id;
    episode = await request(episodePath);
    async function uploadReference(bytes) {
      const form = new FormData();
      for (const [key, value] of Object.entries(based({ slot: "referenceImage", targetId: characterId }))) form.set(key, value);
      form.set("file", new Blob([bytes], { type: "image/png" }), "reference.png");
      const response = await fetch(origin + episodePath + "/uploads", { method: "POST", body: form });
      const value = await response.json();
      assert.equal(response.status, 201, JSON.stringify(value));
      return value.id;
    }
    const primary = await uploadReference(image);
    const side = await uploadReference(await readFile(new URL("../scripts/demo-media/photo-studio/storyboard.png", import.meta.url)));
    episode = await request(root + "/assets/" + characterId + "/selection", based({ assetVersionId: primary }));
    episode = await request(root + "/assets/" + characterId + "/look", based({ episodeId: episode.id, views: { side } }));
    const board = await request(episodePath + "/drafts", based({ type: "storyboard" }), 202);
    const boardPath = root + "/drafts/" + board.draftId;
    const boardDraft = await until(boardPath, "open");
    episode = await request(boardPath + "/apply", based({ draftRevisionId: boardDraft.draftRevisionId }));
    assert.deepEqual(episode.playbackMilestones, { firstTrial: null, firstFull: null });
    assert.equal(playbackMilestonesMarkup(episode.playbackMilestones), "");
    const initialPlan = await request(episodePath + "/episode-production", based({}));
    const initial = (await submit(initialPlan, "metrics-first-submit")).tasks[0];
    const first = await until(taskPath(initial.id), "succeeded");
    await verifyPlayback(first.repair.renderId);
    assert.deepEqual(submissions.toSorted(), ["frame", "frame", "video", "video"]);
    episode = await request(taskPath(first.id) + "/adopt-repair", based({}));
    const playbackMilestones = episode.playbackMilestones;
    assert.equal(playbackMilestones.firstFull.renderId, first.repair.renderId);
    assert.match(playbackMilestonesMarkup(playbackMilestones), /从创建剧集到可播放 · 首个整集样片 [0-9.]+ 秒/);
    const initialShot = episode.order[0];
    const untouchedShot = episode.order[1];
    const untouched = episode.shots[untouchedShot].selected;
    const manifest = await request(root + "/exports/" + first.repair.renderId + "/manifest");
    assert.deepEqual(manifest.shots[0].referenceVersions.map(ref => ref.versionId), [primary, side]);

    const review = await request(root + "/exports/" + first.repair.renderId + "/review", based({
      shotId: initialShot, timeMs: 500, request: "走到窗边后停顿一下", inspectImages: true, includeAdjacent: true
    }), 202);
    const reviewPath = root + "/drafts/" + review.draftId;
    const reviewDraft = await until(reviewPath, "open");
    const [visual] = visualCalls;
    const sentReferences = visual.evidence.filter(source => source.timeMs === undefined);
    t.diagnostic(JSON.stringify({ visualCalls: visualCalls.length, directorCalls: directorCalls.length,
      videoFrames: visual.evidence.length - sentReferences.length, referenceLabels: sentReferences.map(source => source.label),
      repairPlanChanges: reviewDraft.operations.length }));
    const repairPlan = await request(reviewPath + "/repair-plan", based({ draftRevisionId: reviewDraft.draftRevisionId }));
    assert.deepEqual(repairPlan.steps.map(step => [step.targetId, step.kind]), [[initialShot, "video"]]);
    const repair = (await submit(repairPlan, "metrics-local-repair")).tasks[0];
    const repaired = await until(taskPath(repair.id), "succeeded");
    const activeBaseline = episode;
    episode = await request(episodePath);
    assert.equal(episode.episodeRevisionId, activeBaseline.episodeRevisionId);
    assert.deepEqual(episode.shots, activeBaseline.shots);
    episode = await request(taskPath(repair.id) + "/adopt-repair", based({}));
    assert.deepEqual(episode.shots[untouchedShot].selected, untouched);
    const exportPlan = await request(episodePath + "/export-plans", based({ format: "mp4" }));
    assert.deepEqual(exportPlan.blockers, []);
    const output = await request(root + "/export-plans/" + exportPlan.planId + "/submit", {
      acknowledgedIssueIds: exportPlan.review.map(issue => issue.id)
    }, 202, "metrics-repair-render");
    const render = await until(root + "/exports/" + output.exportId, "succeeded");
    await verifyPlayback(output.exportId);
    const final = await request(taskPath(repair.id));
    assert.equal(submissions.length, 5);
    t.diagnostic(JSON.stringify({ initial: first.metrics ?? null, repair: final.metrics ?? null,
      actualSubmissions: { initial: 4, repair: submissions.length - 4 }, reusedVideos: 1 }));
    assert.equal(first.metrics.complete, true);
    assert.equal(first.metrics.providerSubmissions, 4);
    assert.equal(first.metrics.elapsedMs, first.metrics.playableMs);
    assert.equal(repaired.metrics.playableMs, null);
    assert.equal(repaired.metrics.renderMs, 0);
    assert.equal(final.metrics.elapsedMs, repaired.metrics.elapsedMs);
    assert.ok(final.metrics.playableMs > final.metrics.elapsedMs);
    assert.equal(final.metrics.providerSubmissions, 1);
    assert.equal(final.metrics.renderMs, render.metrics.renderMs);
    assert.equal(visualCalls.length, 1);
    assert.equal(directorCalls.length, 3);
    assert.deepEqual(visual.evidence.filter(source => source.timeMs !== undefined).map(source => source.shotNumber), [1, 1, 2]);
    assert.equal(visual.images.length, visual.evidence.length);
    assert.ok(visual.images.every(image => image.startsWith("data:image/jpeg;base64,")));
    assert.notEqual(visual.images.at(-1), visual.images.at(-2));
    assert.deepEqual(sentReferences.map(source => source.versionId), [primary, side]);
    assert.deepEqual(sentReferences.map(source => source.label), ["小陈参考图", "小陈（侧面）参考图"]);
    assert.deepEqual(reviewDraft.visualReview.references, { total: 2, samples: sentReferences });
    assert.deepEqual(reviewDraft.visualReview.findings.map(finding => finding.source), [visual.evidence[0], sentReferences[1]]);
    assert.ok(directorCalls.every(call => call.visualReview?.findings[1]?.source.versionId === side));
    const reviewMarkup = reviewDraftMarkup(reviewDraft, () => "S01");
    assert.match(reviewMarkup, /本次用于对照的角色参考图 2\/2 · 小陈参考图、小陈（侧面）参考图/);
    assert.match(reviewMarkup, /data-do="review-seek"\s+data-start="500"/);
    for (const [metrics, count] of [[first.metrics, 4], [final.metrics, 1]]) {
      assert.ok(metrics.queueMs > 0 && metrics.renderMs > 0);
      assert.ok(metrics.generationMs >= generationDelayMs * count);
      assert.ok(metrics.downloadMs >= downloadDelayMs * count);
    }
    await app.close();
    app = null;
    await launch();
    assert.deepEqual((await request(reviewPath)).visualReview, reviewDraft.visualReview);
    assert.deepEqual((await request(taskPath(first.id))).metrics, first.metrics);
    assert.deepEqual((await request(taskPath(repair.id))).metrics, final.metrics);
    assert.deepEqual((await request(episodePath)).playbackMilestones, playbackMilestones);
    const undo = await request(taskPath(repair.id) + "/undo-repair", based({}));
    assert.equal(undo.renderId, first.repair.renderId);
    const restored = await request(episodePath);
    assert.deepEqual(restored.shots, activeBaseline.shots);
    assert.deepEqual(restored.restoredFilm, { id: first.repair.renderId, revisionId: restored.episodeRevisionId });
    await verifyPlayback(undo.renderId);
    assert.deepEqual(await request(taskPath(repair.id) + "/undo-repair", based({})), undo);
    const discardedReview = await request(root + "/exports/" + undo.renderId + "/review", {
      baseEpisodeRevisionId: restored.episodeRevisionId, shotId: initialShot, timeMs: 500, request: "再试一个版本"
    }, 202);
    const discardedPath = root + "/drafts/" + discardedReview.draftId;
    const discardedDraft = await until(discardedPath, "open");
    const discardedPlan = await request(discardedPath + "/repair-plan", {
      baseEpisodeRevisionId: restored.episodeRevisionId, draftRevisionId: discardedDraft.draftRevisionId
    });
    const discard = (await submit(discardedPlan, "metrics-discard-repair")).tasks[0];
    await until(taskPath(discard.id), "succeeded");
    await request(taskPath(discard.id) + "/discard-repair", {});
    assert.equal((await request(taskPath(discard.id))).state, "discarded");
    const finalEpisode = await request(episodePath);
    assert.deepEqual(finalEpisode.shots, restored.shots);
    assert.deepEqual(finalEpisode.playbackMilestones, playbackMilestones);
    assert.equal(submissions.length, 6);
  });
