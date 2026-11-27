import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

export async function smoke({ origin, username, password, allowLoopback = false, timeoutMs = 8 * 60_000,
  fullProduction = false, trialOnly = false, budgetMinor, currency = "CNY" }) {
  const target = new URL(origin);
  const local = allowLoopback && target.protocol === "http:" && target.hostname === "127.0.0.1";
  assert(target.origin === origin && (target.protocol === "https:" || local), "验收地址须为 HTTPS origin");
  assert(username && password, "请提供现有验收账号和密码");
  assert(!trialOnly || fullProduction, "试拍验收需要 production 档");
  if (fullProduction) assert(Number.isSafeInteger(budgetMinor) && budgetMinor > 0, "正式验收须设置正整数预算，单位为分");
  let cookie;
  async function request(path, body, expectedStatus = 200, extraHeaders = {}, binary = false) {
    const headers = { ...extraHeaders };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) {
      headers.Origin = origin;
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(origin + path, { headers, method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: "error" });
    const data = binary && response.ok ? null : await response.json();
    assert.equal(response.status, expectedStatus, path + " 返回 HTTP " + response.status +
      (data?.code ? " · " + data.code : ""));
    return { response, data };
  }
  const json = async (...args) => (await request(...args)).data;
  async function waitFor(path, predicate) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const data = await json(path);
      const state = data.state ?? data.status;
      if (["failed", "uncertain", "submissionUnknown", "downloadFailed", "discarded"].includes(state)) throw new Error(path + " 任务终止 · " + (data.error ?? state));
      if (predicate(data)) return data;
      await delay(Math.min(1500, timeoutMs));
    }
    throw new Error(path + " 等待超时");
  }
  const health = await json("/api/health");
  assert.equal(health.status, "ok");
  const readiness = await json("/api/readiness");
  assert.equal(readiness.dependencies.text, true);
  if (fullProduction) {
    assert.equal(readiness.profile, "production", "发布验收要求 production 档");
    assert(readiness.workersEnabled && ["referenceImage", "storyboardImage", "video", "speech", "render"]
      .every(key => readiness.dependencies[key]), "正式生产依赖尚未全部配置");
  }
  const { response } = await request("/api/auth/login", { username, password });
  const setCookie = response.headers.getSetCookie().find(value => /storypilot/.test(value));
  assert(setCookie && (local || /(?:^|;)\s*Secure(?:;|$)/i.test(setCookie)), "验收会话 Cookie 无效");
  cookie = setCookie.split(";", 1)[0];
  try {
    const session = await json("/api/session");
    assert.equal(session.user?.username, username.trim().toLowerCase());
    const project = await json("/api/projects", {
      theme: "一家即将停业的旧照相馆收到一张明天才会拍摄的合照。",
      notes: "限制为两个角色和一个拍摄场景，用可见动作呈现冲突。",
      title: "发布验收 " + randomUUID().slice(0, 8), duration: 60
    }, 201);
    const prefix = "/api/projects/" + project.id + "/production";
    const development = prefix + "/development/" + project.developmentId;
    const ideas = await waitFor(development, data => data.state === "directions");
    assert.equal(ideas.directions.length, 3);
    await json(development + "/choose", { index: ideas.comparison.recommended, revisionId: ideas.revisionId }, 202);
    const result = await waitFor(development, data => data.state === "script_ready");
    assert(!result.audit.some(issue => issue.severity === "major"), "首集仍有重大审查问题，需人工复核");
    const adopted = await json(development + "/adopt", { revisionId: result.revisionId,
      title: result.draft.title, script: result.draft.script }, 201);
    const episodePath = prefix + "/episodes/" + adopted.episodeId;
    const episode = await json(episodePath);
    assert.equal(episode.script.text, result.draft.script);
    const generated = await json(episodePath + "/drafts", { type: "storyboard", baseEpisodeRevisionId: episode.episodeRevisionId }, 202);
    const board = await waitFor(prefix + "/drafts/" + generated.draftId, data => data.state === "open");
    assert(board.operations.length && !board.local, "真实文本模型未产出分镜");
    const applied = await json(prefix + "/drafts/" + generated.draftId + "/apply", {
      baseEpisodeRevisionId: episode.episodeRevisionId, draftRevisionId: board.draftRevisionId
    });
    assert.equal(applied.order.length, board.operations.length);
    if (fullProduction) return await validateProduction({ prefix, projectId: project.id, budgetMinor, currency, request, json, waitFor, trialOnly });
    return { status: "ok", profile: readiness.profile, projectId: project.id, episodeId: adopted.episodeId,
      directions: 3, shots: applied.order.length };
  } finally {
    await json("/api/auth/logout", {}).catch(() => {});
  }
}

async function validateProduction({ prefix, projectId, budgetMinor, currency, request, json, waitFor, trialOnly }) {
  const voices = await json(prefix + "/voice-presets");
  assert(voices.length >= 2, "正式验收需要至少两个可选音色");
  const fixture = await json(prefix + "/episodes", { title: "正式验收 · 有声制作",
    scriptText: "【照相馆·夜】阿禾收到一张明天才会拍摄的合照。老周推门进来。两人发现合照里多了一件旧相机。" }, 201);
  const e = prefix + "/episodes/" + fixture.id;
  let episode = fixture;
  const base = body => ({ ...body, baseEpisodeRevisionId: episode.episodeRevisionId });
  const readEpisode = async () => { episode = await json(e); };
  const assetIds = [];
  for (const [index, asset] of [
    { category: "character", name: "阿禾", description: "成年照相馆店员，墨绿外套" },
    { category: "character", name: "老周", description: "成年人，灰色风衣，手提旧相机" },
    { category: "scene", name: "旧照相馆", description: "雨夜的旧照相馆，暖色灯光，木柜和照片墙" }
  ].entries()) {
    const created = await json(e + "/assets", base(asset), 201);
    assetIds.push(created.asset.id);
    await readEpisode();
    if (asset.category === "character") episode = await json(prefix + "/assets/" + created.asset.id + "/voice",
      base({ episodeId: fixture.id, voicePresetId: voices[index].id }));
  }
  const durationMs = 5000;
  const shot = (action, references, text, speaker) => ({ op: "insert", fields: { title: action, action, framing: "中景", durationMs,
    assetIds: references, framePrompt: "竖屏动态漫剧，照相馆暖光，保持人物和环境一致", videoPrompt: action,
    ...(text ? { lines: [{ speakerAssetId: speaker, text }] } : {}) } });
  episode = await json(e + "/shot-edits", base({ operations: [
    trialOnly ? shot("阿禾贴近雨窗，隔着玻璃对老周举起盖着红印的照片",
      assetIds, "这张照片是明天拍的。", assetIds[0]) :
      shot("阿禾在柜台拿起照片", [assetIds[0], assetIds[2]], "这张照片是明天拍的。", assetIds[0]),
    trialOnly ? shot("老周站在门口，伸出右手，阿禾用左手把同一张盖着红印的照片递到他手中",
      assetIds, "让我看看那张照片。", assetIds[1]) :
      shot("老周推门走进照相馆", [assetIds[1], assetIds[2]], "让我看看那张照片。", assetIds[1]),
    shot("阿禾将照片翻到背面", [assetIds[0], assetIds[2]]),
    shot("老周把旧相机放在柜台", [assetIds[1], assetIds[2]]),
    shot("阿禾看向照片和相机", [assetIds[0], assetIds[2]]),
    shot("老周拿起相机对准照片墙", [assetIds[1], assetIds[2]])
  ] }));
  const submit = (planId, body) => json(prefix + "/generation-plans/" + planId + "/submit", body, 202,
    { "Idempotency-Key": randomUUID() });
  const budget = { spentMinor: 0 };
  function countCost(quotes) {
    assert(quotes.every(quote => quote.status === "estimated" && quote.currency === currency), "正式验收须配置同币种费率");
    budget.spentMinor += Math.ceil(quotes.reduce((sum, quote) => sum + quote.amount, 0) * 100 - 0.000001);
    assert(budget.spentMinor <= budgetMinor, "验收合计估价超过批准预算");
  }
  const references = await json(e + "/generation-plans", base({ kind: "referenceImage", targets: assetIds }));
  assert.deepEqual(references.blockers, []);
  countCost([references.estimatedCost]);
  const sent = await submit(references.planId, { acknowledgeEstimate: true });
  const referenceGenerations = [];
  for (const job of sent.tasks) {
    const result = await waitFor(prefix + "/tasks/" + job.id, value => value.state === "succeeded");
    episode = await json(prefix + "/assets/" + job.targetId + "/selection", base({ assetVersionId: result.resultVersionId }));
    referenceGenerations.push(generationEvidence(result));
  }
  async function makeFilm(onlySpeech = false) {
    const plan = await json(e + "/episode-production", base({ budgetMinor: budgetMinor - budget.spentMinor, currency }));
    assert.deepEqual(plan.blockers, []);
    if (onlySpeech) assert.deepEqual(plan.steps.map(step => step.kind), ["speech"]);
    countCost(plan.costs.map(item => item.quote));
    const result = await submit(plan.planId, { acknowledgeEstimate: true, acknowledgedIssueIds: plan.review.map(issue => issue.id) });
    const run = await waitFor(prefix + "/tasks/" + result.tasks[0].id, value => value.state === "succeeded");
    episode = await json(prefix + "/tasks/" + run.id + "/adopt-repair", base({}));
    const render = prefix + "/exports/" + run.repair.renderId;
    const [timeline, manifest, generations] = await Promise.all([
      json(render + "/timeline"),
      json(render + "/manifest"),
      Promise.all(run.repair.steps.map(async step => generationEvidence(await json(prefix + "/tasks/" + step.taskId))))
    ]);
    assert.equal(manifest.episodeRevisionId, episode.episodeRevisionId);
    assert.deepEqual(manifest.shots.map(shot => shot.shotId), episode.order);
    for (const shot of manifest.shots) {
      const selected = episode.shots[shot.shotId];
      assert.equal(shot.videoVersionId, selected.selected.video);
      assert.equal(shot.frameVersionId, selected.selected.frame);
      assert.deepEqual(shot.referenceVersions, selected.revision.assetIds.map(assetId =>
        ({ assetId, versionId: episode.assets[assetId].selected })));
    }
    assert(run.metrics?.complete && run.metrics.playableMs > 0, "成片缺少可播放耗时");
    assert.equal(run.metrics.providerSubmissions, generations.reduce((sum, item) => sum + item.providerSubmissions, 0));
    assert.equal(timeline.shots.length, 6);
    const durationMs = timeline.shots.at(-1).endMs;
    assert(durationMs >= 30_000 && durationMs <= 60_000, "验收成片时长须为 30–60 秒");
    assert.equal(timeline.shots.flatMap(item => item.lines).length, 2);
    const { response } = await request(render + "/play", undefined, 206, { Range: "bytes=0-31" }, true);
    assert.match(response.headers.get("content-type") ?? "", /^video\/mp4/);
    const mp4 = Buffer.from(await response.arrayBuffer());
    assert.equal(mp4.toString("ascii", 4, 8), "ftyp");
    return { renderId: run.repair.renderId, productionTaskId: run.id, durationMs, metrics: run.metrics, manifest, generations };
  }
  if (trialOnly) {
    const trialShotIds = episode.order.slice(0, 2);
    const rehearsal = await json(e + "/previsualization");
    assert.equal(rehearsal.episodeRevisionId, episode.episodeRevisionId);
    assert.deepEqual(rehearsal.shots.map(shot => shot.id), episode.order);
    const expectedPrevisualization = { ...rehearsal, shots: rehearsal.shots.slice(0, 2) };
    assert(expectedPrevisualization.shots.every(shot => shot.image?.id && shot.captions.cues.length), "试拍镜头缺少可用的预演画面或字幕");
    const plan = await json(e + "/episode-production",
      base({ trialShotIds, budgetMinor: budgetMinor - budget.spentMinor, currency }));
    assert.deepEqual(plan.blockers, []);
    assert.deepEqual(plan.trialPrevisualization, expectedPrevisualization);
    countCost(plan.costs.map(item => item.quote));
    const result = await submit(plan.planId, { acknowledgeEstimate: true, acknowledgedIssueIds: plan.review.map(issue => issue.id) });
    const run = await waitFor(prefix + "/tasks/" + result.tasks[0].id, value => value.state === "succeeded");
    const render = prefix + "/exports/" + run.repair.renderId;
    const [manifest, timeline, ...generations] = await Promise.all([json(render + "/manifest"), json(render + "/timeline"),
      ...run.repair.steps.map(async step => generationEvidence(await json(prefix + "/tasks/" + step.taskId)))]);
    assert.deepEqual(manifest.shots.map(shot => shot.shotId), trialShotIds);
    const previsualization = manifest.trialPrevisualization;
    assert.deepEqual(previsualization, expectedPrevisualization);
    assert.deepEqual(run.repair.trialPrevisualization, previsualization);
    assert(timeline.candidate && timeline.trial && timeline.shots.flatMap(shot => shot.lines).length === 2);
    const { response } = await request(render + "/play", undefined, 206, { Range: "bytes=0-31" }, true);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString("ascii", 4, 8), "ftyp");
    await readEpisode();
    return { status: "awaiting_creator_review", profile: "production", projectId, episodeId: fixture.id,
      url: "/?project=" + projectId + "&episode=" + fixture.id, trialRenderId: run.repair.renderId,
      productionTaskId: run.id, estimateMinor: budget.spentMinor, currency,
      evidence: { references: referenceGenerations, previsualization, trial: { manifest, generations, metrics: run.metrics },
        playbackMilestones: episode.playbackMilestones } };
  }
  const initial = await makeFilm();
  const shotId = episode.order[0];
  const line = episode.shots[shotId].revision.lines[0];
  const revisedText = "照片上的日期是明天。";
  episode = await json(e + "/shot-edits", base({ operations: [
    { op: "update", shotId, fields: { lines: [{ ...line, text: revisedText }] } }
  ] }));
  const revised = await makeFilm(true);
  for (const [index, before] of initial.manifest.shots.entries()) {
    const after = revised.manifest.shots[index];
    assert.equal(after.videoVersionId, before.videoVersionId);
    assert.equal(after.frameVersionId, before.frameVersionId);
    assert.deepEqual(after.referenceVersions, before.referenceVersions);
    if (before.shotId === shotId) {
      assert.equal(after.speechLines[0].lineId, line.id);
      assert.equal(after.speechLines[0].text, revisedText);
      assert.equal(after.subtitles[0].text, revisedText);
      assert.notEqual(after.speechLines[0].mediaVersionId, before.speechLines[0].mediaVersionId);
      assert.equal(after.speechLines[0].mediaVersionId, revised.generations[0].resultVersionId);
    } else {
      assert.deepEqual(after.speechLines, before.speechLines);
      assert.deepEqual(after.subtitles, before.subtitles);
    }
  }
  return { status: "ok", profile: "production", projectId, episodeId: fixture.id, shots: 6, speechLines: 2,
    initialRenderId: initial.renderId, revisedRenderId: revised.renderId, estimateMinor: budget.spentMinor, currency,
    evidence: { references: referenceGenerations, initial, revised, reusedVideos: revised.manifest.shots.length,
      playbackMilestones: episode.playbackMilestones } };
}

function generationEvidence(task) {
  const { taskId, kind, targetId, resultVersionId, providerJobId, providerId, state } = task;
  const providerSubmissions = task.metrics?.providerSubmissions;
  assert(state === "succeeded" && providerJobId && resultVersionId && Number.isInteger(providerSubmissions) &&
    providerSubmissions > 0, "生成任务缺少可对账的提交记录");
  return { taskId, kind, targetId, resultVersionId, providerJobId, providerId, providerSubmissions };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const trialOnly = process.argv.includes("--trial-only");
    const fullProduction = trialOnly || process.argv.includes("--production");
    if (fullProduction && process.env.STORYPILOT_SMOKE_CONFIRM_COST !== "YES") throw new Error("正式验收会提交付费生成，请先显式确认费用");
    const report = await smoke({ origin: process.env.STORYPILOT_SMOKE_ORIGIN,
      username: process.env.STORYPILOT_SMOKE_USERNAME, password: process.env.STORYPILOT_SMOKE_PASSWORD, fullProduction, trialOnly,
      budgetMinor: Number(process.env.STORYPILOT_SMOKE_BUDGET_MINOR), currency: process.env.STORYPILOT_SMOKE_CURRENCY });
    console.log(JSON.stringify(report));
  } catch (error) {
    console.error(error instanceof TypeError ? "无法连接验收地址，请核对 HTTPS 和网络。" : error.message);
    process.exitCode = 1;
  }
}
