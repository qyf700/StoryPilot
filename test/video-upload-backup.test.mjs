import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.mjs";

const path = "/api/video-uploads";
const backupScript = fileURLToPath(new URL("../scripts/backup.mjs", import.meta.url));
const original = await readFile(new URL("./fixtures/motion-source.mp4", import.meta.url));

async function start(directory) {
  const app = createApp({ dbPath: join(directory, "storypilot.sqlite"), workerInterval: 0 });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const root = "http://127.0.0.1:" + app.server.address().port;
  return {
    async request(suffix, { body, key, status = 200 } = {}) {
      const binary = Buffer.isBuffer(body);
      const response = await fetch(root + suffix, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(body === undefined ? {} : { "Content-Type": binary ? "application/octet-stream" : "application/json" }),
          ...(key ? { "Idempotency-Key": key } : {}) },
        body: binary || body === undefined ? body : JSON.stringify(body)
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    },
    close: () => app.close()
  };
}

function backup(mode, source, target) {
  return spawnSync(process.execPath, [backupScript, mode, source, target], { encoding: "utf8" });
}

function saved(result) {
  assert.equal(result.status, 0, result.stderr);
}

test("cold backups restore genuine upload progress, reject bad chunks and safely recover a legacy snapshot", async t => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-resume-archive-"));
  const source = join(folder, "before"), archive = join(folder, "backup");
  const restored = join(folder, "after"), legacy = join(folder, "legacy"), invalid = join(folder, "corrupt");
  t.after(() => rm(folder, { recursive: true, force: true }));

  const padding = Buffer.alloc(4 * 1024 * 1024);
  padding.writeUInt32BE(padding.length);
  padding.write("free", 4, "ascii");
  const bytes = Buffer.concat([original, padding]);
  const requestKey = "persistent-resume-key";
  const begin = { name: "resume.mp4", size: bytes.length };
  let completed, pending;
  const before = await start(source);
  try {
    completed = await before.request(path, { body: { name: "done.mp4", size: original.length }, key: "completed-upload", status: 201 });
    assert.ok(original.length < completed.chunkBytes);
    await before.request(path + "/" + completed.id + "/parts/0", { body: original });
    completed.receipt = await before.request(path + "/" + completed.id + "/finish", { body: {}, status: 201 });

    pending = await before.request(path, { body: begin, key: requestKey, status: 201 });
    const part = await before.request(path + "/" + pending.id + "/parts/0", { body: bytes.subarray(0, pending.chunkBytes) });
    assert.equal(part.received, pending.chunkBytes);
  } finally { await before.close(); }

  saved(backup("backup", source, archive));
  await mkdir(restored);
  saved(backup("restore", archive, restored));
  const reopened = await start(restored);
  try {
    const upload = await reopened.request(path, { body: begin, key: requestKey, status: 201 });
    assert.equal(upload.id, pending.id);
    assert.equal(upload.received, upload.chunkBytes);
    await reopened.request(path + "/" + upload.id + "/parts/1", { body: bytes.subarray(upload.chunkBytes) });
    const finish = () => reopened.request(path + "/" + upload.id + "/finish", { body: {}, status: 201 });
    const receipt = await finish();
    assert.deepEqual(await finish(), receipt);
    assert.notEqual(receipt.projectId, completed.receipt.projectId);
  } finally { await reopened.close(); }

  const archivedChunk = join(archive, "production-media-uploads", pending.id);
  const [filename] = await readdir(archivedChunk);
  const contents = await readFile(join(archivedChunk, filename));
  contents[17] ^= 1;
  await writeFile(join(archivedChunk, filename), contents);
  const corrupted = backup("restore", archive, invalid);
  assert.notEqual(corrupted.status, 0);
  assert.match(corrupted.stderr, /上传分块校验失败/);

  // Earlier backups only included the database and finished media.
  const manifestPath = join(archive, "storypilot-backup.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.resumableUploads;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await rm(join(archive, "production-media-uploads"), { recursive: true });
  saved(backup("restore", archive, legacy));
  const old = await start(legacy);
  try {
    await old.request(path + "/" + pending.id, { status: 404 });
    const retry = await old.request(path, { body: begin, key: requestKey, status: 201 });
    assert.equal(retry.received, 0);
    assert.notEqual(retry.id, pending.id);
    assert.deepEqual((await old.request(path + "/" + completed.id)).receipt, completed.receipt);
  } finally { await old.close(); }
});
