import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createSeedanceProvider } from "../src/production/seedance.mjs";
import { createApp } from "../src/server.mjs";

const framePath = fileURLToPath(new URL("../scripts/demo-media/placeholder.png", import.meta.url));
const remoteId = "cgt-integration";

test("Ark adapter sends the pinned first frame and downloads only from Ark TOS with no API key", async () => {
  const traffic = [];
  let artifact = "https://ark-content-generation-cn-beijing.tos-cn-beijing.volces.com/result?signature=fixture";
  let state = "succeeded";
  const provider = createSeedanceProvider({ STORYPILOT_SEEDANCE_API_KEY: "fixture" }, async (url, options) => {
    traffic.push({ url, options });
    if (options.method === "POST") return Response.json({ id: remoteId });
    if (options.method === "GET") return Response.json({ status: state, content: { video_url: artifact } });
    return new Response("video-fixture");
  });
  const input = { frameVersionId: "frame-v2", durationMs: 5000, image: { action: "开门", framing: "中景" }, motion: "缓慢推门" };
  const refs = [{ versionId: "ref-v4", path: "should-not-be-read", mime: "image/png" },
    { versionId: "frame-v2", path: framePath, mime: "image/png" }];
  let submitted = 0;
  const recordSubmit = () => submitted++;
  await assert.rejects(provider.submit({ input: { ...input, durationMs: 5200 } }, refs, recordSubmit), /4–30 秒/);
  assert.equal(submitted, 0);
  assert.equal(traffic.length, 0);
  assert.equal(await provider.submit({ input }, refs, recordSubmit), remoteId);
  assert.equal(submitted, 1);
  const { model, content, ratio, duration, resolution, generate_audio } = JSON.parse(traffic[0].options.body);
  assert.equal(model, "doubao-seedance-2-5-260628");
  assert.equal(traffic[0].options.headers.Authorization, "Bearer fixture");
  assert.deepEqual([ratio, duration, resolution, generate_audio], ["adaptive", 5, "720p", false]);
  assert.deepEqual(content, [{ type: "text", text: "缓慢推门\n中景" }, {
    type: "image_url", role: "first_frame", image_url: { url: "data:image/png;base64," + (await readFile(framePath)).toString("base64") }
  }]);
  assert.deepEqual(await provider.status(remoteId), { status: "succeeded" });
  assert.equal((await provider.download(remoteId)).toString(), "video-fixture");
  assert.equal(traffic.at(-1).url, artifact);
  assert.equal(traffic.at(-1).options.headers, undefined);
  assert.equal(traffic.at(-1).options.redirect, "error");
  state = "expired";
  assert.deepEqual(await provider.status(remoteId), { status: "failed", error: "Seedance 任务已超时" });
  artifact = "http://localhost:8000/test";
  const before = traffic.length;
  await assert.rejects(provider.download(remoteId), /视频地址不受支持/);
  assert.equal(traffic.length, before + 1);
});

test("a frozen Seedance task resumes polling the Ark ID even when the other video workflow is unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "storypilot-seedance-"));
  let app;
  const operations = [];
  const bytes = await readFile(new URL("../scripts/demo-media/placeholder.mp4", import.meta.url));
  const open = async videoProvider => {
    app = createApp({ dbPath: join(directory, "state.sqlite"), mediaDirectory: directory, workerInterval: 0,
      accessConfig: {}, provider: { ready: false }, videoProvider });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
  };
  const provider = () => createSeedanceProvider({ STORYPILOT_SEEDANCE_API_KEY: "fixture" }, async (_url, options) => {
    operations.push(options.method ?? "DOWNLOAD");
    if (options.method === "POST") return Response.json({ id: remoteId });
    if (options.method === "GET") return Response.json({ status: "succeeded",
      content: { video_url: "https://ark-content-generation-cn-beijing.tos-cn-beijing.volces.com/result" } });
    return new Response(bytes);
  });
  const request = async (path, data, status = 200, headers = {}) => {
    const upload = data instanceof FormData;
    const response = await fetch("http://127.0.0.1:" + app.server.address().port + path, {
      method: data === undefined ? "GET" : "POST",
      headers: { ...(!upload && { "Content-Type": "application/json" }), ...headers },
      body: upload ? data : JSON.stringify(data)
    });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  };
  try {
    await open(provider());
    const project = await request("/api/projects", { title: "Ark 接入测试", format: "comic" }, 201);
    const root = "/api/projects/" + project.id + "/production";
    let episode = await request(root + "/episodes", { title: "首帧制作", scriptText: "角色推门。" }, 201);
    const path = root + "/episodes/" + episode.id;
    const based = fields => ({ ...fields, baseEpisodeRevisionId: episode.episodeRevisionId });
    episode = await request(path + "/shot-edits", based({ operations: [{ op: "insert", fields: {
      title: "开门", action: "角色推门。", durationMs: 3500 } }] }));
    const id = episode.order[0];
    const plan = () => request(path + "/generation-plans", based({ kind: "video", targets: [id] }));
    assert.match((await plan()).blockers[0].reason, /4–30 秒/);
    episode = await request(path + "/shot-edits", based({ operations: [{ op: "update", shotId: id, fields: { durationMs: 5000 } }] }));
    const upload = new FormData();
    for (const [name, value] of Object.entries(based({ slot: "frame", targetId: id }))) upload.set(name, value);
    upload.set("file", new Blob([await readFile(framePath)]), "frame.png");
    const frame = await request(path + "/uploads", upload, 201);
    episode = await request(root + "/shots/" + id + "/selection", based({ slot: "frame", mediaVersionId: frame.id }));
    const preview = await plan();
    assert.deepEqual(preview.blockers, []);
    const confirm = preview.estimatedCost.status === "estimated" ? { acknowledgeEstimate: true } : { acknowledgeUnknownCost: true };
    const result = await request(root + "/generation-plans/" + preview.planId + "/submit", confirm, 202,
      { "Idempotency-Key": "seedance-resume-test" });
    const task = root + "/tasks/" + result.tasks[0].id;
    await app.production.runOne();
    assert.equal((await request(task)).state, "providerRunning");
    await app.close();
    app = null;
    await open(provider());
    await app.production.runOne();
    await app.production.runOne();
    const completed = await request(task);
    assert.equal(completed.state, "succeeded");
    assert.equal(completed.metrics.providerSubmissions, 1);
    assert.deepEqual(operations, ["POST", "GET", "GET", "DOWNLOAD"]);
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
