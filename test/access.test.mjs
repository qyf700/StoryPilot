import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createApp } from "../src/server.mjs";
import { readAccessConfig } from "../src/access.mjs";
import { createInvitations } from "../src/invitations.mjs";

const inviteCode = "test-only-6c5046b1d1b4c6fae3c3ef57";
const password = "test-only-password-42";

test("a public origin requires invitation access and HTTPS", () => {
  assert.throws(() => readAccessConfig({ STORYPILOT_PUBLIC_ORIGIN: "https://story.test" }), /INVITE_CODE/);
  assert.throws(() => readAccessConfig({ STORYPILOT_PUBLIC_ORIGIN: "http://story.test", STORYPILOT_INVITE_CODE: inviteCode }), /HTTPS/);
});

test("managed invitation seats are atomic and rollback when the username is unavailable", async () => {
  const app = createApp({ dbPath: ":memory:", workerInterval: 0, accessConfig: { inviteMode: "managed", inviteCode } });
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const root = "http://127.0.0.1:" + app.server.address().port;
    const register = (username, inviteCode) => fetch(root + "/api/auth/register", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password, inviteCode }) });
    let date = Date.now();
    const invites = createInvitations(app.db, () => date);
    assert.equal((await register("shared", inviteCode)).status, 403);
    const one = invites.create({ maxUses: 1 });
    const pair = await Promise.all([register("alice", one.token), register("bob", one.token)]);
    assert.deepEqual(pair.map(response => response.status).sort(), [200, 403]);
    const winner = (await pair.find(response => response.ok).json()).user.username;
    const second = invites.create();
    assert.equal((await register(winner, second.token)).status, 409);
    assert.equal(invites.list().find(invite => invite.id === second.id).used, 0);
    assert.equal((await register("charlie", second.token)).status, 200);
    const revoked = invites.create();
    invites.revoke(revoked.id);
    assert.equal((await register("delta", revoked.token)).status, 403);
    date -= 2 * 3600000;
    const expired = invites.create({ hours: 1 });
    assert.equal((await register("echo", expired.token)).status, 403);
    assert.ok(!JSON.stringify(invites.list()).includes(second.token));
    assert.ok(!app.db.prepare("SELECT token_hash FROM storypilot_invites").all().some(row => row.token_hash === second.token));
    const login = await fetch(root + "/api/auth/login", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: winner, password }) });
    assert.equal(login.status, 200);
  } finally { await app.close(); }
});

test("the proxy-facing mode requires the configured origin and issues a Secure cookie", async () => {
  const app = createApp({ dbPath: ":memory:", workerInterval: 0, accessConfig: { inviteCode, publicOrigin: "https://story.test" } });
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const call = (path, headers, data) => new Promise((resolve, reject) => {
      const body = data === undefined ? null : JSON.stringify(data);
      const req = request({ host: "127.0.0.1", port: app.server.address().port, path,
        method: body ? "POST" : "GET", headers: { ...headers,
          ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}) }
      }, res => {
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
        res.resume();
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal((await call("/api/session", { Host: "other.test" })).status, 403);
    const payload = { inviteCode, username: "creator", password };
    assert.equal((await call("/api/auth/register", { Host: "story.test" }, payload)).status, 403);
    const accepted = await call("/api/auth/register", { Host: "story.test", Origin: "https://story.test" }, payload);
    assert.equal(accepted.status, 200);
    assert.match(accepted.headers["set-cookie"][0], /^__Host-storypilot=.*; Secure$/);
  } finally { await app.close(); }
});

test("invited users see only projects and production resources they own", async () => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-access-"));
  const app = createApp({ dbPath: join(folder, "workspace.sqlite"), accessConfig: { inviteCode }, workerInterval: 0 });
  const local = app.db.prepare("INSERT INTO projects VALUES (?,?,?,?,?,?)");
  local.run("10000000-0000-0000-0000-000000000000", "本地旧项目", "", "comic", 0, new Date().toISOString());
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const root = "http://127.0.0.1:" + app.server.address().port;
    const fetchApi = (path, cookie, body, extra = {}) => {
      const form = body instanceof FormData;
      return fetch(root + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined && !form ? { "Content-Type": "application/json" } : {}), ...extra },
        body: body === undefined || form ? body : JSON.stringify(body)
      });
    };
    async function register(username) {
      const result = await fetchApi("/api/auth/register", null, { username, password, inviteCode });
      assert.equal(result.status, 200, await result.clone().text());
      const cookie = result.headers.get("set-cookie");
      assert.match(cookie, /HttpOnly; SameSite=Lax/);
      return cookie.split(";")[0];
    }
    assert.equal((await fetchApi("/api/projects")).status, 401);
    assert.equal((await fetchApi("/api/auth/register", null, { username: "alice", password, inviteCode: "incorrect" })).status, 403);
    const alice = await register("Alice");
    const bob = await register("Bob");
    assert.deepEqual(await (await fetchApi("/api/projects", alice)).json(), []);
    const pa = await (await fetchApi("/api/projects", alice, { title: "Alice drama", format: "comic" })).json();
    const pb = await (await fetchApi("/api/projects", bob, { title: "Bob drama", format: "comic" })).json();
    assert.ok(pa.id && pb.id);
    assert.deepEqual((await (await fetchApi("/api/projects", bob)).json()).map(p => p.id), [pb.id]);
    const aBase = "/api/projects/" + pa.id + "/production";
    const bBase = "/api/projects/" + pb.id + "/production";
    const episode = await (await fetchApi(aBase + "/episodes", alice, { title: "Scene one", scriptText: "顾客走进便利店。" })).json();
    const target = aBase + "/episodes/" + episode.id;
    const shot = await (await fetchApi(target + "/shot-edits", alice, {
      baseEpisodeRevisionId: episode.episodeRevisionId,
      operations: [{ op: "insert", fields: { title: "S01", action: "Examine the ledger", durationMs: 4500 } }]
    })).json();
    assert.ok(shot.order?.[0], JSON.stringify(shot));
    const form = new FormData();
    form.set("targetId", shot.order[0]);
    form.set("slot", "frame");
    form.set("baseEpisodeRevisionId", shot.episodeRevisionId);
    form.set("file", new Blob([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKZYAAAAASUVORK5CYII=", "base64")], { type: "image/png" }), "test.png");
    const upload = await fetchApi(target + "/uploads", alice, form);
    assert.equal(upload.status, 201, await upload.clone().text());
    const uploaded = await upload.json();
    const mediaPath = "/media/" + uploaded.id + "/content";
    const ownMedia = await fetchApi(aBase + mediaPath, alice, undefined, { Range: "bytes=0-7" });
    assert.equal(ownMedia.status, 206);
    assert.equal((await ownMedia.arrayBuffer()).byteLength, 8);
    const draft = await (await fetchApi(target + "/drafts", alice, { type: "storyboard", baseEpisodeRevisionId: shot.episodeRevisionId })).json();
    assert.ok(draft.taskId, JSON.stringify(draft));
    await app.production.runOne();
    const task = "/tasks/" + draft.taskId;
    assert.equal((await fetchApi(aBase + task, alice)).status, 200);
    for (const path of ["/api/projects/" + pa.id, target, aBase + mediaPath, aBase + task, aBase + "/episodes/" + episode.id + "/exports",
      bBase + mediaPath, bBase + task, bBase + "/episodes/" + episode.id]) {
      assert.equal((await fetchApi(path, bob)).status, 404, path);
    }
    assert.equal((await fetchApi(target + "/drafts", bob, { type: "storyboard", baseEpisodeRevisionId: shot.episodeRevisionId })).status, 404);
    assert.equal((await fetchApi("/api/projects", alice, { title: "blocked", format: "comic" }, { Origin: "https://untrusted.test" })).status, 403);
    assert.equal((await fetchApi("/api/auth/logout", alice, {})).status, 200);
    assert.equal((await fetchApi("/api/projects", alice)).status, 401);
    const login = await fetchApi("/api/auth/login", null, { username: "alice", password });
    assert.equal(login.status, 200);
    const resumed = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetchApi(target, resumed)).status, 200);
  } finally {
    await app.close();
    await rm(folder, { recursive: true, force: true });
  }
});
