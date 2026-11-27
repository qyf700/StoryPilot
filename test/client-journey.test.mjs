import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/server.mjs";

const enabled = process.env.STORYPILOT_QA_STUDIO_BROWSER === "1" &&
  process.env.STORYPILOT_TIMELINE_URL && process.env.STORYPILOT_TIMELINE_GATEWAY_KEY;

test("desktop workflow leads from original upload to editable rough, export and frame feedback", {
  skip: !enabled, timeout: 65000
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "storypilot-client-journey-"));
  let app, browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const source = join(dir, "platform.mp4");
  execFileSync(process.env.STORYPILOT_FFMPEG || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=30:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", source]);
  app = createApp({ dbPath: ":memory:", mediaDirectory: dir, workerInterval: 50, accessConfig: {}, releaseProfile: "script" });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(origin);
  await page.getByRole("button", { name: "用自己的视频开始", exact: true }).click();
  await page.locator('input[name="file"]').setInputFiles(source);
  await page.getByRole("button", { name: "导入并编辑", exact: true }).click();

  await page.locator('[data-form="rough-closeup"]').getByRole("button", { name: "编辑原片字幕", exact: true }).click();
  await page.getByRole("button", { name: "新增字幕" }).click();
  const subtitle = page.locator("[data-cue]").last();
  await subtitle.getByLabel("起点（毫秒）").fill("320");
  await subtitle.getByLabel("终点（毫秒）").fill("950");
  await subtitle.getByLabel("字幕", { exact: true }).fill("站台提示");
  await page.getByRole("button", { name: "保存并制作粗剪", exact: true }).click();
  const workflow = page.getByRole("region", { name: "制作流程" });
  await workflow.getByText("1 条已保存字幕").waitFor();
  await workflow.getByRole("button", { name: "打开本版粗剪" }).waitFor({ timeout: 23000 });
  // Reopening the saved project restores its actual current stage.
  await page.reload();
  await workflow.getByRole("button", { name: "打开本版粗剪" }).click();
  await page.getByRole("button", { name: "在四轨继续剪辑" }).click();
  await page.waitForURL("**/timeline?*");
  await page.waitForFunction(() => document.querySelector('[data-testid="save-status"]')?.textContent === "已保存");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await page.getByLabel("分辨率").selectOption("1280");
  await page.getByRole("button", { name: "合成并导出" }).click();
  await page.getByRole("button", { name: "预览成片" }).waitFor({ timeout: 25000 });
  for (const label of ["MP4", "SRT", "ZIP"]) {
    const link = page.getByRole("link", { name: "下载 " + label, exact: true });
    const href = await link.getAttribute("href");
    assert.ok(href, label + " is linked");
    const artifact = await page.request.get(new URL(href, origin).href);
    assert.equal(artifact.status(), 200);
    if (label === "SRT") {
      const match = /00:00:00,(\d{3}) --> 00:00:00,(\d{3})\r?\n站台提示/.exec(await artifact.text());
      assert.ok(match, "saved caption is present in the SRT");
      assert.ok(Math.abs(Number(match[1]) - 320) <= 34, "caption start is within one 30fps frame");
      assert.ok(Math.abs(Number(match[2]) - 950) <= 34, "caption end is within one 30fps frame");
    }
    if (label === "MP4") assert.ok((await artifact.body()).includes(Buffer.from("ftyp")));
    if (label === "ZIP") assert.deepEqual((await artifact.body()).subarray(0, 2), Buffer.from("PK"));
  }
  await page.getByRole("button", { name: "预览成片" }).click();
  await page.getByRole("button", { name: "在此帧写反馈" }).click();
  await page.locator("dialog textarea:visible").fill("请复核这帧字幕是否清楚。");
  const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/notes"));
  await page.getByRole("button", { name: "保存反馈" }).click();
  const note = await saved;
  assert.ok(note.ok());
  assert.equal((await note.json()).text, "请复核这帧字幕是否清楚。");
  await page.getByRole("paragraph").filter({ hasText: "请复核这帧字幕是否清楚。" }).waitFor();
});
