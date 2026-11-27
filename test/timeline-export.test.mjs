import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeComposition, outputName, timelineExportSettings, timelineSrt } from "../src/production/timeline-composition.mjs";
import { repairedComposition } from "../src/production/timeline-repair.mjs";
import { createFiles } from "../src/production/media.mjs";
import { createTimelineRenderer } from "../src/production/timeline-render.mjs";

const ffmpeg = process.env.STORYPILOT_FFMPEG || "ffmpeg";
const ffprobe = process.env.STORYPILOT_FFPROBE || "ffprobe";
const ready = [ffmpeg, ffprobe].every(name => spawnSync(name, ["-version"], { stdio: "ignore" }).status === 0);
const ff = (...args) => execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 8 * 1024 * 1024 });
const fixture = [
  { id: "red", episodeId: "episode", kind: "video", slot: "video", filename: "red.mp4", length: 90 },
  { id: "blue", episodeId: "episode", kind: "video", slot: "video", filename: "blue.mp4", length: 90 },
  { id: "voice", episodeId: "episode", kind: "audio", slot: "speech", filename: "voice.wav", length: 24000 },
  { id: "music", episodeId: "episode", kind: "audio", slot: "music", filename: "music.wav", length: 28800 }
];
const media = id => fixture.find(item => item.id === id);
const snapshot = { episodeRevisionId: "draft", timelineRevisionId: "revision", hash: "canonical",
  timeline: { clips: [
    { clipId: "second", videoVersionId: "blue", sourceInFrame: 7, sourceOutFrame: 60, originalAudio: "source" },
    { clipId: "first", videoVersionId: "red", sourceInFrame: 5, sourceOutFrame: 35, originalAudio: "mute" },
    { clipId: "third", videoVersionId: "red", sourceInFrame: 35, sourceOutFrame: 58, originalAudio: "mute" }
  ], dialogue: [{ clipId: "first", audioVersionId: "voice", offsetSamples: 4800, sourceInSamples: 0, trimSamples: 24000, gain: 100 }],
  cues: [{ clipId: "first", startMs: 197, endMs: 800, text: "测试字幕" },
    { clipId: "first", startMs: 700, endMs: 950, text: "字幕二" }],
  music: [{ audioVersionId: "music", startSamples: 9600, sourceInSamples: 4800, durationSamples: 120000,
    loop: true, gain: 50, muted: false }], originalGain: 75 } };
const manifest = makeComposition(snapshot, fixture, { id: "episode", projectId: "project", title: "测试", shots: {} },
  "导出验收", 1, media, { height: 1280, burnCaptions: true });

test("four-track output presets preserve portrait defaults and validate landscape dimensions", () => {
  assert.deepEqual(timelineExportSettings({}), { aspectRatio: "9:16", height: 1920, burnCaptions: true, transition: "cut" });
  assert.deepEqual(timelineExportSettings({ aspectRatio: "16:9" }), { aspectRatio: "16:9", height: 1080, burnCaptions: true, transition: "cut" });
  assert.throws(() => timelineExportSettings({ aspectRatio: "16:9", height: 1920 }), /分辨率与导出画幅不匹配/);
  assert.throws(() => timelineExportSettings({ aspectRatio: "4:3" }), /导出规格无效/);
  assert.throws(() => timelineExportSettings({ transition: "missing" }), /导出规格无效/);
  assert.equal(timelineExportSettings({ transition: "timeline" }).transition, "timeline");
  const background = { id: "episode", projectId: "project", title: "测试", shots: {} };
  const wide = makeComposition(snapshot, fixture, background, "导出验收", 1, media, { aspectRatio: "16:9" });
  assert.deepEqual([wide.width, wide.height], [1920, 1080]);
  assert.match(outputName(wide, "mp4"), /1080p-横屏-含字幕\.mp4$/);
  assert.equal(outputName(manifest, "mp4"), "导出验收-第1集-vrevision-1280p-含字幕.mp4");
  const repaired = repairedComposition({ ...wide, transition: "fade-black" }, background, background, { shots: {} }, [], media);
  assert.deepEqual([repaired.width, repaired.height, repaired.aspectRatio, repaired.transition], [1920, 1080, "16:9", "fade-black"]);
});

function toneLevel(pcm, hz, time) {
  const n = 1440, start = Math.round(time * 48000);
  let real = 0, imaginary = 0;
  for (let i = 0; i < n; i++) {
    const value = pcm.readFloatLE((start + i) * 4), theta = i / 48000 * 2 * Math.PI * hz;
    real += value * Math.cos(theta);
    imaginary += value * Math.sin(theta);
  }
  return Math.hypot(real, imaginary) / n;
}

function unpack(bytes) {
  const entries = new Map();
  for (let head = 0; bytes.readUInt32LE(head) === 0x04034b50;) {
    const length = bytes.readUInt16LE(head + 26), size = bytes.readUInt32LE(head + 18);
    const start = head + 30 + length + bytes.readUInt16LE(head + 28);
    entries.set(bytes.subarray(head + 30, head + 30 + length).toString(), bytes.subarray(start, start + size));
    head = start + size;
  }
  return entries;
}

test("a frozen four-track timeline preserves cut frames, audible offsets, burned captions and ZIP provenance", { skip: !ready }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "storypilot-clip-export-"));
  try {
    const files = createFiles(folder);
    for (const { id, filename } of fixture.slice(0, 2)) {
      const audio = id === "blue" ? ["-f", "lavfi", "-i", "sine=frequency=440:d=3:r=48000", "-c:a", "aac"] : [];
      ff("-f", "lavfi", "-i", "color=c=" + id + ":s=180x320:r=30:d=3", ...audio,
        "-c:v", "libx264", "-threads", "2", "-pix_fmt", "yuv420p", files.path(filename));
    }
    ff("-f", "lavfi", "-i", "sine=frequency=880:d=0.5:r=48000", files.path("voice.wav"));
    ff("-f", "lavfi", "-i", "sine=frequency=220:d=0.6:r=48000", files.path("music.wav"));
    const renderer = createTimelineRenderer();
    const { video, upscaleCount } = await renderer.preflight(files, manifest, media);
    assert.equal(upscaleCount, 3);
    let output;
    try { output = await renderer.render(files, manifest, media, video); }
    catch (error) { assert.fail(error.cause?.stderr ?? error.cause?.message ?? error.details?.cause?.stderr ?? error.message); }
    const film = files.path(output.mp4);
    const { streams } = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_streams", "-of", "json", film]));
    assert.deepEqual(streams.map(item => item.codec_name), ["h264", "aac"]);
    assert.equal(streams[0].r_frame_rate, "30/1");
    assert.equal(streams[0].nb_frames, "106");
    assert.equal(streams[0].duration_ts, 106000);
    assert.equal(streams[0].width, 720);
    assert.equal(streams[0].height, 1280);
    const indices = [0, 52, 53, 105];
    const select = "select='" + indices.map(n => "eq(n," + n + ")").join("+") + "',scale=1:1";
    const pixels = ff("-i", film, "-vf", select, "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
    assert.equal(pixels.length, 12);
    assert.deepEqual(indices.map((_, n) => pixels[n * 3] > pixels[n * 3 + 2] ? "red" : "blue"), ["blue", "blue", "red", "red"]);
    const pcm = ff("-i", film, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1");
    const start = 53 / 30 + 0.1;
    assert.ok(toneLevel(pcm, 880, start - 0.07) < 0.004);
    assert.ok(toneLevel(pcm, 880, start + 0.07) > 0.02);
    assert.ok(toneLevel(pcm, 440, 0.7) > 0.015);
    assert.ok(toneLevel(pcm, 440, 2.9) < 0.004);
    assert.ok(toneLevel(pcm, 220, 1.42) > 0.01);
    assert.ok(toneLevel(pcm, 220, 2.9) < 0.004);
    const srt = await readFile(files.path(output.srt), "utf8");
    assert.match(srt, /00:00:01,966 --> 00:00:02,566\n测试字幕\n\n2\n00:00:02,566/);
    assert.equal(srt, timelineSrt(manifest));
    function whiteAt(time) {
      const bytes = ff("-ss", time, "-i", film, "-frames:v", "1", "-vf", "crop=iw:ih/3:0:ih*2/3",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
      let count = 0;
      for (let i = 0; i < bytes.length; i += 3) if (bytes[i] > 210 && bytes[i + 1] > 210 && bytes[i + 2] > 210) count++;
      return count;
    }
    assert.equal(whiteAt("1.93"), 0);
    assert.ok(whiteAt("2.10") > 90);
    const pack = unpack(await readFile(files.path(output.zip)));
    assert.deepEqual([...pack.keys()].sort(), ["clips/001.mp4", "clips/002.mp4", "clips/003.mp4", "dialogue/voice.wav", "manifest.json",
      "music/music.wav", "original-video/blue.mp4", "subtitles.srt"]);
    assert.equal(pack.get("subtitles.srt").toString(), srt);
    assert.equal(JSON.parse(pack.get("manifest.json")).timelineHash, snapshot.hash);
    const clean = await renderer.render(files, { ...manifest, burnCaptions: false }, media, video);
    assert.equal(await readFile(files.path(clean.srt), "utf8"), srt);
    const marked = structuredClone(snapshot);
    marked.timeline.clips[1].incomingTransition = "fade-black";
    const episode = { id: "episode", projectId: "project", title: "测试", shots: {} };
    const selected = makeComposition(marked, fixture, episode, "导出验收", 1, media,
      { height: 1280, burnCaptions: false, transition: "timeline" });
    const final = await renderer.render(files, selected, media, video);
    const selectedFilm = files.path(final.mp4);
    const selectedPixels = ff("-i", selectedFilm, "-vf", "select='eq(n,52)+eq(n,53)+eq(n,82)+eq(n,83)',scale=1:1",
      "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
    assert.ok(selectedPixels.subarray(0, 6).every(channel => channel < 12));
    assert.ok(selectedPixels[6] > 150 && selectedPixels[9] > 150);
    const selectedPcm = ff("-i", selectedFilm, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1");
    assert.deepEqual(selectedPcm, pcm);
    assert.equal(await readFile(files.path(final.srt), "utf8"), srt);
    const cutManifest = JSON.parse(unpack(await readFile(files.path(final.zip))).get("manifest.json"));
    assert.deepEqual(cutManifest.clips.map(clip => clip.incomingTransition ?? null), [null, "fade-black", null]);
    assert.equal(cutManifest.durationFrames, 106);
    const candidate = repairedComposition(selected, episode, episode, { shots: {} }, [], media);
    assert.equal(candidate.transition, "timeline");
    assert.equal(candidate.clips[1].incomingTransition, "fade-black");

    const cleanFrame = ff("-ss", "2.10", "-i", files.path(clean.mp4), "-frames:v", "1", "-vf", "scale=1:1",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
    assert.ok(cleanFrame[0] > 160 && cleanFrame[1] < 20 && cleanFrame[2] < 20);

    const landscape = { ...manifest, aspectRatio: "16:9", width: 1280, height: 720, transition: "fade-black",
      cues: manifest.cues.map((cue, index) => ({ ...cue, styleId: index === 0 ? "top" : "boxed" })) };
    const wideProbe = await renderer.preflight(files, landscape, media);
    assert.equal(wideProbe.paddedCount, 3);
    const wide = await renderer.render(files, landscape, media, wideProbe.video);
    const wideFilm = files.path(wide.mp4);
    const { streams: [picture] } = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height,nb_frames,duration_ts", "-of", "json", wideFilm]));
    assert.deepEqual([picture.width, picture.height, picture.nb_frames, picture.duration_ts], [1280, 720, "106", 106000]);
    const cutPixels = ff("-i", wideFilm, "-vf", "select='eq(n,46)+eq(n,52)+eq(n,53)+eq(n,59)',crop=2:2:iw/2:ih/2,scale=1:1",
      "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
    assert.equal(cutPixels.length, 12);
    assert.ok(cutPixels[2] > 150 && cutPixels[9] > 150);
    assert.ok(cutPixels.subarray(3, 9).every(channel => channel < 12));
    const widePcm = ff("-i", wideFilm, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1");
    assert.deepEqual(widePcm, pcm);
    assert.equal(await readFile(files.path(wide.srt), "utf8"), srt);
    const widePack = unpack(await readFile(files.path(wide.zip)));
    const wideManifest = JSON.parse(widePack.get("manifest.json"));
    assert.deepEqual([wideManifest.aspectRatio, wideManifest.transition, wideManifest.cues[0].styleId, wideManifest.cues[1].styleId],
      ["16:9", "fade-black", "top", "boxed"]);
    function aboveThreshold(at, band, pixelMatches) {
      const bytes = ff("-ss", at, "-i", wideFilm, "-frames:v", "1", "-vf", "crop=200:160:(iw-200)/2:" + band,
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
      let count = 0;
      for (let i = 0; i < bytes.length; i += 3) if (pixelMatches(bytes[i], bytes[i + 1], bytes[i + 2])) count++;
      return count;
    }
    const white = (red, green, blue) => red > 210 && green > 210 && blue > 210;
    const dark = (red, green, blue) => red < 65 && green < 65 && blue < 65;
    assert.ok(aboveThreshold("2.10", "0", white) > 50);
    assert.equal(aboveThreshold("2.10", "ih-160", white), 0);
    assert.ok(aboveThreshold("2.61", "ih-160", white) > 50);
    assert.ok(aboveThreshold("2.61", "ih-160", dark) > 120);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

