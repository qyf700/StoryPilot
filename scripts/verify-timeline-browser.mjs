import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createApp } from "../src/server.mjs";

const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.STORYPILOT_TIMELINE_URL;
const key = process.env.STORYPILOT_TIMELINE_GATEWAY_KEY;
if (!origin || !key) throw new Error("Set the timeline service URL and gateway key before running browser verification");
const folder = await mkdtemp(join(process.env.STORYPILOT_QA_RECOVERY_PARENT || tmpdir(), "storypilot-timeline-browser-"));
const invite = "timeline-browser-fixture-invite";
let browser;
let app;
try {
  const source = join(folder, "fixture.mp4");
  execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi",
    "-i", "testsrc2=s=180x320:r=30:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
  const video = await readFile(source);
  const shortSource = join(folder, "short-picture.mp4");
  execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi",
    "-i", "testsrc2=s=180x320:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", shortSource]);
  const longContainer = join(folder, "short-picture-long-audio.mp4");
  execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", shortSource,
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "4", "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "copy", "-c:a", "aac", longContainer]);
  let nextVideo;
  const audio = await readFile(new URL("./demo-media/placeholder.wav", import.meta.url));
  const model = { info: { ready: true, vision: true }, fingerprint: "timeline-review-fixture", async generate(_system, input) {
    if (input.type === "visual_review") {
      assert.ok(input.evidence.some(row => row.timeMs !== undefined));
      return {findings:[{evidenceIndex:0,certainty:"uncertain",observation:"请复核切点处的动作"}]};
    }
    assert.equal(input.type, "revision_agent");
    const { scope, shotNumber } = input.reviewContext;
    const turn = input.observations.length;
    if (!turn) return { tool: "inspect_shots", args: { shotNumbers: [shotNumber, 3 - shotNumber] } };
    const [selected, other] = input.observations[0].result.shots;
    if (scope.length === 2) {
      assert.ok(scope.includes(other.shotId));
      return {tool:"finish",args:{decision:"no_change", message:"已核对相邻片段。"}};
    }
    assert.deepEqual(scope, [selected.shotId]);
    if (turn === 2) assert.equal(input.observations[1].result.ok, false);
    if (turn < 3) return { tool: "check_patch", args: { operations: [{ op: "update",
      shotId: turn === 1 ? other.shotId : selected.shotId, fields: { videoPrompt: "切入后停顿，再转身" } }] } };
    assert.equal(input.observations[2].result.ok, true);
    return { tool: "finish", args: { decision: "propose", message: "切入后停顿，再转身。" } };
  } };
  const png = await readFile(new URL("./demo-media/placeholder.png", import.meta.url));
  let providerSubmissions = 0;
  const provider = { ready: true, async submit({id}) { providerSubmissions++; return id; }, async status() { return {status:"succeeded"}; },
    async download(_id, kind) {
      if (kind === "frame") return png;
      const output = nextVideo ?? video;
      nextVideo = undefined;
      return output;
    } };
  const options = { model, provider, dbPath: join(folder, "storypilot.sqlite"), workerInterval: 0,
    accessConfig: { inviteMode: "shared", inviteCode: invite }, releaseProfile: "script" };
  process.env.STORYPILOT_VIDEO_SECOND_PRICE = "0.5";
  process.env.STORYPILOT_PRICE_CURRENCY = "CNY";
  delete process.env.STORYPILOT_IMAGE_PRICE;
  async function start(port = 0) {
    app = createApp(options);
    app.server.listen(port, "127.0.0.1");
    await once(app.server, "listening");
    return app.server.address().port;
  }
  async function restart(port) {
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
    await start(port);
  }
  const port = await start();
  const web = "http://127.0.0.1:" + port;
  browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH, headless: true,
    args: ["--disable-gpu", "--disable-dev-shm-usage"] });

  async function post(client, path, body, status = 200, options = {}) {
    const result = await client.post(web + path, { [options.multipart ? "multipart" : "data"]: body, headers: options.headers });
    assert.equal(result.status(), status, await result.text());
    return result.json();
  }
  async function episode(client, suffix, { shots = 2, durationMs = 4000, footage = video } = {}) {
    const { project, episodeId } = await post(client, "/api/projects/from-script",
      { title: "四轨验收 " + suffix, scriptText: "第一镜测试。\n第二镜测试。" }, 201,
      { headers: { "Idempotency-Key": randomUUID() } });
    const production = "/api/projects/" + project.id + "/production";
    const api = production + "/episodes/" + episodeId;
    let state = await (await client.get(web + api)).json();
    const withBase = fields => ({ ...fields, baseEpisodeRevisionId: state.episodeRevisionId });
    state = await post(client, api + "/shot-edits", withBase({ operations: Array.from({ length: shots }, (_, index) => index + 1).map(n => ({
      op: "insert", fields: { title: "测试镜头 " + n, action: "镜头动作 " + n, durationMs,
        subtitles: [{ text: "字幕 " + n, startMs: 2450, endMs: 3150 }] }
    })) }));
    const upload = (slot, targetId, buffer, mimeType, name) => post(client, api + "/uploads",
      withBase({ slot, targetId, file: { buffer, mimeType, name } }), 201, { multipart: true });
    for (const id of state.order) {
      const clip = await upload("video", id, footage, "video/mp4", "fixture.mp4");
      state = await post(client, production + "/shots/" + id + "/selection", withBase({ slot: "video", mediaVersionId: clip.id }));
    }
    const voice = await upload("audio", state.order[0], audio, "audio/wav", "voice.wav");
    state = await post(client, production + "/shots/" + state.order[0] + "/selection", withBase({ slot: "audio", mediaVersionId: voice.id }));
    state = await post(client, api + "/music", withBase({ file: { buffer: audio, mimeType: "audio/wav", name: "music.wav" } }),
      201, { multipart: true });
    return { project, episodeId, api, path: "/timeline?" + new URLSearchParams({ project: project.id, episode: episodeId }) };
  }

  async function saved(page) {
    await page.getByTestId("save-status").filter({ hasText: /^已保存$/ }).waitFor({ timeout: 20000 });
  }
  async function applyAndSave(page) {
    const revision = await page.locator(".revision").getAttribute("title");
    await page.getByRole("button", { name: "应用编辑" }).click();
    await page.waitForFunction(old => document.querySelector(".revision")?.getAttribute("title") !== old, revision);
    await saved(page);
  }
  const caption = page => page.locator("[data-track=cue]").first();
  async function setCaption(page, value) {
    await caption(page).click();
    await page.getByLabel("字幕文字").fill(value);
    await page.getByRole("button", { name: "应用编辑" }).click();
    await page.getByTestId("live-caption").filter({ hasText: value }).waitFor();
  }
  async function stored(client, api) {
    const response = await client.get(web + api + "/timeline");
    assert.equal(response.status(), 200, await response.text());
    return (await response.json()).snapshot;
  }
  const cutsOnly = process.env.STORYPILOT_QA_TIMELINE_CUTS_ONLY === "1";
  for (const [width, height] of (cutsOnly ? [[1280, 720]] : [[1440, 900], [1280, 720]])) {
    const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("dialog", dialog => dialog.accept());
    const username = "editor-" + randomUUID().slice(0, 8);
    await post(context.request, "/api/auth/register", { username, password: "timeline-local-test", inviteCode: invite }, 200);
    const current = await episode(context.request, width);
    const { project, episodeId, path, api } = current;
    await page.goto(web + "/?" + new URLSearchParams({ project: project.id, episode: episodeId }));
    await page.getByRole("link", { name: "四轨剪辑", exact: true }).click();
    await saved(page);
    await page.getByRole("button",{name:"剧本、分镜与任务"}).click();
    await page.frameLocator('iframe[title="剧集制作"]').locator("#shots-card").waitFor();
    const [directorRoom]=await Promise.all([context.waitForEvent("page"),page.getByRole("link",{name:"打开导演室与审片"}).click()]);
    await directorRoom.getByRole("button",{name:"场次预演",exact:true}).waitFor();
    assert.equal(new URL(directorRoom.url()).searchParams.get("episode"),episodeId);
    await directorRoom.close();
    await page.getByRole("button",{name:"返回当前剪辑"}).click();
    assert.equal(await page.locator("[data-track=clip]").count(), 2);
    assert.equal(await page.locator("[data-track=dialogue]").count(), 1);
    assert.equal(await page.locator("[data-track=cue]").count(), 2);
    assert.equal(await page.locator("[data-track=music]").count(), 1);
    await page.waitForFunction(() => document.querySelector(".stage video")?.readyState >= 2);
    await page.getByRole("button", { name: "播放", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".timecode small")?.textContent !== "F0");
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await page.getByRole("button", { name: "下一帧", exact: true }).click();

    const first = page.locator("[data-track=clip]").first();
    const bounds = await first.boundingBox();
    assert.ok(bounds);
    await page.mouse.click(bounds.x + bounds.width * 0.49, bounds.y - 14);
    await page.getByRole("button", { name: "分割", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-track=clip]").length === 3);
    await saved(page);
    const split = await stored(context.request, api);
    assert.equal(split.timeline.clips[0].videoVersionId, split.timeline.clips[1].videoVersionId);
    assert.notEqual(split.timeline.clips[0].clipId, split.timeline.clips[1].clipId);

    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-track=clip]").length === 2);
    await saved(page);
    await page.getByRole("button", { name: "重做", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-track=clip]").length === 3);
    await saved(page);

    const music = page.locator("[data-track=music]");
    await music.click();
    await page.getByLabel("保留时长（ms）").fill("5000");
    await page.getByLabel("音量（%）").fill("23");
    await applyAndSave(page);
    const last = page.locator("[data-track=clip]").last();
    await last.click();
    await page.getByLabel("源出点（帧）").fill("115");
    await applyAndSave(page);
    assert.equal((await stored(context.request, api)).timeline.clips.at(-1).sourceOutFrame, 115);
    const beforeMove = await stored(context.request, api);
    const lastBox = await last.boundingBox();
    const firstBox = await first.boundingBox();
    assert.ok(lastBox && firstBox);
    await page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(firstBox.x + 5, firstBox.y + firstBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(id => document.querySelector("[data-track=clip]")?.getAttribute("data-item-id") === id,
      beforeMove.timeline.clips.at(-1).clipId);
    await saved(page);
    const moved = await stored(context.request, api);
    assert.equal(moved.timeline.clips[0].clipId, beforeMove.timeline.clips.at(-1).clipId);
    assert.equal(moved.timeline.music[0].startSamples, 0);

    if (width === 1280) {
      await page.locator("[data-track=clip]").nth(2).click();
      await page.getByLabel("前方切点转场").selectOption("fade-black");
      await page.getByTestId("monitor-fade").waitFor();
      await page.locator("[data-transition-cut]").waitFor();
      await saved(page);
      let timeline = (await stored(context.request, api)).timeline;
      assert.deepEqual(timeline.clips.map(clip => clip.incomingTransition ?? null), [null, null, "fade-black"]);
      await page.getByRole("button", { name: "撤销", exact: true }).click();
      await page.locator("[data-transition-cut]").waitFor({ state: "detached" });
      await saved(page);
      timeline = (await stored(context.request, api)).timeline;
      assert.ok(timeline.clips.every(clip => !clip.incomingTransition));
      await page.getByRole("button", { name: "重做", exact: true }).click();
      await page.locator("[data-transition-cut]").waitFor();
      await saved(page);
      await page.reload();
      await page.locator("[data-transition-cut]").waitFor();
      await saved(page);
    }
    const second = await context.newPage();
    await second.goto(web + path);
    await saved(second);
    const attempts = [];
    await page.route("**/timeline", async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      attempts.push({ key: route.request().headers()["idempotency-key"], body: route.request().postData() });
      if (attempts.length === 1) {
        const response = await route.fetch();
        assert.equal(response.status(), 200, await response.text());
        return route.abort("failed");
      }
      return route.continue();
    });
    const changed = "断线后恢复 " + width;
    await caption(page).click();
    const captionStyle = width === 1440 ? "boxed" : "top";
    await page.getByLabel("字幕样式").selectOption(captionStyle);
    await setCaption(page, changed);
    await page.getByTestId("save-status").filter({ hasText: /^待同步$/ }).waitFor();
    const applied = await stored(context.request, api);
    const playhead = await page.locator(".timecode").textContent();
    await page.reload();
    const liveCaption = page.getByTestId("live-caption").filter({ hasText: changed });
    await liveCaption.waitFor();
    assert.equal(await liveCaption.getAttribute("data-caption-style"), captionStyle);
    const appearance = await liveCaption.evaluate(cue => {
      const computed = getComputedStyle(cue);
      const parent = cue.parentElement.getBoundingClientRect();
      return { background: computed.backgroundColor, topFraction: (cue.getBoundingClientRect().top - parent.top) / parent.height };
    });
    if (captionStyle === "top") assert.ok(appearance.topFraction < 0.15);
    else assert.match(appearance.background, /^rgba?\(0, 0, 0(?:, [\d.]+)?\)$/);
    await saved(page);
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.equal((await stored(context.request, api)).timelineRevisionId, applied.timelineRevisionId);
    assert.equal(await page.locator(".timecode").textContent(), playhead);

    await setCaption(second, "另一页未保存 " + width);
    await second.getByTestId("save-status").filter({ hasText: /^保存已暂停$/ }).waitFor();
    assert.equal((await stored(context.request, api)).timelineRevisionId, applied.timelineRevisionId);
    const draftDownload = second.waitForEvent("download");
    await second.getByRole("button", { name: "下载草稿副本" }).click();
    const local = JSON.parse(await readFile(await (await draftDownload).path(), "utf8"));
    assert.equal(local.commands[0].cue.text, "另一页未保存 " + width);

    const exports = api + "/timeline/exports";
    const landscape = width === 1280;
    const settings = { timelineRevisionId: applied.timelineRevisionId, height: landscape ? 720 : 1920,
      aspectRatio: landscape ? "16:9" : "9:16", transition: landscape ? "timeline" : "cut", burnCaptions: !landscape };
    await page.getByRole("button", { name: "导出", exact: true }).click();
    if (landscape) {
      await page.getByLabel("画幅").selectOption(settings.aspectRatio);
      await page.getByLabel("分辨率").selectOption(String(settings.height));
      assert.equal(await page.getByLabel("镜头转场").inputValue(), settings.transition);
      await page.getByText("3 段素材会补边以适应所选画幅。").waitFor();
    }
    if (!settings.burnCaptions) await page.getByLabel("烧录字幕").uncheck();
    await page.getByText("3 段低分辨率素材会放大。").waitFor();
    const sent = page.waitForResponse(response => response.url() === web + exports && response.request().method() === "POST");
    await page.getByRole("button", { name: "合成并导出" }).click();
    const submitted = await sent;
    assert.equal(submitted.status(), 202, await submitted.text());
    const job = await submitted.json();
    assert.equal(job.aspectRatio, settings.aspectRatio);
    assert.equal(job.transition, settings.transition);
    const oldSettings = { timelineRevisionId: settings.timelineRevisionId, height: settings.height, burnCaptions: settings.burnCaptions };
    assert.equal((await post(context.request, exports, landscape ? settings : oldSettings, 202)).id, job.id);
    if (width === 1440) await restart(port);
    await page.reload();
    await page.getByRole("button", { name: "导出", exact: true }).click();
    await page.getByTestId("export-status").filter({ hasText: "等待合成" }).waitFor();

    if (width === 1440) {
      const { filename } = app.db.prepare("SELECT filename FROM production_media WHERE id=?")
        .get(applied.timeline.clips[0].videoVersionId);
      const file = join(folder, "production-media", filename);
      await rename(file, file + ".offline");
      try {
        assert.ok(await app.production.runOne(true));
        await page.getByTestId("export-status").filter({ hasText: "合成失败" }).waitFor();
      } finally {
        await rename(file + ".offline", file);
      }
      await page.getByRole("button", { name: "重试合成" }).click();
      await page.getByTestId("export-status").filter({ hasText: "等待合成" }).waitFor();
    }
    assert.ok(await app.production.runOne(true));
    const completed = await (await context.request.get(web + exports + "/" + job.id)).json();
    assert.equal(completed.state, "succeeded", completed.error);
    assert.equal(completed.timelineHash, applied.hash);
    await page.getByTestId("export-status").filter({ hasText: "可下载" }).waitFor();
    await page.getByRole("button", { name: "预览成片" }).click();
    await page.waitForFunction(() => document.querySelector("video[aria-label='导出成片']")?.readyState >= 2);
    if (cutsOnly) {
      const file = join(folder, "cut-transitions.mp4");
      const response = await context.request.get(web + exports + "/" + job.id + "/mp4");
      assert.equal(response.status(), 200);
      await writeFile(file, await response.body());
      const frames = execFileSync(process.env.STORYPILOT_FFPROBE || "ffprobe", ["-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=nb_frames", "-of", "default=nw=1:nk=1", file], { encoding: "utf8" });
      assert.equal(Number(frames), applied.durationFrames);
      console.log("1280×720 cut transitions verified: live preview, undo/redo, reload, saved-revision export and frame count");
      await context.close();
      continue;
    }
    const notePath = exports + "/" + job.id + "/notes";
    const [firstClip, nextClip] = applied.timeline.clips;
    const cut = firstClip.sourceOutFrame - firstClip.sourceInFrame;
    const left = await post(context.request, notePath, { frame: cut - 1, text: "切点前", requestId: randomUUID() });
    assert.equal(left.clipId, firstClip.clipId);
    assert.equal(left.sourceFrame, firstClip.sourceOutFrame - 1);
    await page.locator('video[aria-label="导出成片"]').evaluate(async (v, frame) => {
      await new Promise(resolve => {
        v.addEventListener("seeked", resolve, { once: true });
        v.currentTime = (frame + 0.5) / 30;
      });
    }, cut);
    await page.getByRole("button", { name: "在此帧写反馈" }).click();
    await page.getByLabel("第 " + cut + " 帧的反馈").fill("调整切入后的动作");
    await page.getByRole("button", { name: "保存反馈" }).click();
    await page.getByText("调整切入后的动作", { exact: false }).first().waitFor();
    const rows = await (await context.request.get(web + notePath)).json();
    const right = rows.find(n => n.frame === cut);
    assert.equal(right.clipId, nextClip.clipId);
    assert.equal(right.sourceFrame, nextClip.sourceInFrame);
    assert.equal(right.shotRevisionId, nextClip.shotRevisionId);
    assert.equal(right.timelineHash, applied.hash);
    assert.ok(right.shotUrl.includes("shot=" + right.shotId));
    const retry = { frame: cut, text: right.text, requestId: right.id };
    assert.deepEqual(await post(context.request, notePath, retry), right);
    await post(context.request, notePath, { ...retry, frame: 0 }, 409);
    await post(context.request, notePath, { ...retry, frame: applied.durationFrames }, 400);
    await page.getByRole("button", { name: "关闭预览" }).click();
    await page.getByRole("button", { name: "预览成片" }).click();
    await page.getByRole("button", { name: "回看第 " + cut + " 帧" }).click();
    const directorPath = exports + "/" + job.id + "/director";
    const taskCount = () => app.db.prepare("SELECT COUNT(*) AS n FROM production_tasks WHERE episode_id=?").get(episodeId).n;
    const initialTasks = taskCount();
    const card = page.locator("article").filter({ has: page.getByRole("button", { name: "回看第 " + cut + " 帧", exact: true }) }).last();
    const starting = page.waitForResponse(res => res.url() === web + directorPath);
    await card.getByRole("button", { name: "导演分析" }).click();
    const response = await starting;
    assert.equal(response.status(), 202, await response.text());
    const link = await response.json();
    assert.deepEqual(await post(context.request, directorPath, { noteId: right.id }, 202), link);
    const draftPath = api.split("/episodes/")[0] + "/drafts/" + link.draftId;
    for (let turn = 0; turn < 4; turn++) assert.ok(await app.production.runOne());
    const analysis = await (await context.request.get(web + draftPath)).json();
    assert.equal(analysis.state, "open", analysis.error);
    assert.equal(analysis.decision, "propose");
    const manifest = JSON.parse(app.db.prepare("SELECT doc FROM production_tasks WHERE id=?").get(job.id).doc).input.manifest;
    for (const key of ["clipId", "sourceFrame", "frame", "timelineHash", "timelineRevisionId", "shotRevisionId", "videoVersionId"])
      assert.equal(analysis.reviewContext[key], right[key], key);
    assert.equal(analysis.reviewContext.caption, manifest.cues.find(c => c.startFrame <= cut && cut < c.endFrame)?.text ?? null);
    assert.deepEqual(analysis.operations.map(op => op.shotId), [right.shotId]);
    await page.getByRole("button", { name: "关闭预览" }).click();
    await page.getByRole("button", { name: "预览成片" }).click();
    await card.getByRole("button", { name: "预检返工范围和费用" }).click();
    await card.getByText("当前剧集分镜：修改 1 镜，重做视频 1 镜，可复用视频 1 镜。").waitFor();
    await card.getByText("视频 × 1 · 预计 CNY 2").waitFor();
    await card.getByText("分镜图 × 1 · 费用未知").waitFor();
    assert.equal(taskCount(), initialTasks + 1);
    for (const format of ["MP4", "SRT", "ZIP"]) {
      const downloaded = page.waitForEvent("download");
      await page.getByRole("link", { name: "下载 " + format }).click();
      const file = await downloaded;
      assert.ok(file.suggestedFilename().includes("第1集-v" + applied.timelineRevisionId.slice(0, 8)));
      const local = await file.path();
      const bytes = await readFile(local);
      if (format === "SRT") assert.ok(bytes.toString().includes("-->") && bytes.toString().includes(changed));
      if (format === "ZIP") assert.equal(bytes.readUInt32LE(0), 0x04034b50);
      if (format === "MP4") {
        const { streams } = JSON.parse(execFileSync(process.env.STORYPILOT_FFPROBE || "ffprobe",
          ["-v", "error", "-show_streams", "-of", "json", local]));
        assert.deepEqual(streams.map(stream => stream.codec_name), ["h264", "aac"]);
        assert.deepEqual([streams[0].width, streams[0].height], landscape ? [1280, 720] : [1080, 1920]);
        assert.equal(streams[0].r_frame_rate, "30/1");
        assert.equal(Number(streams[0].nb_frames), applied.durationFrames);
      }
    }
    if (width === 1280) {
      const production = api.split("/episodes/")[0];
      await card.getByLabel("本次返工预算（选填）").fill("1");
      await card.getByRole("button",{name:"预检返工范围和费用"}).click();
      await card.getByText("存在未知价格，请先补齐单价").waitFor();
      await card.getByLabel("本次返工预算（选填）").fill("");
      await card.getByRole("button",{name:"预检返工范围和费用"}).click();
      const sending = page.waitForResponse(res => res.url().includes("/generation-plans/") && res.url().endsWith("/submit"));
      await card.getByRole("button",{name:"接受未知费用并生成候选"}).click();
      const submitted = await sending;
      assert.equal(submitted.status(),202, await submitted.text());
      const repairId = (await submitted.json()).tasks[0].id;
      async function runCandidate(breakRender) {
        let task;
        let injected = false;
        for (let attempt=0;attempt<120;attempt++) {
          await app.production.runOne();
          task = await (await context.request.get(web + production + "/tasks/" + repairId)).json();
          if (["succeeded","failed"].includes(task.state)) return task;
          if (breakRender && task.repair.renderId && !injected) {
            const entry = app.db.prepare("SELECT filename FROM production_media WHERE id=?").get(applied.timeline.music[0].audioVersionId);
            const file = join(folder,"production-media",entry.filename);
            await rename(file,file+".offline");
            try {await app.production.runOne(true);} finally {await rename(file+".offline",file);}
            injected=true;
          } else await app.production.runOne(true);
          await new Promise(resolve => setTimeout(resolve,100));
        }
        throw new Error("候选任务超时 " + task?.state);
      }
      const originalTimeline = await stored(context.request, api);
      const requiredFrames = Math.max(...manifest.clips.filter(clip => clip.shotId === right.shotId &&
        clip.shotRevisionId === right.shotRevisionId && clip.videoVersionId === right.videoVersionId)
        .map(clip => clip.sourceOutFrame));
      nextVideo = await readFile(longContainer);
      const short = await runCandidate(false);
      const videoStep = short.repair.steps.find(step => step.kind === "video");
      const originalFrame = short.repair.steps.find(step => step.kind === "frame");
      const taskPath = production + "/tasks/" + repairId;
      const attempt = await (await context.request.get(web + production + "/tasks/" + videoStep.taskId)).json();
      const containerMs = 1000 * Number(execFileSync(process.env.STORYPILOT_FFPROBE || "ffprobe",
        ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", longContainer], { encoding: "utf8" }));
      const storedMs = app.db.prepare("SELECT duration_ms FROM production_media WHERE id=?")
        .get(videoStep.resultVersionId).duration_ms;
      console.log("four-track short video", JSON.stringify({ requiredFrames, containerMs, storedMs, issue: videoStep.issue,
        renderId: short.repair.renderId, retryActions: videoStep.allowedActions, submissions: short.metrics.providerSubmissions }));
      assert.equal(short.state, "failed");
      assert.equal(containerMs, 4000);
      assert.deepEqual(videoStep.issue, { code: "repair_video_too_short", requiredFrames, actualFrames: 30 });
      assert.equal(storedMs, 1000);
      assert.equal(short.repair.renderId, undefined);
      assert.equal(short.repair.canRetryRender, false);
      assert.deepEqual(videoStep.allowedActions, ["resubmit"]);
      assert.equal(attempt.state, "succeeded");
      assert.equal(short.metrics.providerSubmissions, 2);
      assert.deepEqual(await stored(context.request, api), originalTimeline);
      assert.equal((await context.request.get(web + exports + "/" + job.id + "/play")).status(), 200);
      const retryVideo = { baseEpisodeRevisionId: analysis.baseEpisodeRevisionId, stepId: videoStep.taskId, mode: "resubmit" };
      await post(context.request, taskPath + "/resume", { ...retryVideo, acknowledgeCost: false }, 400,
        { headers: { "Idempotency-Key": randomUUID() } });
      await card.getByText("候选视频实际可用 30 帧，原剪辑需要 " + requiredFrames + " 帧", { exact: false }).waitFor();
      const resubmitting = page.waitForResponse(res => res.url().endsWith(taskPath + "/resume"));
      await card.getByRole("button", { name: "重新提交失败步骤" }).click();
      const accepted = await resubmitting;
      assert.equal(accepted.status(), 202, await accepted.text());
      const acceptedBody = await accepted.json();
      assert.deepEqual(await post(context.request, taskPath + "/resume", accepted.request().postDataJSON(), 202,
        { headers: { "Idempotency-Key": accepted.request().headers()["idempotency-key"] } }), acceptedBody);
      const interrupted = await runCandidate(true);
      assert.equal(interrupted.state,"failed");
      const resuming = page.waitForResponse(res=>res.url().endsWith("/tasks/"+repairId+"/resume") && res.request().method()==="POST");
      await card.getByRole("button",{name:"仅重试合成"}).click();
      const resumed = await resuming;
      assert.equal(resumed.status(),202,await resumed.text());
      const task = await runCandidate(false);
      assert.equal(task.state,"succeeded",task.error);
      assert.equal(task.metrics.providerSubmissions,3);
      const candidateExport = await (await context.request.get(web + exports + "/" + task.repair.renderId)).json();
      assert.deepEqual([candidateExport.width, candidateExport.height, candidateExport.aspectRatio, candidateExport.transition],
        [1280, 720, "16:9", "timeline"]);
      assert.equal(task.repair.steps.find(step => step.kind === "frame").taskId, originalFrame.taskId);
      assert.equal(task.repair.steps.find(step => step.kind === "video").taskId, acceptedBody.resumedTaskId);
      assert.equal(task.repair.steps.find(step => step.kind === "video").issue, undefined);
      await card.getByRole("button",{name:"A 原成片"}).click();
      await card.getByRole("button",{name:"B 返工候选"}).click();
      await card.getByRole("button",{name:"采用候选"}).click();
      await card.getByText("已采用候选",{exact:true}).waitFor();
      const adopted = await stored(context.request,api);
      assert.notDeepEqual(adopted.timeline.clips.map(c => c.videoVersionId),applied.timeline.clips.map(c => c.videoVersionId));
      assert.deepEqual(adopted.timeline.clips.map(c => [c.clipId,c.sourceInFrame,c.sourceOutFrame]),
        applied.timeline.clips.map(c => [c.clipId,c.sourceInFrame,c.sourceOutFrame]));
      for(const track of ["cues","music","dialogue"]) assert.deepEqual(adopted.timeline[track],applied.timeline[track]);
      await card.getByRole("button",{name:"撤回采用"}).click();
      await card.getByText("已恢复首版",{exact:true}).waitFor();
      assert.deepEqual((await stored(context.request,api)).timeline,applied.timeline);
      await post(context.request, production+"/tasks/"+repairId+"/bill", {actualMinor:245,reference:"本地验收凭据"});
      const ledger = await (await context.request.get(web+production+"/repair-ledger")).json();
      const bill = ledger.find(r=>r.id===repairId);
      assert.equal(bill.actualMinor,245);
      assert.equal(bill.submissions,3);
      assert.deepEqual(bill.providerJobs,[originalFrame.taskId,attempt.providerJobId,acceptedBody.resumedTaskId]);
      console.log("four-track short video recovered", JSON.stringify({ submissions: bill.submissions,
        additionalFrameSubmissions: 0, additionalVideoSubmissions: 1, providerJobCount: bill.providerJobs.length }));
    }
    await page.getByRole("button", { name: "关闭导出", exact: true }).click();
    const currentTimeline = await stored(context.request, api);
    await page.locator('.revision[title="' + currentTimeline.timelineRevisionId + '"]').waitFor();
    const geometry = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: innerWidth,
      bottom: document.querySelector(".timeline-panel").getBoundingClientRect().bottom, height: innerHeight,
      alert: document.querySelector(".alert")?.textContent }));
    assert.ok(geometry.scroll <= geometry.width, JSON.stringify(geometry));
    assert.ok(geometry.bottom <= geometry.height + 3, JSON.stringify(geometry));
    assert.deepEqual(pageErrors, []);
    await second.close();
    const denied = await fetch(origin + "/internal/timeline/projects/" + project.id + "/episodes/" + episodeId + "/state");
    assert.equal(denied.status, 401);

    const stranger = await browser.newContext();
    await post(stranger.request, "/api/auth/register", { username: "other-" + username, password: "timeline-local-test", inviteCode: invite }, 200);
    assert.equal((await stranger.request.get(web + api + "/timeline")).status(), 404);
    for (const artifact of ["play", "mp4", "srt", "zip", "notes"]) {
      assert.equal((await stranger.request.get(web + exports + "/" + job.id + "/" + artifact)).status(), 404);
    }
    await post(stranger.request, directorPath, { noteId: right.id }, 404);
    assert.equal((await stranger.request.get(web+api.split("/episodes/")[0]+"/repair-ledger")).status(),404);
    if (width === 1440) {
    const adjacentNote = await post(context.request,notePath,{frame:cut,text:"核对切点两侧的镜头",requestId:randomUUID()});
    const paired = await post(context.request,directorPath,{noteId:adjacentNote.id,adjacent:"previous",visual:true},202);
    for (let turn=0;turn<3;turn++) assert.ok(await app.production.runOne());
    const pairDraft = await (await context.request.get(web+api.split("/episodes/")[0]+"/drafts/"+paired.draftId)).json();
    assert.equal(pairDraft.decision,"no_change",pairDraft.error);
    assert.deepEqual(pairDraft.reviewContext.scope,[right.shotId,left.shotId]);
    assert.equal(pairDraft.visualReview.state,"reviewed");
    await post(context.request, draftPath + "/repair-plan", { baseEpisodeRevisionId: analysis.baseEpisodeRevisionId,
      draftRevisionId: analysis.draftRevisionId, previewFilm: true }, 400);
    const targetClips = manifest.clips.filter(clip => clip.shotId === right.shotId &&
      clip.shotRevisionId === right.shotRevisionId && clip.videoVersionId === right.videoVersionId);
    assert.equal(targetClips.length, 2);
    const requiredFrames = Math.max(...targetClips.map(clip => clip.sourceOutFrame));
    const projectedFrames = Math.ceil(1000 * manifest.fps / 1000);
    const beforeReject = { tasks: taskCount(), submissions: providerSubmissions };
    const shortened = await post(context.request, draftPath + "/edit", {
      baseEpisodeRevisionId: analysis.baseEpisodeRevisionId, draftRevisionId: analysis.draftRevisionId,
      operations: [{ op: "update", shotId: right.shotId, fields: { durationMs: 1000 } }]
    });
    const impossible = await post(context.request, draftPath + "/repair-plan", {
      baseEpisodeRevisionId: analysis.baseEpisodeRevisionId, draftRevisionId: shortened.draftRevisionId, timelineFilm: true
    });
    const rangeBlocker = impossible.blockers.find(item => item.code === "repair_video_too_short");
    console.log("four-track repair preflight", JSON.stringify({ requiredFrames, projectedFrames, blocked: Boolean(rangeBlocker) }));
    assert.deepEqual(rangeBlocker, { code: "repair_video_too_short", targetId: right.shotId, requiredFrames, projectedFrames,
      reason: "候选视频预计 " + projectedFrames + " 帧，原剪辑需保留至源片第 " + requiredFrames + " 帧（不含）。请延长候选视频或调整裁切。" });
    await page.getByRole("button", { name: "导出", exact: true }).click();
    await page.getByRole("button", { name: "预览成片" }).click();
    await card.getByRole("button", { name: "预检返工范围和费用" }).click();
    await card.getByText(rangeBlocker.reason, { exact: true }).waitFor();
    assert.equal(await card.getByRole("button", { name: /生成候选/ }).count(), 0);
    await page.getByRole("button", { name: "关闭导出", exact: true }).click();
    const productionPath = api.split("/episodes/")[0];
    const submitUrl = productionPath + "/generation-plans/" + impossible.planId + "/submit";
    const confirmUnknown = { acknowledgeUnknownCost: true };
    await post(context.request, submitUrl, confirmUnknown, 400, { headers: { "Idempotency-Key": randomUUID() } });
    // Simulate a retained plan created before the range check was deployed.
    app.db.prepare("UPDATE production_plans SET doc = json_set(doc, '$.blockers', json('[]')) WHERE id=?")
      .run(impossible.planId);
    const rejected = await post(context.request, submitUrl, confirmUnknown, 422, { headers: { "Idempotency-Key": randomUUID() } });
    assert.equal(rejected.error, "repair_video_too_short");
    const exact = await post(context.request, draftPath + "/edit", {
      baseEpisodeRevisionId: analysis.baseEpisodeRevisionId, draftRevisionId: shortened.draftRevisionId,
      operations: [{ op: "update", shotId: right.shotId, fields: {
        durationMs: Math.floor(requiredFrames * 1000 / manifest.fps), videoPrompt: "切入后停顿，再转身"
      } }]
    });
    const possible = await post(context.request, draftPath + "/repair-plan", {
      baseEpisodeRevisionId: analysis.baseEpisodeRevisionId, draftRevisionId: exact.draftRevisionId, timelineFilm: true
    });
    assert.deepEqual(possible.blockers, []);
    assert.equal(possible.costs.find(item => item.kind === "video").count, 1);
    assert.deepEqual({ tasks: taskCount(), submissions: providerSubmissions }, beforeReject);
    await post(context.request, draftPath + "/discard", {});
    const retryInput = { noteId: right.id, retryDraftId: link.draftId };
    const repeats = await Promise.all([post(context.request, directorPath, retryInput, 202),
      post(context.request, directorPath, retryInput, 202)]);
    assert.notEqual(repeats[0].draftId, link.draftId);
    assert.deepEqual(repeats[0], repeats[1]);
    await post(context.request, api.split("/episodes/")[0] + "/drafts/" + repeats[0].draftId + "/discard", {});
    assert.ok(await app.production.runOne());
    }
    const state = await (await context.request.get(web + api)).json();
    await post(context.request, api + "/shot-edits", { baseEpisodeRevisionId: state.episodeRevisionId, operations: [
      { op: "update", shotId: left.shotId, fields: { action: "转身离开" } }] });
    const stale = await post(context.request, directorPath, { noteId: left.id }, 409);
    assert.equal(stale.error ?? stale.code, "review_source_changed");
    if(width === 1440) assert.equal(taskCount(), initialTasks + 3);
    await page.reload(); await page.getByRole("button",{name:"核对制作新版本"}).click();
    await page.getByRole("button",{name:"确认继续剪辑"}).click();
    await page.getByRole("button",{name:"核对制作新版本"}).waitFor({state:"hidden"});
    assert.deepEqual((await stored(context.request,api)).timeline.music,applied.timeline.music);
    if (width === 1440) {
      const freshNote = await post(context.request,notePath,{frame:cut,text:"核对相邻镜头",requestId:randomUUID()});
      // The left source was deliberately changed above. Only still-matching clips may authorize an adjacent scope.
      await post(context.request,directorPath,{noteId:freshNote.id,adjacent:"previous",visual:true},400);
      const marked = await post(context.request,directorPath,{noteId:freshNote.id,visual:true},202);
      for(let i=0;i<5;i++) await app.production.runOne();
      const evidence = await (await context.request.get(web+api.split("/episodes/")[0]+"/drafts/"+marked.draftId)).json();
      assert.equal(evidence.visualReview.state,"reviewed");
      assert.equal(evidence.visualReview.findings[0].source.timeMs,Math.floor(cut * 1000 / 30));
    }
    if (width === 1280 && process.env.STORYPILOT_QA_RECOVERY_PARENT) {
      const rows = await (await context.request.get(web+exports)).json();
      const artifacts = [];
      for (const row of rows.filter(row=>row.state==="succeeded")) {
        for (const type of ["mp4","srt","zip"]) {
          const path = exports+"/"+row.id+"/"+type;
          const response = await context.request.get(web+path);
          artifacts.push({path, hash:createHash("sha256").update(await response.body()).digest("hex")});
        }
      }
      const snapshot = await stored(context.request,api);
      await writeFile(join(process.env.STORYPILOT_QA_RECOVERY_PARENT,"expected.json"),JSON.stringify({
        folder,api,username,artifacts,hash:snapshot.hash,revision:snapshot.timelineRevisionId,oldRevision:applied.timelineRevisionId
      }));
    }
    const work = await episode(context.request, "当前镜头制作-"+width);
    await page.goto(web+work.path); await saved(page);
    await page.getByText("当前镜头制作",{exact:true}).click();
    const editor = page.locator("details").filter({has:page.locator("summary", {hasText:/^当前镜头制作$/})}).first();
    await editor.getByLabel("上传视频").setInputFiles({name:"alternate.mp4",mimeType:"video/mp4",buffer:video});
    await editor.getByLabel("素材来源").fill("fixture-direct-upload");
    await editor.getByLabel("使用授权").selectOption("original");
    await editor.getByRole("button",{name:"上传候选"}).click();
    await editor.locator("summary").filter({hasText:"fixture-direct-upload"}).click();
    await editor.locator("details[open]").getByRole("button",{name:"选用此版本"}).last().click();
    await page.getByText("制作版本已更新",{exact:false}).waitFor();
    const updated = await (await context.request.get(web+work.api)).json();
    const chosen = updated.shots[updated.order[0]].selected.video;
    const history = await (await context.request.get(web+work.api.split("/episodes/")[0]+"/shots/"+updated.order[0]+"/versions?episodeId="+work.episodeId)).json();
    assert.equal(history.find(v=>v.id===chosen).declaration.source,"fixture-direct-upload");
    await editor.getByLabel("试拍预算").fill("5");
    await editor.getByRole("button",{name:"预检本镜重拍"}).click();
    await editor.getByText("部分步骤缺少计价配置",{exact:false}).waitFor();

    // Restart with a local price table so the new path also exercises confirmation and real encoding.
    process.env.STORYPILOT_IMAGE_PRICE = "0.25";
    await restart(port);
    const production = work.api.split("/episodes/")[0];
    await page.reload();
    await saved(page);
    await caption(page).click();
    await page.getByLabel("字幕文字").fill("手改字幕，试拍采用后保留");
    await applyAndSave(page);
    await page.getByRole("button",{name:"下一帧"}).click();
    const trialPlayhead = await page.getByLabel("播放位置").innerText();
    await page.getByText("当前镜头制作",{exact:true}).click();
    await editor.getByLabel("试拍预算").fill("5");
    await editor.getByRole("button",{name:"预检本镜重拍"}).click();
    const submitTrial = page.waitForResponse(res => res.url().includes("/generation-plans/") && res.url().endsWith("/submit"));
    const beforeTrial = providerSubmissions;
    await editor.getByRole("button",{name:"确认费用并试拍"}).click();
    const trialResponse = await submitTrial;
    assert.equal(trialResponse.status(),202,await trialResponse.text());
    const trialId = (await trialResponse.json()).tasks[0].id;
    await editor.getByRole("status").filter({hasText:"已提交试拍"}).waitFor();
    const linkedTrial = editor.getByRole("button",{name:"查看本镜试拍"});
    console.log("single-shot trial submitted", JSON.stringify({ width, trialId,
      directTaskButtons: await linkedTrial.count(), providerSubmissions: providerSubmissions-beforeTrial }));
    await linkedTrial.click({timeout:5000});
    const tracking = page.frameLocator('iframe[title="单镜试拍"]');
    await tracking.locator("#task-"+trialId).waitFor();
    assert.equal(await tracking.locator("#task-list > li").count(),1);
    assert.equal(await tracking.getByRole("button",{name:"播放试拍"}).count(),0);
    await page.getByRole("button",{name:"返回当前剪辑"}).click();
    await page.reload();
    await saved(page);
    assert.equal(await page.getByLabel("播放位置").innerText(),trialPlayhead);
    await page.getByText("当前镜头制作",{exact:true}).click();
    await linkedTrial.click();
    const candidate = tracking.locator("#task-"+trialId);
    await candidate.waitFor();
    let finished;
    for(let attempt=0;attempt<50;attempt++){
      await app.production.runOne();
      await app.production.runOne(true);
      finished = await (await context.request.get(web+production+"/tasks/"+trialId)).json();
      if (["succeeded","failed"].includes(finished.state)) break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(finished.state,"succeeded",finished.error);
    assert.equal(providerSubmissions-beforeTrial,2);
    assert.equal(finished.metrics.providerSubmissions,2);
    const repairedShot = updated.order[0], untouchedShot = updated.order[1];
    assert.deepEqual(finished.repair.trialShotIds,[repairedShot]);
    assert.deepEqual(finished.repair.steps.map(step=>step.kind),["frame","video"]);
    await candidate.getByRole("button",{name:"播放试拍"}).click();
    const preview = tracking.getByRole("dialog",{name:"试拍预览"});
    await preview.getByRole("region",{name:"源视频画面覆盖"}).getByText("至少 120 帧，覆盖源出点",{exact:false}).waitFor();
    const playback = preview.locator("video");
    assert.equal(await playback.getAttribute("src"),production+"/exports/"+finished.repair.renderId+"/play");
    const played = await playback.evaluate(async video=>{
      await video.play();
      await new Promise(resolve=>video.addEventListener("timeupdate",resolve,{once:true}));
      video.pause();
      return video.currentTime;
    });
    assert.ok(played>0);
    await preview.getByText("记录试拍验收",{exact:true}).click();
    await preview.locator('[name="usableShotIds"]').check();
    await preview.locator('[name="note"]').fill("单镜候选画面和声音已核对");
    await preview.getByRole("button",{name:"保存试拍记录"}).click();
    await preview.getByText("已记录 1/1 个可用镜头").waitFor();
    await preview.getByRole("button",{name:"采用试拍素材，继续制作"}).click();
    await candidate.getByText("已采用",{exact:true}).waitFor();
    await page.getByRole("button",{name:"返回当前剪辑"}).click();
    await page.getByRole("button",{name:"核对制作新版本"}).waitFor();
    assert.equal(await page.getByLabel("播放位置").innerText(),trialPlayhead);
    const afterTrial = await (await context.request.get(web+work.api)).json();
    assert.equal(afterTrial.shots[repairedShot].selected.video,finished.repair.steps[1].resultVersionId);
    assert.equal(afterTrial.shots[untouchedShot].selected.video,updated.shots[untouchedShot].selected.video);
    const originalCut = await stored(context.request,work.api);
    await page.getByRole("button",{name:"核对制作新版本"}).click();
    await page.getByRole("button",{name:"确认继续剪辑"}).click();
    await page.getByRole("button",{name:"核对制作新版本"}).waitFor({state:"hidden"});
    assert.equal(await page.getByLabel("播放位置").innerText(),trialPlayhead);
    const updatedCut = await stored(context.request,work.api);
    assert.deepEqual(updatedCut.timeline.clips.map(clip=>clip.videoVersionId),
      [afterTrial.shots[repairedShot].selected.video,afterTrial.shots[untouchedShot].selected.video]);
    assert.deepEqual(updatedCut.timeline.clips.map(clip=>[clip.clipId,clip.sourceInFrame,clip.sourceOutFrame]),
      originalCut.timeline.clips.map(clip=>[clip.clipId,clip.sourceInFrame,clip.sourceOutFrame]));
    for (const track of ["cues","music","dialogue"]) assert.deepEqual(updatedCut.timeline[track],originalCut.timeline[track]);
    assert.equal(providerSubmissions-beforeTrial,2);
    console.log("single-shot trial verified",JSON.stringify({width,playhead:trialPlayhead,usableShots:1,providerSubmissions:2,untouchedShots:1}));
    const callPath=production+"/call-ledger";
    const ledger=await (await context.request.get(web+callPath)).json();
    const trialCalls=ledger.calls.filter(c=>c.parentId===trialId);
    assert.equal(trialCalls.length,2);
    for(const c of trialCalls){
      assert.ok(c.receipt);
      await post(context.request,callPath+"/bill",{taskId:c.taskId,attempt:c.attempt,actualMinor:12,currency:"CNY",reference:"本地测试-"+c.receipt});
    }
    const reconciled=await (await context.request.get(web+callPath)).json();
    assert.equal(reconciled.totals.CNY,24);
    await page.getByRole("button",{name:"剧本",exact:true}).click();
    await page.getByRole("button",{name:"编辑剧本",exact:true}).click();
    const editText=page.getByRole("textbox",{name:"编辑剧本"});
    const newText=(await editText.inputValue())+"\n创作者补记。";
    await editText.fill(newText);
    await page.getByRole("button",{name:"保存修改",exact:true}).click();
    await page.getByText("制作修改已保存，可核对受影响的镜头。").waitFor();
    assert.equal((await (await context.request.get(web+work.api)).json()).script.text,newText);
    await page.getByRole("button",{name:"分镜",exact:true}).click();
    await page.getByRole("button",{name:"编辑对白 1",exact:true}).first().click();
    await page.getByRole("textbox",{name:"修改对白"}).fill("我在窗口等你。");
    await page.getByRole("button",{name:"保存修改",exact:true}).click();
    await page.getByText("制作修改已保存，可核对受影响的镜头。").waitFor();
    let savedEpisode=await (await context.request.get(web+work.api)).json();
    assert.equal(savedEpisode.shots[savedEpisode.order[0]].revision.dialogue,"我在窗口等你。");
    if(!Object.keys(savedEpisode.assets).length){
      await post(context.request,work.api+"/assets",{baseEpisodeRevisionId:savedEpisode.episodeRevisionId,
        name:"老周",category:"character",description:"穿旧外套"},201);
    }
    await page.getByRole("button",{name:"角色场景",exact:true}).click();
    await page.getByRole("button",{name:"编辑说明",exact:true}).first().click();
    await page.getByRole("textbox",{name:"编辑素材说明"}).fill("穿深蓝外套。");
    await page.getByRole("button",{name:"保存修改",exact:true}).click();
    await page.getByText("制作修改已保存，可核对受影响的镜头。").waitFor();
    savedEpisode=await (await context.request.get(web+work.api)).json();
    assert.ok(Object.values(savedEpisode.assets).some(asset=>asset.description==="穿深蓝外套。"));
    delete process.env.STORYPILOT_IMAGE_PRICE;
    await restart(port);

    await page.goto(web+"/?project="+work.project.id);
    await page.getByRole("button",{name:"项目验收",exact:true}).click();
    await page.getByLabel("记录类型").selectOption("trial");
    await page.getByLabel("试用者代号").fill("fixture-tester");
    for(const label of ["完成首片","完成返工","接受口头指导"]) await page.getByLabel(label).selectOption(label==="接受口头指导"?"false":"true");
    for(const label of ["首片主动操作秒数","返工主动操作秒数","生成等待秒数"])await page.getByLabel(label).fill("60");
    await page.getByRole("button",{name:"保存记录",exact:true}).click();
    await page.getByText("独立完成 1 人",{exact:false}).waitFor();
    await page.getByRole("button",{name:"关闭",exact:true}).click();
    await page.getByRole("button",{name:"项目管理",exact:true}).click();
    await page.getByRole("dialog").getByRole("button",{name:work.project.title,exact:true}).click();
    await page.getByRole("button",{name:"确认归档"}).click();
    await page.waitForFunction(()=>!document.querySelector("dialog[open]"));
    assert.equal((await context.request.get(web+work.api)).status(),404);
    const archived=await (await context.request.get(web+"/api/projects?state=archived")).json();
    assert(archived.some(item=>item.id===work.project.id));
    await stranger.close();
    await context.close();
    console.log(width + "×" + height + " verified: four tracks, split/undo/redo, trim, drag, replay, conflict copy, saved-revision MP4/SRT/ZIP, render retry, scoped frame-note analysis, repair quote, stale-source guard and project isolation");
  }
  if (process.env.STORYPILOT_QA_TIMELINE_PERF === "1") {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await post(context.request, "/api/auth/register", {
      username: "perf-" + randomUUID().slice(0, 8), password: "timeline-local-test", inviteCode: invite
    });
    const footage = join(folder, "perf-fixture.mp4");
    execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi",
      "-i", "testsrc2=s=180x320:r=30:d=7.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", footage]);
    const sample = await episode(context.request, "性能", { shots: 8, durationMs: 7500, footage: await readFile(footage) });
    await page.goto(web + sample.path);
    await saved(page);
    assert.equal((await stored(context.request, sample.api)).durationFrames, 1800);
    assert.equal(await page.locator("[data-track=clip]").count(), 8);
    await caption(page).click();

    const samples = [];
    for (let index = 0; index < 50; index++) {
      const value = "性能字幕 " + index;
      await page.getByLabel("字幕文字").fill(value);
      samples.push(await page.getByRole("button", { name: "应用编辑" }).evaluate((button, text) => new Promise((resolve, reject) => {
        const start = performance.now();
        let painted;
        let savedAfter;
        let pending = false;
        let animation = 0;
        const timeout = setTimeout(() => {
          cancelAnimationFrame(animation);
          reject(new Error("剪辑或保存超时"));
        }, 8000);
        function tick() {
          const current = document.querySelector("[data-testid=save-status]")?.textContent;
          if (current === "待保存" || current === "保存中") pending = true;
          if (pending && current === "已保存" && savedAfter === undefined) savedAfter = performance.now() - start;
          if (painted === undefined && document.querySelector("[data-testid=live-caption]")?.textContent === text) {
            painted = performance.now() - start;
          }
          if (painted !== undefined && savedAfter !== undefined) {
            clearTimeout(timeout);
            resolve({ painted, savedAfter });
          } else animation = requestAnimationFrame(tick);
        }
        button.click();
        animation = requestAnimationFrame(tick);
      }), value));
    }
    const p95 = field => samples.map(row => row[field]).sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
    const result = { count: samples.length, shots: 8, seconds: 60, editP95Ms: Math.round(p95("painted")),
      saveP95Ms: Math.round(p95("savedAfter")) };
    console.log("Timeline performance " + JSON.stringify(result));
    assert.ok(result.editP95Ms <= 150 && result.saveP95Ms <= 3000, JSON.stringify(result));
    await context.close();
  }
} finally {
  await browser?.close();
  await app?.close();
  if (!process.env.STORYPILOT_QA_RECOVERY_PARENT) await rm(folder, { recursive: true, force: true });
}
