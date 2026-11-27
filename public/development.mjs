import { api, esc } from "./workspace.mjs";

export const demoScriptChange = {
  before: "老周推门进来，指着相片背面。",
  after: "老周留在门外，把相片推过门缝。"
};

// The quick demo uses the same API as the editor and only runs on loopback.
export function showQuickDemo(root, sample) {
  root.innerHTML = `<section class="quick-demo shell">
    <div class="quick-copy">
      <p class="small">本地演示 · 使用占位画面和声音</p>
      <h1>把一个点子做成短剧</h1>
      <form class="stack" id="quick-form">
        <label class="field" for="quick-theme">短剧主题</label>
        <textarea id="quick-theme" name="theme" rows="3" maxlength="300" required>一家旧照相馆收到一张明天拍摄的合照</textarea>
        <div class="actions">
          <button class="primary" type="submit">生成演示样片</button>
          <button type="button" id="quick-example" ${sample ? "" : "hidden"}>先看样片</button>
          <button type="button" data-do="video-intake">用自己的视频开始</button>
          <a href="/?advanced=1">高级工作台</a>
        </div>
      </form>
      <p id="quick-status" role="status" aria-live="polite"></p>
      <a id="quick-continue" hidden>打开本次工作台</a>
    </div>
    <section class="quick-result" id="quick-result" hidden aria-label="样片结果"></section>
  </section>`;
  const form = root.querySelector("#quick-form");
  const status = root.querySelector("#quick-status");
  const result = root.querySelector("#quick-result");
  const continueLink = root.querySelector("#quick-continue");
  const submit = form.querySelector("[type=submit]");
  const theme = form.querySelector("textarea");
  function showFilm(film) {
    result.hidden = false;
    result.innerHTML = `<h2>样片预览</h2><video controls playsinline preload="metadata" src="${esc(film.video)}">
      <track kind="subtitles" srclang="zh" label="中文字幕" src="${esc(film.subtitles)}" default></video>
      <div class="actions"><a href="${esc(film.workspace)}">编辑分镜与试用局部返工</a>
      <a href="${esc(film.download)}">下载 MP4</a></div>`;
  }
  root.querySelector("#quick-example").addEventListener("click", () => showFilm(sample));
  form.addEventListener("submit", async event => {
    event.preventDefault();
    event.stopPropagation();
    if (!theme.value.trim() || submit.disabled) return;
    submit.disabled = theme.disabled = true;
    status.classList.remove("danger");
    continueLink.hidden = true;
    continueLink.removeAttribute("href");
    try {
      const film = await makeQuickFilm(theme.value.trim(), {
        progress(message) { status.textContent = message; },
        workspace(url) { continueLink.href = url; }
      });
      showFilm(film);
      status.textContent = "样片已生成";
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("danger");
      continueLink.hidden = !continueLink.hasAttribute("href");
    } finally { submit.disabled = theme.disabled = false; }
  });
}

async function makeQuickFilm(theme, { progress, workspace }) {
  async function wait(path, predicate) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const value = await api(path);
      if (["failed", "unknown", "submissionUnknown"].includes(value.state)) {
        throw new Error(value.error || "制作中断，请重新尝试。");
      }
      if (predicate(value)) return value;
      await new Promise(resolve => setTimeout(resolve, 650));
    }
    throw new Error("制作等待超时，可到高级工作台查看进度。");
  }
  progress("正在生成剧本…");
  const project = await api("/api/projects", { theme, title: theme.slice(0, 70) + " · 演示" });
  const projectUrl = "/?project=" + project.id;
  workspace(projectUrl + "&development=" + project.developmentId);
  const prefix = "/api/projects/" + project.id + "/production";
  const development = prefix + "/development/" + project.developmentId;
  const ideas = await wait(development, value => value.state === "directions");
  await api(development + "/choose", { index: ideas.comparison.recommended, revisionId: ideas.revisionId });
  const script = await wait(development, value => value.state === "script_ready");
  const adopted = await api(development + "/adopt", {
    revisionId: script.revisionId, title: script.draft.title, script: script.draft.script
  });
  const e = prefix + "/episodes/" + adopted.episodeId;
  const episodeUrl = projectUrl + "&episode=" + adopted.episodeId;
  workspace(episodeUrl);
  let episode = await api(e);
  const base = values => ({ ...values, baseEpisodeRevisionId: episode.episodeRevisionId });
  const submit = (plan, review = []) => api(prefix + "/generation-plans/" + plan.planId + "/submit", {
    [plan.estimatedCost?.status === "estimated" ? "acknowledgeEstimate" : "acknowledgeUnknownCost"]: true,
    acknowledgedIssueIds: review.map(issue => issue.id)
  }, { headers: { "Idempotency-Key": crypto.randomUUID() } });
  function check(plan) {
    if (plan.blockers.length) throw new Error(plan.blockers.map(issue => issue.reason).join("。"));
  }

  progress("正在准备角色和场景…");
  const pending = await api(e + "/script-confirmations", base({ scriptRevisionId: episode.script.id }));
  const assetsUrl = e + "/asset-drafts/" + pending.assetDraftId;
  const assets = await wait(assetsUrl, value => value.state === "open");
  episode = await api(e);
  episode = await api(assetsUrl + "/apply", base({ draftRevisionId: assets.draftRevisionId,
    mappings: assets.candidates.map(candidate => ({ candidateId: candidate.id, action: "create" })) }));
  const references = Object.values(episode.assets);
  let voice = 0;
  for (const role of references.filter(item => item.category === "character")) {
    const presets = episode.voicePresets;
    if (!presets.length) break;
    episode = await api(prefix + "/assets/" + role.id + "/voice",
      base({ episodeId: episode.id, voicePresetId: presets[voice++ % presets.length].id }));
  }
  if (references.length) {
    const plan = await api(e + "/generation-plans", base({ kind: "referenceImage", targets: references.map(item => item.id) }));
    check(plan);
    for (const task of (await submit(plan)).tasks) {
      const done = await wait(prefix + "/tasks/" + task.id, value => value.state === "succeeded");
      episode = await api(prefix + "/assets/" + task.targetId + "/selection", base({ assetVersionId: done.resultVersionId }));
    }
  }

  progress("正在生成分镜并合成样片…");
  const requested = await api(e + "/drafts", base({ type: "storyboard" }));
  const draftUrl = prefix + "/drafts/" + requested.draftId;
  const board = await wait(draftUrl, value => value.state === "open");
  episode = await api(draftUrl + "/apply", base({ draftRevisionId: board.draftRevisionId }));
  const plan = await api(e + "/episode-production", base({}));
  check(plan);
  const runInfo = (await submit(plan, plan.review)).tasks[0];
  const run = await wait(prefix + "/tasks/" + runInfo.id, value => {
    const steps = value.repair?.steps ?? [];
    const done = steps.filter(step => step.state === "succeeded").length;
    progress(done < steps.length ? "正在制作画面与对白（" + done + "/" + steps.length + "）…" : "正在合成 MP4…");
    return value.state === "succeeded";
  });
  episode = await api(prefix + "/tasks/" + runInfo.id + "/adopt-repair", base({}));
  const render = prefix + "/exports/" + run.repair.renderId;
  return { video: render + "/play", subtitles: render + "/subtitles", download: render + "/download",
    workspace: episodeUrl };
}

export function themeForm(kind) {
  return `<form class="stack" data-form="${kind}" data-editable>
    <label class="field"><span>主题</span><textarea name="theme" required maxlength="2500" rows="3"
      placeholder="例如，失去记忆的女孩在旧手机里发现未来的自己给她留言"></textarea></label>
    <label class="field"><span>创作要求（可选）</span><input name="notes" maxlength="2500" placeholder="例如，悬疑、两位演员、一个主要场景"></label>
    <label class="field"><span>仅用声音出演的角色（可选）</span><input name="voiceOnly" placeholder="例如，父亲、老周"></label>
    <button class="primary">构思剧情方向</button>
  </form>`;
}

export function developmentMarkup(data, activeId) {
  const run = data.runs.find(item => item.id === activeId);
  const trace = run?.trace.length ? `<details><summary>查看构思记录</summary><ol>${run.trace.map(step =>
    "<li>" + esc(step) + "</li>").join("")}</ol></details>` : "";
  const switcher = data.runs.length ? `<label class="field"><span>构思记录</span><select id="development-select">
    <option value="">新构思</option>${data.runs.map(item => `<option value="${item.id}" ${item.id === activeId ? "selected" : ""}>${esc(item.theme.slice(0, 65))}</option>`).join("")}</select></label>` : "";
  let content = data.ready ? themeForm("theme") : '<p class="small">配置文本模型后，可从主题构思剧情。</p>';
  if (run) {
    if (run.state === "directions") {
      content = `<p>${esc(run.comparison.reason)}</p>${run.directions.map((item, index) => `<article class="card">
        <h3>${esc(item.title)} ${index === run.comparison.recommended ? '<span class="badge">Agent 推荐</span>' : ""}</h3>
        <p>${esc(item.premise)}</p><dl class="change-list">${[["主角", item.protagonist], ["核心冲突", item.conflict],
          ["反转", item.twist], ["开场钩子", item.hook], ["制作取舍", item.tradeoff], ["点评", run.comparison.notes[index]]]
          .map(([label, value]) => "<dt>" + label + "</dt><dd>" + esc(value) + "</dd>").join("")}</dl>
        <form data-form="theme-choose" data-index="${index}" data-editable>
          <label class="field"><span>深化要求（可选）</span><input name="notes" maxlength="2500" placeholder="例如，第一场用冲突开场"></label>
          <label class="field"><span>仅用声音出演的角色（可选）</span><input name="voiceOnly" value="${esc((run.voiceOnly ?? []).join("、"))}" placeholder="例如，父亲、老周"></label>
          <button class="primary" ${data.ready ? "" : "disabled"}>按这个方向写首集</button></form></article>`).join("")}
        <form class="stack" data-form="theme-refine" data-editable><label class="field"><span>调整方向</span>
          <input name="feedback" required maxlength="2500" placeholder="例如，减少角色，保留时间循环的设定"></label>
          <button ${data.ready ? "" : "disabled"}>重新构思方向</button></form>`;
    } else if (run.state === "script_ready") {
      const draft = run.draft;
      content = `<h3>首集剧本草案</h3><p><strong>角色</strong> ${draft.characters.map(row => esc(row.name + " · " + row.role)).join("、")}</p>
        <p><strong>场地</strong> ${draft.locations.map(esc).join("、")}</p>
        <ol>${draft.beats.map(beat => "<li>" + esc(beat) + "</li>").join("")}</ol>
        <p><strong>集尾钩子</strong> ${esc(draft.hook)}</p>
        ${run.audit.map(issue => `<p class="${issue.severity === "major" ? "danger" : "small"}">${esc(issue.note)}</p>`).join("")}
        <form class="stack" data-form="theme-adopt" data-editable>
          <label class="field"><span>剧集名称</span><input name="title" required maxlength="180" value="${esc(draft.title)}"></label>
          <div class="field"><label for="development-script">首集剧本</label><textarea id="development-script" name="script" required maxlength="40000" rows="15">${esc(draft.script)}</textarea></div>
          ${run.audit.some(issue => issue.severity === "major") ? '<label><input type="checkbox" name="acknowledge" required> 我已复核重大问题</label>' : ""}
          <button class="primary">采用剧本并进入分镜</button></form>`;
    } else if (run.state === "adopted") {
      content = `<button data-do="episode" data-id="${run.episodeId}">打开已采用剧集</button>`;
    } else if (run.state === "failed") {
      content = `<p class="danger">${esc(run.error)}</p><button data-do="theme-again">按原主题重新发起</button>`;
    } else {
      content = `<p role="status">${({ concepts: "正在构思剧情方向…", compare: "正在比较三个方向…",
        script: "正在创作首集…", audit: "正在审查首集…" })[run.stage] ?? "正在处理…"}</p>`;
    }
  }
  return `<section class="card"><h2>从主题构思短剧</h2>${switcher}${run ? `<p class="small">${esc(run.theme)}</p>` : ""}${content}${trace}</section>`;
}
