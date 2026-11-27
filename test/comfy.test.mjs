import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createComfyProvider } from "../src/production/comfy.mjs";
import { createApp } from "../src/server.mjs";
import { shotForm } from "../public/workspace.mjs";
import { reviewEpisode, shotInput } from "../src/production/store.mjs";
import { referenceBindings } from "../src/production/references.mjs";

test("ComfyUI adapter uploads the selected frame, submits the workflow and retrieves the original result", async () => {
  const directory = await mkdtemp(join(tmpdir(), "storypilot-comfy-"));
  const workflow = join(directory, "workflow.json");
  const frame = join(directory, "frame.png");
  await writeFile(workflow, JSON.stringify({ 1: { class_type: "Example", inputs: {
    image: "$FRAME", text: "$PROMPT", length: "$DURATION_MS"
  } } }));
  await writeFile(frame, "fixture");
  const traffic = [];
  let prompt;
  const server = createServer(async (req, res) => {
    traffic.push(req.method + " " + req.url);
    if (req.url === "/upload/image") {
      for await (const chunk of req) void chunk;
      return res.end(JSON.stringify({ name: "first.png", subfolder: "storypilot" }));
    }
    if (req.url === "/prompt") {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      prompt = JSON.parse(Buffer.concat(parts)).prompt;
      return res.end(JSON.stringify({ prompt_id: "comfy-1" }));
    }
    if (req.url === "/history/comfy-1") {
      return res.end(JSON.stringify({ "comfy-1": { status: { completed: true }, outputs: {
        1: { videos: [{ filename: "video.mp4", subfolder: "scene", type: "output" }] }
      } } }));
    }
    return res.end("artifact");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const provider = createComfyProvider({
      STORYPILOT_COMFY_URL: "http://127.0.0.1:" + server.address().port,
      STORYPILOT_COMFY_VIDEO_WORKFLOW: workflow
    });
    assert.equal(provider.supports("frame"), false);
    const beforeSubmit = [];
    const recordSubmit = () => beforeSubmit.push([...traffic]);
    await assert.rejects(provider.submit({ id: "without-frame", kind: "video", input: { frameVersionId: "f1" } }, [], recordSubmit),
      { definitive: true });
    assert.equal(traffic.length, 0);
    const id = await provider.submit({ id: "local-job", kind: "video",
      input: { frameVersionId: "f1", motion: "push the book", durationMs: 2500 } },
    [{ versionId: "f1", path: frame, mime: "image/png" }], recordSubmit);
    assert.equal(id, "comfy-1");
    assert.deepEqual(beforeSubmit, [["POST /upload/image"]]);
    assert.deepEqual(prompt["1"].inputs, { image: "storypilot/first.png", text: "push the book", length: 2500 });
    assert.deepEqual(await provider.status(id), { status: "succeeded" });
    assert.equal((await provider.download(id, "video")).toString(), "artifact");
    assert.equal(traffic.filter(item => item === "POST /prompt").length, 1);
    assert.ok(traffic.includes("GET /view?filename=video.mp4&subfolder=scene&type=output"));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("episode preflight checks the video workflow even when its first frame must be generated", async () => {
  const directory = await mkdtemp(join(tmpdir(), "storypilot-reference-preflight-"));
  const frameGraph = join(directory, "frame.json"), videoGraph = join(directory, "video.json");
  const graph = inputs => JSON.stringify({ 1: { class_type: "Example", inputs } });
  let app;
  try {
    await writeFile(frameGraph, graph({ image: "$REF_1" }));
    await writeFile(videoGraph, graph({ text: "$PROMPT" }));
    const provider = createComfyProvider({
      STORYPILOT_COMFY_URL: "http://127.0.0.1:1",
      STORYPILOT_COMFY_FRAME_WORKFLOW: frameGraph, STORYPILOT_COMFY_VIDEO_WORKFLOW: videoGraph
    });
    assert.match(provider.referenceIssue("frame", 0, false), /\$REF_1/);
    assert.equal(provider.referenceIssue("frame", 1, false), null);
    assert.match(provider.referenceIssue("frame", 2, false), /槽位不足/);
    let submissions = 0;
    app = createApp({ dbPath: ":memory:", mediaDirectory: directory, workerInterval: 0,
      provider: { ...provider, async submit() { submissions++; } }, accessConfig: {} });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const root = "http://127.0.0.1:" + app.server.address().port;
    const request = async (path, data, status = 200, headers = {}) => {
      const upload = data instanceof FormData;
      const response = await fetch(root + path, {
        method: data === undefined ? "GET" : "POST", headers: { ...(!upload && { "Content-Type": "application/json" }), ...headers },
        body: upload ? data : JSON.stringify(data)
      });
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value;
    };
    const project = await request("/api/projects", { title: "参考校验", format: "comic" }, 201);
    const prefix = "/api/projects/" + project.id + "/production";
    let episode = await request(prefix + "/episodes", { title: "第 1 集", scriptText: "阿禾进门。" }, 201);
    const path = prefix + "/episodes/" + episode.id;
    const base = fields => ({ ...fields, baseEpisodeRevisionId: episode.episodeRevisionId });
    const created = await request(path + "/assets", base({ category: "character", name: "阿禾" }), 201);
    episode.episodeRevisionId = created.episodeRevisionId;
    const asset = created.asset;
    const upload = new FormData();
    for (const [key, value] of Object.entries(base({ slot: "referenceImage", targetId: asset.id }))) upload.set(key, value);
    upload.set("file", new Blob([await readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url))]), "reference.png");
    const media = await request(path + "/uploads", upload, 201);
    episode = await request(prefix + "/assets/" + asset.id + "/selection", base({ episodeId: episode.id, assetVersionId: media.id }));
    episode = await request(path + "/shot-edits", base({ operations: [{ op: "insert",
      fields: { title: "进门", action: "阿禾进门。", assetIds: [asset.id] } }] }));
    const plan = await request(path + "/episode-production", base({}));
    assert.deepEqual(plan.steps.map(step => step.kind), ["frame", "video"]);
    const shotBlockers = plan.blockers.filter(item => item.targetId);
    assert.equal(shotBlockers.length, 1);
    assert.equal(shotBlockers[0].targetId, episode.order[0]);
    assert.match(shotBlockers[0].reason, /\$FRAME/);
    await request(prefix + "/generation-plans/" + plan.planId + "/submit",
      { acknowledgeUnknownCost: true }, 400, { "Idempotency-Key": "reference-workflow-test" });
    assert.deepEqual(await request(path + "/tasks"), []);
    assert.equal(submissions, 0);
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("editing a shot preserves the positional order of already bound references", () => {
  const html = shotForm({ assetIds: ["second", "first"] }, {
    first: { id: "first", name: "场景" }, second: { id: "second", name: "角色" }, third: { id: "third", name: "道具" }
  });
  assert.deepEqual([...html.matchAll(/name="assetIds" type="checkbox" value="([^"]+)" checked/g)].map(match => match[1]),
    ["second", "first"]);
});

test("single and multi-angle shots pin distinct references and angle changes affect only opted-in shots", () => {
  const actor = { id: "actor", name: "阿禾", category: "character", selected: "main",
    look: { views: { front: "main", side: "side", full: "full" }, outfit: "深红围裙", prop: "旧相片" } };
  const raw = { action: "阿禾低头", framing: "近景", framePrompt: "", assetIds: ["actor"], scriptRevisionId: "script" };
  const episode = { id: "episode", assets: { actor }, scripts: [{ id: "script", text: "阿禾低头" }],
    order: ["single", "angles"], shots: {
      single: { id: "single", revisions: [raw], selected: { frame: "single-frame" } },
      angles: { id: "angles", revisions: [{ ...raw, useCharacterAngles: true }], selected: { frame: "angles-frame" } }
    } };
  const images = new Map(["main", "side", "full", "new-side"].map(id =>
    [id, { id, episodeId: episode.id, targetId: "actor", slot: "referenceImage" }]));
  const media = id => images.get(id);
  for (const shot of Object.values(episode.shots)) images.set(shot.selected.frame, { input: shotInput(episode, shot, "frame") });
  assert.deepEqual(referenceBindings(episode, episode.shots.single, media).map(item => item.versionId), ["main"]);
  assert.deepEqual(referenceBindings(episode, episode.shots.angles, media).map(item => item.versionId), ["main", "side", "full"]);
  assert.match(images.get("angles-frame").input.characterNotes, /深红围裙.*旧相片/);
  actor.look.views.side = "new-side";
  assert.deepEqual(reviewEpisode(episode, media).map(issue => [issue.shotId, issue.assetIds]), [["angles", ["actor"]]]);
});
