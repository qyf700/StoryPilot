import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/server.mjs";

test("choosing the alternate video workflow pins its model and quoted cost through production", async t => {
  const dir = await mkdtemp(join(tmpdir(), "storypilot-alternate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const model = "doubao-seedance-2-5-flash-261115";
  const env = {
    STORYPILOT_SEEDANCE_API_KEY: "fixture-key",
    STORYPILOT_DRAFT_SEEDANCE_MODEL: model,
    STORYPILOT_DRAFT_VIDEO_SECOND_PRICE: "0.2",
    STORYPILOT_VIDEO_SECOND_PRICE: "0.5",
    STORYPILOT_IMAGE_PRICE: "0.1",
    STORYPILOT_PRICE_CURRENCY: "CNY"
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const png = await readFile(new URL("../scripts/demo-media/placeholder.png", import.meta.url));
  const mp4 = await readFile(new URL("../scripts/demo-media/placeholder.mp4", import.meta.url));
  const request = globalThis.fetch;
  const submissions = [];
  globalThis.fetch = async (url, options) => {
    const endpoint = new URL(url);
    if (endpoint.hostname === "ark.cn-beijing.volces.com") {
      if (options.method === "POST") {
        submissions.push(JSON.parse(options.body));
        return Response.json({ id: "alternate-fixture" });
      }
      return Response.json({ status: "succeeded", content: { video_url: "https://fixture.tos-cn.volces.com/result.mp4" } });
    }
    if (endpoint.hostname === "fixture.tos-cn.volces.com") return new Response(mp4);
    assert.equal(endpoint.hostname, "127.0.0.1");
    return request(url, options);
  };
  t.after(() => { globalThis.fetch = request; });
  const defaultKinds = [];
  const provider = {
    ready: true, pollIntervalMs: 25,
    async submit(job) { defaultKinds.push(job.kind); return job.id; },
    async status() { return { status: "succeeded" }; },
    async download() { return png; }
  };
  const renderer = {
    ready: true,
    async render(files) {
      await writeFile(files.path("alternate-fixture.mp4"), mp4);
      return "alternate-fixture.mp4";
    }
  };
  const app = createApp({ dbPath: ":memory:", mediaDirectory: dir, accessConfig: {}, provider, renderer, workerInterval: 20 });
  t.after(() => app.close());
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function api(path, body, status = 200) {
    const response = await fetch(origin + path, body && { method: "POST", headers: {
      "Content-Type": "application/json", "Idempotency-Key": "alternate-fixture"
    }, body: JSON.stringify(body) });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }
  const project = await api("/api/projects", { title: "备选试拍", format: "comic" }, 201);
  const root = "/api/projects/" + project.id + "/production";
  const fresh = await api(root + "/episodes", { title: "分镜", scriptText: "站台" }, 201);
  const path = root + "/episodes/" + fresh.id;
  const episode = await api(path + "/shot-edits", {
    baseEpisodeRevisionId: fresh.episodeRevisionId,
    operations: [{ op: "insert", fields: { action: "抬头", title: "站台", videoPrompt: "抬头", durationMs: 5000 } }]
  });
  const plan = options => api(path + "/episode-production", {
    baseEpisodeRevisionId: episode.episodeRevisionId, trialShotIds: episode.order, ...options
  });
  const primary = await plan({});
  assert.equal(primary.costs.find(cost => cost.kind === "video").quote.amount, 2.5);
  assert.deepEqual(primary.videoChoices.map(option => option.key), ["default", "draft"]);
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    try {
      const page = await browser.newPage();
      await page.goto(origin + "/?" + new URLSearchParams({ project: project.id, episode: fresh.id }));
      await page.getByRole("button", { name: "制作整集样片", exact: true }).click();
      const dialog = page.locator("dialog[open]");
      await dialog.getByLabel("视频工作流").selectOption("draft");
      await dialog.getByRole("button", { name: "切换并重新报价" }).click();
      await dialog.getByText("视频 · 1 项 · CNY 1", { exact: true }).waitFor();
      assert.equal(await dialog.getByLabel("视频工作流").inputValue(), "draft");
    } finally {
      await browser.close();
    }
  }
  const tooLow = await plan({ videoProfile: "draft", budgetMinor: 109, currency: "CNY" });
  assert.match(tooLow.blockers.at(-1).reason, /预算/);
  const alternate = await plan({ videoProfile: "draft", budgetMinor: 110, currency: "CNY" });
  assert.equal(alternate.videoProviderId, "seedance:" + model);
  assert.equal(alternate.costs.find(cost => cost.kind === "video").quote.amount, 1);
  assert.deepEqual(alternate.blockers, []);
  assert.deepEqual(submissions, []);
  const submission = await api(root + "/generation-plans/" + alternate.planId + "/submit", { acknowledgeEstimate: true }, 202);
  const job = submission.tasks[0];
  assert.equal(job.repair.videoProfile, "draft");
  const deadline = Date.now() + 12000;
  while (!submissions.length && Date.now() < deadline) await wait(35);
  assert.deepEqual(defaultKinds, ["frame"]);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].model, model);
  let report;
  do {
    report = await api(root + "/call-ledger");
    if (report.calls.some(call => call.kind === "video" && call.receipt)) break;
    await wait(35);
  } while (Date.now() < deadline);
  const video = report.calls.find(call => call.kind === "video");
  assert.equal(video.receipt, "alternate-fixture");
  assert.equal(video.provider, alternate.videoProviderId);
  assert.equal(video.quote.amount, 1);

  const entries = report.calls.map(({ provider, receipt }, index) => ({
    provider, receipt, actualMinor: 21 + index, currency: "CNY", reference: "fixture invoice"
  }));
  assert.equal(entries.length, 2);
  const invalid = [entries[0], { ...entries[1], receipt: "another-project" }];
  const billPath = root + "/call-ledger/import";
  assert.equal((await api(billPath, { entries: invalid }, 409)).error, "bill_receipt_unmatched");
  assert.equal((await api(root + "/call-ledger")).pending, 2);
  assert.deepEqual(await api(billPath, { entries }), { applied: 2, unchanged: 0 });
  assert.deepEqual(await api(billPath, { entries }), { applied: 0, unchanged: 2 });
  assert.deepEqual((await api(root + "/call-ledger")).totals, { CNY: 43 });
});

