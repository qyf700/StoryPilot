const roles = ["idea", "script", "sequel"];
const reviewKeys = ["identity", "scene", "action", "speech", "captions"];
const viewports = ["1440×900", "1280×720"];
const systems = ["windows", "macos"];
const browsers = ["chrome", "edge"];
const currencyCodes = ["CNY", "USD", "EUR", "SGD"];

const list = value => Array.isArray(value) ? value : [];
const evidence = value => typeof value === "string" && value.trim().length > 0;
const naturals = (...values) => values.every(value => Number.isSafeInteger(value) && value >= 0);
const metric = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;
const timestamp = value => typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ? Date.parse(value) : NaN;
const populationMedian = values => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

function latest(records, key) {
  const result = new Map();
  for (const record of records) {
    const label = key(record);
    const old = result.get(label);
    if (!old || (record.createdAt ?? "") >= (old.createdAt ?? "")) result.set(label, record);
  }
  return [...result.values()];
}

function projectContext(project, report) {
  const films = new Map(list(report?.films).filter(Boolean).map(film => [film.id, film]));
  return { project, films, records: list(report?.records).filter(Boolean),
    calls: list(report?.calls?.calls).filter(Boolean), budgets: list(report?.calls?.budgets).filter(Boolean) };
}

function validFilm(film) {
  const shots = list(film?.shots).filter(Boolean);
  const duration = shots.reduce((total, shot) => total + shot.durationMs, 0);
  return evidence(film?.version) && evidence(film?.episode) && shots.length >= 6 && shots.length <= 8 &&
    new Set(shots.map(shot => shot.id)).size === shots.length &&
    shots.every(shot => evidence(shot.id) && naturals(shot.durationMs) && shot.durationMs > 0) &&
    duration >= 30_000 && duration <= 60_000;
}

function billableAttempt(call) {
  return evidence(call.taskId) && Number.isSafeInteger(call.attempt) && call.attempt > 0;
}

function providerReceipt(call) {
  return evidence(call.receipt) && !/^(local:|demo:|mock:|fixture:)/i.test(call.receipt);
}

function billedAttempt(call, currency) {
  return billableAttempt(call) && providerReceipt(call) && call.bill?.currency === currency &&
    naturals(call.bill.actualMinor) && evidence(call.bill.reference);
}

function countCalls(ctx, parentId, kind) {
  return ctx.calls.filter(call => call.parentId === parentId && call.kind === kind && billableAttempt(call)).length;
}

function findPlatform(value) {
  if (!evidence(value)) return null;
  const os = /windows/i.test(value) ? "windows" : /\bmac(?:\s?os|intosh)?\b/i.test(value) ? "macos" : null;
  const browser = /\b(?:edge|edg)\b/i.test(value) ? "edge" : /\bchrome\b/i.test(value) ? "chrome" : null;
  return os && browser && /\d/.test(value) ? [os, browser] : null;
}

function compareVersions(ctx, item, expectedReplaced) {
  if (!item || !ctx) return false;
  const before = ctx.films.get(item.beforeFilmId);
  const after = ctx.films.get(item.afterFilmId);
  if (!before || !after || before.id === after.id || before.version === after.version ||
      before.episode !== after.episode || !evidence(item.parentTaskId) || !evidence(item.evidence)) return false;
  const oldIds = list(before.shots).map(shot => shot?.id);
  const newIds = list(after.shots).map(shot => shot?.id);
  if (oldIds.length !== 6 || oldIds.some((id, index) => !evidence(id) || id !== newIds[index]) ||
      newIds.length !== 6 || new Set(oldIds).size !== 6) return false;
  const versions = oldIds.map(id => [item.beforeVideoVersions?.[id], item.afterVideoVersions?.[id]]);
  return versions.every(pair => pair.every(evidence)) &&
    versions.filter(([previous, current]) => previous !== current).length === expectedReplaced &&
    countCalls(ctx, item.parentTaskId, "video") === expectedReplaced &&
    (expectedReplaced !== 0 || countCalls(ctx, item.parentTaskId, "speech") === 1);
}

export function verifyReleaseEvidence(release, reports) {
  const projectReports = new Map();
  for (const report of reports) {
    if (!evidence(report?.projectId) || !Array.isArray(report.films) || !Array.isArray(report.records))
      throw Error("项目验收 JSON 缺少 projectId、films 或 records");
    if (projectReports.has(report.projectId)) throw Error("同一项目仅接受一份验收导出 " + report.projectId);
    projectReports.set(report.projectId, report);
  }
  if (!release || typeof release !== "object" || Array.isArray(release)) throw Error("发行凭证必须是 JSON 对象");
  const projects = list(release.projects).filter(project => project && typeof project === "object")
    .map(project => projectContext(project, projectReports.get(project.projectId)));
  const lookup = new Map([...projectReports].map(([projectId, report]) =>
    [projectId, projectContext({ projectId }, report)]));
  const evidenceProjects = [...lookup.values()];
  const checks = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["AC-0" + (i + 1), []]));
  const flags = release.checks ?? {};
  const flag = (id, ok, message) => { if (!ok) checks[id].push(message); };

  flag("AC-01", projects.length === 3 &&
    new Set(projects.map(({ project }) => project.projectId)).size === 3, "需要三份不同项目的验收记录与冻结成片");
  for (const role of roles) {
    flag("AC-01", projects.filter(({ project }) => project.entry === role).length === 1, "缺少唯一的制作入口 " + role);
  }
  for (const ctx of projects) {
    const { project } = ctx;
    const label = project.projectId || "未登记项目";
    const first = ctx.films.get(project.firstFilmId);
    const final = ctx.films.get(project.finalFilmId);
    flag("AC-01", validFilm(first) && validFilm(final) && first.episode === final.episode,
      label + " 的首轮和最终成片须绑定同集，并各为 30–60 秒、6–8 镜");
    const completedMedia = new Set(ctx.calls.filter(call => call.state === "succeeded" && providerReceipt(call)).map(call => call.kind));
    flag("AC-01", ["text", "image", "video", "speech"].every(kind => evidence(project.modelRuns?.[kind])) &&
      completedMedia.has("video") && completedMedia.has("speech") && (completedMedia.has("referenceImage") || completedMedia.has("frame")),
      label + " 缺真实模型运行依据或成功的图片、视频、配音回执");
    flag("AC-01", evidence(project.entryEvidence) && ["mp4", "srt", "zip"].every(kind => evidence(project.artifacts?.[kind])) &&
      evidence(project.playbackEvidence), label + " 缺入口录屏、MP4/SRT/ZIP 凭证或文件和播放核对");
  }

  const clientRows = latest(evidenceProjects.flatMap(ctx => ctx.records.filter(row => row.type === "client" && ctx.films.has(row.filmId))
    .flatMap(row => {
      const platform = findPlatform(row.platform);
      return platform ? [{ ...row, platform }] : [];
    })), row => JSON.stringify([row.platform, row.viewport]));
  for (const os of systems) for (const browser of browsers) for (const viewport of viewports) {
    const check = clientRows.find(row => row.platform[0] === os && row.platform[1] === browser && row.viewport === viewport);
    flag("AC-02", check?.result === "pass" && evidence(check.evidence), [os, browser, viewport].join(" ") + " 缺通过记录");
  }
  const editor = flags.editor;
  flag("AC-02", evidence(editor?.evidence) && metric(editor.maxCutFrameDelta, 1) && metric(editor.maxSyncDeltaMs, 150),
    "缺完整剪辑操作录屏或切点及音画同步测量超出 1 帧、150 ms");

  const trial = flags.trial;
  const trialProject = lookup.get(trial?.projectId);
  const trialFilm = trialProject?.films.get(trial?.trialFilmId);
  const fullFilm = trialProject?.films.get(trial?.fullFilmId);
  const trialParentIds = [trial?.trialTaskId, trial?.baselineTaskId, trial?.fullTaskId];
  const trialLinks = trialFilm && validFilm(fullFilm) && trialFilm.id !== fullFilm.id && trialFilm.episode === fullFilm.episode && list(trialFilm.shots).length === 2 &&
    list(trial.adoptedShotIds).length === 1 && trialFilm.shots.some(shot => shot?.id === trial.adoptedShotIds[0]) &&
    list(fullFilm.shots).some(shot => shot?.id === trial.adoptedShotIds[0]) && evidence(trial.adoptedVideoVersion) &&
    trial.adoptedVideoVersion === trial.reusedVideoVersion && evidence(trial.evidence);
  flag("AC-03", trialLinks && trialParentIds.every(evidence) && new Set(trialParentIds).size === 3 &&
    countCalls(trialProject, trial.trialTaskId, "video") === 2 &&
    countCalls(trialProject, trial.baselineTaskId, "video") === 1 + countCalls(trialProject, trial.fullTaskId, "video"),
    "缺可核验的两镜试拍、单镜采用、对应素材版本及整集少提交一次视频的证据");

  const repairs = flags.repairs;
  flag("AC-04", compareVersions(lookup.get(repairs?.dialogue?.projectId), repairs?.dialogue, 0),
    "独立对白改词须验证六镜视频全部复用，新增视频 0 次，并有目标句配音回执");
  flag("AC-04", compareVersions(lookup.get(repairs?.reference?.projectId), repairs?.reference, 2),
    "参考图返工须验证六镜仅两镜视频换版及两次实际提交");
  flag("AC-04", ["discard", "adopt", "revert", "budget", "queryTimeout", "downloadFailure", "renderFailure"].every(key =>
    evidence(repairs?.controls?.[key])) && repairs?.recoveryNewMediaCalls === 0,
    "缺放弃、采用、撤回、预算与故障恢复依据，或恢复重复生成了媒体");

  flag("AC-05", projects.length === 3, "需要三个项目首轮与最终版逐镜审看");
  let usable = 0;
  let firstShots = 0;
  for (const { project, films, records } of projects) {
    for (const [round, filmId] of [["first", project.firstFilmId], ["final", project.finalFilmId]]) {
      const shots = list(films.get(filmId)?.shots).filter(Boolean);
      flag("AC-05", shots.length > 0, (project.projectId ?? "") + " 缺 " + round + " 版审片基线");
      for (const shot of shots) {
        const reviews = latest(records.filter(row => row.type === "quality" && row.round === round &&
          row.filmId === filmId && row.shotId === shot.id && evidence(row.person)), row => row.person.trim());
        const complete = reviews.length >= 2 && reviews.every(row =>
          evidence(row.evidence) && naturals(row.offsetMs) && row.offsetMs < shot.durationMs &&
          reviewKeys.every(key => typeof row.checks?.[key] === "boolean"));
        const passed = complete && reviews.every(row => reviewKeys.every(key => row.checks[key]));
        flag("AC-05", complete, filmId + "/" + shot.id + " 缺完整双人逐镜审片");
        if (round === "first") {
          firstShots++;
          if (passed) usable++;
        } else if (complete) flag("AC-05", passed, filmId + "/" + shot.id + " 最终版仍有未通过项");
      }
    }
  }
  flag("AC-05", firstShots > 0 && usable * 10 >= firstShots * 7,
    "首轮可用未达到 70%（" + usable + "/" + firstShots + "）");

  const participants = latest(evidenceProjects.flatMap(ctx => ctx.records.filter(row => row.type === "trial" &&
    evidence(row.person))), row => row.person.trim());
  const observed = participants.filter(row => naturals(row.firstSec, row.repairSec, row.waitSec) &&
    [row.firstDone, row.repairDone, row.assisted].every(value => typeof value === "boolean"));
  const independent = observed.filter(row => row.firstDone && row.repairDone && !row.assisted &&
    row.firstSec > 0 && row.repairSec > 0);
  const firstMedian = populationMedian(independent.map(row => row.firstSec));
  const repairMedian = populationMedian(independent.map(row => row.repairSec));
  flag("AC-06", evidence(flags.trialFixture) && observed.length >= 5 && independent.length >= 4,
    "统一任务的有效参与者少于五人，或独立完成首片与返工的人数少于四人");
  flag("AC-06", metric(firstMedian, 900) && metric(repairMedian, 180), "独立完成者主动操作中位数超过首片 15 分钟或返工 3 分钟");

  const ops = flags.operations;
  let https = false;
  try { https = new URL(release.origin).protocol === "https:"; } catch { /* Missing or invalid deployment address. */ }
  flag("AC-07", https && evidence(release.version) && ["twoAccountIsolation", "restore", "operatorHandoff",
    "chargedAnomaliesReview", "perfEvidence"].every(key => evidence(ops?.[key])) &&
    ops.unresolvedBillingAnomalies === 0, "缺正式环境、版本、双账号隔离、恢复、运维交接、性能或已结算异常凭证");
  flag("AC-07", naturals(ops?.editingSamples, ops?.saveSamples) && ops.editingSamples >= 50 && ops.saveSamples >= 50 &&
    metric(ops.p95EditingMs, 150) && metric(ops.p95SaveMs, 3000), "正式环境缺各 50 次操作的 P95 指标或超过 150 ms、3 秒");
  flag("AC-07", projects.length === 3, "三个正式项目均需登记预算和账单");
  flag("AC-07", projects.some(({ project }) => evidence(project.modelRuns?.vision)), "缺真实画面审查模型运行依据");
  for (const { project, calls, budgets } of projects) {
    const { currency, approvedMinor, approvedAt, evidence: approval } = project.budget ?? {};
    const recordedBudget = budgets.find(row => row.currency === currency);
    const attempts = new Set(calls.map(call => call.taskId + "/" + call.attempt));
    const paid = calls.reduce((sum, call) => sum + (billedAttempt(call, currency) ? call.bill.actualMinor : 0), 0);
    const approvedTime = timestamp(approvedAt);
    flag("AC-07", currencyCodes.includes(currency) && naturals(approvedMinor) && Number.isFinite(approvedTime) &&
      evidence(approval) && recordedBudget?.limitMinor === approvedMinor && calls.length > 0 && attempts.size === calls.length &&
      calls.every(call => billedAttempt(call, currency) && timestamp(call.at) >= approvedTime) && paid <= approvedMinor,
      (project.projectId ?? "") + " 预算、批准时间与每次媒体回执未逐条核对，或实付超预算");
  }

  const benchmarks = latest(evidenceProjects.flatMap(ctx => ctx.records.filter(row => row.type === "benchmark" && ctx.films.has(row.filmId))
    .map(row => ({ ...row, projectId: ctx.project.projectId }))), row => JSON.stringify([row.projectId, row.fixture, row.currency, row.platform]));
  const compare = benchmarks.filter(row => evidence(row.fixture) && evidence(row.platform) && evidence(row.evidence) &&
    currencyCodes.includes(row.currency) && naturals(row.shots, row.usable, row.remade, row.activeSec, row.waitSec, row.costMinor) &&
    row.shots > 0 && row.usable <= row.shots && row.remade <= row.shots);
  flag("AC-08", compare.some(base => /\bstorypilot\b/i.test(base.platform) && compare.some(other =>
    other.projectId === base.projectId && other.fixture === base.fixture && other.currency === base.currency &&
    /即梦|(?:^|\W)ltx[\s-]+studio(?:$|\W)/i.test(other.platform))), "缺 StoryPilot 与即梦或 LTX Studio 的同项目、同题、同币种实测证据");

  return {
    version: release.version ?? null,
    scope: "recorded-evidence",
    ready: Object.values(checks).every(issues => issues.length === 0),
    checks: Object.entries(checks).map(([id, issues]) => ({ id, passed: issues.length === 0, issues })),
    metrics: { firstShots, usable, participants: observed.length, independent: independent.length, firstMedian, repairMedian }
  };
}

