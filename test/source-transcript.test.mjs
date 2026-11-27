import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/server.mjs";
import { createSourceTranscriber, parseTranscriptSrt } from "../src/production/source-transcript.mjs";

const execute = promisify(execFile);
const cueText = "车票在这里。";
const known = [
  { startMs: 120, endMs: 820, text: cueText },
  { startMs: 1600, endMs: 2210, text: cueText }
];
const fixtureSrt = "1\r\n00:00:00,120 --> 00:00:00,820\r\n" + cueText +
  "\r\n\r\n2\r\n00:00:01,600 --> 00:00:02,210\r\n" + cueText + "\r\n";

test("SRT parser keeps source timestamps, Unicode and repeated lines", () => {
  assert.deepEqual(parseTranscriptSrt("\uFEFF" + fixtureSrt, 3000), known);
  assert.deepEqual(parseTranscriptSrt(fixtureSrt, 2000), [known[0], {...known[1], endMs: 2000}]);
  assert.deepEqual(parseTranscriptSrt(fixtureSrt, 1000), [known[0]]);
  assert.deepEqual(parseTranscriptSrt("", 1000), []);
  assert.throws(() => parseTranscriptSrt(fixtureSrt.replace("00:00:00,820", "00:00:00,010"), 3000),
    error => error.code === "invalid_transcript");
  assert.throws(() => parseTranscriptSrt((fixtureSrt + "\r\n").repeat(70), 5000),
    error => error.code === "transcript_too_long");
});

test("transcription distinguishes engine setup from video with no audio track", async t => {
  const unavailable = createSourceTranscriber({});
  assert.equal(unavailable.ready, false);
  await assert.rejects(unavailable.transcribe("unused.mp4", 1000), { code: "transcript_unavailable" });

  const directory = await mkdtemp(join(tmpdir(), "storypilot-silent-source-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const silent = join(directory, "silent.mp4");
  const ffmpeg = process.env.STORYPILOT_FFMPEG || "ffmpeg";
  await execute(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=160x160:r=30:d=1", "-an", "-c:v", "libx264", silent]);
  const transcriber = createSourceTranscriber({
    ...process.env, STORYPILOT_WHISPER_BIN: "never-called", STORYPILOT_WHISPER_MODEL: "model"
  }, (program, args, options) => {
    assert.equal(program, ffmpeg);
    return execute(program, args, options);
  });
  await assert.rejects(transcriber.transcribe(silent, 1000), { code: "unreadable_source_audio" });
});

test("uploaded source is transcribed locally, then edits and dialogue-cut use saved cues", async t => {
  const directory = await mkdtemp(join(tmpdir(), "storypilot-source-transcript-"));
  const engine = "local-whisper-test-fixture";
  let calls = 0, lastAudio, browser;
  let enterEngine, releaseEngine;
  const transcriber = createSourceTranscriber({
    ...process.env, STORYPILOT_WHISPER_BIN: engine, STORYPILOT_WHISPER_MODEL: "fixture-weights.bin",
    STORYPILOT_WHISPER_LANGUAGE: "zh"
  }, async (file, args, options) => {
    if (file !== engine) return execute(file, args, options);
    calls++;
    lastAudio = args[args.indexOf("-f") + 1];
    const wav = await readFile(lastAudio);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.ok(wav.length > 32000);
    assert.equal(args[args.indexOf("-l") + 1], "zh");
    if (enterEngine) {
      enterEngine();
      await new Promise(resolve => { releaseEngine = resolve; });
    }
    const output = args[args.indexOf("-of") + 1];
    await writeFile(output + ".srt", fixtureSrt, "utf8");
    return { stdout: "", stderr: "" };
  });
  const app = createApp({ dbPath: join(directory, "project.sqlite"), workerInterval: 0,
    sourceTranscriber: transcriber, provider: { ready: false }, model: { info: { ready: false } } });
  t.after(async () => {
    releaseEngine?.();
    await browser?.close();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function request(path, body, headers) {
    const json = body && !(body instanceof FormData);
    const response = await fetch(origin + path, body ? {
      method: "POST", headers: { ...(json ? { "Content-Type": "application/json" } : {}), ...headers },
      body: json ? JSON.stringify(body) : body
    } : {});
    return { status: response.status, value: await response.json() };
  }
  const form = new FormData();
  const bytes = await readFile(new URL("./fixtures/motion-source.mp4", import.meta.url));
  form.set("file", new Blob([bytes], { type: "video/mp4" }), "source.mp4");
  const intake = await request("/api/projects/from-video", form, { "Idempotency-Key": randomUUID() });
  assert.equal(intake.status, 201, JSON.stringify(intake.value));
  const { projectId, episodeId, shotId } = intake.value;
  const path = "/api/projects/" + projectId + "/production";
  const episodePath = path + "/episodes/" + episodeId;
  const shotPath = path + "/shots/" + shotId;
  const transcript = shotPath + "/source-transcript";
  const subtitles = shotPath + "/subtitles";
  const episode = (await request(episodePath)).value;
  const { video } = episode.shots[shotId].selected;
  const payload = { episodeId, baseEpisodeRevisionId: episode.episodeRevisionId, videoVersionId: video };
  assert.equal((await request(transcript, { ...payload, videoVersionId: randomUUID() })).status, 409);
  const pair = await Promise.all([request(transcript, payload), request(transcript, payload)]);
  assert.deepEqual(pair, [pair[0], pair[0]]);
  assert.equal(pair[0].status, 202);
  assert.equal(pair[0].value.job.state, "queued");
  assert.equal(calls, 0);
  await app.production.runOne(true);
  assert.equal(calls, 1);
  await assert.rejects(stat(lastAudio), { code: "ENOENT" });
  const downloaded = await request(transcript + "?episodeId=" + episodeId);
  assert.equal(downloaded.value.job.state, "succeeded", downloaded.value.job.error);
  assert.deepEqual(downloaded.value.job.subtitles, known);
  const before = (await request(subtitles + "?episodeId=" + episodeId)).value;
  assert.deepEqual(before.subtitles, []);
  assert.equal(before.videoVersionId, video);
  assert.equal(before.episodeRevisionId, episode.episodeRevisionId);

  let saved;
  if (process.env.STORYPILOT_QA_STUDIO_BROWSER === "1") {
    const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    const page = await browser.newPage();
    await page.goto(origin + "/?" + new URLSearchParams({ project: projectId, episode: episodeId, shot: shotId }));
    await page.getByRole("button", { name: "字幕与对白搜索" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "用转写草稿替换表单字幕" }).click();
    await dialog.getByRole("searchbox", { name: "搜索对白" }).fill("车票");
    assert.equal(await dialog.getByRole("button", { name: /车票在这里/u }).count(), 2);
    await dialog.getByRole("button", { name: "00:01.600 · 车票在这里。" }).click();
    await page.waitForFunction(() => Math.abs(document.querySelector("dialog[open] video").currentTime - 1.6) < 0.05);
    const saving = page.waitForResponse(response => response.url().endsWith("/subtitles") && response.status() === 200);
    await dialog.getByRole("button", { name: "保存字幕", exact: true }).click();
    saved = await (await saving).json();
  } else {
    const response = await request(subtitles, { ...payload, subtitles: known });
    assert.equal(response.status, 200, JSON.stringify(response.value));
    saved = response.value;
  }
  const updated = { ...payload, baseEpisodeRevisionId: saved.episodeRevisionId };
  assert.equal((await request(subtitles, { ...payload, subtitles: [] })).status, 409);
  const choice = await request(shotPath + "/rough-closeup-preview", {
    ...updated, instruction: "说完“车票在这里”之后切右侧特写"
  });
  assert.equal(choice.status, 200);
  assert.equal(choice.value.action, "choose");
  assert.deepEqual(choice.value.candidates.map(cue => cue.startMs), [820, 2210]);
  const stale = await request(transcript + "?" + new URLSearchParams({ episodeId, baseEpisodeRevisionId: payload.baseEpisodeRevisionId }));
  assert.equal(stale.status, 409);

  const second = await request(transcript, updated);
  assert.equal(second.status, 202);
  const engineEntered = new Promise(resolve => { enterEngine = resolve; });
  const working = app.production.runOne(true);
  await engineEntered;
  const revised = await request(subtitles, { ...updated, subtitles: [{ ...known[0], text: "车票已收好。" }] });
  releaseEngine();
  await working;
  assert.equal(revised.status, 200);
  const staleTask = (await request(path + "/tasks/" + second.value.job.id)).value;
  assert.equal(staleTask.state, "failed");
  assert.match(staleTask.error, /剧集已更新/u);
  const current = (await request(subtitles + "?episodeId=" + episodeId)).value;
  assert.deepEqual(current.subtitles.map(cue => cue.text), ["车票已收好。"]);
  assert.equal(calls, 2);
});
