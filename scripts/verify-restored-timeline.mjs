// Run with the isolated restore fixture produced by verify-timeline-browser.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createApp } from "../src/server.mjs";

const [expectedFile, restoredDir] = process.argv.slice(2);
const expected = JSON.parse(await readFile(expectedFile, "utf8"));
const app = createApp({ dbPath: join(restoredDir, "storypilot.sqlite"), workerInterval: 0,
  accessConfig: { inviteMode: "shared", inviteCode: "timeline-browser-fixture-invite" },
  releaseProfile: "script" });
try {
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const base = "http://127.0.0.1:" + app.server.address().port;
  const login = await fetch(base + "/api/auth/login", {method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({username:expected.username,password:"timeline-local-test"})});
  assert.equal(login.status,200,await login.text());
  const cookie = login.headers.get("set-cookie").split(";")[0];
  async function get(path) {
    const response = await fetch(base + path,{headers:{cookie}});
    assert.equal(response.status,200,path);
    return response;
  }
  const {snapshot} = await (await get(expected.api+"/timeline")).json();
  assert.equal(snapshot.hash,expected.hash);
  assert.equal(snapshot.timelineRevisionId,expected.revision);
  for (const item of expected.artifacts) {
    const bytes = await (await get(item.path)).arrayBuffer();
    assert.equal(createHash("sha256").update(Buffer.from(bytes)).digest("hex"),item.hash,item.path);
  }
  const tasks = await (await get(expected.api+"/tasks")).json();
  assert.ok(tasks.some(row=>row.repair?.timelineExportId && row.repair.undone));
  const ledger = await (await get(expected.api.split("/episodes/")[0]+"/repair-ledger")).json();
  assert.ok(ledger.some(row=>row.actualMinor===245));
  console.log("Restored timeline matches the saved revision and hash. Verified " + expected.artifacts.length +
    " MP4/SRT/ZIP files, repair history and ledger.");
} finally {
  await app.close();
}
