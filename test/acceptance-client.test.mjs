import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createApp } from "../src/server.mjs";

test("release acceptance panel opens a record action and exports the current evidence checklist", {
  skip: process.env.STORYPILOT_QA_STUDIO_BROWSER !== "1",
  timeout: 35000
}, async () => {
  const { chromium } = await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
  const app = createApp({ dbPath: ":memory:", workerInterval: 0 });
  let browser;
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const root = "http://127.0.0.1:" + app.server.address().port;
    const create = await fetch(root + "/api/projects/from-script", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ title: "发布凭证客户端验收", scriptText: "第一镜，演员在站台等车。" })
    });
    assert.equal(create.status, 201);
    const { project, episodeId } = await create.json();
    browser = await chromium.launch({ executablePath: process.env.STORYPILOT_BROWSER_PATH });
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(root + "/?" + new URLSearchParams({ project: project.id, episode: episodeId }));
    await page.getByRole("button", { name: "项目验收", exact: true }).click();
    const modal = page.getByRole("dialog");
    await modal.getByRole("heading", { name: "V1.0 发布凭证" }).waitFor();
    assert.equal(await modal.locator("[data-check]").count(), 8);
    assert.match(await modal.locator("[data-release-status]").textContent(), /凭证齐全 0 \/ 8/);
    await modal.locator('[data-check="AC-06"] summary').click();
    await modal.getByRole("button", { name: "记录独立试用" }).click();
    const form = modal.locator("form[data-acceptance]");
    await form.getByLabel("试用者代号").fill("qa-creator");
    for (const [label, value] of [["完成首片", "true"], ["完成返工", "true"], ["接受口头指导", "false"]]) {
      await form.getByLabel(label).selectOption(value);
    }
    for (const [label, value] of [["首片主动操作秒数", "630"], ["返工主动操作秒数", "90"], ["生成等待秒数", "400"]]) {
      await form.getByLabel(label).fill(value);
    }
    await form.getByRole("button", { name: "保存记录" }).click();
    await modal.getByText("已保存验收记录。").waitFor();
    assert.match(await modal.locator("[data-project-summary]").textContent(), /试用 1 人 · 独立完成 1 人/);
    assert.match(await modal.locator('[data-check="AC-06"] summary').textContent(), /待补/);
    const before = page.waitForEvent("download");
    await modal.getByRole("button", { name: "下载验收记录" }).click();
    const report = JSON.parse(await readFile(await (await before).path(), "utf8"));
    assert.equal(report.projectId, project.id);
    assert.equal(report.records[0].person, "qa-creator");
    assert.ok(Array.isArray(report.calls.calls));

    await modal.getByText("导入和核对本次发布的资料", { exact: true }).click();
    const download = page.waitForEvent("download");
    await modal.getByRole("button", { name: "下载发布凭证空表" }).click();
    const template = JSON.parse(await readFile(await (await download).path(), "utf8"));
    assert.deepEqual(template.projects.map(item => item.entry), ["idea", "script", "sequel"]);
    assert.equal(template.checks.editor.maxCutFrameDelta, null);
    await modal.getByLabel("发布凭证 JSON").setInputFiles({
      name: "release.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ version: "000-test" }))
    });
    await modal.getByLabel("其他项目验收 JSON").setInputFiles([
      { name: "own-old.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ ...report, records: [] })) },
      { name: "other.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ projectId: "other", records: [], films: [] })) }
    ]);
    await modal.getByRole("button", { name: "检查发布凭证" }).click();
    await modal.getByText("凭证齐全 0 / 8 · 已读取 2 个项目。").waitFor();
    const issueDownload = page.waitForEvent("download");
    await modal.getByRole("button", { name: "下载验收缺项清单" }).click();
    const result = JSON.parse(await readFile(await (await issueDownload).path(), "utf8"));
    assert.equal(result.ready, false);
    assert.equal(result.version, "000-test");
    assert.equal(result.metrics.participants, 1);
    assert.deepEqual(result.projectIds, [project.id, "other"]);
    await modal.getByLabel("发布凭证 JSON").setInputFiles({
      name: "broken.json", mimeType: "application/json", buffer: Buffer.from("{")
    });
    await modal.getByRole("button", { name: "检查发布凭证" }).click();
    await modal.getByText(/资料检查失败，保留上一次结果/).waitFor();
    assert.equal(await modal.locator("[data-check]").count(), 8);
  } finally {
    await browser?.close();
    await app.close();
  }
});
