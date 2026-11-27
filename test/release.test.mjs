import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openDatabase, transaction } from "../src/db.mjs";
import { createAccess } from "../src/access.mjs";
import { createQuotas } from "../src/quota.mjs";
import { reviewEpisode } from "../src/production/store.mjs";
import { makeProvider } from "../src/production/media.mjs";
import { createRenderer } from "../src/production/render.mjs";
import { createApp } from "../src/server.mjs";
import { smoke } from "../scripts/deploy-smoke.mjs";
import { trialFeedbackMarkup } from "../public/creator.mjs";

const inviteCode = "test-only-2026-release-invites";
const limits = { text: 2, image: 1, video: 1 };
const userId = "creator";

test("quota reservations are atomic, persistent and reset at UTC midnight", async () => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-quota-"));
  const path = join(folder, "state.sqlite");
  let db = openDatabase(path);
  try {
    createAccess(db, { inviteCode });
    db.prepare("INSERT INTO storypilot_users VALUES (?, ?, ?, ?)").run(userId, "creator", "", "");
    let now = new Date("2026-11-23T23:59:58Z");
    const clock = () => now;
    let quotas = createQuotas(db, limits, clock);
    transaction(db, () => quotas.reserve(userId, "image", 1));
    assert.throws(() => transaction(db, () => quotas.reserve(userId, "image", 1)), { status: 429 });
    assert.throws(() => transaction(db, () => { quotas.reserve(userId, "video", 1); throw Error("transaction aborted"); }), /transaction aborted/);
    assert.equal(quotas.status(userId).limits.video.used, 0);
    db.close();
    db = openDatabase(path);
    quotas = createQuotas(db, limits, clock);
    assert.equal(quotas.status(userId).limits.image.used, 1);
    assert.equal(quotas.status(userId).resetAt, "2026-11-24T00:00:00.000Z");
    now = new Date("2026-11-24T00:00:00Z");
    assert.equal(quotas.status(userId).limits.image.remaining, 1);
  } finally {
    db.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("readiness identifies individual missing workflow capabilities", async () => {
  const provider = { ready: true, supports: kind => kind !== "video" };
  const app = createApp({ dbPath: ":memory:", workerInterval: 0, model: { info: { ready: true } }, provider });
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const root = "http://127.0.0.1:" + app.server.address().port;
    assert.equal((await fetch(root + "/api/health")).status, 200);
    const response = await fetch(root + "/api/readiness");
    assert.equal(response.status, 503);
    const status = await response.json();
    const { render, ...dependencies } = status.dependencies;
    assert.equal(typeof render, "boolean");
    assert.equal(status.workersEnabled, false);
    assert.deepEqual(dependencies, { text: true, storyboardImage: true, referenceImage: true, video: false, speech: false });
  } finally { await app.close(); }
});

test("placeholder demo is identifiable and rejected by production smoke", async () => {
  const app = createApp({ dbPath: ":memory:", quickDemo: true, accessConfig: {},
    model: { info: { ready: true } }, releaseProfile: "script" });
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const status = await (await fetch(origin + "/api/readiness")).json();
    assert.equal(status.profile, "demo");
    await assert.rejects(smoke({ origin, allowLoopback: true, fullProduction: true, budgetMinor: 100,
      username: "unused", password: "unused" }), /production/);
  } finally { await app.close(); }
});

const smokeModel = { info: { ready: true }, fingerprint: "release-smoke-fixture", async generate(_system, input) {
  if (input.type === "development_concepts") return { directions: ["合照", "底片", "倒影"].map(title => ({
    title, premise: "馆主收到一张包含" + title + "的照片。", protagonist: "馆主",
    conflict: "必须决定是否关店", twist: "照片来自明天", hook: "暗房里多了一张照片", tradeoff: "一处内景"
  })) };
  if (input.type === "development_compare") return { recommended: 0, reason: "容易拍摄", notes: ["内景", "需要道具", "需要反射"] };
  if (input.type === "development_script") return { title: "明日照相馆", characters: [{ name: "馆主", role: "经营者" }],
    beats: ["看见照片", "发现日期"], locations: ["暗房"], script: "馆主拿起照片。底片显现明天的日期。", hook: "日期变了" };
  if (input.type === "development_audit") return { issues: [] };
  assert.equal(input.type, "storyboard");
  if (input.script.startsWith("阿禾推开暗房门。")) {
    const assets = Object.fromEntries(input.assets.map(asset => [asset.name, asset.id]));
    return { operations: input.script.split("\n").map((action, index) => {
      const speakerAssetId = assets[index % 2 ? "老周" : "阿禾"];
      return { op: "insert", fields: { title: action, action, quote: action, durationMs: 5000,
        assetIds: [speakerAssetId, assets["旧照相馆"]], useCharacterAngles: true,
        ...(index < 2 ? { lines: [{ speakerAssetId, text: index ? "先把门关上。" : "照片已经洗出来了。" }] } : {}) } };
    }) };
  }
  return { operations: [{ op: "insert", fields: { title: "暗房", action: "馆主拿起照片。", quote: "馆主拿起照片。" } }] };
} };

test("script release preflight exercises a signed-in theme to storyboard without media services", async () => {
  const app = createApp({ dbPath: ":memory:", workerInterval: 10, model: smokeModel, provider: { ready: false },
    accessConfig: { inviteCode }, releaseProfile: "script" });
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const username = "release-check", password = "release-check-test-only";
    const register = await fetch(origin + "/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, inviteCode }) });
    assert.equal(register.status, 200);
    const result = await smoke({ origin, username, password, allowLoopback: true, timeoutMs: 8_000 });
    assert.equal(result.profile, "script");
    assert.equal(result.shots, 1);
    assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM production_episodes").get().count, 1);
  } finally { await app.close(); }
});

const renderer = createRenderer();
test("production smoke reconciles two playable films against frozen versions and gateway submissions",
  { skip: !renderer.ready && "requires FFmpeg and FFprobe", timeout: 120_000 }, async t => {
    const folder = await mkdtemp(join(tmpdir(), "storypilot-production-smoke-"));
    const overrides = {
      STORYPILOT_PRICE_CURRENCY: "CNY", STORYPILOT_IMAGE_PRICE: "0.01", STORYPILOT_VIDEO_SECOND_PRICE: "0.01",
      STORYPILOT_TTS_API_KEY:"",STORYPILOT_TTS_BASE_URL:"", STORYPILOT_SPEECH_URL: "", STORYPILOT_SPEECH_LINE_PRICE: "0.01", STORYPILOT_VOICE_PRESETS: JSON.stringify([
        { id: "first", label: "音色一" }, { id: "second", label: "音色二" }
      ])
    };
    const original = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    let app, gateway;
    t.after(async () => {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await app?.close();
      if (gateway?.listening) await new Promise(resolve => gateway.close(resolve));
      await rm(folder, { recursive: true, force: true });
    });
    const [image, video, speech] = await Promise.all(["png", "mp4", "wav"].map(ext =>
      readFile(new URL("../scripts/demo-media/placeholder." + ext, import.meta.url))));
    const shortSource = join(folder, "short-picture.mp4");
    execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-loglevel", "error", "-f", "lavfi",
      "-i", "color=c=blue:s=180x320:r=30:d=1", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
      "-t", "5", "-map", "0:v:0", "-map", "1:a:0", "-threads", "2", "-c:v", "libx264", "-c:a", "aac", shortSource]);
    const shortVideo = await readFile(shortSource);
    const testDirect=process.env.STORYPILOT_QA_DIRECT_SPEECH==="1";
    const mp3=testDirect ? execFileSync("ffmpeg",["-loglevel","error","-i","pipe:0","-f","mp3","pipe:1"],{input:speech}):null;
    const submitted = new Map();
    gateway = createServer(async (req, res) => {
      if(testDirect && req.method==="POST" && req.url==="/v1/audio/speech"){
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        const input=JSON.parse(Buffer.concat(chunks));assert.equal(input.response_format,"mp3");
        const jobId="smoke-voice-"+(submitted.size+1);
        submitted.set(jobId,{kind:"speech",input:{text:input.input,voiceBinding:{presetId:input.voice}},attachments:[]});
        res.writeHead(200,{"x-request-id":jobId,"Content-Type":"audio/mpeg"});res.end(mp3);return;
      }
      if (req.method === "POST" && req.url === "/jobs") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { kind, input, attachments } = JSON.parse(Buffer.concat(chunks));
        const jobId = "smoke-fixture-" + (submitted.size + 1);
        submitted.set(jobId, { kind, input, attachments: attachments.map(item => item.versionId) });
        return res.end(JSON.stringify({ jobId }));
      }
      const [, , jobId, action] = req.url.split("/");
      const job = submitted.get(jobId);
      if (!job) return res.writeHead(404).end();
      if (action !== "result") return res.end(JSON.stringify({ status: "succeeded" }));
      const footage = job.input.motion?.includes("贴近雨窗") ? shortVideo : video;
      res.end(job.kind === "video" ? footage : job.kind === "speech" ? speech : image);
    });
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    if(testDirect){process.env.STORYPILOT_TTS_BASE_URL="http://127.0.0.1:"+gateway.address().port+"/v1";process.env.STORYPILOT_TTS_API_KEY="fixture";}
    const provider = makeProvider({ STORYPILOT_MEDIA_URL: "http://127.0.0.1:" + gateway.address().port });
    app = createApp({ dbPath: join(folder, "storypilot.sqlite"), workerInterval: 15, model: smokeModel, provider,
      renderer, accessConfig: { inviteCode }, releaseProfile: "production", quotaLimits: { text: 30, image: 30, video: 30 } });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const username = "release-production", password = "release-production-test-only";
    const post = (path, body) => fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    const register = await post("/api/auth/register", { username, password, inviteCode });
    assert.equal(register.status, 200);
    const result = await smoke({ origin, username, password, allowLoopback: true, fullProduction: true,
      timeoutMs: 20_000, budgetMinor: 1000, currency: "CNY" });
    const counts = Object.groupBy(submitted.values(), item => item.kind);
    assert.deepEqual(Object.fromEntries(Object.entries(counts).map(([kind, items]) => [kind, items.length])),
      { referenceImage: 3, frame: 6, video: 6, speech: 3 });
    t.diagnostic(JSON.stringify({ gatewaySubmissions: submitted.size, reportHasEvidence: Boolean(result.evidence) }));
    assert.ok(result.evidence, "production smoke must return both films' reproducible evidence");
    const { references, initial, revised, reusedVideos } = result.evidence;
    assert.equal(reusedVideos, 6);
    assert.deepEqual([references.length, initial.metrics.providerSubmissions, revised.metrics.providerSubmissions], [3, 14, 1]);
    assert.ok(initial.metrics.playableMs > 0 && revised.metrics.playableMs > 0);
    const trace = [...references, ...initial.generations, ...revised.generations];
    assert.deepEqual(trace.map(item => item.providerJobId).sort(), [...submitted.keys()].sort());
    for (const item of trace) assert.equal(submitted.get(item.providerJobId).kind, item.kind);
    for (const shot of initial.manifest.shots) {
      const refs = shot.referenceVersions.map(item => item.versionId);
      const frame = initial.generations.find(item => item.resultVersionId === shot.frameVersionId);
      const clip = initial.generations.find(item => item.resultVersionId === shot.videoVersionId);
      assert.deepEqual(submitted.get(frame.providerJobId).attachments, refs);
      assert.deepEqual(submitted.get(clip.providerJobId).attachments, [...refs, shot.frameVersionId]);
    }
    const login = await post("/api/auth/login", { username, password });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie()[0].split(";", 1)[0];
    for (const film of [initial, revised]) {
      const url = origin + "/api/projects/" + result.projectId + "/production/exports/" + film.renderId;
      assert.equal((await fetch(url + "/manifest")).status, 401);
      const snapshot = await fetch(url + "/manifest", { headers: { Cookie: cookie } });
      assert.equal(snapshot.status, 200);
      assert.deepEqual(await snapshot.json(), film.manifest);
      const media = await fetch(url + "/play", { headers: { Cookie: cookie } });
      assert.equal(media.status, 200);
      const path = join(folder, film.renderId + ".mp4");
      await writeFile(path, Buffer.from(await media.arrayBuffer()));
      const codecs = execFileSync(process.env.STORYPILOT_FFPROBE || "ffprobe",
        ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", path], { encoding: "utf8" });
      assert.deepEqual(codecs.trim().split(/\s+/), ["h264", "aac", "mov_text"]);
      assert.equal(film.durationMs, 30_000);
    }
    const beforeTrial = new Set(submitted.keys());
    const pilot = await smoke({ origin, username, password, allowLoopback: true, fullProduction: true, trialOnly: true,
      timeoutMs: 20_000, budgetMinor: 1000, currency: "CNY" });
    assert.equal(pilot.status, "awaiting_creator_review");
    assert.equal(pilot.evidence.trial.manifest.shots.length, 2);
    const pilotPrevisual = pilot.evidence.previsualization;
    t.diagnostic(JSON.stringify({ persistedTrialPrevisualization: Boolean(pilot.evidence.trial.manifest.trialPrevisualization),
      previewedShots: pilotPrevisual.shots.length }));
    assert.deepEqual(pilot.evidence.trial.manifest.trialPrevisualization, pilotPrevisual);
    assert.equal(pilotPrevisual.durationMs, 30000);
    assert.equal(pilotPrevisual.episodeRevisionId, pilot.evidence.trial.manifest.episodeRevisionId);
    assert.deepEqual(pilotPrevisual.shots.map(item => item.id), pilot.evidence.trial.manifest.shots.map(item => item.shotId));
    assert.ok(pilotPrevisual.shots.every(item => item.image.kind === "reference" && item.captions.kind === "estimated"));
    const trialJobs = [...pilot.evidence.references, ...pilot.evidence.trial.generations];
    assert.deepEqual(trialJobs.map(job => job.providerJobId).sort(), [...submitted.keys()].filter(key => !beforeTrial.has(key)).sort());
    assert.equal(trialJobs.filter(job => job.kind === "video").length, 2);
    const trialProject = "/api/projects/" + pilot.projectId + "/production";
    const trialEp = trialProject + "/episodes/" + pilot.episodeId;
    async function read(path) {
      const response = await fetch(origin + path, { headers: { Cookie: cookie } });
      assert.equal(response.status, 200);
      return response.json();
    }
    const pilotRender = trialProject + "/exports/" + pilot.trialRenderId;
    const pilotCoverage = pilot.evidence.trial.manifest.trialVideoEvidence;
    t.diagnostic(JSON.stringify({ trialContainerMs: pilot.evidence.trial.manifest.shots.map(shot => shot.durationMs),
      coverage: pilotCoverage ?? null, gatewayVideoSubmissions: trialJobs.filter(job => job.kind === "video").length }));
    assert.deepEqual(pilot.evidence.trial.manifest.shots.map(shot => shot.durationMs), [5000, 5000]);
    assert.deepEqual(pilotCoverage, pilot.evidence.trial.manifest.shots.map(({ shotId, videoVersionId }, index) =>
      ({ shotId, videoVersionId, requiredFrames: 150, decodedFrames: index ? 150 : 30, status: index ? "covered" : "short" })));
    assert.deepEqual((await read(pilotRender + "/manifest")).trialVideoEvidence, pilotCoverage);
    const pilotTimeline = await read(pilotRender + "/timeline");
    assert.deepEqual(pilotTimeline.trialVideoEvidence, pilotCoverage);
    const { trialVideoEvidenceMarkup } = await import("../public/previsualization.mjs");
    assert.match(trialVideoEvidenceMarkup(pilotTimeline.trialVideoEvidence, pilotTimeline.shots),
      /class="danger">S01 · .*可用 30 帧，源出点需要 150 帧/);
    const state = await read(trialEp);
    assert(state.order.every(key => !state.shots[key].selected.video));
    const pilotTask = trialProject + "/tasks/" + pilot.productionTaskId;
    assert.deepEqual((await read(pilotTask)).repair.trialPrevisualization, pilotPrevisual);
    const signedPost = async (path, data, expected = 200) => {
      const response = await fetch(origin + path, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify(data) });
      const body = await response.text();
      assert.equal(response.status, expected, body);
      return JSON.parse(body);
    };
    const feedbackPath = pilotTask + "/trial-feedback";
    const legacyFeedback = { usableShotIds: [state.order[0]], note: "第二镜需要调整" };
    const beforeFeedback = submitted.size;
    await signedPost(feedbackPath, legacyFeedback);
    const continuity = { characterAppearance: "pass", actionContinuity: "issue" };
    const feedback = await signedPost(feedbackPath, { ...legacyFeedback, continuity, costMinor: 120, currency: "CNY" });
    const trialTask = await read(pilotTask);
    const persisted = trialTask.repair.trialFeedback;
    t.diagnostic(JSON.stringify({ trialReview: persisted, additionalMediaSubmissions: submitted.size - beforeFeedback }));
    assert.deepEqual(feedback, { ...legacyFeedback, continuity, costMinor: 120, currency: "CNY",
      usableShotCount: 1, trialShotCount: 2 });
    assert.deepEqual(persisted, feedback);
    const trialTimeline = await read(trialProject + "/exports/" + pilot.trialRenderId + "/timeline");
    const markup = trialFeedbackMarkup(trialTask, trialTimeline.shots);
    assert.match(markup, /data-do="review-boundary" data-start="4000"\s+data-end="6000"/);
    assert.match(markup, /已记录 1\/2 个可用镜头/);
    const verdictOptions = name => markup.split(`<select name="${name}">`)[1].split("</select>")[0];
    assert.match(verdictOptions("characterAppearance"), /<option value="pass" selected>/);
    assert.match(verdictOptions("actionContinuity"), /<option value="issue" selected>/);
    for (const invalid of [{ actionContinuity: "maybe" }, { typo: "pass" }, [], null]) {
      await signedPost(feedbackPath, { ...legacyFeedback, continuity: invalid }, 400);
    }
    const noteEdit = { ...legacyFeedback, note: "第二镜照片交接需要调整", costMinor: 120, currency: "CNY" };
    assert.deepEqual(await signedPost(feedbackPath, noteEdit), { ...feedback, note: noteEdit.note });
    const cleared = await signedPost(feedbackPath, { ...noteEdit, continuity: {} });
    assert.deepEqual(cleared.continuity, {});
    await signedPost(feedbackPath, { ...noteEdit, continuity });
    assert.equal(submitted.size - beforeFeedback, 0);
    const adoptedTrial = await signedPost(pilotTask + "/adopt-repair", { baseEpisodeRevisionId: state.episodeRevisionId });
    assert.deepEqual(adoptedTrial.order.filter(key => adoptedTrial.shots[key].selected.video), [state.order[0]]);
    assert.deepEqual(adoptedTrial.tasks.find(job => job.id === pilot.productionTaskId).repair.trialFeedback.continuity, continuity);
    const afterTrial = await signedPost(trialEp + "/episode-production", { baseEpisodeRevisionId: adoptedTrial.episodeRevisionId });
    assert.deepEqual(afterTrial.videoImpact, { total: 6, regenerate: 5, reused: 1 });
    const beforeFull = submitted.size;
    const fullSubmit = await fetch(origin + trialProject + "/generation-plans/" + afterTrial.planId + "/submit", {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", "Idempotency-Key": "trial-to-full" },
      body: JSON.stringify({ acknowledgeEstimate: true, acknowledgedIssueIds: afterTrial.review.map(issue => issue.id) })
    });
    assert.equal(fullSubmit.status, 202);
    const fullTaskPath = trialProject + "/tasks/" + (await fullSubmit.json()).tasks[0].id;
    let full;
    for (let i = 0; i < 200; i++) {
      full = await read(fullTaskPath);
      if (["succeeded", "failed"].includes(full.state)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(full.state, "succeeded");
    const fullRenderPath = trialProject + "/exports/" + full.repair.renderId;
    const fullManifest = await read(fullRenderPath + "/manifest");
    assert.equal(fullManifest.shots.length, 6);
    assert.equal(fullManifest.shots[0].videoVersionId, adoptedTrial.shots[state.order[0]].selected.video);
    const fullMedia = await fetch(origin + fullRenderPath + "/play", { headers: { Cookie: cookie, Range: "bytes=0-31" } });
    assert.equal(fullMedia.status, 206);
    assert.equal(Buffer.from(await fullMedia.arrayBuffer()).toString("ascii", 4, 8), "ftyp");
    const fullCandidate = await read(trialEp);
    assert.equal(fullCandidate.tasks.find(job => job.id === full.repair.renderId).candidate, true);
    assert.equal(full.metrics.providerSubmissions, submitted.size - beforeFull);
    assert.equal(submitted.size - beforeFull, 11);
    const direct = await read("/api/projects/" + result.projectId + "/production/episodes/" + result.episodeId);
    t.diagnostic(JSON.stringify({ fromCreation: fullCandidate.playbackMilestones ?? null, direct: direct.playbackMilestones ?? null,
      trialProductionMs: pilot.evidence.trial.metrics.playableMs, fullProductionMs: full.metrics.playableMs,
      fullMediaSubmissions: submitted.size - beforeFull, reusedTrialVideos: 1 }));
    const expectMilestone = (episode, entry, renderId) => {
      assert.equal(entry?.renderId, renderId);
      assert.equal(entry.elapsedMs, Date.parse(entry.readyAt) - Date.parse(episode.createdAt));
      assert.ok(entry.elapsedMs > 0);
    };
    const { firstTrial, firstFull } = fullCandidate.playbackMilestones ?? {};
    expectMilestone(state, firstTrial, pilot.trialRenderId);
    expectMilestone(state, firstFull, full.repair.renderId);
    assert.ok(firstTrial.elapsedMs < firstFull.elapsedMs);
    assert.ok(firstFull.elapsedMs > full.metrics.playableMs);
    assert.deepEqual(state.playbackMilestones, { firstTrial, firstFull: null });
    assert.deepEqual(adoptedTrial.playbackMilestones, state.playbackMilestones);
    const fullAdopted = await signedPost(fullTaskPath + "/adopt-repair", { baseEpisodeRevisionId: fullCandidate.episodeRevisionId });
    assert.deepEqual(fullAdopted.playbackMilestones, fullCandidate.playbackMilestones);
    assert.equal(direct.playbackMilestones.firstTrial, null);
    expectMilestone(direct, direct.playbackMilestones.firstFull, initial.renderId);
    assert.deepEqual(result.evidence.playbackMilestones, direct.playbackMilestones);
    assert.deepEqual(pilot.evidence.playbackMilestones, state.playbackMilestones);

    const comparison = "/api/projects/" + result.projectId + "/production";
    const comparisonEp = comparison + "/episodes/" + result.episodeId;
    let baseline = direct;
    const pair = baseline.order.slice(0, 2);
    const based = body => ({ ...body, baseEpisodeRevisionId: baseline.episodeRevisionId });
    const preview = (trialReferenceMode, trialShotIds = pair) => signedPost(comparisonEp + "/episode-production",
      based({ trialShotIds, trialReferenceMode, budgetMinor: 200, currency: "CNY" }));
    const missingAngles = (await preview("multi-angle")).blockers.filter(item => item.reason.includes("角度图")).length;
    const sideVersions = [];
    for (const shotId of pair) {
      const assetId = baseline.shots[shotId].revision.assetIds.find(id => baseline.assets[id].category === "character");
      const form = new FormData();
      for (const [name, value] of Object.entries(based({ targetId: assetId, slot: "referenceImage" }))) form.set(name, value);
      form.set("file", new Blob([image], { type: "image/png" }), "fixture-side.png");
      const upload = await fetch(origin + comparisonEp + "/uploads", { method: "POST", headers: { Cookie: cookie }, body: form });
      assert.equal(upload.status, 201);
      sideVersions.push((await upload.json()).id);
      baseline = await signedPost(comparison + "/assets/" + assetId + "/look",
        based({ episodeId: baseline.id, outfit: "保持原服装", views: { side: sideVersions.at(-1) } }));
    }
    baseline = await signedPost(comparisonEp + "/shot-edits", based({ operations: [
      { op: "update", shotId: pair[1], fields: { useCharacterAngles: true } }
    ] }));
    const beforeComparison = submitted.size;
    const mainPlan = await preview("primary");
    const anglePlan = await preview("multi-angle");
    t.diagnostic(JSON.stringify({ pairPreflight: [mainPlan, anglePlan].map(plan => ({
      mode: plan.trialReferenceMode ?? null, impact: plan.videoImpact, attachmentCounts: plan.references.map(row => row.bindings.length)
    })) }));
    assert.equal(mainPlan.trialReferenceMode, "primary");
    assert.equal(anglePlan.trialReferenceMode, "multi-angle");
    assert.equal(missingAngles, 2);
    await signedPost(comparisonEp + "/episode-production", based({ trialReferenceMode: "primary" }), 400);
    for (const plan of [mainPlan, anglePlan]) {
      assert.deepEqual(plan.blockers, []);
      assert.deepEqual(plan.videoImpact, { total: 2, regenerate: 2, reused: 0 });
    }
    assert.equal(submitted.size, beforeComparison);
    const submitCompare = async (plan, expected) => {
      const response = await fetch(origin + comparison + "/generation-plans/" + plan.planId + "/submit", {
        method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", "Idempotency-Key": "compare-" + plan.planId },
        body: JSON.stringify({ acknowledgeEstimate: true, acknowledgedIssueIds: plan.review.map(issue => issue.id) })
      });
      assert.equal(response.status, expected);
      return response.json();
    };
    const waitCompare = async task => {
      const path = comparison + "/tasks/" + task.id;
      for (let i = 0; i < 200; i++) {
        const run = await read(path);
        assert.notEqual(run.state, "failed", run.error);
        if (run.state === "succeeded") {
          const render = comparison + "/exports/" + run.repair.renderId;
          const media = await fetch(origin + render + "/play", { headers: { Cookie: cookie, Range: "bytes=0-31" } });
          assert.equal(media.status, 206);
          assert.equal(Buffer.from(await media.arrayBuffer()).toString("ascii", 4, 8), "ftyp");
          return { path, run, manifest: await read(render + "/manifest") };
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail("等待对照样片超时");
    };
    const [mainTask] = (await submitCompare(mainPlan, 202)).tasks;
    await submitCompare(anglePlan, 409);
    const main = await waitCompare(mainTask);
    await submitCompare(await preview("primary"), 409);
    const angles = await waitCompare((await submitCompare(anglePlan, 202)).tasks[0]);
    const reportPath = (trial, peer) => trial.path + "/trial-comparison?peer=" + peer;
    const reportUrl = reportPath(main, angles.run.id);
    const beforeReport = await fetch(origin + reportUrl, { headers: { Cookie: cookie } });
    t.diagnostic(JSON.stringify({ comparisonReportStatus: beforeReport.status, comparisonMediaSubmissions: submitted.size - beforeComparison }));
    assert.equal(beforeReport.status, 200);
    assert.match(beforeReport.headers.get("content-disposition"), /attachment.*storypilot-trial-comparison\.json/);
    const pendingReport = await beforeReport.json();
    assert.equal(pendingReport.baseEpisodeRevisionId, baseline.episodeRevisionId);
    assert.deepEqual(pendingReport.shotIds, pair);
    assert.deepEqual(pendingReport.groups.map(group => [group.mode, group.feedback, group.calls.length, group.pendingBills]),
      [["primary", null, 4, 4], ["multi-angle", null, 4, 4]]);
    assert.deepEqual(await read(reportPath(angles, main.run.id)), pendingReport);
    assert.equal((await fetch(origin + reportUrl)).status, 401);
    for (const invalid of [main.run.id, pilot.productionTaskId]) {
      const response = await fetch(origin + reportPath(main, invalid), { headers: { Cookie: cookie } });
      assert.equal(response.status, 404);
    }
    const billedCall = pendingReport.groups[0].calls[0];
    await signedPost(comparison + "/call-ledger/bill", { taskId: billedCall.taskId, attempt: billedCall.attempt, actualMinor: 0,
      currency: "CNY", reference: "本地逐次核账凭据" });
    assert.deepEqual(main.manifest.trialPrevisualization, mainPlan.trialPrevisualization);
    assert.deepEqual(angles.manifest.trialPrevisualization, anglePlan.trialPrevisualization);
    assert.deepEqual(mainPlan.trialPrevisualization, anglePlan.trialPrevisualization);
    assert.equal((await read(comparisonEp)).episodeRevisionId, baseline.episodeRevisionId);
    assert.deepEqual([main.run.metrics.providerSubmissions, angles.run.metrics.providerSubmissions], [4, 4]);
    assert.equal(submitted.size - beforeComparison, 8);
    for (const [index, shot] of main.manifest.shots.entries()) {
      const enhanced = angles.manifest.shots[index];
      assert.equal(shot.shotId, pair[index]);
      assert.equal(enhanced.shotId, shot.shotId);
      assert.deepEqual(enhanced.referenceVersions.filter(ref => !ref.view), shot.referenceVersions);
      assert.deepEqual(enhanced.referenceVersions.filter(ref => ref.view).map(ref => ref.versionId), [sideVersions[index]]);
      for (const kind of ["frame", "video"]) {
        const source = async candidate => {
          const step = candidate.run.repair.steps.find(step => step.targetId === shot.shotId && step.kind === kind);
          return submitted.get((await read(comparison + "/tasks/" + step.taskId)).providerJobId);
        };
        const [a, b] = await Promise.all([source(main), source(angles)]);
        const visual = item => {
          const { assets, ...frame } = kind === "frame" ? item.input : item.input.image;
          return kind === "frame" ? frame : { frame, motion: item.input.motion, durationMs: item.input.durationMs };
        };
        assert.deepEqual(visual(a), visual(b));
        assert.deepEqual(a.attachments, [...shot.referenceVersions.map(ref => ref.versionId), ...(kind === "video" ? [shot.frameVersionId] : [])]);
        assert.deepEqual(b.attachments, [...enhanced.referenceVersions.map(ref => ref.versionId), ...(kind === "video" ? [enhanced.frameVersionId] : [])]);
      }
    }
    for (const [candidate, verdict, usableShotIds, costMinor] of [[main, "issue", [], 10], [angles, "pass", [pair[0]], 11]]) {
      assert.equal(candidate.manifest.trialReferenceMode, candidate.run.repair.trialReferenceMode);
      await signedPost(candidate.path + "/trial-feedback", { usableShotIds, costMinor, currency: "CNY",
        continuity: { characterAppearance: verdict, actionContinuity: verdict } });
    }
    const comparisonAdopted = await signedPost(angles.path + "/adopt-repair", based({}));
    const report = await read(reportUrl);
    assert.deepEqual(report.groups.map(({ feedback, pendingBills, playableMs, providerSubmissions }) =>
      [feedback.usableShotCount, feedback.costMinor, pendingBills, providerSubmissions, playableMs]),
      [[0, 10, 3, 4, main.run.metrics.playableMs], [1, 11, 4, 4, angles.run.metrics.playableMs]]);
    for (const [group, candidate] of report.groups.map((group, index) => [group, [main, angles][index]])) {
      assert.equal(group.renderId, candidate.run.repair.renderId);
      assert.deepEqual(group.shots, candidate.manifest.shots.map(({ shotId, frameVersionId, videoVersionId, referenceVersions }) =>
        ({ shotId, frameVersionId, videoVersionId, referenceVersions })));
      assert.deepEqual(group.videoEvidence, candidate.manifest.trialVideoEvidence);
      assert(group.calls.every(call => submitted.has(call.receipt)));
    }
    assert.deepEqual(report.groups[0].calls.find(call => call.taskId === billedCall.taskId && call.attempt === billedCall.attempt).bill,
      { actualMinor: 0, currency: "CNY", reference: "本地逐次核账凭据" });
    assert.equal(comparisonAdopted.shots[pair[0]].selected.video, angles.manifest.shots[0].videoVersionId);
    assert.equal(comparisonAdopted.shots[pair[1]].selected.video, baseline.shots[pair[1]].selected.video);
    assert.equal(comparisonAdopted.shots[pair[1]].revision.id, baseline.shots[pair[1]].revision.id);
    assert.equal(comparisonAdopted.shots[pair[0]].revision.id, angles.manifest.shots[0].shotRevisionId);
    assert.deepEqual((await read(main.path)).repair.trialFeedback.usableShotIds, []);
    assert.deepEqual((await read(angles.path)).repair.trialFeedback.usableShotIds, [pair[0]]);
    await signedPost(main.path + "/adopt-repair", { baseEpisodeRevisionId: comparisonAdopted.episodeRevisionId }, 409);
    const next = await signedPost(comparisonEp + "/episode-production", { baseEpisodeRevisionId: comparisonAdopted.episodeRevisionId });
    assert(next.reused.some(item => item.kind === "video" && item.targetId === pair[0]));
    assert.equal(submitted.size - beforeComparison, 8);
    t.diagnostic(JSON.stringify({ comparisonSubmissions: 8, addedAnglesPerShot: 1, reusedWinnerVideos: 1,
      playableMs: [main.run.metrics.playableMs, angles.run.metrics.playableMs] }));
    const beforeStill = submitted.size;
    const still = await read(comparisonEp + "/previsualization");
    assert.equal(still.episodeRevisionId, comparisonAdopted.episodeRevisionId);
    assert.deepEqual(still.shots.map(shot => shot.id), comparisonAdopted.order);
    assert.equal(still.shots[0].image.id, comparisonAdopted.shots[pair[0]].selected.frame);
    assert.equal(still.shots[0].image.kind, "frame");
    assert.equal(submitted.size, beforeStill);

    const trialBase = { baseEpisodeRevisionId: still.episodeRevisionId };
    const planSingle = request => signedPost(comparisonEp + "/episode-production", { ...trialBase, ...request });
    await signedPost(comparisonEp + "/episode-production", { ...trialBase, trialShotIds: [pair[1], pair[1]] }, 400);
    await signedPost(comparisonEp + "/episode-production", { ...trialBase, trialShotIds: [pair[1]], trialReferenceMode: "primary" }, 400);
    const singlePlan = await planSingle({ trialShotIds: [pair[1]] });
    assert.deepEqual(singlePlan.trialShotIds, [pair[1]]);
    assert.deepEqual(singlePlan.videoImpact, { total: 1, regenerate: 1, reused: 0 });
    assert.equal(submitted.size, beforeStill);
    const single = await waitCompare((await submitCompare(singlePlan, 202)).tasks[0]);
    assert.deepEqual(single.manifest.shots.map(shot => shot.shotId), [pair[1]]);
    assert.equal(single.run.metrics.providerSubmissions, 2);
    const expectedPrevisualization = { episodeRevisionId: still.episodeRevisionId, durationMs: still.durationMs,
      shots: still.shots.filter(shot => shot.id === pair[1]) };
    assert.deepEqual(singlePlan.trialPrevisualization, expectedPrevisualization);
    assert.deepEqual(single.run.repair.trialPrevisualization, expectedPrevisualization);
    assert.deepEqual(single.manifest.trialPrevisualization, expectedPrevisualization);
    const adoptedSingle = await signedPost(single.path + "/adopt-repair", trialBase);
    const reused = await signedPost(comparisonEp + "/episode-production", { baseEpisodeRevisionId: adoptedSingle.episodeRevisionId });
    assert.ok(reused.reused.some(item => item.kind === "video" && item.targetId === pair[1]));
    assert.equal(reused.trialPrevisualization, undefined);
    const sourceEpisode = await signedPost(comparisonEp + "/shot-edits", { baseEpisodeRevisionId: adoptedSingle.episodeRevisionId,
      operations: [{ op: "update", shotId: pair[1], fields: { durationMs: still.shots[1].endMs - still.shots[1].startMs + 1000 } }] });
    const editedPreview = await read(comparisonEp + "/previsualization");
    assert.notEqual(editedPreview.shots[1].endMs, still.shots[1].endMs);
    assert.deepEqual((await read(single.path)).repair.trialPrevisualization, expectedPrevisualization);
    assert.deepEqual((await read(comparison + "/exports/" + single.run.repair.renderId + "/manifest")).trialPrevisualization,
      expectedPrevisualization);
    assert.equal(submitted.size - beforeStill, 2);
    t.diagnostic(JSON.stringify({ staticPreviewMediaSubmissions: 0, singleTrialMediaSubmissions: 2, trialReusedInFullEpisode: true }));

    const sequelInput = { title: "照相馆 · 第 2 集",
      scriptText: ["阿禾推开暗房门。", "老周从柜台后走出来。", "阿禾把照片放在灯下。",
        "老周看向照片。", "阿禾拉开右边抽屉。", "老周拿起旧相机。"].join("\n"),
      reuseAssetIds: Object.keys(sourceEpisode.assets), assetSourceEpisodeId: sourceEpisode.id,
      assetSourceRevisionId: sourceEpisode.episodeRevisionId };
    const sequelCollection = comparison + "/episodes";
    const beforeSequel = submitted.size;
    await signedPost(trialProject + "/episodes", sequelInput, 404);
    await signedPost(sequelCollection, { ...sequelInput, assetSourceRevisionId: adoptedSingle.episodeRevisionId }, 409);
    const sequel = await signedPost(sequelCollection, sequelInput, 201);
    assert.deepEqual(sequel.assets, sourceEpisode.assets);
    assert.deepEqual(sequel.order, []);
    assert.deepEqual(sequel.tasks, []);
    const sequelPath = sequelCollection + "/" + sequel.id;
    const sequelDraft = await signedPost(sequelPath + "/drafts",
      { type: "storyboard", baseEpisodeRevisionId: sequel.episodeRevisionId }, 202);
    const sequelDraftPath = comparison + "/drafts/" + sequelDraft.draftId;
    let board;
    for (let i = 0; i < 100; i++) {
      board = await read(sequelDraftPath);
      if (board.state !== "generating") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(board.state, "open", board.error);
    const sequelBoard = await signedPost(sequelDraftPath + "/apply",
      { baseEpisodeRevisionId: sequel.episodeRevisionId, draftRevisionId: board.draftRevisionId });
    const sceneImage = Object.values(sequel.assets).find(asset => asset.category === "scene").selected;
    const rehearsalShotIds = sequelBoard.order.slice(0, 2);
    const sequelTrialPlan = await signedPost(sequelPath + "/episode-production",
      { baseEpisodeRevisionId: sequelBoard.episodeRevisionId, trialShotIds: rehearsalShotIds });
    assert.deepEqual(sequelTrialPlan.trialPrevisualization.shots.map(shot => [shot.id, shot.image.id]),
      rehearsalShotIds.map(shotId => [shotId, sceneImage]));
    const sequelPlan = await signedPost(sequelPath + "/episode-production",
      { baseEpisodeRevisionId: sequelBoard.episodeRevisionId, currency: "CNY", budgetMinor: 1000 });
    assert.deepEqual(sequelPlan.blockers, []);
    assert.equal(submitted.size, beforeSequel);
    assert.ok(sequelPlan.references.every(row => row.bindings.length === 3 && row.bindings.every(binding => binding.versionId)));
    const sequelCandidate = await waitCompare((await submitCompare(sequelPlan, 202)).tasks[0]);
    assert.equal(sequelCandidate.manifest.shots.length, 6);
    assert.equal(sequelCandidate.manifest.shots.reduce((ms, shot) => ms + shot.durationMs, 0), 30_000);
    const sequelSubmissions = [...submitted.values()].slice(beforeSequel);
    assert.deepEqual(Object.fromEntries(Object.entries(Object.groupBy(sequelSubmissions, item => item.kind))
      .map(([kind, rows]) => [kind, rows.length])), { frame: 6, video: 6, speech: 2 });
    assert.deepEqual(new Set(sequelSubmissions.filter(job => job.kind === "speech").map(job => job.input.voiceBinding.presetId)),
      new Set(["first", "second"]));
    for (const [i, shot] of sequelCandidate.manifest.shots.entries()) {
      assert.deepEqual(shot.referenceVersions.map(ref => ref.versionId), sequelPlan.references[i].bindings.map(ref => ref.versionId));
    }
    const inheritedImages = new Set(sequelCandidate.manifest.shots.flatMap(shot => shot.referenceVersions.map(ref => ref.versionId))).size;
    assert.equal(inheritedImages, 5);
    const sequelAdopted = await signedPost(sequelCandidate.path + "/adopt-repair", { baseEpisodeRevisionId: sequelBoard.episodeRevisionId });
    const sequelManifestPath = comparison + "/exports/" + sequelCandidate.run.repair.renderId + "/manifest";
    const adoptedSequelManifest = await read(sequelManifestPath);
    assert.equal(adoptedSequelManifest.episodeRevisionId, sequelAdopted.episodeRevisionId);
    const character = Object.values(sequelAdopted.assets).find(asset => asset.name === "阿禾");
    const replacement = new FormData();
    replacement.set("targetId", character.id);
    replacement.set("slot", "referenceImage");
    replacement.set("baseEpisodeRevisionId", sequelAdopted.episodeRevisionId);
    replacement.set("file", new Blob([image], { type: "image/png" }), "sequel-actor.png");
    const uploaded = await fetch(origin + sequelPath + "/uploads", { method: "POST", headers: { Cookie: cookie }, body: replacement });
    assert.equal(uploaded.status, 201);
    const newVersion = (await uploaded.json()).id;
    const select = comparison + "/assets/" + character.id + "/selection";
    const updatedSequel = await signedPost(select,
      { episodeId: sequel.id, assetVersionId: newVersion, baseEpisodeRevisionId: sequelAdopted.episodeRevisionId });
    assert.equal(updatedSequel.assets[character.id].selected, newVersion);
    const sourceAfter = await read(comparisonEp);
    assert.equal(sourceAfter.episodeRevisionId, sourceEpisode.episodeRevisionId);
    assert.equal(sourceAfter.assets[character.id].selected, character.selected);
    assert.deepEqual(await read(sequelManifestPath), adoptedSequelManifest);
    const replanned = await signedPost(sequelPath + "/episode-production", { baseEpisodeRevisionId: updatedSequel.episodeRevisionId });
    assert.deepEqual(replanned.videoImpact, { total: 6, regenerate: 3, reused: 3 });
    t.diagnostic(JSON.stringify({ sequelShots: 6, sequelDurationMs: 30_000, inheritedImages,
      referenceGenerationSubmissions: 0, changedSequelShots: 3, changedSourceShots: 0 }));
  });

test("script review follows the affected source paragraph", () => {
  const old = { id: "old", text: "店员走到柜台。\n顾客拿出账本。" };
  const current = { id: "current", text: "店员走到柜台。\n顾客拿出账本。店员盘问来历。" };
  const shot = (id, quote) => {
    const startOffset = old.text.indexOf(quote);
    return { id, revisions: [{ scriptRevisionId: old.id,
      evidence: { scriptRevisionId: old.id, quote, startOffset, endOffset: startOffset + quote.length } }], selected: {} };
  };
  const episode = { scripts: [old, current], order: ["one", "two"], shots: {
    one: shot("one", "店员走到柜台。"), two: shot("two", "顾客拿出账本。")
  }};
  assert.deepEqual(reviewEpisode(episode, () => null).map(item => item.shotId), ["two"]);
});

test("workspace backup restores database and media to a separate empty directory", async () => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-backup-"));
  const source = join(folder, "source"), snapshot = join(folder, "snapshot"), target = join(folder, "target");
  const file = "storypilot.sqlite";
  try {
    const db = openDatabase(join(source, file));
    try {
      db.prepare("INSERT INTO projects VALUES (?,?,?,?,?,?)").run("test-id", "雨夜账本", "", "comic", 0, "2026-11-23");
    } finally { db.close(); }
    await mkdir(join(source, "production-media"));
    await writeFile(join(source, "production-media", "clip.mp4"), "test media");
    const script = fileURLToPath(new URL("../scripts/backup.mjs", import.meta.url));
    const run = (...args) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...args], { stdio: "pipe" });
    run("backup", source, snapshot);
    run("restore", snapshot, target);
    assert.equal(await readFile(join(target, "production-media", "clip.mp4"), "utf8"), "test media");
    const restored = openDatabase(join(target, file));
    try { assert.equal(restored.prepare("SELECT title FROM projects WHERE id=?").get("test-id").title, "雨夜账本"); }
    finally { restored.close(); }
    assert.throws(() => run("restore", snapshot, target), /目标目录必须为空/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
