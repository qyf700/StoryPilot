const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createApp } from "../src/server.mjs";
import { createInvitations } from "../src/invitations.mjs";
import { makeProvider } from "../src/production/media.mjs";
import { createRenderer } from "../src/production/render.mjs";
import { smoke } from "./deploy-smoke.mjs";

const browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH,
  headless: true, args: ["--disable-gpu"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 990 }, acceptDownloads: true });
const issues = [];
page.on("pageerror", error => issues.push(error.message));
page.on("response", response => {
  if (process.env.STORYPILOT_QA_TRACE && (response.request().method() === "POST" || response.status() >= 400)) console.log(response.status(), response.url());
});
page.on("console", msg => { if (msg.type() === "error") console.log("browser error:", msg.text()); });
const folder = await mkdtemp(join(tmpdir(), "storypilot-integration-"));
let app, gateway;
let submitted = 0, failNextResult = false, failNextRender = false;
let comparisonFootage;
const remote = new Map();
const attachmentsSeen = [];
const videoInputs = [];
const results = {};
const inviteCode = process.env.STORYPILOT_QA_INVITE ? "test-only-2026-storypilot-invite" : "";
const managedInvites = Boolean(inviteCode && process.env.STORYPILOT_QA_MANAGED_INVITES);
const password = "browser-test-password";
try {
  const fixtures = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 180; canvas.height = 320; document.body.append(canvas);
    const ctx = canvas.getContext("2d");
    const draw = i => {
      ctx.fillStyle = "#202734"; ctx.fillRect(0, 0, 180, 320);
      ctx.fillStyle = "#efb659"; ctx.fillRect(20 + i, 120, 85, 65);
    };
    draw(0);
    const png = canvas.toDataURL("image/png").split(",")[1];
    const stream = canvas.captureStream(15);
    const recorder = new MediaRecorder(stream, { mimeType: "video/mp4;codecs=avc1" });
    const chunks = [];
    recorder.ondataavailable = event => chunks.push(event.data);
    const done = new Promise(resolve => { recorder.onstop = resolve; });
    recorder.start();
    for (let i = 0; i < 24; i++) {
      draw(i); await new Promise(resolve => setTimeout(resolve, 65));
    }
    recorder.stop(); await done;
    stream.getTracks().forEach(track => track.stop());
    return { png, mp4: Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer())) };
  });
  const image = Buffer.from(fixtures.png, "base64"), video = Buffer.from(fixtures.mp4);
  const mvhd = video.indexOf("mvhd") + 4;
  assert.ok(mvhd > 4);
  const v1 = video[mvhd] === 1;
  const scaleAt = mvhd + (v1 ? 20 : 12);
  const scale = video.readUInt32BE(scaleAt);
  assert.ok(scale > 0);
  if (v1) video.writeBigUInt64BE(BigInt(Math.round(1.5 * scale)), scaleAt + 4);
  else video.writeUInt32BE(Math.round(1.5 * scale), scaleAt + 4);
  await writeFile(join(folder, "reference.png"), image);
  await writeFile(join(folder, "result.mp4"), video);
  let productionVideo;
  if (process.env.STORYPILOT_QA_PRODUCTION) {
    const file = join(folder, "production-fixture.mp4");
    execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-loglevel", "error", "-f", "lavfi",
      "-i", "color=black:s=180x320:r=30:d=5", "-c:v", "libx264", file]);
    productionVideo = await readFile(file);
  }
  const speech = Buffer.alloc(44 + 6400 * 2);
  speech.write("RIFF", 0); speech.writeUInt32LE(speech.length - 8, 4); speech.write("WAVEfmt ", 8);
  speech.writeUInt32LE(16, 16); speech.writeUInt16LE(1, 20); speech.writeUInt16LE(1, 22);
  speech.writeUInt32LE(16000, 24); speech.writeUInt32LE(32000, 28); speech.writeUInt16LE(2, 32);
  speech.writeUInt16LE(16, 34); speech.write("data", 36); speech.writeUInt32LE(12800, 40);
  for (let n = 0; n < 6400; n++) speech.writeInt16LE(Math.round(3500 * Math.sin(n * Math.PI / 24)), 44 + n * 2);
  gateway = createServer(async (req, res) => {
    if (req.method === "POST") {
      let text = ""; for await (const chunk of req) text += chunk;
      const payload = JSON.parse(text);
      attachmentsSeen.push(payload.attachments.length);
      if (payload.kind === "video") videoInputs.push(payload);
      const jobId = "provider-" + ++submitted;
      const media = payload.kind === "video" ? comparisonFootage ??
        (payload.input.durationMs === 5000 && productionVideo ? "production-video" : "video") : payload.kind;
      remote.set(jobId, media);
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ jobId }));
    }
    const [,, job, action] = req.url.split("/");
    if (action === "result") {
      if (failNextResult) { failNextResult = false; res.writeHead(503); return res.end(); }
      const kinds = { speech, video, "production-video": productionVideo };
      const media = remote.get(job);
      return res.end(Buffer.isBuffer(media) ? media : kinds[media] ?? image);
    }
    res.end(JSON.stringify({ status: "succeeded" }));
  });
  gateway.listen(0, "127.0.0.1"); await once(gateway, "listening");
  const model = { info: { ready: true, vision: true }, fingerprint: "integration-fixture", async generate(_system, input, _max, images) {
    if (input.type === "visual_review") {
      assert.ok(images.length >= 2);
      assert.ok(images.every(image => image.startsWith("data:image/jpeg;base64,")));
      assert.ok(input.evidence.some(item => item.shotNumber === 1));
      return { findings: [{ evidenceIndex: 0, certainty: "visible", observation: "样例画面中的道具位置已核对" },
        { evidenceIndex: 500, certainty: "visible", observation: "无效位置不能进入审看证据" }] };
    }
    if (input.type === "asset-extraction") return { candidates: input.script.startsWith("阿禾打开木柜") ? [
      { category: "character", name: "阿禾", description: "照相馆店员", quote: "阿禾打开木柜。" }
    ] : [
      { category: "character", name: "店员", description: "便利店夜班", quote: "店员翻开账本。" },
      { category: "character", name: "小陈", description: "店员的简称", quote: "无法匹配的原文" }
    ] };
    if (input.type === "development_concepts") {
      const smokeTheme = input.theme.includes("旧照相馆");
      assert(smokeTheme || input.theme === "旧手机收到未来的留言");
      const outcomes = input.feedback || smokeTheme ? ["只有一间屋", "缺失的录音", "门外的钟"] : ["别接电话", "寻找寄件人", "改变明天"];
      return { directions: outcomes.map(title => ({ title, premise: title + "引发一场选择", protagonist: "林岚",
        conflict: "保护妹妹与揭开真相无法兼得", twist: "留言人是未来的她", hook: "旧手机忽然亮起", tradeoff: "两名演员，一处内景" })) };
    }
    if (input.type === "development_compare") return { recommended: 1, reason: "第二个方向的冲突更明确。", notes: ["悬疑开门见山", "人物动机清楚", "需要额外场地"] };
    if (input.type === "development_script") {
      assert.equal(input.selected.title, "缺失的录音");
      if (input.draft) assert.equal(input.audit[0].severity, "major");
      return { title: "未来留言 · 第 1 集", characters: [{ name: "林岚", role: "收到留言的姐姐" }],
        beats: ["发现留言", "听见自己的声音"], locations: ["客厅"], hook: "她收到第二条留言",
        script: input.draft ? "【客厅 夜】林岚打开旧手机。手机屏幕显示了今天的日期。\n林岚：这就是我的声音。"
          : "【客厅 夜】林岚打开旧手机。手机突然响起。" };
    }
    if (input.type === "development_audit") return { issues: input.draft.script.includes("今天的日期")
      ? [] : [{ severity: "major", note: "缺少留言来自未来的铺垫" }] };
    if (input.type === "storyboard_correction") {
      assert.deepEqual(input.targets.map(item => item.shot), [2]);
      assert.deepEqual(input.voiceOnly, ["父亲"]);
      return {corrections: [{shot:2, fields:{action:"手机屏幕显示了今天的日期。"}}]};
    }
    if (input.type === "storyboard") return { operations: input.script.match(/[^。]+。/g).map((quote, index) => ({
      op: "insert", fields: { title: "镜头 " + (index + 1), action: index === 1 && input.voiceOnly?.includes("父亲") ? "父亲站在窗边。" : quote, quote, framing: "近景",
        durationMs: 1500, subtitles: [{ startMs: 0, endMs: 700, text: quote }] }
    })) };
    assert.equal(input.type, "revision_agent");
    const turn = input.observations.length;
    if (input.request === "让观众意识到账本有问题，尽量保留现有视频") {
      const partial=Boolean(process.env.STORYPILOT_QA_PARTIAL_EDIT);
      const twice=Boolean(process.env.STORYPILOT_QA_TWO_REPLIES);
      if (twice && input.clarification && input.clarification.previousReplies.length===0) {
        assert.equal(input.clarification.answer,"最多重做一个视频。");
        return {tool:"finish",args:{decision:"clarify",message:"在预算内，优先保留原动作吗？"}};
      }
      if (twice && input.clarification) {
        assert.equal(input.clarification.previousReplies[0].answer,"最多重做一个视频。");
        assert.equal(input.maxVideoRegenerations,1);
      }
      if (!turn) return {tool:"inspect_shots",args:{shotNumbers:partial ? [1,2] : [1]}};
      if (partial && input.clarification) {
        const current=input.observations.flatMap(r=>r.result.shots ?? []).find(s=>s.number===2);
        if (!current) return {tool:"inspect_shots",args:{shotNumbers:[2]}};
        if (!input.observations.some(r=>r.result.candidate?.label==="重拍账本动作")) {
          assert.equal(current.revision.title,"门口的账本");
          return {tool:"check_patch",args:{label:"重拍账本动作",operations:[{op:"update",shotId:current.shotId,fields:{action:"店员在门口核对旧账。"}}]}};
        }
      }
      const shotId = input.observations[0].result.shots[0].shotId;
      if (turn < 3) {
        const subtitle = turn === 1;
        return {tool:"check_patch",args:{label:subtitle ? "用字幕揭示疑点" : "重拍账本动作",
          operations:[{op:"update",shotId:partial && !subtitle ? input.observations[0].result.shots[1].shotId : shotId,fields:subtitle ? {subtitles:[{text:"账目对不上。",startMs:100,endMs:700}]} : {action:"顾客指向账本上涂改过的数字。"}}]}};
      }
      const available = input.observations.filter(row => row.result.ok && row.tool === "check_patch");
      if (process.env.STORYPILOT_QA_RESUME && !input.clarification)
        return {tool:"finish",args:{decision:"clarify",message:"保留画面时，是否允许用字幕揭示疑点？"}};
      if (input.clarification) assert.equal(input.clarification.answer,"可以，加字幕，保留动作。");
      const selected = available.find(row => row.result.steps.every(step => step.kind !== "video"));
      assert.equal(available.length,2);
      assert.equal(available[1].result.steps.filter(step => step.kind === "video").length,1);
      return {tool:"finish",args:{decision:"propose",candidateId:selected.result.candidate?.id ?? "earlier-plan",
        message:"沿用现有视频，用字幕提醒观众账目有疑点。"}};
    }
    if (input.scriptFocus) {
      const quote = "门口亮起红灯。";
      if (!turn) return { tool: "inspect_shots", args: { shotNumbers: [1, 2] } };
      const [target, other] = input.observations[0].result.shots;
      assert.equal(input.scriptFocus.shotId, target.shotId);
      if (turn === 1) return { tool: "read_script", args: { query: quote } };
      const patch = (shotId, fields) => ({ tool: "check_patch", args: { operations: [{ op: "update", shotId, fields }] } });
      if (turn === 2) return patch(other.shotId, { quote, action: quote });
      if (turn === 3) {
        assert.equal(input.observations[2].result.ok, false);
        return patch(target.shotId, { quote: "捏造的剧本句子", action: quote });
      }
      if (turn === 4) {
        assert.equal(input.observations[3].result.ok, false);
        return patch(target.shotId, { quote, action: quote });
      }
      assert.equal(input.observations[4].result.ok, true);
      assert.ok(input.observations[4].result.steps.every(step => step.targetId === target.shotId));
      return { tool: "finish", args: { decision: "propose", message: "第 1 镜头改为门口亮起红灯。" } };
    }
    if (input.reviewContext?.adjacentShotNumber) {
      const { scope, shotNumber, adjacentShotNumber } = input.reviewContext;
      assert.deepEqual([shotNumber, adjacentShotNumber], [1, 2]);
      if (!turn) return { tool: "inspect_shots", args: { shotNumbers: [1, 2] } };
      if (turn === 1) return { tool: "check_patch", args: { operations: scope.map(shotId =>
        ({ op: "update", shotId, fields: { videoPrompt: "让账本保持在店员的左手" } })) } };
      assert.equal(input.observations[1].result.ok, true);
      return { tool: "finish", args: { decision: "propose", message: "对齐两个镜头里的账本位置。" } };
    }
    if (input.reviewContext) {
      assert.equal(input.reviewContext.shotNumber, 2);
      assert.equal(input.reviewContext.timeMs, 1500);
      assert.equal(input.reviewContext.shotTimeMs, 0);
      assert.equal(input.request, "让店员打开账本后停顿一下");
      if (!turn) return { tool: "inspect_shots", args: { shotNumbers: [2] } };
      const [target] = input.observations[0].result.shots;
      assert.equal(target.shotId, input.reviewContext.shotId);
      if (turn === 1) return { tool: "check_patch", args: { operations: [{ op: "update", shotId: target.shotId,
        fields: { videoPrompt: "店员打开账本后停顿一下" } }] } };
      assert.ok(input.observations[1].result.steps.every(step => step.targetId === target.shotId));
      return { tool: "finish", args: { decision: "propose", message: "审看反馈已定位到第 2 镜头。" } };
    }
    if (!turn) return { tool: "inspect_shots", args: { shotNumbers: [1, 2] } };
    const [first, second] = input.observations[0].result.shots;
    if (input.request === "把那个地方改一下") {
      return { tool: "finish", args: { decision: "clarify", message: "请说明要改哪个镜头，以及希望观众看到什么。" } };
    }
    if (turn === 1) return { tool: "read_script", args: { query: "店员翻开账本。" } };
    if (turn === 2) {
      assert.ok(input.observations[1].result.found);
      return { tool: "check_patch", args: { operations: [{ op: "update", shotId: first.shotId,
        fields: { assetIds: ["missing-asset"] } }] } };
    }
    if (turn === 3) {
      assert.equal(input.observations[2].result.ok, false);
      return { tool: "check_patch", args: { operations: [{ op: "update", shotId: first.shotId,
        fields: { action: "顾客把账本藏进包里。", ...(input.request.includes("景别") ? { framing: "特写" } : {}) } }] } };
    }
    assert.deepEqual(input.observations[3].result.steps.map(step => step.kind), ["frame", "video"]);
    return { tool: "finish", args: { decision: "propose", message: "只修改第 1 镜头，复用第 2 镜头的现有素材。",
      storyWarnings: [{ shotId: second.shotId, reason: "店员没有拿到账本。", quote: "店员翻开账本。" }] } };
  } };
  const renderer = createRenderer();
  const flakyRenderer = { ...renderer, render(...args) {
    if (failNextRender) {
      failNextRender = false;
      throw new Error("测试注入的合成中断");
    }
    return renderer.render(...args);
  } };
  app = createApp({ dbPath: join(folder, "test.sqlite"), model, renderer: flakyRenderer, workerInterval: 30,
    provider: makeProvider({ STORYPILOT_MEDIA_URL: "http://127.0.0.1:" + gateway.address().port }),
    accessConfig: { inviteCode, inviteMode: managedInvites ? "managed" : undefined },
    quotaLimits: { text: 100, image: 30, video: 20 } });
  app.server.listen(0, "127.0.0.1"); await once(app.server, "listening");
  const url = "http://127.0.0.1:" + app.server.address().port;
  const inviteStore = managedInvites ? createInvitations(app.db) : null;
  const creatorInvite = inviteStore?.create();
  await page.goto(url + (creatorInvite ? "/#invite=" + creatorInvite.token : ""));
  const btn = name => page.getByRole("button", { name, exact: true });
  const selectShot = n => page.getByRole("button", { name: new RegExp("^S0" + n + " ·") });
  const shown = async (pattern, timeout = 12000) => page.getByText(pattern).first().waitFor({ timeout });
  const button = async name => btn(name).click({ timeout: 12000 });
  const selectCandidate = slot => page.locator('#shot-candidates button[data-slot="' + slot + '"]:enabled').first()
    .click({ timeout: 12000 });
  const modal = page.getByRole("dialog");
  if (inviteCode) {
    if (!managedInvites) await button("使用邀请码");
    await page.getByLabel("用户名").fill("creator-a");
    await page.getByLabel("密码", { exact: true }).fill(password);
    if (!managedInvites) await page.getByLabel("邀请码").fill(inviteCode);
    else {
      await shown("使用邀请链接注册");
      assert.equal(new URL(page.url()).hash, "");
    }
    await button("注册并进入");
  }
  await page.getByLabel("主题", { exact: true }).fill("旧手机收到未来的留言");
  await page.getByLabel("仅用声音出演的角色（可选）").fill("父亲");
  await button("构思剧情方向");
  await shown("第二个方向的冲突更明确。");
  await page.getByLabel("调整方向", { exact: true }).fill("把故事控制在一个主要场景");
  await button("重新构思方向");
  const selectedDirection = page.locator("article.card").filter({ has: page.getByRole("heading", { name: /^缺失的录音/ }) });
  await selectedDirection.getByRole("button", { name: "按这个方向写首集" }).click();
  await page.getByRole("heading", { name: "首集剧本草案" }).waitFor({ timeout: 20000 });
  await page.getByText("查看构思记录", { exact: true }).click();
  await shown("根据审查意见改写首集");
  const reviewedScript = await page.getByLabel("首集剧本", { exact: true }).inputValue();
  assert.match(reviewedScript, /今天的日期/);
  await page.getByLabel("首集剧本", { exact: true }).fill(reviewedScript + "\n林岚放下手机。");
  await button("采用剧本并进入分镜");
  await page.getByRole("heading", { name: "未来留言 · 第 1 集", exact: true }).waitFor();
  assert.match(await page.locator("#script-text").inputValue(), /林岚放下手机/);
  await shown("仅用声音出演 · 父亲");
  await button("生成分镜草案");
  await page.getByRole("heading",{name:"分镜草案",exact:true}).waitFor();
  await page.getByText("查看分镜检查记录", {exact:true}).click();
  await shown("初检 · 退回第 2 镜");
  await shown("复检 · 通过");
  await button("应用草案");
  await selectShot(2).waitFor();
  results.voiceOnlyStoryboardRepair = true;
  results.themeToEditableScript = true;
  await button("新建项目");
  await modal.getByLabel("项目名称").fill("联调样片");
  await button("创建项目");
  await button("新建剧集");
  await modal.getByLabel("剧集名称").fill("便利店交接");
  await modal.getByLabel("剧本正文").fill("顾客把账本递给店员。店员翻开账本。");
  await button("创建剧集");
  await button("生成分镜草案");
  await page.getByRole("heading", { name: "分镜草案", exact: true }).waitFor();
  await button("应用草案");
  await selectShot(2).waitFor();
  results.storyboard = true;

  await button("添加素材");
  await modal.getByLabel("素材名称").fill("账本参考图");
  await modal.getByLabel("分类").selectOption("prop");
  await modal.getByRole("button", { name: "添加素材", exact: true }).click();
  let upload = page.locator('form[data-form="upload"]').filter({ has: page.locator('input[value="referenceImage"]') });
  await upload.locator("[name=source]").fill("测试素材");
  await upload.locator("[name=rights]").selectOption("original");
  await upload.locator("input[type=file]").setInputFiles(join(folder, "reference.png"));
  await Promise.all([page.waitForResponse(response => response.url().endsWith("/uploads"), {timeout: 8000}), upload.getByRole("button", { name: "上传素材" }).click()]);
  await button("选用参考图");
  await page.locator('form[data-form="shot"]').getByRole("checkbox", { name: "账本参考图" }).check();
  await button("保存镜头");
  const generate = async label => {
    await button(label);
    await modal.getByRole("checkbox").check();
    await button("提交生成");
  };
  await generate("生成分镜图");
  await selectCandidate("frame");
  failNextResult = true;
  await generate("生成视频");
  await button("重试下载");
  const beforeRetry = submitted;
  await selectCandidate("video");
  assert.equal(submitted, beforeRetry);
  assert.ok(attachmentsSeen.includes(1) && attachmentsSeen.includes(2));
  assert.ok(videoInputs.length > 0);
  assert.ok(videoInputs.every(({ input, attachments }) =>
    Number.isInteger(input.durationMs) && attachments.some(({ versionId }) => versionId === input.frameVersionId)));
  await page.locator("video").first().evaluate(node => new Promise((resolve, reject) => {
    setTimeout(() => reject(Error("video metadata timeout")), 8000);
    if (node.readyState >= 1) return resolve();
    node.addEventListener("loadedmetadata", resolve, { once: true });
    node.addEventListener("error", () => reject(Error(node.error.message)), { once: true });
  }));
  results.mediaAndRetry = true;

  await selectShot(2).click();
  await page.getByRole("heading", { name: /^S02 ·/ }).waitFor();
  upload = page.locator('form[data-form="upload"]').filter({ has: page.locator('select[name="slot"]') });
  await upload.locator("select[name=slot]").selectOption("video");
  await upload.locator("[name=source]").fill("测试素材");
  await upload.locator("[name=rights]").selectOption("original");
  await upload.locator("input[type=file]").setInputFiles(join(folder, "result.mp4"));
  await Promise.all([page.waitForResponse(response => response.url().endsWith("/uploads"), {timeout: 8000}), upload.getByRole("button", { name: "上传素材" }).click()]);
  await selectCandidate("video");
  async function exportZip(filename) {
    const prior = await page.getByRole("link", { name: "下载制作包", exact: true }).count();
    await button("导出制作包");
    await modal.getByRole("heading", { name: "导出制作包", exact: true }).waitFor();
    assert.equal(await modal.locator(".danger").count(), 0);
    for (const checkbox of await modal.getByRole("checkbox").all()) await checkbox.check();
    await button("确认导出");
    await page.waitForFunction(count => [...document.querySelectorAll("a")].filter(a => a.textContent === "下载制作包").length > count, prior);
    const link = page.getByRole("link", { name: "下载制作包", exact: true }).first();
    const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
    await download.saveAs(join(folder, filename));
  }
  await exportZip("first.zip");
  const baselineCompare = process.env.STORYPILOT_QA_COMPARE_BASELINE === "1";
  const beforeCompareSubmissions = submitted;
  await page.locator('form[data-form="agent"] textarea').fill("让观众意识到账本有问题，尽量保留现有视频");
  if (!baselineCompare) await page.getByLabel("返工方案", {exact:true}).selectOption("0");
  await button("分析剧情修改");
  if (process.env.STORYPILOT_QA_RESUME) {
    await shown("保留画面时，是否允许用字幕揭示疑点？");
    if (process.env.STORYPILOT_QA_TWO_REPLIES) {
      await page.getByLabel("回复导演",{exact:true}).fill("最多重做一个视频。");
      await page.getByLabel("最多重做几个已有视频").fill("1");
      await button("沿用候选继续分析");
      await shown("在预算内，优先保留原动作吗？");
    }
    if (process.env.STORYPILOT_QA_PARALLEL_EDIT) {
      const params=new URL(page.url()).searchParams;
      const ep=url+"/api/projects/"+params.get("project")+"/production/episodes/"+params.get("episode");
      const state=await (await page.request.get(ep)).json();
      const edit=await page.request.post(ep+"/shot-edits",{data:{baseEpisodeRevisionId:state.episodeRevisionId,
        operations:[{op:"update",shotId:state.order[1],fields:{title:"门口的账本"}}]}});
      assert.equal(edit.status(),200);
    }
    await page.reload();
    await page.getByLabel("回复导演",{exact:true}).fill("可以，加字幕，保留动作。");
    if (process.env.STORYPILOT_QA_LOCKS) {
      const form = page.locator('form[data-form="resume-comparison"]');
      await form.getByText("锁定本次返工必须保留的镜头", {exact:true}).click();
      await form.locator("[data-lock-shot]").nth(1).selectOption("whole");
      if (process.env.STORYPILOT_QA_PICTURE_LOCK) await form.locator("[data-lock-shot]").first().selectOption("picture");
    }
    await button("沿用候选继续分析");
  }
  await shown("沿用现有视频，用字幕提醒观众账目有疑点。");
  const active = page.locator('form[data-form="draft"]').first();
  const route = new URL(page.url()).searchParams;
  const apiBase = url + "/api/projects/" + route.get("project") + "/production";
  const compareDraft = await (await page.request.get(apiBase + "/drafts/" + await active.getAttribute("data-id"))).json();
  assert.equal(compareDraft.trace.length,process.env.STORYPILOT_QA_PARTIAL_EDIT ? 3 : process.env.STORYPILOT_QA_RESUME ? 1 : 4);
  if (process.env.STORYPILOT_QA_PARTIAL_EDIT) await shown(/已撤销旧候选：重拍账本动作/);
  if (process.env.STORYPILOT_QA_PARALLEL_EDIT) {
    assert.deepEqual(compareDraft.changedShots,[2]);
    await shown("续接时已核对第 2 镜的改动。");
  }
  const selectedFields = compareDraft.operations[0].fields;
  if (baselineCompare) {
    assert.equal(selectedFields.action,"顾客指向账本上涂改过的数字。");
  } else {
    await shown("导演比较过的方案");
    await shown(/用字幕揭示疑点.*导演选用/);
    await shown(process.env.STORYPILOT_QA_TWO_REPLIES ? /重拍账本动作.*视频重做 1 项/ : /重拍账本动作.*超出上限/);
    assert.deepEqual(selectedFields,{subtitles:[{text:"账目对不上。",startMs:100,endMs:700}]});
    assert.equal(compareDraft.comparison.selectedId,compareDraft.comparison.candidates[0].id);
    const editTargets = process.env.STORYPILOT_QA_TWO_REPLIES
      ? (await (await page.request.get(apiBase+"/episodes/"+route.get("episode"))).json()).order.slice(0,2)
      : [compareDraft.operations[0].shotId];
    const refusedEdit = await page.request.post(apiBase + "/drafts/" + compareDraft.id + "/edit",{data:{
      baseEpisodeRevisionId:compareDraft.baseEpisodeRevisionId,draftRevisionId:compareDraft.draftRevisionId,
      operations:editTargets.map(shotId=>({op:"update",shotId,fields:{action:"换成外景。"}}))}});
    assert.equal(refusedEdit.status(),400);
    if (process.env.STORYPILOT_QA_LOCKS) {
      if (process.env.STORYPILOT_QA_PICTURE_LOCK) {
        assert.deepEqual(compareDraft.pictureOnlyShotIds,[editTargets[0]]);
        assert.deepEqual(compareDraft.lockedShotIds,[...editTargets].sort());
      } else assert.deepEqual(compareDraft.lockedShotIds,[editTargets[1]]);
      await shown(/重拍账本动作.*第 2 镜已锁定/);
      assert.match(await refusedEdit.text(),/锁定/);
    }
  }
  assert.equal(submitted,beforeCompareSubmissions);
  console.log("plan comparison",JSON.stringify({baseline:baselineCompare,turns:compareDraft.trace.length,
    selected:Object.keys(selectedFields),videoWork:compareDraft.comparison?.candidates.map(c => c.video),mediaSubmitted:submitted-beforeCompareSubmissions}));
  if (baselineCompare) {
    await button("放弃草案");
  } else {
    const stateURL = apiBase + "/episodes/" + route.get("episode");
    const original = await (await page.request.get(stateURL)).json();
    await button("应用草案");
    await shown("草案会在这里等待确认。");
    const applied = await (await page.request.get(stateURL)).json();
    if (process.env.STORYPILOT_QA_LOCKS) assert.deepEqual(applied.shots[applied.order[1]],original.shots[original.order[1]]);
    if (process.env.STORYPILOT_QA_PARALLEL_EDIT) assert.equal(applied.shots[applied.order[1]].revision.title,"门口的账本");
    const key = compareDraft.operations[0].shotId;
    assert.deepEqual(applied.shots[key].revision.subtitles,selectedFields.subtitles);
    assert.equal(applied.shots[key].selected.video,original.shots[key].selected.video);
    assert.equal(applied.shots[key].revision.action,original.shots[key].revision.action);
    assert.equal(submitted,beforeCompareSubmissions);
    // Restore the fixture subtitles for the existing independent review and export scenarios.
    const restore = await page.request.post(stateURL + "/shot-edits",{data:{baseEpisodeRevisionId:applied.episodeRevisionId,
      operations:[{op:"update",shotId:key,fields:{subtitles:original.shots[key].revision.subtitles}}]}});
    assert.equal(restore.status(),200);
    await page.reload();
  }
  await shown("草案会在这里等待确认。");
  results.planComparison = true;
  await page.locator('form[data-form="agent"] textarea').fill("把那个地方改一下");
  await button("分析剧情修改");
  await shown("请说明要改哪个镜头，以及希望观众看到什么。");
  assert.equal(await page.locator('form[data-form="draft"]').count(), 0);
  await button("补充目标");
  assert.match(await page.locator('form[data-form="agent"] textarea').inputValue(), /补充说明/);
  results.directorClarifiesGoal = true;
  await page.locator('form[data-form="agent"] textarea').fill("把镜头 1 改成藏账本");
  await button("分析剧情修改");
  await shown("店员没有拿到账本。");
  await page.getByText("查看 Agent 执行记录", { exact: true }).first().click();
  await shown("未通过 · 素材不属于当前剧集");
  await shown("模拟方案，预计 2 项媒体生成");
  const traceLink=page.getByRole("link",{name:"下载本次执行轨迹（JSON）"}).first();
  const downloaded=page.waitForEvent("download");
  await traceLink.click();
  const file=await downloaded;
  const observed=JSON.parse(await readFile(await file.path(),"utf8"));
  assert.equal(observed.endReason,"propose");assert.ok(observed.summary.rejected>=1);
  assert.equal(observed.turns.at(-1).tool,"finish");
  await button("本集 Agent 观测");await modal.getByRole("heading",{name:"最近任务"}).waitFor();
  await modal.getByRole("link",{name:"下载轨迹 "+observed.traceId.slice(0,8)}).waitFor();
  await modal.getByRole("button",{name:"关闭"}).click();
  results.directorObservation = true;
  results.directorRevisesRejectedPatch = true;
  await button("店员翻开账本。");
  assert.equal(await page.locator("#evidence").textContent(), "店员翻开账本。");
  const here = new URL(page.url()).searchParams;
  const prefix = url + "/api/projects/" + here.get("project") + "/production";
  const path = prefix + "/episodes/" + here.get("episode");
  const snapshot = async () => (await page.request.get(path, { maxRetries: 2 })).json();
  const beforeRepair = await snapshot();
  const beforeRepairSubmissions = submitted;
  await button("预览局部返工");
  await modal.getByRole("heading", { name: "确认局部返工", exact: true }).waitFor();
  assert.deepEqual(await modal.locator("ol li").allTextContents(), ["S01 · 分镜图", "S01 · 视频"]);
  assert.equal(submitted, beforeRepairSubmissions);
  await modal.getByRole("checkbox").check();
  await button("暂存草案并启动返工");
  const adopt = page.getByRole("button", { name: "采用返工素材", exact: true });
  await adopt.waitFor({ timeout: 16000 });
  const pendingAdoption = await snapshot();
  const repair = pendingAdoption.tasks.find(job => job.kind === "repair");
  assert.equal(submitted, beforeRepairSubmissions + 2);
  assert.equal(videoInputs.at(-1).input.frameVersionId, repair.repair.steps[0].resultVersionId);
  for (const id of beforeRepair.order) assert.deepEqual(pendingAdoption.shots[id].selected, beforeRepair.shots[id].selected);
  const compareButton = page.locator('[data-do="compare-repair"][data-id="' + repair.id + '"]');
  await compareButton.click();
  await modal.getByRole("heading", { name: "返工素材对比", exact: true }).waitFor();
  const versions = async () => modal.locator(".repair-pair [data-version]").evaluateAll(rows => rows.map(row => row.dataset.version));
  const previous = beforeRepair.shots[beforeRepair.order[0]].selected;
  const comparisonIds = [previous.frame, repair.repair.steps[0].resultVersionId, previous.video, repair.repair.steps[1].resultVersionId];
  assert.deepEqual(await versions(), comparisonIds);
  await modal.locator("video").first().evaluate(video => video.muted = true);
  await modal.locator("video").last().evaluate(video => video.muted = true);
  await modal.locator("video").first().evaluate(video => video.play());
  await modal.locator("video").last().evaluate(video => video.play());
  assert.equal(await modal.locator("video").first().evaluate(video => video.paused), true);
  const [adoptResponse] = await Promise.all([page.waitForResponse(response => response.url().endsWith("/adopt-repair")),
    button("采用这批素材")]);
  assert.equal(adoptResponse.status(), 200);
  const adopted = await adoptResponse.json();
  assert.deepEqual(adopted.shots[beforeRepair.order[0]].selected, {
    frame: repair.repair.steps[0].resultVersionId, video: repair.repair.steps[1].resultVersionId
  });
  assert.deepEqual(adopted.shots[beforeRepair.order[1]].selected, beforeRepair.shots[beforeRepair.order[1]].selected);
  assert.deepEqual(adopted.review, []);
  await compareButton.click();
  await modal.getByRole("heading", { name: "返工素材对比", exact: true }).waitFor();
  assert.deepEqual(await versions(), comparisonIds);
  await modal.getByText("这批素材已采用", { exact: false }).waitFor();
  assert.equal(await modal.getByRole("button", { name: "采用这批素材" }).count(), 0);
  await button("关闭");
  results.compareRepairKeepsBaseline = true;
  results.scopedRepairAndAdoption = true;
  await exportZip("revised.zip");
  let renderedReviewUrl;
  if (process.env.STORYPILOT_QA_RENDER) {
    failNextRender = true;
    await button("合成成片");
    await modal.getByRole("heading", { name: "合成成片", exact: true }).waitFor();
    assert.equal(await modal.locator(".danger").count(), 0);
    for (const checkbox of await modal.getByRole("checkbox").all()) await checkbox.check();
    const beforeRenderRetry = submitted;
    await button("开始合成");
    await button("仅重试成片合成");
    const interruptedRender = (await snapshot()).tasks.find(task => task.kind === "render");
    await button("播放成片");
    await modal.getByRole("heading", { name: "成片预览" }).waitFor();
    const video = modal.locator("video");
    await page.waitForFunction(() => document.querySelector("dialog video")?.readyState >= 1);
    assert.deepEqual(await video.evaluate(node => [node.videoWidth, node.videoHeight]), [720, 1280]);
    const streamUrl = await video.getAttribute("src");
    assert.ok(streamUrl.endsWith("/" + interruptedRender.id + "/play"));
    assert.equal(submitted, beforeRenderRetry);
    results.exportRenderResumedWithoutMediaResubmit = true;
    const range = await page.request.get(url + streamUrl, { headers: { Range: "bytes=0-31" } });
    assert.equal(range.status(), 206);
    const captionUrl = await video.locator("track").getAttribute("src");
    const captions = await (await page.request.get(url + captionUrl)).text();
    assert.match(captions, /00:00:01\.500 --> 00:00:02\.200/);
    const [download] = await Promise.all([page.waitForEvent("download"), modal.getByRole("link", { name: "下载 MP4" }).click()]);
    const file = join(folder, "finished.mp4");
    await download.saveAs(file);
    const metadata = JSON.parse(execFileSync(process.env.STORYPILOT_FFPROBE || "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_name,codec_type:format=duration", "-of", "json", file], { encoding: "utf8" }));
    assert.deepEqual(metadata.streams.map(stream => stream.codec_name), ["h264", "aac", "mov_text"]);
    assert.ok(Math.abs(Number(metadata.format.duration) - 3) < 0.15);
    results.renderedEpisode = true;
    renderedReviewUrl = url + streamUrl.replace(/\/play$/, "/review");
    const invalid = await page.request.post(renderedReviewUrl, { data: {
      shotId: beforeRepair.order[0], timeMs: 1500, request: "目标不一致", baseEpisodeRevisionId: adopted.episodeRevisionId
    } });
    assert.equal(invalid.status(), 400);
    await modal.locator("[data-render-seek]").selectOption("1500");
    assert.equal(await modal.locator("[data-review-position]").textContent(), "00:01.500 · 镜头 2");
    await modal.locator("textarea").fill("让店员打开账本后停顿一下");
    await modal.getByLabel("加入相邻镜头首尾帧").check();
    await button("交给导演 Agent 分析");
    const reviewPanel = modal.locator("[data-review-flow]");
    await reviewPanel.getByText("审看反馈已定位到第 2 镜头。").waitFor();
    await reviewPanel.getByText("样例画面中的道具位置已核对").waitFor();
    assert.equal(await reviewPanel.getByText("无效位置不能进入审看证据").count(), 0);
    await button("查看返工范围");
    await reviewPanel.getByRole("heading", { name: "返工范围" }).waitFor();
    assert.deepEqual((await reviewPanel.locator("ul").first().locator("li").allTextContents()), ["S02 · 分镜图", "S02 · 视频"]);
    await reviewPanel.getByRole("checkbox").check();
    failNextRender = true;
    await button("生成候选成片");
    await button("仅重试候选合成");
    await reviewPanel.getByRole("button", { name: "采用并预览新版" }).waitFor({ timeout: 20000 });
    const beforeAdopt = await snapshot();
    assert.equal(beforeAdopt.shots[beforeRepair.order[1]].revision.id, adopted.shots[beforeRepair.order[1]].revision.id);
    assert.deepEqual(beforeAdopt.shots[beforeRepair.order[1]].selected, adopted.shots[beforeRepair.order[1]].selected);
    await button("采用并预览新版");
    await page.waitForFunction(original => document.querySelector("dialog video")?.getAttribute("src") !== original &&
      document.querySelector("dialog video")?.readyState >= 1, streamUrl);
    await button("关闭");
    await shown("旧版成片");
    results.inlineReviewStagesAndVisualEvidence = true;
    const updatedFromReview = await snapshot();
    assert.notEqual(updatedFromReview.shots[beforeRepair.order[1]].selected.video, adopted.shots[beforeRepair.order[1]].selected.video);
    assert.deepEqual(updatedFromReview.shots[beforeRepair.order[0]].selected, adopted.shots[beforeRepair.order[0]].selected);
    results.renderReviewToScopedRepair = true;
  }
  await page.reload();
  await shown("便利店交接");
  assert.equal(await page.getByRole("link", { name: "下载制作包", exact: true }).count(), 2);
  results.revisionAndReload = true;

  const cookie = (await page.context().cookies()).map(({name, value}) => name + "=" + value).join("; ");
  const fetchAsCreator = (target, body = {}) => fetch(target, { ...body,
    headers: { ...body.headers, ...(cookie ? { Cookie: cookie } : {}) } });
  const priorUsage = inviteCode ? await (await fetchAsCreator(url + "/api/usage")).json() : null;
  const current = await (await fetchAsCreator(path)).json();
  const plan = await (await fetchAsCreator(path + "/generation-plans", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "frame", targets: [current.order[0]], baseEpisodeRevisionId: current.episodeRevisionId }) })).json();
  const submit = () => fetchAsCreator(prefix + "/generation-plans/" + plan.planId + "/submit", { method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "integration-duplicate" },
    body: JSON.stringify(plan.estimatedCost.status === "estimated" ? { acknowledgeEstimate: true } : { acknowledgeUnknownCost: true })
  }).then(response => response.json());
  const [first, second] = await Promise.all([submit(), submit()]);
  assert.equal(first.tasks[0].id, second.tasks[0].id);
  if (priorUsage) {
    const newestUsage = await (await fetchAsCreator(url + "/api/usage")).json();
    assert.equal(newestUsage.limits.image.used, priorUsage.limits.image.used + 1);
    results.quotaIdempotency = true;
  }
  await fetchAsCreator(path + "/shot-edits", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ baseEpisodeRevisionId: current.episodeRevisionId,
      operations: [{ op: "update", shotId: current.order[0], fields: { framing: "远景" } }] }) });
  const target = prefix + "/tasks/" + first.tasks[0].id;
  let job;
  for (let i = 0; i < 50; i++) {
    job = await (await fetchAsCreator(target)).json();
    if (job.state === "succeeded") break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(job.resultVersionId);
  const latest = await (await fetchAsCreator(path)).json();
  if (renderedReviewUrl) {
    const stale = await page.request.post(renderedReviewUrl, { data: {
      shotId: current.order[0], timeMs: 0, request: "旧镜头", baseEpisodeRevisionId: latest.episodeRevisionId
    } });
    assert.equal(stale.status(), 409);
    results.staleRenderReviewRejected = true;
  }
  assert.equal(latest.shots[current.order[0]].selected.frame, current.shots[current.order[0]].selected.frame);
  assert.deepEqual(issues, []);
  results.idempotencyAndLateCandidate = true;

  await page.reload();
  await page.locator('form[data-form="agent"] textarea').fill("重新调整镜头 1 的景别");
  await button("分析剧情修改");
  const retryDraft = page.locator('form[data-form="draft"]');
  await retryDraft.getByText("镜头 1 · update").click();
  await retryDraft.getByLabel("景别").fill("特写");
  await button("预览局部返工");
  await modal.getByRole("heading", { name: "确认局部返工", exact: true }).waitFor();
  assert.deepEqual(await modal.locator("ol li").allTextContents(), ["S01 · 分镜图", "S01 · 视频"]);
  const beforeFailure = submitted;
  failNextResult = true;
  await modal.getByRole("checkbox").check();
  await button("暂存草案并启动返工");
  await shown("供应商步骤中断，请查看任务和已生成候选", 16000);
  const failedState = await snapshot();
  const failedRepair = failedState.tasks.find(job => job.kind === "repair");
  assert.equal(failedRepair.repair.steps[0].state, "downloadFailed");
  assert.equal(failedRepair.repair.steps[1].taskId, undefined);
  assert.equal(submitted, beforeFailure + 1);
  assert.deepEqual(failedState.shots[current.order[0]].selected, latest.shots[current.order[0]].selected);
  results.repairStopsOnFailedFrame = true;

  if (process.env.STORYPILOT_QA_RENDER) {
    await button("制作整集样片");
    await modal.getByRole("heading", { name: "制作整集样片" }).waitFor();
    assert.deepEqual(await modal.locator("ol li").allTextContents(), ["S01 · 分镜图", "S01 · 视频"]);
    assert.ok((await modal.locator("ul li").allTextContents()).includes("S02 · 视频"));
    const beforeProduction = submitted;
    failNextRender = true;
    for (const checkbox of await modal.getByRole("checkbox").all()) await checkbox.check();
    await button("确认并制作样片");
    await shown("素材已就绪，样片合成失败", 20000);
    const failedProduction = (await snapshot()).tasks.find(task => task.repair?.episodeProduction);
    assert.ok(failedProduction.repair.canRetryRender);
    assert.equal(submitted, beforeProduction + 2);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#production-progress").getByRole("status").getByText("样片合成失败，可重试").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await button("查看制作任务");
    assert.equal(await page.evaluate(() => document.activeElement.id), "task-" + failedProduction.id);
    await button("仅重试样片合成");
    await page.setViewportSize({ width: 1440, height: 990 });
    await page.getByRole("button", { name: "采用整集样片", exact: true }).waitFor({ timeout: 20000 });
    const resumedProduction = (await snapshot()).tasks.find(task => task.id === failedProduction.id);
    assert.equal(resumedProduction.repair.renderId, failedProduction.repair.renderId);
    assert.deepEqual(resumedProduction.repair.steps.map(step => step.resultVersionId),
      failedProduction.repair.steps.map(step => step.resultVersionId));
    results.sampleRenderResumedWithoutMediaResubmit = true;
    assert.equal(submitted, beforeProduction + 2);
    const staged = await snapshot();
    assert.deepEqual(staged.shots[staged.order[0]].selected, failedState.shots[staged.order[0]].selected);
    await button("播放样片");
    await modal.getByRole("heading", { name: "成片预览" }).waitFor();
    await page.waitForFunction(() => document.querySelector("dialog video")?.readyState >= 1);
    assert.equal(await modal.getByRole("button", { name: "交给导演 Agent 分析" }).isDisabled(), true);
    await button("关闭");
    await button("采用整集样片");
    await page.getByRole("button", { name: "采用整集样片", exact: true }).waitFor({ state: "detached" });
    const finished = await snapshot();
    const producing = finished.tasks.find(task => task.repair?.episodeProduction);
    const render = finished.tasks.find(task => task.id === producing.repair.renderId);
    assert.ok(producing.repair.adopted && !render.candidate);
    assert.equal(render.episodeRevisionId, finished.episodeRevisionId);
    assert.notEqual(finished.shots[finished.order[0]].selected.video, staged.shots[staged.order[0]].selected.video);
    assert.deepEqual(finished.shots[finished.order[1]].selected, staged.shots[staged.order[1]].selected);
    results.episodeProductionReusesAndRenders = true;
  }
  if (process.env.STORYPILOT_QA_V02) {
    await button("确认剧本并提取资产");
    const assetDraft = page.locator('[data-form="asset-draft"]');
    await assetDraft.waitFor();
    const original = assetDraft.locator("fieldset").first();
    const alias = assetDraft.locator("fieldset").last();
    const mergeId = await original.getAttribute("data-candidate");
    await alias.locator("select").selectOption("merge:" + mergeId);
    await button("应用资产草案");
    await page.getByRole("button", { name: "店员", exact: true }).click();
    await page.locator('[name="voicePresetId"]').selectOption("narrator");
    await button("保存角色音色");
    let episode = await snapshot();
    const character = Object.values(episode.assets).find(asset => asset.name === "店员");
    assert.deepEqual(character.aliases, ["小陈"]);
    assert.equal(character.voiceBinding.presetId, "narrator");
    await selectShot(1).click();
    const form = page.locator('[data-form="shot"]');
    await form.getByRole("button", { name: "添加对白" }).click();
    await form.locator('[name="speakerAssetId"]').selectOption(character.id);
    await form.locator('[name="lineText"]').fill("等一下，我来看看账本。");
    await button("保存镜头");
    await shown("等一下，我来看看账本。");
    const before = submitted;
    await button("制作整集样片");
    await modal.getByRole("heading", { name: "制作整集样片" }).waitFor();
    assert.deepEqual(await modal.locator("ol li").allTextContents(), ["S01 · 逐句配音"]);
    for (const checkbox of await modal.getByRole("checkbox").all()) await checkbox.check();
    failNextResult = true;
    await button("确认并制作样片");
    await page.locator("#task-list > li").filter({ has: page.getByText("整集制作", { exact: true }) })
      .first().getByRole("button", { name: "重试下载并续跑", exact: true }).click({ timeout: 16000 });
    await page.getByRole("button", { name: "采用整集样片", exact: true }).waitFor({ timeout: 20000 });
    assert.equal(submitted, before + 1);
    episode = await snapshot();
    const plan = episode.tasks.find(task => task.repair?.episodeProduction && !task.repair.adopted);
    const timeline = await (await page.request.get(prefix + "/exports/" + plan.repair.renderId + "/timeline")).json();
    assert.deepEqual(timeline.shots[0].lines.map(line => [line.text, line.endMs - line.startMs]), [["等一下，我来看看账本。", 400]]);
    await button("采用整集样片");
    await page.getByRole("button", { name: "采用整集样片", exact: true }).waitFor({ state: "detached" });
    results.assetDraftVoiceAndRecovery = true;
  }

  if (process.env.STORYPILOT_QA_TRIM) {
    const before = await snapshot();
    const currentRender = before.tasks.find(task => task.kind === "render" && task.available && !task.candidate);
    const oldTimeline = await (await page.request.get(prefix + "/exports/" + currentRender.id + "/timeline")).json();
    await page.locator('[data-do="play-render"][data-id="' + currentRender.id + '"]').click();
    const preview = modal.locator("video");
    await preview.waitFor();
    await modal.getByRole("button", { name: "裁切当前镜头", exact: true }).click();
    await modal.locator('[name="startMs"]').fill("250");
    await modal.locator('[name="endMs"]').fill("1250");
    const calls = submitted;
    await button("保存并重合成");
    await modal.getByRole("heading", { name: "合成成片", exact: true }).waitFor();
    const trimmed = await snapshot();
    for (const checkbox of await modal.getByRole("checkbox").all()) await checkbox.check();
    await button("开始合成");
    let composed;
    for (let i = 0; i < 50; i++) {
      composed = (await snapshot()).tasks.find(task => task.kind === "render" && task.id !== currentRender.id &&
        task.episodeRevisionId === trimmed.episodeRevisionId && task.available);
      if (composed) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert(composed, "trimmed film should render");
    const latest = await snapshot();
    assert.deepEqual(latest.shots[latest.order[0]].selected, before.shots[before.order[0]].selected);
    assert.equal(submitted, calls);
    const newTimeline = await (await page.request.get(prefix + "/exports/" + composed.id + "/timeline")).json();
    assert.equal(newTimeline.shots[0].endMs, 1000);
    assert.equal(newTimeline.shots[1].startMs, 1000);
    assert.equal(oldTimeline.shots[1].startMs, 1500);
    const captions = await (await page.request.get(prefix + "/exports/" + composed.id + "/subtitles")).text();
    assert.match(captions, /00:00:00\.000 --> 00:00:00\.450/);
    if (oldTimeline.shots[0].lines.length) assert.equal(newTimeline.shots[0].lines[0].endMs, 150);
    await page.locator('[data-do="play-render"][data-id="' + composed.id + '"]').click();
    await page.waitForFunction(() => document.querySelector("dialog video")?.readyState >= 1);
    const duration = await modal.locator("video").evaluate(video => video.duration);
    assert(duration >= 2.5 && duration < 2.7);
    await button("关闭");
    results.trimRetainsSourcesAndRebasesTimeline = true;
  }

  if (process.env.STORYPILOT_QA_SCRIPT_REPAIR) {
    const before = await snapshot();
    const [target, other] = before.order;
    const oldQuote = before.shots[target].revision.evidence.quote;
    const changed = await page.request.post(path + "/script-versions", { data: {
      baseEpisodeRevisionId: before.episodeRevisionId,
      text: before.script.text.replace(oldQuote, "门口亮起红灯。")
    } });
    assert.equal(changed.status(), 201, await changed.text());
    await page.reload();
    const finding = page.locator('[data-do="repair-script-drift"][data-id="' + target + '"]');
    await finding.click();
    await page.getByText("第 1 镜头改为门口亮起红灯。", { exact: true }).waitFor();
    const current = await snapshot();
    const draft = current.drafts[0];
    assert.equal(draft.trace.filter(step => !step.ok).length, 2);
    const draftPath = prefix + "/drafts/" + draft.id;
    const tampered = await page.request.post(draftPath + "/edit", { data: {
      baseEpisodeRevisionId: current.episodeRevisionId, draftRevisionId: draft.draftRevisionId,
      operations: [{ ...draft.operations[0], shotId: other }]
    } });
    assert.equal(tampered.status(), 400, await tampered.text());
    assert.equal(await page.locator('[data-form="draft"] textarea[name="quote"]').inputValue(), "门口亮起红灯。");
    await button("预览局部返工");
    await modal.getByRole("heading", { name: "确认局部返工" }).waitFor();
    assert.deepEqual(await modal.locator("ol li").allTextContents(), ["S01 · 分镜图", "S01 · 视频"]);
    const beforeSubmissions = submitted;
    await modal.getByRole("checkbox").check();
    await button("暂存草案并启动返工");
    await button("采用返工素材");
    await finding.waitFor({ state: "detached" });
    const after = await snapshot();
    assert.equal(after.shots[target].revision.evidence.quote, "门口亮起红灯。");
    assert.equal(after.shots[target].revision.evidence.scriptRevisionId, after.script.id);
    assert.notEqual(after.shots[target].selected.video, before.shots[target].selected.video);
    assert.equal(submitted, beforeSubmissions + 2);
    assert.deepEqual(after.shots[other], before.shots[other]);
    results.scriptRepairIsAnchoredAndScoped = true;
  }

  if (process.env.STORYPILOT_QA_RENDER) {
    const post = async (path, data, status = 200, multipart = false) => {
      const response = await page.request.post(path, multipart ? { multipart: data } : { data });
      assert.equal(response.status(), status, await response.text());
      return response.json();
    };
    const project = await post(url + "/api/projects", { title: "六镜头换图验收", format: "comic" }, 201);
    const production = url + "/api/projects/" + project.id + "/production";
    const actions = ["阿禾拉开抽屉。", "玻璃反射雨灯。", "相机快门合拢。", "阿禾举起照片。", "墙上钟表停住。", "灯光渐暗。"];
    let state = await post(production + "/episodes", { title: "参考图换版", scriptText: actions.join("\n") }, 201);
    const episodeApi = production + "/episodes/" + state.id;
    const getEpisode = async () => (await page.request.get(episodeApi)).json();
    const based = fields => ({ ...fields, baseEpisodeRevisionId: state.episodeRevisionId });
    const asset = (await post(episodeApi + "/assets", based({ category: "character", name: "阿禾" }), 201)).asset;
    state = await getEpisode();
    state = await post(episodeApi + "/shot-edits", based({ operations: actions.map((action, index) => ({
      op: "insert", fields: { title: "换图验收镜头 " + (index + 1), action, quote: action, durationMs: 1500,
        assetIds: index === 3 ? [asset.id] : [] }
    })) }));
    await page.goto(url + "/?project=" + project.id + "&episode=" + state.id);
    await button("生成分镜图");
    await shown("请核对可能漏绑的角色");
    await modal.getByRole("button", { name: "S01", exact: true }).click();
    await button("绑定阿禾");
    await button("生成分镜图");
    await shown("请为以下素材选用参考图：阿禾");
    await modal.getByRole("button", { name: "打开阿禾", exact: true }).click();
    await page.getByRole("heading", { name: "阿禾 · 角色", exact: true }).waitFor();
    const uploadNew = (slot, targetId, buffer, mimeType, name) =>
      post(episodeApi + "/uploads", based({ slot, targetId, file: { buffer, mimeType, name } }), 201, true);
    const selectAsset = async file => {
      state = await post(production + "/assets/" + asset.id + "/selection", based({ assetVersionId: file.id }));
    };
    state = await getEpisode();
    const original = await uploadNew("referenceImage", asset.id, image, "image/png", "a.png");
    await selectAsset(original);
    for (const targetId of state.order) {
      const frame = await uploadNew("frame", targetId, image, "image/png", "frame.png");
      state = await post(production + "/shots/" + targetId + "/selection", based({ slot: "frame", mediaVersionId: frame.id }));
      const clip = await uploadNew("video", targetId, video, "video/mp4", "clip.mp4");
      state = await post(production + "/shots/" + targetId + "/selection", based({ slot: "video", mediaVersionId: clip.id }));
    }
    const baseline = state;
    const before = await post(episodeApi + "/export-plans", based({ format: "zip" }));
    const baselinePlan = await post(episodeApi + "/episode-production", based({}));
    assert.deepEqual(baselinePlan.videoImpact, { total: 6, regenerate: 0, reused: 6 });
    const replacementImage = await readFile(new URL("./demo-media/placeholder.png", import.meta.url));
    const replacement = await uploadNew("referenceImage", asset.id, replacementImage, "image/png", "b.png");
    await selectAsset(replacement);
    await page.reload();
    await button("制作整集样片");
    await shown("共 6 个镜头 · 复用 4 · 需生成 2");
    assert.deepEqual(await modal.locator("ol li").allTextContents(), ["S01 · 分镜图", "S01 · 视频", "S04 · 分镜图", "S04 · 视频"]);
    const priorSubmissions = submitted;
    const priorVideos = videoInputs.length;
    for (const checkbox of await modal.getByRole("checkbox").all()) await checkbox.check();
    await button("确认并制作样片");
    await page.getByRole("button", { name: "采用整集样片", exact: true }).waitFor({ timeout: 30000 });
    assert.equal(submitted - priorSubmissions, 4);
    assert.deepEqual(videoInputs.slice(priorVideos).map(request => request.input.image.assets[0].versionId),
      [replacement.id, replacement.id]);
    state = await getEpisode();
    assert.deepEqual(state.order.map(id => state.shots[id].selected), baseline.order.map(id => baseline.shots[id].selected));
    await button("播放样片");
    await page.waitForFunction(() => document.querySelector("dialog video")?.readyState >= 1);
    await button("关闭");
    await button("采用整集样片");
    await page.getByRole("button", { name: "采用整集样片", exact: true }).waitFor({ state: "detached" });
    state = await getEpisode();
    const after = await post(episodeApi + "/export-plans", based({ format: "zip" }));
    const changed = after.manifest.shots.filter((shot, index) => shot.videoVersionId !== before.manifest.shots[index].videoVersionId);
    assert.deepEqual(changed.map(shot => shot.number), [1, 4]);
    assert.deepEqual(changed.map(shot => shot.referenceVersions[0].versionId), [replacement.id, replacement.id]);
    assert.deepEqual([0, 3].map(index => before.manifest.shots[index].referenceVersions[0].versionId), [original.id, original.id]);
    const prior = state;
    const beforeReuse = submitted;
    await button("新建剧集");
    await modal.getByLabel("剧集名称").fill("照相馆续集");
    await modal.getByLabel("或导入文本文件").setInputFiles({ name: "next.md", mimeType: "text/markdown",
      buffer: Buffer.from("阿禾打开木柜。阿禾拿出底片。") });
    await page.waitForFunction(() => document.querySelector('dialog textarea[name="scriptText"]')?.value === "阿禾打开木柜。阿禾拿出底片。");
    await modal.getByRole("checkbox", { name: /阿禾 · 角色 · 已选图/ }).check();
    await button("创建剧集");
    await page.getByRole("heading", { name: "照相馆续集", exact: true }).waitFor();
    const nextEpisode = new URL(page.url()).searchParams.get("episode");
    const nextApi = production + "/episodes/" + nextEpisode;
    const initialNext = await (await page.request.get(nextApi)).json();
    assert.notEqual(nextEpisode, state.id);
    assert.equal(initialNext.assets[asset.id].selected, replacement.id);
    assert.deepEqual(initialNext.order, []);
    await button("开始提取人物和场景");
    await button("检查角色与场景");
    const link = page.locator('form[data-form="asset-draft"] select[name="mapping"]');
    assert.equal(await link.inputValue(), "link:" + asset.id);
    await button("应用资产草案");
    await btn("开始设计分镜").waitFor();
    await page.reload();
    await shown("本项目其他剧集 · 参考图换版（2 镜引用）");
    assert.equal((await getEpisode()).episodeRevisionId, prior.episodeRevisionId);
    assert.equal(submitted, beforeReuse);
    results.nextEpisodeReusesReferences = true;
    // Return to the main scenario for its cross-account export check.
    await page.goto(url + "/?project=" + here.get("project") + "&episode=" + here.get("episode"));
    results.referenceReplacementReusesFourOfSix = true;
  }

  if (inviteCode) {
    const context = await browser.newContext();
    try {
      const other = await context.request.post(url + "/api/auth/register", {
        data: { username: "creator-b", password, inviteCode: inviteStore?.create().token ?? inviteCode }
      });
      assert.equal(other.status(), 200, await other.text());
      const exportUrl = await page.getByRole("link", { name: "下载制作包", exact: true }).first().getAttribute("href");
      assert.equal((await context.request.get(url + exportUrl)).status(), 404);
      assert.deepEqual(await (await context.request.get(url + "/api/projects")).json(), []);
    } finally { await context.close(); }
    await button("退出");
    await page.getByRole("heading", { name: "登录工作台" }).waitFor();
    await page.getByLabel("用户名").fill("creator-a");
    await page.getByLabel("密码", { exact: true }).fill(password);
    await button("登录");
    await page.getByRole("button", { name: "继续制作", exact: true }).first().waitFor();
    results.inviteLoginAndExportIsolation = true;
    if (managedInvites) results.managedInvitationLink = true;
  }
  if (process.env.STORYPILOT_QA_PRODUCTION) {
    const username = "production-verifier";
    const accepted = await page.request.post(url + "/api/auth/register", {
      data: { username, password, inviteCode: inviteStore?.create().token ?? inviteCode }
    });
    assert.equal(accepted.status(), 200);
    const result = await smoke({ origin: url, username, password, allowLoopback: true, fullProduction: true,
      budgetMinor: 1000, currency: "CNY", timeoutMs: 90_000 });
    assert.equal(result.shots, 6);
    assert.notEqual(result.initialRenderId, result.revisedRenderId);
    results.fullProductionSmoke = true;
  }
  if (process.env.STORYPILOT_QA_RENDER) {
    await page.setViewportSize({ width: 390, height: 844 });
    await button("用已有剧本开始");
    await modal.locator('input[type="file"]').setInputFiles({ name: "pilot.txt", mimeType: "text/plain",
      buffer: Buffer.from("店员翻开账本。顾客接过账本。门口的灯亮起。") });
    await page.waitForFunction(() => document.querySelector('[name="scriptText"]')?.value.startsWith("店员翻开账本。"));
    await modal.getByLabel("项目名称（可选）").fill("首次使用 · 试拍");
    await button("用这份剧本开始制作");
    await btn("开始提取人物和场景").waitFor();
    const entry = new URL(page.url());
    const domain = "/api/projects/" + entry.searchParams.get("project") + "/production";
    const ep = domain + "/episodes/" + entry.searchParams.get("episode");
    const snapshot = async () => (await page.request.get(url + ep)).json();
    const submit = async (route, data, expected) => {
      const response = await page.request.post(url + route, { data });
      assert.equal(response.status(), expected, await response.text());
      return response.json();
    };
    await page.reload();
    await button("制作整集样片");
    await modal.getByText("请先采用一份分镜").waitFor();
    assert.equal(await modal.getByText("直接用已有镜头合成样片。").count(), 0);
    await button("查看当前制作步骤");
    await button("开始提取人物和场景");
    await button("检查角色与场景");
    await button("应用资产草案");
    await button("预检参考图生成");
    await modal.locator('input[name="cost"]').check();
    await modal.locator('form[data-form="submit-plan"] button').click();
    await button("查看待选参考图");
    await button("采用选中的参考图");
    await button("开始设计分镜");
    await button("审阅分镜草案");
    await page.locator('form[data-form="draft"] button[value="apply"]').click();
    const beforePreview = submitted;
    await btn("进入静帧预演").waitFor();
    const storyboard = await snapshot();
    const reference = Object.values(storyboard.assets).find(asset => asset.selected);
    assert.ok(reference);
    await submit(ep + "/shot-edits", { baseEpisodeRevisionId: storyboard.episodeRevisionId,
      operations: [{ op: "update", shotId: storyboard.order[1], fields: { assetIds: [reference.id] } }] }, 200);
    await page.reload();
    const saved = await snapshot();
    const previewResponse = await page.request.get(url + ep + "/previsualization");
    assert.equal(previewResponse.status(), 200);
    const stills = await previewResponse.json();
    assert.equal(stills.episodeRevisionId, saved.episodeRevisionId);
    assert.deepEqual(stills.shots.map(shot => shot.id), saved.order);
    assert.equal(stills.durationMs, saved.order.reduce((sum, key) => sum + saved.shots[key].revision.durationMs, 0));
    await button("进入静帧预演");
    const stage = modal.locator("[data-previsual]");
    assert.equal(stills.shots[0].image, null);
    assert.equal(stills.shots[1].image.id, reference.selected);
    await modal.getByRole("button", { name: /^定位 S01/ }).click();
    await stage.getByText("这个镜头还没有可用图片").waitFor();
    await stage.locator("[data-previsual-caption]").filter({ hasText: "店员翻开账本。" }).waitFor();
    await modal.getByRole("button", { name: "播放预演", exact: true }).click();
    await page.waitForFunction(() => Number(document.querySelector("[data-previsual-range]")?.value) > 100);
    await modal.getByRole("button", { name: "暂停预演", exact: true }).click();
    await modal.getByRole("button", { name: /^定位 S02/ }).click();
    assert.equal(Number(await stage.getByLabel("预演进度").inputValue()), stills.shots[1].startMs);
    await stage.locator("[data-previsual-source]").filter({ hasText: /^参考图 ·/ }).waitFor();
    await page.waitForFunction(() => document.querySelector("[data-previsual-image]")?.naturalWidth > 0);
    await modal.getByRole("button", { name: "预检生成分镜图", exact: true }).click();
    await modal.getByRole("heading", { name: "确认生成", exact: true }).waitFor();
    await modal.getByRole("button", { name: "关闭", exact: true }).click();
    assert.equal(submitted, beforePreview);

    await button("进入静帧预演");
    await modal.locator('[name="trialShotIds"]').nth(1).uncheck();
    const mode = modal.locator('[name="trialReferenceMode"]');
    await mode.selectOption("primary");
    await modal.getByRole("button", { name: "预检所选镜头", exact: true }).click();
    await modal.getByRole("alert").filter({ hasText: "参考图对照需要选择两个镜头" }).waitFor();
    await mode.selectOption("");
    await modal.getByRole("button", { name: "预检所选镜头", exact: true }).click();
    await modal.getByText("共 1 个镜头 · 复用 0 · 需生成 1").waitFor();
    await modal.getByRole("button", { name: "关闭", exact: true }).click();
    assert.equal(submitted, beforePreview);
    results.stillPrevisualizationAndTrialSelection = true;

    await button("进入静帧预演");
    await modal.getByRole("button", { name: "预检所选镜头", exact: true }).click();
    await modal.getByText("共 2 个镜头 · 复用 0 · 需生成 2").waitFor();
    await modal.locator('input[name="cost"]').check();
    const beforeTrial = submitted;
    await button("确认并试拍");
    await page.reload();
    await button("播放试拍");
    await page.waitForFunction(() => document.querySelector("dialog video")?.readyState >= 1);
    await modal.getByText("回看试拍前的预演", { exact: true }).click();
    const trialBaseline = modal.locator("details[open]").filter({ hasText: "回看试拍前的预演" });
    await trialBaseline.getByText("店员翻开账本。", { exact: true }).waitFor();
    await trialBaseline.getByText(/缺少分镜图和已选参考图/).waitFor();
    const baselineImage = trialBaseline.locator("img");
    assert.equal(await baselineImage.getAttribute("src"), domain + "/media/" + reference.selected + "/content");
    await page.waitForFunction(() => document.querySelector("dialog details[open] img")?.naturalWidth > 0);
    await modal.getByText("回看试拍前的预演", { exact: true }).click();
    results.trialPrevisualizationPlayback = true;
    await modal.getByText("记录试拍验收", { exact: true }).click();
    for (const shot of await modal.locator('[name="usableShotIds"]').all()) await shot.check();
    await button("回看片段切点");
    await page.waitForFunction(() => document.querySelector("dialog video")?.dataset.previewing === "true");
    await page.waitForFunction(() => {
      const video = document.querySelector("dialog video");
      return video?.paused && !video.dataset.previewing && video.currentTime < 0.1;
    });
    const appearance = modal.locator('[name="characterAppearance"]');
    const continuity = modal.locator('[name="actionContinuity"]');
    await appearance.selectOption("pass");
    await continuity.selectOption("issue");
    await modal.locator('[name="note"]').fill("已核对第一镜头");
    await modal.locator('form[data-form="trial-feedback"] [name="amount"]').fill("1.20");
    await button("保存试拍记录");
    await modal.getByText("已记录 2/2 个可用镜头").waitFor();
    await page.reload();
    await button("播放试拍");
    await modal.getByText("记录试拍验收", { exact: true }).click();
    assert.equal(await appearance.inputValue(), "pass");
    assert.equal(await continuity.inputValue(), "issue");
    await modal.getByText("已记录 2/2 个可用镜头").waitFor();
    await button("采用试拍素材，继续制作");
    const trial = await snapshot();
    assert.equal(trial.order.filter(key => trial.shots[key].selected.video).length, 2);
    assert.equal(submitted - beforeTrial, 4);
    const trialTask = trial.tasks.find(task => task.trial);
    assert(trialTask.candidate);
    const trialRun = trial.tasks.find(task => task.repair?.trialShotIds);
    assert.deepEqual(trialRun.repair.trialFeedback,
      { usableShotIds: trial.order.slice(0, 2), note: "已核对第一镜头", costMinor: 120, currency: "CNY",
        usableShotCount: 2, trialShotCount: 2, continuity: { characterAppearance: "pass", actionContinuity: "issue" } });
    assert.deepEqual(trialRun.repair.trialAdoptedShotIds, trial.order.slice(0, 2));
    await button("预检整集制作");
    await modal.getByText("共 3 个镜头 · 复用 2 · 需生成 1").waitFor();
    await modal.locator('input[name="cost"]').check();
    await button("确认并制作样片");
    await button("采用整集样片");
    await page.locator('#task-list button', { hasText: /^播放成片$/ }).first().click();
    const source = await modal.locator("video").getAttribute("src");
    const baseline = await snapshot();
    assert.equal(submitted - beforeTrial, 6);
    assert.deepEqual(baseline.order.slice(0, 2).map(key => baseline.shots[key].selected.video),
      trial.order.slice(0, 2).map(key => trial.shots[key].selected.video));
    results.scriptIntakeGuidedTrialAndReuse = true;

    await submit(source.replace(/\/play$/, "/review"), { timeMs: 0, shotId: baseline.order[0],
      adjacentShotId: baseline.order[2], request: "越界的镜头", baseEpisodeRevisionId: baseline.episodeRevisionId }, 400);
    await modal.locator('[name="adjacentShotId"]').selectOption(baseline.order[1]);
    await modal.getByRole("button", { name: "回看两镜衔接" }).waitFor();
    await modal.locator('[name="request"]').fill("让两镜头的账本位置一致");
    await button("交给导演 Agent 分析");
    await modal.getByText("审看范围 S01、S02").waitFor();
    await button("查看返工范围");
    await modal.getByText(/重做视频 S01、S02 ·\s*复用视频 S03/).waitFor();
    await modal.locator('[data-form="review-submit"] input').check();
    await button("生成候选成片");
    await button("采用并预览新版");
    const revised = await snapshot();
    assert.notEqual(revised.shots[baseline.order[0]].selected.video, baseline.shots[baseline.order[0]].selected.video);
    assert.notEqual(revised.shots[baseline.order[1]].selected.video, baseline.shots[baseline.order[1]].selected.video);
    assert.equal(revised.shots[baseline.order[2]].selected.video, baseline.shots[baseline.order[2]].selected.video);
    await button("关闭");
    await button("撤回这次返工");
    const restored = await snapshot();
    assert.deepEqual(restored.order.map(key => restored.shots[key].selected.video),
      baseline.order.map(key => baseline.shots[key].selected.video));
    results.adjacentReviewRepairsAndUndoesAtomically = true;

    await button("精修当前镜头字幕");
    await modal.getByLabel("起点（毫秒）").fill("120");
    await modal.getByLabel("终点（毫秒）").fill("650");
    await modal.locator('[data-cue] [name="text"]').fill("账本，递过来。");
    await button("保存字幕");
    await button("对白与配乐");
    await modal.locator('input[name="file"]').setInputFiles({ name: "mix.wav", mimeType: "audio/wav", buffer: speech });
    await modal.locator("[name=source]").fill("测试配乐");
    await modal.locator("[name=rights]").selectOption("original");
    await button("上传并试听配乐");
    await modal.locator('audio[aria-label="当前配乐"]').waitFor();
    await modal.getByLabel("背景音乐（%）").fill("27");
    await modal.getByLabel("对白与原声（%）").fill("75");
    await button("保存并预检成片");
    await modal.getByRole("heading", { name: "合成成片" }).waitFor();
    const current = await snapshot();
    assert.equal(current.mix.musicPercent, 27);
    assert.equal(current.mix.dialoguePercent, 75);
    const initialManifest = await (await page.request.get(url + source.replace(/\/play$/, "/manifest"))).json();
    assert.notEqual(initialManifest.shots[0].subtitles[0].text, "账本，递过来。");
    const preflight = await submit(ep + "/export-plans", { format: "mp4", baseEpisodeRevisionId: current.episodeRevisionId }, 200);
    assert.deepEqual(preflight.blockers, []);
    assert.deepEqual(preflight.manifest.shots[0].subtitles, [{ startMs: 120, endMs: 650, text: "账本，递过来。" }]);
    assert.equal(preflight.manifest.mix.musicVersionId, current.mix.musicVersionId);
    const composed = await page.request.post(url + domain + "/export-plans/" + preflight.planId + "/submit", {
      data: { acknowledgedIssueIds: preflight.review.map(issue => issue.id) }, headers: { "Idempotency-Key": "new-mix-rendered" }
    });
    assert.equal(composed.status(), 202, await composed.text());
    const composition = await composed.json();
    await page.waitForFunction(id => /已完成|失败/.test(document.querySelector("#task-" + id)?.innerText ?? ""), composition.exportId);
    assert.match(await page.locator("#task-" + composition.exportId).innerText(), /已完成/);
    const downloaded = await page.request.get(url + domain + "/exports/" + composition.exportId + "/play");
    assert.equal(downloaded.status(), 200);
    const finished = join(folder, "creator-finish.mp4");
    await writeFile(finished, await downloaded.body());
    const audio = spawnSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-hide_banner", "-i", finished,
      "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
    assert.equal(audio.status, 0, audio.stderr);
    assert(Number(/max_volume: (-?[\d.]+) dB/.exec(audio.stderr)?.[1]) > -45, audio.stderr);
    const ffprobe = process.env.STORYPILOT_FFPROBE || "ffprobe";
    const streams = execFileSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", finished], { encoding: "utf8" });
    assert.deepEqual(streams.trim().split(/\s+/), ["h264", "aac", "mov_text"]);
    const captions = execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-v", "error", "-i", finished,
      "-map", "0:s:0", "-f", "srt", "-"], { encoding: "utf8" });
    assert.match(captions, /00:00:00,120 --> 00:00:00,650[\s\S]*账本，递过来。/);
    assert.equal(submitted - beforeTrial, 8);
    results.audioMixAndSubtitlePrecision = true;
    await button("关闭");

    // Both renders use the same shots, but different returned clip lengths.
    const active = await snapshot();
    const sideUpload = await page.request.post(url + ep + "/uploads", { multipart: {
      baseEpisodeRevisionId: active.episodeRevisionId, targetId: reference.id, slot: "referenceImage",
      file: { name: "side.png", mimeType: "image/png", buffer: image }
    } });
    assert.equal(sideUpload.status(), 201, await sideUpload.text());
    const side = await sideUpload.json();
    const look = await submit(domain + "/assets/" + reference.id + "/look", {
      episodeId: active.id, baseEpisodeRevisionId: active.episodeRevisionId, views: { side: side.id }
    }, 200);
    const pair = active.order.slice(0, 2);
    const sameShots = await submit(ep + "/shot-edits", { baseEpisodeRevisionId: look.episodeRevisionId,
      operations: pair.map(shotId => ({ op: "update", shotId, fields: { assetIds: [reference.id] } })) }, 200);
    const beforePair = submitted;
    async function produceTrial(mode, seconds) {
      const file = join(folder, mode + ".mp4");
      execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
        "testsrc2=s=180x320:r=30:d=" + seconds, "-c:v", "libx264", "-threads", "2", file]);
      comparisonFootage = await readFile(file);
      const plan = await submit(ep + "/episode-production", { baseEpisodeRevisionId: sameShots.episodeRevisionId,
        trialReferenceMode: mode, trialShotIds: pair }, 200);
      assert.deepEqual(plan.blockers, []);
      const response = await page.request.post(url + domain + "/generation-plans/" + plan.planId + "/submit", {
        data: { [plan.estimatedCost.status === "estimated" ? "acknowledgeEstimate" : "acknowledgeUnknownCost"]: true,
          acknowledgedIssueIds: plan.review.map(issue => issue.id) }, headers: { "Idempotency-Key": "comparison-" + mode }
      });
      assert.equal(response.status(), 202, await response.text());
      const { tasks: [trial] } = await response.json();
      for (let attempt = 0; attempt < 100; attempt++) {
        const task = await (await page.request.get(url + domain + "/tasks/" + trial.id)).json();
        if (task.state === "succeeded") return task.repair.renderId;
        assert.notEqual(task.state, "failed", task.error);
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      assert.fail("等待对照试拍超时");
    }
    const primary = await produceTrial("primary", 1.5);
    const multi = await produceTrial("multi-angle", 3);
    comparisonFootage = undefined;
    assert.equal(submitted - beforePair, 8);
    await page.reload();
    await page.locator("#task-" + primary).getByRole("button", { name: "播放试拍" }).click();
    const player = modal.locator("video").first();
    async function seek(time) {
      await player.evaluate(async (video, time) => {
        const seeked = new Promise(resolve => video.addEventListener("seeked", resolve, { once: true }));
        video.currentTime = time;
        await seeked;
      }, time);
    }
    async function switchTo(label, renderId) {
      await modal.getByRole("button", { name: "播放" + label + "组", exact: true }).click();
      const selector = "#confirmation video";
      await page.waitForFunction(({ selector, renderId }) => {
        const video = document.querySelector(selector);
        return video?.src.endsWith("/" + renderId + "/play") && video.readyState >= 2 && !video.seeking;
      }, { selector, renderId });
      return player.evaluate(video => ({ time: video.currentTime, paused: video.paused }));
    }
    await page.waitForFunction(() => document.querySelector("#confirmation video")?.readyState >= 2);
    await seek(1.9);
    const sameMoment = await switchTo("多角度", multi);
    console.log("trial comparison seek", JSON.stringify({ fromMs: 1900, expectedMs: 3400,
      actualMs: Math.round(sameMoment.time * 1000), additionalSubmissions: submitted - beforePair - 8 }));
    assert(Math.abs(sameMoment.time - 3.4) < .01 && sameMoment.paused);
    await modal.locator("[data-review-position]").filter({ hasText: /镜头 2/ }).waitFor();
    await seek(5.2);
    const clamped = await switchTo("仅主图", primary);
    assert(Math.abs(clamped.time - 2.999) < .01 && clamped.paused);
    const downloadEvent = page.waitForEvent("download");
    await modal.getByRole("link", { name: "下载两组验收证据" }).click();
    const evidenceDownload = await downloadEvent;
    assert.equal(evidenceDownload.suggestedFilename(), "storypilot-trial-comparison.json");
    const evidence = JSON.parse(await readFile(await evidenceDownload.path(), "utf8"));
    assert.deepEqual(evidence.shotIds, pair);
    assert.deepEqual(evidence.groups.map(group => [group.mode, group.renderId, group.calls.length, group.pendingBills]),
      [["primary", primary, 4, 4], ["multi-angle", multi, 4, 4]]);
    results.trialComparisonDownloadsEvidence = true;
    assert.equal(submitted - beforePair, 8);
    results.trialComparisonSyncsShotOffset = true;
    await button("关闭");
  }
  await page.screenshot({ path: join(folder, "workspace.png"), fullPage: true });
  console.log(JSON.stringify({ results, folder, submitted }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ folder, results, issues }));
  console.error(await page.locator("body").innerText().catch(() => ""));
  throw error;
} finally {
  await browser.close();
  if (app) await app.close();
  if (gateway) await new Promise(resolve => gateway.close(resolve));
}





