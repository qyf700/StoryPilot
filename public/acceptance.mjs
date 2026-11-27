import { api, esc } from "./workspace.mjs";
import { verifyReleaseEvidence } from "./release-evidence.mjs";

const fields = {
  firstDone: "完成首片", repairDone: "完成返工", assisted: "接受口头指导",
  identity: "身份服装一致", scene: "场景一致", action: "动作衔接", speech: "对白可懂", captions: "字幕同步"
};
const checkNames = {
  "AC-01": "真实首片", "AC-02": "剪辑工作台", "AC-03": "试拍复用", "AC-04": "返工与恢复",
  "AC-05": "画质审片", "AC-06": "独立试用", "AC-07": "上线检查", "AC-08": "同题对比"
};
const actions = {
  "AC-02": { type: "client", title: "记录客户端兼容" },
  "AC-05": { type: "quality", title: "记录逐镜审片" },
  "AC-06": { type: "trial", title: "记录独立试用" },
  "AC-08": { type: "benchmark", title: "记录同题对比" }
};
const field = (name, label, type = "text") =>
  `<label class="field"><span>${label}</span><input name="${name}" type="${type}" ${type === "number" ? 'min="0" step="1"' : ""} required></label>`;
const select = (name, label, options) =>
  `<label class="field"><span>${label}</span><select name="${name}" required><option value="">请选择</option>${options.map(([key, value]) =>
    `<option value="${esc(key)}">${esc(value)}</option>`).join("")}</select></label>`;
const yesNo = name => select(name, fields[name], [["true", "是"], ["false", "否"]]);

function blankRelease() {
  const blankEvidence = Object.fromEntries(["text", "image", "video", "speech", "vision"].map(key => [key, ""]));
  const repair = { projectId: "", beforeFilmId: "", afterFilmId: "", parentTaskId: "",
    beforeVideoVersions: {}, afterVideoVersions: {}, evidence: "" };
  return {
    version: "", origin: "",
    projects: ["idea", "script", "sequel"].map(entry => ({
      projectId: "", entry, firstFilmId: "", finalFilmId: "", entryEvidence: "", playbackEvidence: "",
      artifacts: { mp4: "", srt: "", zip: "" }, modelRuns: { ...blankEvidence },
      budget: { currency: "", approvedMinor: null, approvedAt: "", evidence: "" }
    })),
    checks: {
      editor: { evidence: "", maxCutFrameDelta: null, maxSyncDeltaMs: null },
      trial: { projectId: "", trialFilmId: "", fullFilmId: "", trialTaskId: "", baselineTaskId: "", fullTaskId: "",
        adoptedShotIds: [], adoptedVideoVersion: "", reusedVideoVersion: "", evidence: "" },
      repairs: { dialogue: { ...repair }, reference: { ...repair },
        controls: { discard: "", adopt: "", revert: "", budget: "", queryTimeout: "", downloadFailure: "", renderFailure: "" },
        recoveryNewMediaCalls: null },
      trialFixture: "",
      operations: { twoAccountIsolation: "", restore: "", operatorHandoff: "", chargedAnomaliesReview: "",
        perfEvidence: "", unresolvedBillingAnomalies: null, editingSamples: null, saveSamples: null,
        p95EditingMs: null, p95SaveMs: null }
    }
  };
}

function saveJson(value, label) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = label + ".json";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function jsonFile(file) {
  if (!file || file.size === 0) throw new Error("请选择 JSON 文件。");
  if (file.size > 8 * 1024 * 1024) throw new Error(file.name + " 超过 8 MiB。");
  try {
    return JSON.parse((await file.text()).replace(/^\uFEFF/u, ""));
  } catch {
    throw new Error(file.name + " 无法读取为 JSON。");
  }
}

function evidenceChecks(result) {
  return result.checks.map(({ id, passed, issues }) => {
    const action = actions[id];
    return `<details class="reference-check" data-check="${id}"><summary>${id} ${checkNames[id]} · ${passed ? "凭证齐全" : "待补 " + issues.length + " 项"}</summary>
      ${issues.length ? `<ul>${issues.map(issue => `<li>${esc(issue)}</li>`).join("")}</ul>` : ""}
      ${action ? `<button type="button" data-add-record="${action.type}">${action.title}</button>` : ""}
      </details>`;
  }).join("");
}

export async function showAcceptance(projectId, modal) {
  const base = "/api/projects/" + projectId;
  const path = base + "/acceptance";
  let data = await api(path);
  let ledger = null;
  let calls = null;
  let release = {};
  let additional = [];
  let result;

  modal("项目验收", `<div id="acceptance-panel">
    <p data-project-summary></p>
    <section aria-labelledby="release-title">
      <h3 id="release-title">V1.0 发布凭证</h3>
      <p class="small">按 AC-01 至 AC-08 检查录入的记录。实片、账单和试用结果仍需逐项核实。</p>
      <p data-release-status role="status"></p>
      <div data-release-checks></div>
      <details class="reference-check"><summary>导入和核对本次发布的资料</summary>
        <p class="small">当前项目读取最新记录。可同时导入其他项目的验收记录，以及本次发布的凭证 JSON。</p>
        <div class="stack">
          <label class="field"><span>发布凭证 JSON</span><input type="file" name="manifest" accept=".json,application/json"></label>
          <label class="field"><span>其他项目验收 JSON</span><input type="file" name="reports" accept=".json,application/json" multiple></label>
          <div class="actions"><button type="button" data-check-evidence>检查发布凭证</button>
            <button type="button" data-draft>下载发布凭证空表</button></div>
        </div>
      </details>
      <div class="actions">
        <button type="button" data-download-checks>下载验收缺项清单</button>
        <button type="button" data-download>下载验收记录</button>
      </div>
    </section>
    <section class="reference-check" aria-labelledby="record-title"><h3 id="record-title">登记验收记录</h3>
      ${select("type", "记录类型", [["quality", "双人审片"], ["trial", "创作者试用"], ["benchmark", "同题对比"], ["client", "客户端兼容"]])}
      <form class="stack" data-acceptance></form><p data-record-status role="status"></p>
    </section></div>`);

  const panel = document.getElementById("acceptance-panel");
  const form = panel.querySelector("form");
  const status = panel.querySelector("[data-record-status]");
  const releaseStatus = panel.querySelector("[data-release-status]");
  const checklist = panel.querySelector("[data-release-checks]");
  const kind = panel.querySelector("[name=type]");
  let key = crypto.randomUUID();

  function renderSummary() {
    const s = data.summary;
    panel.querySelector("[data-project-summary]").textContent =
      `试用 ${s.participants} 人 · 独立完成 ${s.independentCompletions} 人 · 双人首轮审片 ${s.doubleReviewedFirstShots} 镜 · 一致可用 ${s.agreedUsableFirstShots} 镜 · 有分歧 ${s.firstReviewDisagreements} 镜。首片 / 返工主动时间中位数（秒） ${s.medianFirstActiveSec ?? "待采集"} / ${s.medianRepairActiveSec ?? "待采集"}。`;
  }

  function report() { return { ...data, ledger, calls }; }

  function renderChecks(currentRelease, otherReports) {
    const checks = verifyReleaseEvidence(currentRelease, [report(), ...otherReports]);
    const openChecks = new Set([...checklist.querySelectorAll("details[open]")].map(item => item.dataset.check));
    checklist.innerHTML = evidenceChecks(checks);
    for (const row of checklist.querySelectorAll("details")) row.open = openChecks.has(row.dataset.check);
    result = checks;
    releaseStatus.textContent = `凭证齐全 ${checks.checks.filter(check => check.passed).length} / 8 · 已读取 ${otherReports.length + 1} 个项目。`;
  }

  async function refreshProjectEvidence() {
    [data, ledger, calls] = await Promise.all([
      api(path), api(base + "/production/repair-ledger"), api(base + "/production/call-ledger")
    ]);
    renderSummary();
  }

  renderSummary();
  renderChecks(release, additional);

  panel.querySelector("[data-check-evidence]").onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    releaseStatus.textContent = "正在检查凭证…";
    try {
      const releaseFile = panel.querySelector("[name=manifest]").files[0];
      const projectFiles = [...panel.querySelector("[name=reports]").files];
      if (projectFiles.length > 8) throw new Error("每次最多添加 8 份其他项目记录。");
      const nextRelease = releaseFile ? await jsonFile(releaseFile) : {};
      const exports = await Promise.all(projectFiles.map(jsonFile));
      const nextReports = exports.filter(item => item?.projectId !== projectId);
      await refreshProjectEvidence();
      renderChecks(nextRelease, nextReports);
      release = nextRelease;
      additional = nextReports;
    } catch (error) {
      releaseStatus.textContent = "资料检查失败，保留上一次结果。" + error.message;
    } finally {
      button.disabled = false;
    }
  };

  panel.querySelector("[data-draft]").onclick = () => saveJson(blankRelease(), "StoryPilot-release-template");
  panel.querySelector("[data-download-checks]").onclick = () =>
    saveJson({ ...result, projectIds: [projectId, ...additional.map(item => item.projectId)] }, "StoryPilot-release-checklist");
  panel.querySelector("[data-download]").onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await refreshProjectEvidence();
      saveJson(report(), "StoryPilot-acceptance-" + projectId);
    } catch (error) {
      releaseStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
  checklist.onclick = event => {
    const button = event.target.closest("[data-add-record]");
    if (!button || kind.disabled) return;
    kind.value = button.dataset.addRecord;
    kind.onchange();
    form.querySelector("input")?.focus();
  };
  const renderShots = () => {
    const film = data.films.find(item => item.id === form.elements.filmId.value);
    form.querySelector("[data-shots]").innerHTML = select("shotId", "镜头",
      (film?.shots ?? []).map((shot, i) => [shot.id, (i + 1) + " · " + shot.title]));
  };
  kind.onchange = () => {
    key = crypto.randomUUID();
    status.textContent = "";
    const type = kind.value;
    if (!type) { form.innerHTML = ""; return; }
    const film = select("filmId", "作为依据的 StoryPilot 成片", data.films.map(item => [item.id, item.title + " · " + item.id.slice(0, 8)]));
    const proof = field("evidence", "证据（账单号、截图编号、成片链接或记录）");
    form.innerHTML = field("person", type === "trial" ? "试用者代号" : "记录人代号") + (type === "trial" ?
      [yesNo("firstDone"), yesNo("repairDone"), yesNo("assisted"), field("firstSec", "首片主动操作秒数", "number"),
        field("repairSec", "返工主动操作秒数", "number"), field("waitSec", "生成等待秒数", "number"), '<label class="field"><span>卡住的位置</span><textarea name="notes"></textarea></label>'].join("") :
      film + (type === "quality" ? '<div data-shots></div>' + select("round", "轮次", [["first", "首轮"], ["final", "最终版"]]) +
        field("offsetMs", "镜头内时间（毫秒）", "number") + ["identity", "scene", "action", "speech", "captions"].map(yesNo).join("") :
        type === "client" ? field("platform", "系统及浏览器版本") + select("viewport", "视口", [["1440×900", "1440×900"], ["1280×720", "1280×720"]]) +
          select("result", "结论", [["pass", "通过"], ["fail", "有阻断"]]) :
          field("platform", "产品、模型和配置") + field("fixture", "同题剧本与参考素材编号") +
          [["shots", "总镜头数"], ["usable", "首轮可用"], ["remade", "重做镜头数"], ["activeSec", "主动操作秒数"], ["waitSec", "模型等待秒数"],
            ["costMinor", "实付最小货币单位（分）"]].map(([name, label]) => field(name, label, "number")).join("") +
          select("currency", "币种", ["CNY", "USD", "SGD", "EUR"].map(currency => [currency, currency]))) + proof) + '<button>保存记录</button>';
    if (type === "quality") { renderShots(); form.elements.filmId.onchange = renderShots; }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    event.stopPropagation();
    const type = kind.value;
    if (!type) return;
    const payload = Object.fromEntries(new FormData(form));
    for (const input of form.querySelectorAll('input[type=number]')) payload[input.name] = Number(input.value);
    for (const name of Object.keys(fields)) if (name in payload) payload[name] = payload[name] === "true";
    if (type === "quality") {
      payload.checks = Object.fromEntries(["identity", "scene", "action", "speech", "captions"].map(name => [name, payload[name]]));
    }
    const submit = form.querySelector("button");
    submit.disabled = true;
    kind.disabled = true;
    try {
      await api(path, { ...payload, type, id: key });
      data = await api(path);
      key = crypto.randomUUID();
      renderSummary();
      renderChecks(release, additional);
      form.elements.person.value = "";
      status.textContent = "已保存验收记录。";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
      kind.disabled = false;
    }
  };
}
