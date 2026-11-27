import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/server.mjs";

test("the director client confirms anchored speaker evidence and resolves overlapping timing before rendering", async t => {
  const dir = await mkdtemp(join(tmpdir(), "storypilot-speaker-review-"));
  const path = name => join(dir, name);
  let app, browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const ff = (...args) => execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args
  ]);
  ff("-f", "lavfi", "-i", "color=gray:s=160x120:d=3:r=30", "-c:v", "libx264", path("scene.mp4"));
  ff("-f", "lavfi", "-i", "sine=frequency=660:duration=0.6", path("voice.wav"));

  await writeFile(path("checkpoint"), "");
  await writeFile(path("inference.py"), [
    "const { copyFileSync } = require('node:fs');",
    "const part = key => process.argv[process.argv.indexOf(key)+1];",
    "copyFileSync(part('--face'), part('--outfile'));"
  ].join("\n"));
  await writeFile(path("speaker-model.cjs"), [
    "const fs = require('node:fs');",
    "const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
    "if (!fs.existsSync(input.video) || input.width !== 160 || input.height !== 120) process.exit(2);",
    "process.stdout.write(JSON.stringify({suggestions: input.windows.map((window,index)=>({",
    "  lineId:window.lineId, anchorMs:window.startMs, evidenceMs:window.startMs+100,",
    "  confidence:index===0?0.91:0.33, faceBox:{left:10,top:20,right:60,bottom:80}",
    "}))}));"
  ].join("\n"));
  for (const [name, value] of Object.entries({
    STORYPILOT_ACTIVE_SPEAKER_EXEC: process.execPath,
    STORYPILOT_ACTIVE_SPEAKER_SCRIPT: path("speaker-model.cjs"),
    STORYPILOT_LIP_EXEC: undefined,
    STORYPILOT_LIP_PYTHON: process.execPath,
    STORYPILOT_WAV2LIP_DIR: dir,
    STORYPILOT_WAV2LIP_CHECKPOINT: path("checkpoint")
  })) {
    const old = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  app = createApp({ dbPath: ":memory:", mediaDirectory: dir, workerInterval: 0,
    provider: { ready: false, supports: () => false }, model: { info: { ready: false } } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function request(url, body, code = 200) {
    const form = body instanceof FormData;
    const response = await fetch(origin + url, body && { method: "POST",
      headers: form ? {} : { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: form ? body : JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, code, JSON.stringify(result));
    return result;
  }

  const project = await request("/api/projects/from-script", { title: "站台", scriptText: "一起走。等等。" }, 201);
  const prefix = "/api/projects/" + project.project.id;
  const production = prefix + "/production";
  const episode = production + "/episodes/" + project.episodeId, room = prefix + "/studio/" + project.episodeId;
  let board = await request(episode);
  const base = () => ({ baseEpisodeRevisionId: board.episodeRevisionId });
  const cast = [];
  for (const name of ["导演甲", "导演乙"]) {
    cast.push((await request(episode + "/assets", { ...base(), category: "character", name }, 201)).asset.id);
    board = await request(episode);
  }
  board = await request(episode + "/shot-edits", { ...base(), operations: [{ op: "insert", fields: {
    title: "站台", action: "两人对话", durationMs: 3000,
    lines: cast.map((speakerAssetId, i) => ({ speakerAssetId, text: ["一起走。", "等等。"][i], gapMs: 100 }))
  } }] });
  const shotId = board.order[0], shot = production + "/shots/" + shotId;
  const lines = board.shots[shotId].revision.lines;
  async function select(slot, targetId, name, mime, lineId) {
    const data = new FormData();
    for (const [key, value] of Object.entries({ ...base(), slot, targetId })) data.set(key, value);
    data.set("file", new Blob([await readFile(path(name))], { type: mime }), name);
    const entry = await request(episode + "/uploads", data, 201);
    board = await request(shot + "/selection", { ...base(), episodeId: project.episodeId, slot, lineId, mediaVersionId: entry.id });
    return entry.id;
  }
  const source = await select("video", shotId, "scene.mp4", "video/mp4");
  const vo = [];
  for (const { id } of lines) vo.push(await select("speech", id, "voice.wav", "audio/wav", id));
  const payload = () => ({ ...base(), shotId, source });
  const plan = await request(room + "/lip-plan", payload());
  assert.equal(plan.activeSpeakerReady, true);
  const windows = plan.turns.map((turn, index) => ({ lineId: turn.lineId, voiceId: vo[index], startMs: turn.startMs }));
  const suggestions = await request(room + "/lip-speakers", { ...payload(), cues: windows });
  const [suggestion, fallback] = suggestions.suggestions;
  assert.equal(suggestion.status, "suggested");
  assert.equal(suggestion.evidenceMs, 200);
  assert.equal(fallback.status, "unresolved");
  assert.equal(fallback.faceBox, undefined);
  await request(room + "/ensemble", { ...payload(), cues: [{
    ...windows[0], startMs: 103, faceBox: suggestion.faceBox, speakerReviewId: suggestions.id
  }] }, 400);

  let result, adopted;
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    const page = await browser.newPage();
    const studio = "/studio?" + new URLSearchParams({ project: project.project.id, episode: project.episodeId,
      shot: shotId, panel: "dialogue" });
    await page.goto(origin + studio);
    const rows = page.locator("[data-lip-turn]");
    const first = rows.first(), second = rows.nth(1);
    const render = page.getByRole("button", { name: "生成整镜口型候选" });
    await page.getByRole("button", { name: "识别说话人并提出建议" }).click();
    await first.getByText(/置信 91%/).waitFor();
    await second.getByText(/没有稳定/).waitFor();
    await first.getByRole("button", { name: "回看说话证据" }).click();
    await page.waitForFunction(() => Math.abs(document.querySelector("#lipSource video").currentTime-0.2)<0.025);
    await first.getByRole("button", { name: "预览建议脸框" }).click();
    await page.locator("#lipFaceFrame").waitFor();
    const faceLabel = "脸框（左、上、右、下）";
    assert.equal(await first.getByLabel(faceLabel).inputValue(), "");
    await first.getByRole("button", { name: "采用建议脸框" }).click();
    assert.equal(await first.getByLabel(faceLabel).inputValue(), "10,20,60,80");

    const offset = second.getByLabel("起点（毫秒）");
    await offset.fill("400");
    await page.getByText(/2 句对白重叠/).waitFor();
    assert.equal(await render.isDisabled(), true);
    await second.getByLabel(faceLabel).fill("80,20,140,80");
    await page.getByRole("button", { name: "错开已选重叠对白" }).click();
    assert.equal(await offset.inputValue(), "700");
    assert.equal(await second.getByLabel(faceLabel).inputValue(), "");
    await second.getByLabel(faceLabel).fill("80,20,140,80");
    const response = page.waitForResponse(r => r.url().endsWith("/ensemble"));
    await render.click();
    const produced = await response;
    result = await produced.json();
    assert.equal(produced.status(), 200, JSON.stringify(result));
    await page.getByRole("button", { name: "采用此候选" }).waitFor();
    await page.reload();
    await page.getByText("已确认 1 句说话人证据").waitFor();
    const adopting = page.waitForResponse(r => r.url().endsWith("/adopt-lip"));
    await page.getByRole("button",{name:"采用此候选"}).click();
    const adoption = await adopting;
    adopted = await adoption.json();
    assert.equal(adoption.status(), 200, JSON.stringify(adopted));
    assert.match(await page.getByRole("link", {name:"返回剧集"}).getAttribute("href"), new RegExp("shot="+shotId));
  } else {
    result = await request(room + "/ensemble", { ...payload(), cues: [
      { ...windows[0], faceBox: suggestion.faceBox, speakerReviewId: suggestions.id },
      { ...windows[1], startMs: 700, faceBox: { left: 80, top: 20, right: 140, bottom: 80 } }
    ] });
    adopted = await request(room + "/adopt-lip", { ...base(), shotId, candidateId: result.id });
  }
  assert.equal(adopted.videoId, result.id);
  const confirmed = (await request(episode)).shots[shotId];
  assert.equal(confirmed.selected.video, result.id);
  assert.equal(confirmed.revision.audioMode, "original");
  assert.deepEqual(confirmed.revision.subtitles.map(row => [row.startMs,row.endMs]), [[100,700],[700,1300]]);
  const studio = await request(room + "/state");
  const candidate = studio.notes.find(note => note.kind === "candidate" && note.mediaId === result.id);
  assert.ok(candidate.cues[0].speakerReviewId);
  assert.equal(candidate.cues[0].evidenceMs, 200);
  assert.equal(candidate.cues[1].speakerReviewId, undefined);
  assert.equal(candidate.cues[1].startMs, 700);
});
