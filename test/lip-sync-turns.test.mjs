import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/server.mjs";
import { trackBox } from "../src/production/face-track.mjs";
import { planDialogueLipSync, prepareDialogueCues } from "../src/production/lip-sync-plan.mjs";

test("lip timing requires unique source-caption evidence, or a complete preceding voice schedule", () => {
  const lines = [
    { id: "a", speakerAssetId: "kim", text: "去车站。", gapMs: 150 },
    { id: "b", speakerAssetId: "sam", text: "再等等！", gapMs: 220 },
    { id: "c", speakerAssetId: "kim", text: "门开了", gapMs: 400 },
    { id: "d", speakerAssetId: "sam", text: "现在走。", gapMs: 100 }
  ];
  const revision = { lines };
  const shot = { revisions: [revision], selectedSpeech: { a: "old-a", b: "b", d: "d" } };
  const source = { durationMs: 3000 };
  const media = id => ({ slot: "speech", durationMs: 500, id });
  const plan = () => planDialogueLipSync(shot, source, media);
  assert.deepEqual(plan().map(({ startMs, basis }) => [startMs, basis]), [[150, "speech"], [870, "speech"], [null, null], [null, null]]);
  revision.subtitles = [
    { text: "去车站！", startMs: 200, endMs: 800 },
    { text: "再等等", startMs: 900, endMs: 1600 },
    { text: "再等等！", startMs: 1630, endMs: 2300 },
    { text: "现在走", startMs: 2400, endMs: 2600 }
  ];
  assert.deepEqual(plan().map(row => row.startMs), [200, null, null, null]);
  assert.equal(plan()[0].basis, "subtitle");
  assert.match(plan()[1].reason, /重复/);
  assert.match(plan()[3].reason, /超过/);

  const left = { left: 8, top: 12, right: 45, bottom: 55 };
  const a = { lineId: "a", startMs: 200, voiceId: "old-a", faceBox: left };
  const b = { lineId: "b", startMs: 1200, voiceId: "b", faceBox: left };
  assert.deepEqual(prepareDialogueCues([b, a], shot, source, media).map(t => t.startMs), [200, 1200]);
  assert.throws(() => prepareDialogueCues([a, a], shot, source, media), /重复/);
  assert.throws(() => prepareDialogueCues([a, { ...b, startMs: 699 }], shot, source, media), /重叠/);
  assert.throws(() => prepareDialogueCues([a, { ...b, faceBox: undefined }], shot, source, media), /框选/);
  assert.throws(() => prepareDialogueCues([{ ...a, faceBox: undefined }], shot, source, media), /框选/);
  assert.throws(() => prepareDialogueCues([{ ...a, voiceId: "different" }], shot, source, media), /配音已变化/);
  assert.throws(() => prepareDialogueCues([{ ...b, startMs: 2501 }], shot, source, media), /超出原视频/);
});

test("director room previews turns, rejects overlap before inference and assembles separate speakers", async t => {
  const dir = await mkdtemp(join(tmpdir(), "storypilot-lip-turns-"));
  const path = name => join(dir, name);
  const ff = (...args) => execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-filter_threads", "1", ...args
  ]);
  ff("-f", "lavfi", "-i", "color=gray:s=160x120:d=3:r=30", "-f", "lavfi", "-i",
    "sine=frequency=440:duration=3", "-c:v", "libx264", "-c:a", "aac", path("scene.mp4"));
  for (const [name, frequency] of [["a", 660], ["b", 880]]) {
    ff("-f", "lavfi", "-i", "sine=frequency=" + frequency + ":duration=0.6", path(name + ".wav"));
  }

  const log = path("inference.log"), checkpoint = path("checkpoint");
  await writeFile(checkpoint, "");
  const stub = [
    "const { execFileSync } = require('node:child_process');",
    "const { appendFileSync } = require('node:fs');",
    "const args=process.argv.slice(2);const arg=key=>args[args.indexOf(key)+1];",
    "appendFileSync(" + JSON.stringify(log) + ",'inference\\n');",
    "execFileSync(process.env.STORYPILOT_FFMPEG || 'ffmpeg',['-v','error','-y','-i',arg('--face'),",
    "'-vf','drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill','-an','-c:v','libx264',arg('--outfile')]);"
  ].join("\n");
  await writeFile(path("inference.py"), stub);
  for (const [name, value] of Object.entries({
    STORYPILOT_LIP_EXEC: undefined,
    STORYPILOT_LIP_PYTHON: process.execPath,
    STORYPILOT_WAV2LIP_DIR: dir,
    STORYPILOT_WAV2LIP_CHECKPOINT: checkpoint
  })) {
    const old = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }

  const app = createApp({ dbPath: ":memory:", mediaDirectory: dir, workerInterval: 0,
    provider: { ready: false, supports: () => false }, model: { info: { ready: false } } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function request(url, data, status = 200) {
    const form = data instanceof FormData;
    const response = await fetch(origin + url, data && {
      method: "POST", headers: form ? {} : { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: form ? data : JSON.stringify(data)
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }

  const project = await request("/api/projects/from-script", { title: "站台", scriptText: "去车站。再等等！" }, 201);
  const prefix = "/api/projects/" + project.project.id, prod = prefix + "/production", ep = prod + "/episodes/" + project.episodeId;
  const room = prefix + "/studio/" + project.episodeId;
  let board = await request(ep);
  const revision = () => ({ baseEpisodeRevisionId: board.episodeRevisionId });
  const cast = [];
  for (const name of ["老周", "小陈"]) {
    cast.push((await request(ep + "/assets", { ...revision(), category: "character", name }, 201)).asset.id);
    board = await request(ep);
  }
  const dialogue = ["去车站。", "再等等！"];
  board = await request(ep + "/shot-edits", { ...revision(), operations: [{ op: "insert", fields: {
    title: "站台", action: "两人停在站台", durationMs: 3000,
    lines: cast.map((speakerAssetId, i) => ({ speakerAssetId, text: dialogue[i], gapMs: 100 }))
  } }] });
  const shotId = board.order[0], shot = prod + "/shots/" + shotId;
  const lines = board.shots[shotId].revision.lines;

  async function select(slot, targetId, name, type, lineId) {
    const data = new FormData();
    for (const [key, value] of Object.entries({ ...revision(), slot, targetId })) data.set(key, value);
    data.set("file", new Blob([await readFile(path(name))], { type }), name);
    const media = await request(ep + "/uploads", data, 201);
    board = await request(shot + "/selection", { ...revision(), episodeId: project.episodeId,
      slot, mediaVersionId: media.id, ...(lineId ? { lineId } : {}) });
    return media.id;
  }
  const video = await select("video", shotId, "scene.mp4", "video/mp4");
  const a = await select("speech", lines[0].id, "a.wav", "audio/wav", lines[0].id);
  const b = await select("speech", lines[1].id, "b.wav", "audio/wav", lines[1].id);

  const payload = () => ({ ...revision(), source: video, shotId });
  const tentative = await request(room + "/lip-plan", payload());
  assert.deepEqual(tentative.turns.map(row => [row.startMs, row.basis]), [[100, "speech"], [800, "speech"]]);
  board = await request(shot + "/subtitles", { ...revision(), episodeId: project.episodeId,
    subtitles: [{ startMs: 200, endMs: 850, text: dialogue[0] }, { startMs: 1500, endMs: 2230, text: dialogue[1] }] });
  const plan = await request(room + "/lip-plan", payload());
  assert.deepEqual(plan.turns.map(row => [row.startMs, row.basis]), [[200, "subtitle"], [1500, "subtitle"]]);
  const turns = [
    { lineId: lines[0].id, voiceId: a, startMs: 200, faceBox: { left: 10, top: 20, right: 60, bottom: 80 } },
    { lineId: lines[1].id, voiceId: b, startMs: 1500, faceBox: { left: 80, top: 20, right: 140, bottom: 80 } }
  ];
  await request(room + "/ensemble", { ...payload(), cues: [turns[0], { ...turns[1], startMs: 600 }] }, 400);
  await request(room + "/ensemble", { ...payload(), cues: [turns[0], { ...turns[1], faceBox: { left: 1, top: 1, right: 200, bottom: 80 } }] }, 400);
  await assert.rejects(readFile(log), { code: "ENOENT" });

  let result;
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin + "/studio?" + new URLSearchParams({ project: project.project.id, episode: project.episodeId, tab: "对白口型" }));
    const rows = page.locator("[data-lip-turn]");
    await rows.nth(1).waitFor();
    for (const [i, turn] of turns.entries()) {
      const row = rows.nth(i);
      assert.equal(await row.getByLabel("起点（毫秒）").inputValue(), String(turn.startMs));
      await row.getByRole("button", { name: "定位并框选说话人" }).click();
      const canvas = page.locator("#lipFaceFrame");
      await canvas.waitFor({ state: "visible" });
      const dimensions = await canvas.boundingBox();
      const { left, top, right, bottom } = turn.faceBox;
      await page.mouse.move(dimensions.x + dimensions.width * left / 160, dimensions.y + dimensions.height * top / 120);
      await page.mouse.down();
      await page.mouse.move(dimensions.x + dimensions.width * right / 160, dimensions.y + dimensions.height * bottom / 120, { steps: 4 });
      await page.mouse.up();
      assert.equal(await row.getByLabel("脸框（左、上、右、下）").inputValue(), [left, top, right, bottom].join(","));
    }
    const submitted = page.waitForResponse(r => r.url().endsWith("/ensemble"));
    await page.getByRole("button", { name: "生成整镜口型候选" }).click();
    const response = await submitted;
    result = await response.json();
    assert.equal(response.status(), 200, JSON.stringify(result));
    await page.getByRole("button", { name: "采用此候选" }).waitFor();
  } else {
    result = await request(room + "/ensemble", { ...payload(), cues: [...turns].reverse() });
  }
  assert.equal(result.slot, "video");
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 2);
  const rendered = await fetch(origin + prod + "/media/" + result.id + "/content");
  assert.equal(rendered.status, 200);
  await writeFile(path("verification.mp4"), Buffer.from(await rendered.arrayBuffer()));

  function blue(at, x) {
    const rgb = ff("-ss", String(at), "-i", path("verification.mp4"), "-frames:v", "1", "-vf",
      "crop=12:12:" + x + ":36,scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1");
    return rgb[2] > rgb[0] + 80;
  }
  assert.deepEqual([blue(0.4, 30), blue(0.4, 100), blue(1.7, 30), blue(1.7, 100)], [true, false, false, true]);
  assert.deepEqual([blue(0.1, 30), blue(1.05, 30), blue(2.35, 100)], [false, false, false]);

  const pcm = ff("-i", path("verification.mp4"), "-map", "0:a:0", "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1");
  function tone(at) {
    let flips = 0;
    for (let sample = Math.round(at * 16000); sample < Math.round(at * 16000) + 1600; sample++) {
      if (pcm.readInt16LE(sample * 2) < 0 && pcm.readInt16LE(sample * 2 + 2) >= 0) flips++;
    }
    return Math.round(flips * 10);
  }
  for (const [time, frequency] of [[0.07, 440], [0.35, 660], [0.95, 440], [1.65, 880], [2.3, 440]]) {
    assert.ok(Math.abs(tone(time) - frequency) <= 20, "incorrect audible turn at " + time);
  }
  assert.ok(Math.abs(pcm.length / 32000 - 3) < 0.06);
});


test("tracker holds the last reliable region and stops on sustained loss", async t => {
  const dir = await mkdtemp(join(tmpdir(), "storypilot-lip-track-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "cut.mp4");
  execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=black:s=160x120:d=2:r=30",
    "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,0.8)'", "-c:v", "libx264", file
  ]);
  await assert.rejects(trackBox(file, { left: 10, top: 20, right: 60, bottom: 80 }, 160, 120), /无法持续跟踪/);
});

