import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server.mjs";

const inviteCode = "test-only-31cab0289fbc4433a21c";
const password = "test-only-password-73";
const original = await readFile(new URL("./fixtures/motion-source.mp4", import.meta.url));
const padding = Buffer.alloc(33 * 1024 * 1024);
padding.writeUInt32BE(padding.length);
padding.write("free", 4, "ascii");
const large = Buffer.concat([original, padding]);

test("large video resumes after restart, keeps account isolation, and imports bytes once", async t => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-video-chunks-"));
  const mediaDirectory = join(folder, "media");
  let app, root, submissions = 0;
  function external() { submissions++; throw new Error("unexpected model call"); }
  async function start() {
    app = createApp({ dbPath: join(folder, "project.sqlite"), mediaDirectory, workerInterval: 0,
      accessConfig: { inviteCode }, provider: { ready: false, supports: () => false, submit: external },
      model: { info: { ready: false }, generate: external } });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    root = "http://127.0.0.1:" + app.server.address().port;
  }
  t.after(async () => {
    await app?.close();
    await rm(folder, { recursive: true, force: true });
  });
  await start();
  async function json(path, { cookie, data, status = 200, key } = {}) {
    const headers = cookie ? { Cookie: cookie } : {};
    if (data !== undefined) headers["Content-Type"] = "application/json";
    if (key) headers["Idempotency-Key"] = key;
    const response = await fetch(root + path, { method: data === undefined ? "GET" : "POST", headers,
      body: data === undefined ? undefined : JSON.stringify(data) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return { response, result };
  }
  async function account(username) {
    const { response } = await json("/api/auth/register", { data: { username, password, inviteCode } });
    return response.headers.get("set-cookie").split(";")[0];
  }
  const owner = await account("editor");
  const other = await account("visitor");
  const begin = "/api/video-uploads";
  const data = { name: "original.mp4", size: large.length, rights: "licensed", source: "example" };
  const key = "large-video-once";
  const open = (cookie = owner, fields = data) => json(begin, { cookie, key, data: fields, status: 201 });
  const { result: upload } = await open();
  assert.equal(upload.received, 0);
  assert.equal((await open()).result.id, upload.id);
  const path = begin + "/" + upload.id;
  assert.notEqual((await open(other)).result.id, upload.id);
  await json(path, { cookie: other, status: 404 });
  await json(path + "/finish", { cookie: other, data: {}, status: 404 });
  await json(path + "/finish", { cookie: owner, data: {}, status: 409 });
  await json(begin, { cookie: owner, key, data: { ...data, size: large.length + 1 }, status: 409 });
  await json(begin, { cookie: owner, key: "bad-declaration", data: { ...data, rights: "other" }, status: 400 });
  async function part(index, bytes, status = 200, cookie = owner) {
    const response = await fetch(root + path + "/parts/" + index, { method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/octet-stream" }, body: bytes });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const size = upload.chunkBytes;
  await part(0, large.subarray(0, size), 404, other);
  await part(1, large.subarray(size, size * 2), 409);
  await part(0, large.subarray(0, size - 1), 400);
  const first = await part(0, large.subarray(0, size));
  assert.equal(first.received, size);
  const staging = join(mediaDirectory + "-uploads", upload.id);
  const interrupted = request(root + path + "/parts/1", { method: "POST", headers: {
    Cookie: owner, "Content-Type": "application/octet-stream", "Content-Length": size
  } });
  const interruptedClosed = new Promise(resolve => interrupted.on("error", resolve));
  interrupted.write(large.subarray(size, size + 2048));
  const waitForFiles = async count => {
    for (let i = 0; i < 100; i++) {
      if ((await readdir(staging)).length === count) return;
      await pause(10);
    }
    assert.fail("文件暂存状态未恢复至 " + count);
  };
  try { await waitForFiles(2); }
  finally { interrupted.destroy(); await interruptedClosed; }
  await waitForFiles(1);
  assert.equal((await json(path, { cookie: owner })).result.received, size);
  assert.equal((await part(0, large.subarray(0, size))).received, size);
  const changed = Buffer.from(large.subarray(0, size)); changed[0] ^= 1;
  await part(0, changed, 409);
  await app.close();
  app = undefined;
  await start();
  assert.equal((await open()).result.received, size);
  assert.equal((await json(path, { cookie: owner })).result.received, size);
  for (let offset = size; offset < large.length; offset += size) {
    const end = Math.min(offset + size, large.length);
    assert.equal((await part(offset / size, large.subarray(offset, end))).received, end);
  }
  const finish = () => json(path + "/finish", { cookie: owner, data: {}, status: 201 });
  const { result } = await finish();
  assert.deepEqual((await finish()).result, result);
  assert.deepEqual((await open()).result.receipt, result);
  assert.equal((await json("/api/projects", { cookie: owner })).result.length, 1);
  assert.equal((await json("/api/projects", { cookie: other })).result.length, 0);
  const production = "/api/projects/" + result.projectId + "/production";
  const { result: episode } = await json(production + "/episodes/" + result.episodeId, { cookie: owner });
  const shot = episode.shots[result.shotId];
  assert.equal(shot.revision.audioMode, "original");
  const media = production + "/media/" + shot.selected.video + "/content";
  const response = await fetch(root + media, { headers: { Cookie: owner } });
  assert.equal(response.status, 200);
  assert.equal(Number(response.headers.get("content-length")), large.length);
  const hash = createHash("sha256");
  for await (const bytes of response.body) hash.update(bytes);
  assert.equal(hash.digest("hex"), createHash("sha256").update(large).digest("hex"));
  const last = await fetch(root + media, { headers: { Cookie: owner, Range: "bytes=-32" } });
  assert.equal(last.status, 206);
  assert.equal((await last.arrayBuffer()).byteLength, 32);
  assert.equal((await readdir(mediaDirectory)).length, 1);
  assert.deepEqual(await readdir(mediaDirectory + "-uploads"), []);

  async function pending(label, status = 201) {
    return (await json(begin, { cookie: owner, key: "pending-" + label, data: { name: label + ".mp4", size: 17 }, status })).result;
  }
  const expired = await pending("expire");
  const expiredDir = join(mediaDirectory + "-uploads", expired.id);
  await mkdir(expiredDir, { recursive: true });
  await writeFile(join(expiredDir, "test.part"), "expired");
  app.db.prepare("UPDATE video_uploads SET touched=? WHERE id=?").run(Date.now() - 25 * 3600_000, expired.id);
  const active = await pending("second");
  const another = await pending("third");
  assert.deepEqual(await readdir(mediaDirectory + "-uploads"), []);
  await pending("over-limit", 429);
  await json(begin + "/" + active.id + "/cancel", { cookie: owner, data: {} });
  await json(begin + "/" + another.id + "/cancel", { cookie: other, data: {}, status: 404 });
  await pending("after-cancel");
  assert.equal(submissions, 0);
});

test("browser resumes larger original after interrupted part", { skip: process.env.STORYPILOT_QA_STUDIO_BROWSER !== "1" }, async t => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-video-resume-ui-"));
  const file = join(folder, "large-source.mp4");
  await writeFile(file, large);
  const app = createApp({ dbPath: join(folder, "project.sqlite"), mediaDirectory: join(folder, "media"), workerInterval: 0 });
  const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
  t.after(async () => {
    await browser.close(); await app.close();
    await rm(folder, { recursive: true, force: true });
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const root = "http://127.0.0.1:" + app.server.address().port;
  const context = await browser.newContext();
  const page = await context.newPage();
  let firstPart = 0, drop = true;
  await context.route("**/api/video-uploads/*/parts/*", route => {
    const part = route.request().url().split("/").at(-1);
    if (part === "0") firstPart++;
    if (part === "1" && drop) { drop = false; return route.abort(); }
    return route.continue();
  });
  async function choose() {
    await page.getByRole("button", { name: "用自己的视频开始", exact: true }).click();
    await page.getByLabel("选择 MP4 片段").setInputFiles(file);
    await page.getByRole("button", { name: "导入并编辑" }).click();
  }
  await page.goto(root);
  await choose();
  await page.getByText(/再次点击导入可继续上传/).waitFor();
  await page.reload();
  const finishing = page.waitForResponse(response => response.url().endsWith("/finish") && response.status() === 201);
  await choose();
  const result = await (await finishing).json();
  await page.locator('form[data-form="rough-closeup"]').waitFor();
  assert.equal(firstPart, 1);
  assert.equal(new URL(page.url()).searchParams.get("project"), result.projectId);
});

