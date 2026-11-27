import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/server.mjs";

const javaReady = Boolean(process.env.STORYPILOT_TIMELINE_URL && process.env.STORYPILOT_TIMELINE_GATEWAY_KEY);
const ffmpeg = process.env.STORYPILOT_FFMPEG || "ffmpeg";
const ffprobe = process.env.STORYPILOT_FFPROBE || "ffprobe";
const ff = (...args) => execFileSync(ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", ...args]);

test("a mixed rough cut opens as three editable four-track clips and keeps changes when footage arrives", { skip: !javaReady }, async t => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-rough-handoff-"));
  const app = createApp({ dbPath: join(folder, "storypilot.sqlite"), workerInterval: 0,
    mediaDirectory: folder, model: { info: { ready: false } }, provider: { ready: false } });
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); await rm(folder, { recursive: true, force: true }); });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const base = "http://127.0.0.1:" + app.server.address().port;
  async function request(path, data, { method, status, key } = {}) {
    const multipart = data instanceof FormData;
    const response = await fetch(base + path, data === undefined ? {} : { method: method ?? "POST",
      headers: multipart ? {} : { "Content-Type": "application/json", "Idempotency-Key": key ?? randomUUID() },
      body: multipart ? data : JSON.stringify(data) });
    const text = await response.text();
    if (status) assert.equal(response.status, status, text);
    else assert.ok(response.ok, text || String(response.status));
    return JSON.parse(text);
  }

  const { project, episodeId } = await request("/api/projects/from-script", {
    title: "粗剪交接回归", scriptText: "从已有文字新建。"
  });
  const production = "/api/projects/" + project.id + "/production";
  const episode = production + "/episodes/" + episodeId;
  const timeline = episode + "/timeline";
  const tasks = production + "/tasks/";
  let board = await request(episode);
  const based = input => ({ episodeId, baseEpisodeRevisionId: board.episodeRevisionId, ...input });
  board = await request(episode + "/shot-edits", based({ operations: [
    { op: "insert", fields: { title: "动态", action: "红色原片", durationMs: 510, audioMode: "original",
      subtitles: [{ text: "前一句", startMs: 42, endMs: 501 }, { text: "尾端字幕", startMs: 501, endMs: 510 }] } },
    { op: "insert", fields: { title: "静帧", action: "绿底", durationMs: 510, subtitles: [{ text: "静帧字幕", startMs: 100, endMs: 400 }] } },
    { op: "insert", fields: { title: "占位", action: "等待交付", durationMs: 510 } }
  ] }));
  const [motion, still, placeholder] = board.order;
  const raw = join(folder, "raw.mp4"), image = join(folder, "still.png");
  ff("-f", "lavfi", "-i", "color=red:s=180x320:r=30:d=1", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", raw);
  ff("-f", "lavfi", "-i", "color=lime:s=180x320", "-frames:v", "1", "-threads", "1", image);
  async function select(shotId, slot, file, mime) {
    const form = new FormData();
    for (const [key, value] of Object.entries(based({ slot, targetId: shotId }))) form.set(key, value);
    form.set("file", new Blob([await readFile(file)], { type: mime }), file.split(/[\\/]/).at(-1));
    const media = await request(episode + "/uploads", form);
    board = await request(production + "/shots/" + shotId + "/selection", based({ slot, mediaVersionId: media.id }));
    return media.id;
  }
  const originalId = await select(motion, "video", raw, "video/mp4");
  const stillId = await select(still, "frame", image, "image/png");

  const legacy = await request(timeline);
  assert.equal(legacy.snapshot.timeline.clips.length, 1);
  const { id } = await request(episode + "/rough-cuts", based({}));
  await app.production.runOne(true);
  const job = await request(tasks + id);
  assert.equal(job.state, "succeeded", job.error);
  const stored = JSON.parse(app.db.prepare("SELECT doc FROM production_tasks WHERE id = ?").get(id).doc);

  // A controlled local take represents already-rendered temporary speech. The
  // importer must reuse the completed soundtrack, without a second TTS call.
  const isolatedTake = "local-take.mp4";
  ff("-i", join(folder, stored.filename), "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=0.3",
    "-filter_complex", "[1:a]adelay=610:all=1[take];[0:a][take]amix=inputs=2:duration=first:normalize=0[audio]",
    "-map", "0:v:0", "-map", "[audio]", "-map", "0:s:0", "-c:v", "copy", "-c:s", "copy", "-c:a", "aac", join(folder, isolatedTake));
  stored.filename = isolatedTake;
  stored.input.manifest.shots[1].speech = [{ text: "静帧字幕", startMs: 100, endMs: 400 }];
  app.db.prepare("UPDATE production_tasks SET doc=? WHERE id=?").run(JSON.stringify(stored), id);

  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    const page = await browser.newPage();
    await page.goto(base + "/?" + new URLSearchParams({ project: project.id, episode: episodeId }));
    await page.locator("#task-" + id).getByRole("button", { name: "播放有声粗剪" }).click();
    await page.getByRole("button", { name: "在四轨继续剪辑" }).click();
    await page.waitForURL("**/timeline?**");
  }
  const importRough = () => request(timeline + "/rough-cut", { taskId: id });
  const [a, b] = await Promise.all([importRough(), importRough()]);
  assert.equal(a.snapshot.timelineRevisionId, b.snapshot.timelineRevisionId);
  assert.notEqual(a.snapshot.timelineRevisionId, legacy.snapshot.timelineRevisionId);
  const workspace = await request(timeline);
  assert.equal(workspace.missingShots, 0);
  const tracks = a.snapshot.timeline;
  assert.deepEqual(tracks.clips.map(row => row.sourceOutFrame), [15, 16, 15]);
  assert.equal(a.snapshot.durationFrames, 46);
  assert.deepEqual(tracks.clips.map(row => workspace.shotIds[row.shotRevisionId]), [motion, still, placeholder]);
  assert.deepEqual(tracks.cues.map(row => [row.startMs, row.endMs, row.text]), [[42, 466, "前一句"], [466, 500, "尾端字幕"], [110, 410, "静帧字幕"]]);
  assert.equal(tracks.dialogue.length, 2);
  assert.deepEqual(tracks.dialogue.map(row => [row.offsetSamples, row.trimSamples]), [[0, 24000], [5280, 14400]]);
  const media = app.db.prepare("SELECT filename,input FROM production_media WHERE id=?");
  const first = media.get(tracks.clips[0].videoVersionId), second = media.get(tracks.clips[1].videoVersionId);
  assert.equal(JSON.parse(first.input).rough.sourceVideoId, originalId);
  assert.equal(JSON.parse(second.input).rough.imageVersionId, stillId);
  for (const [i, clip] of tracks.clips.entries()) {
    const file = join(folder, media.get(clip.videoVersionId).filename);
    const length = execFileSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", file]);
    assert.equal(Number(length), [15, 16, 15][i]);
  }
  const takeId = tracks.dialogue[1].audioVersionId;
  const take = media.get(takeId);
  assert.equal(JSON.parse(take.input).take, "rehearsal");
  const wave = await readFile(join(folder, take.filename));
  assert.equal(wave.readUInt32LE(24), 48000);
  assert.equal(wave.readUInt32LE(40), 14400 * 2);
  assert.ok(wave.subarray(44).some(byte => byte !== 0));
  assert.equal((await fetch(base + production + "/media/" + takeId + "/content")).status, 200);

  const exports = timeline + "/exports";
  const exportJob = await request(exports, { timelineRevisionId: a.snapshot.timelineRevisionId, height: 1280, burnCaptions: false });
  await app.production.runOne(true);
  const finished = await request(exports + "/" + exportJob.id);
  assert.equal(finished.state, "succeeded", finished.error);
  const mp4 = await fetch(base + exports + "/" + exportJob.id + "/mp4");
  assert.equal(mp4.status, 200);
  const exported = join(folder, "four-track.mp4");
  await writeFile(exported, Buffer.from(await mp4.arrayBuffer()));
  const outputFrames = execFileSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", exported]);
  assert.equal(Number(outputFrames), 46);
  const srt = await fetch(base + exports + "/" + exportJob.id + "/srt");
  assert.equal(srt.status, 200);
  const captions = await srt.text();
  assert.match(captions, /00:00:00,066 --> 00:00:00,466\s+前一句/);
  assert.match(captions, /00:00:00,466 --> 00:00:00,500\s+尾端字幕/);
  assert.match(captions, /静帧字幕/);
  const exportTask = JSON.parse(app.db.prepare("SELECT doc FROM production_tasks WHERE id=?").get(exportJob.id).doc);
  assert.equal(exportTask.input.manifest.sources.find(item => item.id === takeId).derivedFrom.taskId, id);

  const cue = { ...tracks.cues.find(cue => cue.clipId === tracks.clips[1].clipId), text: "四轨更新后的字幕" };
  const edited = await request(timeline, { baseEpisodeRevisionId: a.snapshot.episodeRevisionId,
    baseTimelineRevisionId: a.snapshot.timelineRevisionId,
    commands: [{ type: "setCue", cueId: cue.cueId, cue }] }, { method: "PATCH" });
  assert.equal((await importRough()).snapshot.timelineRevisionId, edited.timelineRevisionId);
  const latest = await select(still, "video", raw, "video/mp4");
  assert.equal((await request(timeline)).snapshot.timelineRevisionId, edited.timelineRevisionId);
  const reconcile = { base: edited.timelineRevisionId, source: board.episodeRevisionId };
  const changes = await request(timeline + "/reconcile", reconcile);
  assert.deepEqual(changes.changed.map(row => [row.clipId, row.to]), [[tracks.clips[1].clipId, latest]]);
  const adopted = await request(timeline + "/reconcile", { ...reconcile, confirm: true });
  assert.equal(adopted.timeline.clips[0].videoVersionId, tracks.clips[0].videoVersionId);
  assert.equal(adopted.timeline.clips[1].videoVersionId, latest);
  assert.equal(adopted.timeline.clips[1].sourceOutFrame, 16);
  assert.equal(adopted.timeline.clips[2].videoVersionId, tracks.clips[2].videoVersionId);
  assert.equal(adopted.timeline.cues.find(row => row.cueId === cue.cueId).text, cue.text);
  assert.deepEqual(adopted.timeline.dialogue, tracks.dialogue);
  const alternate = await request(episode + "/rough-cuts", based({}));
  await app.production.runOne(true);
  assert.equal((await request(tasks + alternate.id)).state, "succeeded");
  const blocked = await request(timeline + "/rough-cut", { taskId: alternate.id }, { status: 409 });
  assert.equal(blocked.error, "rough_timeline_already_edited");
  assert.equal((await request(timeline)).snapshot.timelineRevisionId, adopted.timelineRevisionId);
});
