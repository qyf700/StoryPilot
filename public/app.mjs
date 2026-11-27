import { showAcceptance } from "./acceptance.mjs";
import { $, api, dialogueRow, esc, labels, preview, readShot, renderCandidates, shotForm, rightsFields, uploadForm } from "./workspace.mjs";
import { demoScriptChange, developmentMarkup, showQuickDemo, themeForm } from "./development.mjs";
import { reviewDraftMarkup, reviewPlanMarkup, reviewTaskMarkup } from "./review.mjs";
import { clientJourneyMarkup, creatorGuide, intakeMarkup, playbackMilestonesMarkup, referenceIntake, reuseAssetChoices, subtitleRow, trialFeedbackMarkup, trialFeedbackStatus } from "./creator.mjs";

import { mountPrevisual, previsualMarkup, trialPrevisualMarkup, trialSelectionMarkup, trialVideoEvidenceMarkup } from "./previsualization.mjs";
import { largeVideoLimit, smallVideoLimit, uploadVideoInParts } from "./video-upload.mjs";

const root = $("#workspace"), nav = $("#navigation"), notice = $("#notice"), dialog = $("#confirmation");
const params = new URLSearchParams(location.search);
const embeddedTimeline = params.get("embedded") === "timeline" && window.parent !== window;
const linkedTrial = embeddedTimeline && params.get("trial");
const linkedInvite = new URLSearchParams(location.hash.slice(1)).get("invite");
let pendingInvite = /^sp_inv_[A-Za-z0-9_-]{43}$/.test(linkedInvite ?? "") ? linkedInvite : null;
if (linkedInvite !== null) history.replaceState({}, "", location.pathname + location.search);
let projectId = params.get("project"), episodeId = params.get("episode"), shotId = params.get("shot");
let pinnedDraftId=params.get("draft"), pinnedDraft, focusDraftOnLoad=Boolean(pinnedDraftId);
let draftProject=projectId, draftEpisode=episodeId;
let developmentId = params.get("development"), development = { ready: false, runs: [] };
let projects = [], episodes = [], sourceRecords = [], episode, candidates = [], assetId, assetCandidates = [], assetUsage = [];
let dirty = false, pollBusy = false, mutation = false, reloadWaiting = false, plan, failures = 0;
let reviewFlow, stopPrevisual;
let recovering = false;
let access = { required: false, user: null }, registering = Boolean(pendingInvite);
const checked = new Set();
const trialModeLabels = { primary: "仅主图", "multi-angle": "多角度" };
const projectApi = () => "/api/projects/" + projectId;
const base = () => projectApi() + "/production";
const episodePath = action => base() + "/episodes/" + episodeId + (action ? "/" + action : "");
const withBase = value => ({ ...value, baseEpisodeRevisionId: episode.episodeRevisionId });
const timelineLink = () => "/timeline?" + new URLSearchParams({ project: projectId, episode: episodeId });
const journeyMarkup = () => clientJourneyMarkup(episode, {
  shotId, timelineHref: access.timelineEditing ? timelineLink() : null,
  studioHref: id => "/studio?" + new URLSearchParams({ project: projectId, episode: episodeId, shot: id, panel: "dialogue" })
});
const shotNumber = id => {
  const n = episode?.order.indexOf(id) ?? -1;
  return n < 0 ? "关联镜头" : "S" + String(n + 1).padStart(2, "0");
};
const timecode = ms => String(Math.floor(ms / 60000)).padStart(2, "0") + ":" +
  ((ms % 60000) / 1000).toFixed(3).padStart(6, "0");

function say(message = "", error = false) {
  notice.textContent = message;
  notice.classList.toggle("danger", error);
}
function errorMessage(error) {
  if (error.status === 401 && access.user) {
    access.user = null;
    clearWorkspace();
    if (dialog.open) dialog.close();
    render();
  }
  say(error.message + (error.status === 409 ? "。当前表单已保留，请核对后刷新工作台。" : "") +
    (error.requestId ? " · " + error.requestId.slice(0, 8) : ""), true);
}
function urlState() {
  const search = new URLSearchParams();
  for (const [key, value] of [["project", projectId], ["episode", episodeId], ["shot", shotId], ["development", developmentId]]) if (value) search.set(key, value);
  if(projectId!==draftProject || episodeId!==draftEpisode)pinnedDraftId=null;
  if(pinnedDraftId)search.set("draft",pinnedDraftId);
  history.replaceState({}, "", "/" + (search.size ? "?" + search : ""));
}
function leaveEditor() {
  if (dirty && !window.confirm("有未保存的编辑。放弃这些编辑？")) return false;
  dirty = false;
  return true;
}
function taskMetricsMarkup(job) {
  const metrics = job.metrics;
  if (!metrics || !["repair", "render"].includes(job.kind)) return "";
  const seconds = ms => (ms / 1000).toFixed(2) + " 秒";
  const phases = [["排队", metrics.queueMs], ["生成", metrics.generationMs], ["下载", metrics.downloadMs], ["合成", metrics.renderMs]];
  const milestones = [];
  if (job.kind === "repair" && !job.repair.episodeProduction && !job.repair.previewFilm && job.state === "succeeded") {
    milestones.push("素材就绪 " + seconds(metrics.elapsedMs));
  }
  if (metrics.playableMs !== null) milestones.push("可播放用时 " + seconds(metrics.playableMs));
  return `<p class="small">${[...milestones, "媒体生成提交 " + metrics.providerSubmissions + " 次",
    ...phases.map(([label, ms]) => label + " " + seconds(ms)), ...(!metrics.complete ? ["含未采集的步骤"] : [])].join(" · ")}</p>`;
}
const latestProductionTask = tasks => tasks.find(task => task.repair?.episodeProduction && task.state !== "discarded");

function productionProgress(tasks) {
  const job = latestProductionTask(tasks);
  if (!job || job.repair.adopted) return "";
  const { steps, renderId, canRetryRender } = job.repair;
  const finished = steps.filter(step => step.state === "succeeded").length;
  const status = canRetryRender ? "样片合成失败，可重试" : job.state === "failed" ? "制作中断" :
    job.state === "succeeded" ? "样片可预览" : renderId ? "正在合成样片" :
    !steps.length ? "正在准备合成" : `已准备 ${finished}/${steps.length} 项素材`;
  return `<div class="production-progress">
    <p class="no-margin" role="status">${status}</p>
    <button type="button" class="link" data-do="jump-task" data-id="${job.id}">查看制作任务</button>
  </div>`;
}

function taskMarkup(tasks = episode?.tasks ?? [], trialId = null) {
  const latestZip = tasks.find(task => task.kind === "export" && task.available);
  const latestFilm = tasks.find(task => task.id === episode.restoredFilm?.id) ??
    tasks.find(task => task.kind === "render" && task.available && !task.candidate);
  const latestProduction = latestProductionTask(tasks);
  const latestFailedRender = tasks.find(task => task.episodeRevisionId === episode.episodeRevisionId &&
    task.allowedActions.includes("render"));
  const focused = trialId && tasks.find(task => task.id === trialId && task.repair?.trialShotIds?.length === 1);
  const visible = trialId ? focused ? [focused] : [] : tasks.filter((task, index) => index < 16 || task === latestZip || task === latestFilm ||
    task === latestProduction || task === latestFailedRender || (task.repair && !task.repair.adopted && task.state !== "failed"));
  return visible.map(job => {
    const trialParent = job.trial && tasks.find(task => task.id === job.parentId);
    const playable = job.kind === "render" && job.available &&
      (!job.trial || ["succeeded", "discarded"].includes(trialParent?.state));
    const trialRender = focused && ["succeeded", "discarded"].includes(job.state) &&
      tasks.find(task => task.id === job.repair.renderId && task.parentId === job.id && task.trial && task.available);
    return `<li id="task-${job.id}" tabindex="-1">
    <strong>${esc(job.repair?.trialShotIds ? trialModeLabels[job.repair.trialReferenceMode] ?? "关键镜头试拍" : job.repair?.episodeProduction ? "整集制作" : job.trial ? "试拍预览" :
      job.kind === "repair" ? "局部返工" : labels[job.kind] ?? job.kind)}</strong> ${job.targetId && episode.shots[job.targetId] ? shotNumber(job.targetId) : ""}
    · ${esc(job.state === "failed" && job.repair?.renderState === "failed" ? "素材已就绪，样片合成失败" :
      job.state === "queued" && job.repair?.renderId ? "正在合成样片" : labels[job.state] ?? job.state)} ${job.error ? '<span class="danger">' + esc(job.error) + '</span>' : ""}
    ${job.kind === "rough-cut" && job.available ? `<button data-do="play-rough" data-id="${job.id}">播放有声粗剪</button>
      <a href="${base()}/exports/${job.id}/download">下载粗剪 MP4</a>
      ${job.roughMetrics ? `<span class="small">本次合成 ${job.roughMetrics.renderedShots} 镜 · 复用 ${job.roughMetrics.reusedShots} 镜 · 本地朗读 ${job.roughMetrics.speechCalls} 次</span>` : ""}
      <span class="small">${job.episodeRevisionId === episode.episodeRevisionId ? "当前分镜版" : "历史分镜版"}</span>` : ""}
    ${job.kind === "export" && job.available ? `<a href="${base()}/exports/${job.id}/download">下载制作包</a>` : ""}
    ${playable ? `${job.trial ?
      '<span class="badge">' + (trialParent.repair?.adopted ? "试拍素材已采用" :
        trialParent.state === "discarded" ? "试拍已放弃" : "待确认试拍") + '</span>' :
      job.candidate ? '<span class="badge">待采用样片</span>' :
      job.episodeRevisionId !== episode.episodeRevisionId && job.id !== episode.restoredFilm?.id ? '<span class="badge">旧版成片</span>' : ""}
      <button data-do="play-render" data-id="${job.id}">${job.trial ? "播放试拍" : job.candidate ? "播放样片" : "播放成片"}</button>
      <a href="${base()}/exports/${job.id}/download">下载 MP4</a>` : ""}
    ${trialRender ? `<button data-do="play-render" data-id="${trialRender.id}">播放试拍</button>` : ""}
    ${taskMetricsMarkup(job)}
    ${job.repair?.canRetryRender ? `<div class="actions">
      <button data-do="resume-production" data-id="${job.id}" data-target="${job.repair.renderId}" data-mode="render">仅重试样片合成</button>
      <span class="small">复用本次生成的素材</span>
    </div>` : ""}
    ${job.repair ? `<ul>${job.repair.steps.map(step => `<li>${shotNumber(step.shotId ?? step.targetId)} · ${labels[step.kind]}
      · ${esc(labels[step.state] ?? "等待前序步骤")}${step.resultVersionId ? preview(base(), step.kind, step.resultVersionId) : ""}
      ${job.state === "failed" ? (step.allowedActions ?? []).map(mode => `<button data-do="resume-production"
        data-id="${job.id}" data-target="${step.taskId}" data-mode="${mode}">${({ download: "重试下载并续跑", query: "查询并续跑", resubmit: "重新生成并续跑" })[mode]}</button>`).join("") : ""}</li>`).join("")}</ul>
      ${job.state === "succeeded" && job.repair.steps.length ? `<button data-do="compare-repair" data-id="${job.id}">对比返工前后</button>` : ""}
      ${job.repair.canUndo ? `<button data-do="undo-repair" data-id="${job.id}">撤回这次返工</button>` : ""}
      ${job.repair.staged && !job.repair.adopted && ["failed", "succeeded"].includes(job.state) ?
        `<button data-do="discard-repair" data-id="${job.id}">放弃返工</button>` : ""}
      ${job.repair.adopted ? `<span class="badge">${job.repair.undone ? "已撤回" : "已采用"}</span>` : job.state === "succeeded" && !focused ?
        `${job.repair.trialReferenceMode && job.repair.stale ? "" :
          `<button data-do="adopt-repair" data-id="${job.id}">${job.repair.trialShotIds ? "采用试拍素材" : job.repair.episodeProduction ? "采用整集样片" : "采用返工素材"}</button>`}
        ${job.repair.episodeProduction ? `<button data-do="discard-production" data-id="${job.id}">放弃样片</button>` : ""}` : ""}` : ""}
    ${!job.parentId ? job.allowedActions?.map(mode => `<button type="button" data-do="retry" data-id="${job.id}" data-mode="${mode}">${({ download: "重试下载", query: "恢复查询", resubmit: "重新提交",
      render: job.episodeRevisionId === episode.episodeRevisionId ? "仅重试成片合成" : "重新合成旧版" })[mode]}</button>`).join("") ?? "" : ""}
  </li>`;
  }).join("") || (trialId ? '<li class="muted">找不到本集的单镜试拍任务。</li>' : '<li class="muted">暂无任务</li>');
}
function scriptCard() {
  const canDemoRepair = document.body.hasAttribute("data-quick-demo") && episode.script.text.includes(demoScriptChange.before);
  return `<section class="card">
    <div class="section-head"><h2>剧本</h2>${episode.capabilities.model ? "" : '<span class="badge">本地拆分</span>'}</div>
    ${episode.voiceOnly?.length ? `<p>仅用声音出演 · ${esc(episode.voiceOnly.join("、"))}。分镜将检查画面描述和角色参考。</p>` : ""}
    <form data-form="script" data-editable>
      <label class="field"><span>剧本正文</span><textarea id="script-text" name="text" rows="15" required>${esc(episode.script.text)}</textarea></label>
      <div class="actions"><button>保存剧本</button>
        ${canDemoRepair ? '<button type="button" data-do="draft-demo-script-change">填入局部返工示例</button>' : ""}</div>
    </form>
    <div class="actions"><button class="primary" data-do="storyboard">${episode.order.length ? "生成追加分镜草案" : "生成分镜草案"}</button>
    <button data-do="import-source" title="从已批准的原剧集导入">导入定稿</button>
    <button data-do="confirm-script" ${episode.capabilities.model ? "" : "disabled"}>确认剧本并提取资产</button></div>
    <p class="small">${episode.confirmedScriptRevisionId === episode.script.id ? "当前剧本已确认" : "当前剧本待确认"}</p>
    <output id="evidence" class="small" aria-live="polite"></output>
  </section>`;
}

function shotReferences({ shotId, bindings, suggestions }) {
  if (!bindings.length && !suggestions.length) return "";
  const ready = bindings.filter(ref => ref.versionId).length;
  return `<details class="reference-check" ${ready < bindings.length || suggestions.length ? "open" : ""}>
    <summary>镜头参考图 · ${ready}/${bindings.length} 已就绪${suggestions.length ? " · " + suggestions.length + " 个角色待核对" : ""}</summary>
    ${bindings.length ? `<ol class="shot-references">${bindings.map(ref => `
      <li><button type="button" class="link" data-do="asset" data-id="${ref.assetId}">${esc(ref.name)}</button>
      ${ref.versionId ? preview(base(), "referenceImage", ref.versionId) : '<span class="small danger">请选用参考图</span>'}</li>`).join("")}</ol>` : ""}
    ${suggestions.length ? `<ul class="metadata">${suggestions.map(ref => `<li class="row">
      <span>画面提到「${esc(ref.mention)}」，请核对 <strong>${esc(ref.name)}</strong> 是否入镜</span>
      <button data-do="bind-reference" data-id="${shotId}" data-target="${ref.assetId}">绑定${esc(ref.name)}</button>
    </li>`).join("")}</ul>` : ""}
  </details>`;
}

function shotsCard() {
  const selected = episode.shots[shotId];
  const e = episode;
  const sourceMedia = candidates.find(item => item.id === (selected?.selected.video ?? selected?.selected.frame));
  const used = sourceMedia?.input.image?.assets ?? sourceMedia?.input.assets ?? [];
  const review = e.review.filter(item => item.shotId === shotId);
  return `<section class="card" id="shots-card">
    <div class="section-head"><h2>镜头工作台</h2><div class="actions">
      <button data-do="new-shot">新增镜头</button><button data-do="batch-frames">批量生成分镜图</button><button data-do="batch-video">批量生成视频</button>
    </div></div>
    <div class="shot-strip">
      ${e.order.map(id => `<label><input type="checkbox" data-pick="${id}" aria-label="批量选择 ${shotNumber(id)}" ${checked.has(id) ? "checked" : ""}>
          <button type="button" class="${id === shotId ? "selected" : ""}" data-do="shot" data-id="${id}">${shotNumber(id)} · ${esc(e.shots[id].revision.title)}</button></label>`).join("")}
    </div>
    ${selected ? `<div class="section-head"><h2>${shotNumber(shotId)} · ${esc(selected.revision.title)}</h2>
      <div class="actions"><button data-do="move" data-dir="-1">上移</button><button data-do="move" data-dir="1">下移</button></div></div>
      ${review.length ? '<ul class="metadata">' + review.map(item => "<li>" + esc(item.reason) + "</li>").join("") + "</ul>" : ""}
      ${selected.selected.video ? preview(base(), "video", selected.selected.video) : '<p class="empty">尚未选入视频</p>'}
      ${selected.selected.video ? `<div class="actions"><button data-do="trim-shot" data-id="${shotId}">裁切镜头</button>
        <button data-do="rough-closeup" data-id="${shotId}">${selected.roughCloseup ? "调整粗剪特写" : "从原片做粗剪特写"}</button>
        <button data-do="open-subtitles" data-id="${shotId}">字幕与对白搜索</button>
        ${selected.trim ? `<span class="small">保留 ${timecode(selected.trim.startMs)}–${timecode(selected.trim.endMs)}</span>` : ""}</div>` : ""}
      ${shotReferences(selected.references)}
      ${used.some(item => item.versionId) ? `<details class="reference-check"><summary>已选素材实际使用的参考图</summary>
        <ol class="shot-references">${used.filter(item => item.versionId).map(item => `<li>${esc(e.assets[item.assetId]?.name)}
          ${({ front: "正面", side: "侧面", full: "全身" })[item.view] ?? ""}
          ${preview(base(), "referenceImage", item.versionId)}</li>`).join("")}</ol></details>` : ""}
      <details open><summary>编辑镜头</summary>
        <form data-form="shot" data-editable>${shotForm(selected.revision, e.assets)}<button>保存镜头</button></form></details>
      ${selected.revision.lines?.length ? `<section><h3>对白配音</h3>${selected.revision.lines.map(line => `<article class="card">
        <p>${esc(episode.assets[line.speakerAssetId]?.name ?? "")} · ${esc(line.text)}</p>
        ${selected.selectedSpeech?.[line.id] ? preview(base(), "speech", selected.selectedSpeech[line.id]) : ""}
        <div class="actions"><button data-do="generate" data-kind="speech" data-id="${line.id}">生成本句配音</button><small>生成音频使用 AI 合成语音</small>
        <button data-do="speech-versions" data-id="${line.id}">查看配音候选</button></div></article>`).join("")}</section>` : ""}
      <div class="actions"><button data-do="generate" data-kind="frame" data-id="${shotId}">生成分镜图</button><button data-do="generate" data-kind="video" data-id="${shotId}">生成视频</button></div>
      ${uploadForm(shotId)}<h3>候选与版本</h3>
      <div id="shot-candidates">${renderCandidates(base(), candidates, selected.selected)}</div>`
      : '<p class="empty">先生成分镜草案，或添加第一个镜头。</p>'}
  </section>`;
}
function draftDiff(prior, changes = {}, assets) {
  const labels = { title: "镜头名称", action: "动作", dialogue: "台词", framing: "景别", durationMs: "目标时长（毫秒）",
    framePrompt: "首帧描述", videoPrompt: "视频描述", assetIds: "参考素材", subtitles: "字幕", lines:"对白",quote:"剧本引用" };
  const display = (key, value) => {
    if (key === "assetIds") return (value ?? []).map(id => assets[id]?.name ?? id).join("、");
    if (key === "lines") return (value ?? []).map(row => row.text).join(" / ");
    if (key === "subtitles") return (value ?? []).map(row => row.text).join(" / ");
    return value ?? "未填写";
  };
  const columns = Object.keys(labels).filter(key => Object.hasOwn(changes, key) &&
    JSON.stringify(changes[key]) !== JSON.stringify(prior?.[key]));
  if (!columns.length) return "";
  return '<dl class="change-list">' + columns.map(key =>
    '<dt>' + esc(labels[key]) + '</dt><dd>' + (prior ? '<span class="small">原值</span> ' + esc(display(key, prior[key])) +
    '<br><span class="small">建议</span> ' : '') + esc(display(key, changes[key])) + '</dd>').join("") + '</dl>';
}

function scriptDriftMarkup() {
  if (!episode.scriptDrifts?.length) return "";
  return `<details open><summary>剧本改动影响 ${episode.scriptDrifts.length} 个镜头</summary>
    <ul class="tasks">${episode.scriptDrifts.map(issue => `<li>
      <button class="link" data-do="shot" data-id="${issue.shotId}">${shotNumber(issue.shotId)} · ${esc(episode.shots[issue.shotId].revision.title)}</button>
      ${issue.previous ? `<p class="small"><button class="link" data-do="evidence" data-version="${issue.previous.scriptRevisionId}"
        data-start="${issue.previous.startOffset}" data-end="${issue.previous.endOffset}">旧引用 · ${esc(issue.previous.quote)}</button></p>` : ""}
      <p class="small">${issue.currentPassage ? "当前段落 · " + esc(issue.currentPassage) : "旧引用在当前剧本中无法唯一定位"}</p>
      <button data-do="repair-script-drift" data-id="${issue.shotId}" ${episode.capabilities.model ? "" : "disabled"}>分析这个镜头</button>
    </li>`).join("")}</ul></details>`;
}

function draftPanel() {
  if (!pinnedDraftId) return draftMarkup(episode.drafts[0]);
  if (!pinnedDraft) return '<p role="alert">找不到本集的指定草案。</p>';
  const draft=pinnedDraft, source=draft.sourceNote;
  const back=source && "/studio?"+new URLSearchParams({project:projectId,episode:episodeId,film:source.film,
    tab:source.kind==="comment"?"分享与反馈":"整集审片"})+"#note-"+encodeURIComponent(source.id);
  const status={staged:"已提交局部返工",applied:"草案已应用",discarded:"草案已放弃"}[draft.state];
  const task=draft.repairTaskId && episode.tasks.find(row=>row.id===draft.repairTaskId);
  const result=status ? '<p>'+status+'</p>'+(draft.message?'<p>'+esc(draft.message)+'</p>':'')+directorTraceMarkup(draft)+
    (draft.operations??[]).map(op=>'<details><summary>'+esc(shotNumber(op.shotId))+' · 草案内容</summary>'+
      draftDiff(null,op.fields,episode.assets)+'</details>').join("")+
    (task?'<button data-do="jump-task" data-id="'+esc(task.id)+'">查看本次返工任务</button>':'') : draftMarkup(draft);
  return (back?'<a data-back-to-note href="'+esc(back)+'">返回原审片问题</a>':'')+
    '<p>'+esc(draft.request)+'</p>'+result;
}

const directorEnd={propose:"提议修改",clarify:"请求澄清",no_change:"无需修改",turn_limit:"达到轮次上限",
  model_error:"模型请求失败",execution_error:"工具执行异常",episode_changed:"剧集版本已变化"};
function directorTraceMarkup(draft) {
  const rows=draft.trace??[];
  if (!rows.length && !draft.traceVersion) return "";
  const observed=rows.filter(row=>row.turn);
  const evidence={miss:"未命中原文",empty:"原文为空",excerpt:"取得非空原文"};
  const details=rows.map(step=>{
    const note=[step.turn && "第 "+step.turn+" 轮",step.turn && step.tool,
      step.evidence && evidence[step.evidence],step.errorCode,step.endReason && directorEnd[step.endReason],
      step.modelMs!=null && "模型 "+step.modelMs+" ms"].filter(Boolean).map(esc).join(" · ");
    return '<li><span>'+(step.ok?"":"未通过 · ")+esc(step.summary)+'</span>'+(note?'<small> · '+note+'</small>':'')+'</li>';
  }).join("");
  const info=!draft.traceVersion?"本草案包含旧版记录，无法核对完整轮次。":
    "已记录 "+observed.length+" 轮 · 工具拒绝 "+observed.filter(s=>s.outcome==="rejected").length+" 次";
  return '<details><summary>查看 Agent 执行记录</summary><p>'+info+'</p><ol>'+details+
    '</ol><a download href="'+esc(base()+"/drafts/"+draft.id+"/agent-trace")+'">下载本次执行轨迹（JSON）</a></details>';
}

function directorLocks(existing = [], pictures = []) {
  if (!episode.order.length) return "";
  return '<details><summary>锁定本次返工必须保留的镜头</summary>'+episode.order.map((key,i) => {
    const full = existing.includes(key) && !pictures.includes(key);
    const picture = pictures.includes(key);
    return `<label class="field"><span>第 ${i+1} 镜 · ${esc(episode.shots[key].revision.title)}</span>
      <select data-lock-shot="${esc(key)}" ${full ? "disabled" : ""}>
        <option value="" ${picture ? "disabled" : ""}>可调整</option>
        <option value="picture" ${picture ? "selected" : ""}>保留画面，允许改字幕和对白</option>
        <option value="whole" ${full ? "selected" : ""}>锁住整镜</option>
      </select></label>`;
  }).join("")+'</details>';
}
function readDirectorLocks(form) {
  const lockedShotIds = [], pictureOnlyShotIds = [];
  for (const select of form.querySelectorAll("[data-lock-shot]")) {
    if (select.value) lockedShotIds.push(select.dataset.lockShot);
    if (select.value === "picture") pictureOnlyShotIds.push(select.dataset.lockShot);
  }
  return {lockedShotIds,pictureOnlyShotIds};
}
function dialogueTiming(rows,title,shotId) {
  if (!rows?.length) return "";
  const groups=new Map();
  for (const row of rows) {
    const key=row.group ?? 0;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  return [...groups.values()].map(group=>{
    const total=group.reduce((ms,row)=>ms+row.slotMs,0);
    const fits=group.filter(row=>row.naturalMs<=row.slotMs).length;
    const count=group.length===2 ? "两句" : group.length+"句";
    const goal=`${title}：保留原画面、其他对白、原录音和停顿。以下 ${group.length} 句共用 ${total} 毫秒。请联合改词，保留剧情线索和说话人。\n`+
      group.map((row,i)=>`组内第${i+1}句「${Array.from(row.text).slice(0,64).join("")}${Array.from(row.text).length>64 ? "…" : ""}」本地试读 ${row.naturalMs} 毫秒，可用 ${row.slotMs} 毫秒。`).join("\n");
    const revise=shotId && fits<group.length ? `<button data-do="rough-line-goal" data-mode="group" data-shot="${shotId}" data-goal="${esc(goal)}">带整组对白给导演改词</button>` : "";
    return `<h4>${esc(title)}</h4><p>原片${count}共用 ${total} ms，${fits}/${group.length} 句可按自然语速读完。</p><ul>${group.map(row=>
      `<li>${esc(row.text)} · 原分配 ${row.beforeMs} ms → 实际 ${row.slotMs} ms，自然朗读 ${row.naturalMs} ms${row.fullyVisible ? "" : "（当前裁切仅保留部分或未收录）"}</li>`).join("")}</ul>${revise}`;
  }).join("");
}
function auditionControl(draft, stale) {
  if (stale || draft.type !== "revision" || draft.decision !== "propose" || draft.timelineEdit) return "";
  const key = draft.operations[0]?.shotId;
  const shot = episode.shots[key];
  if (!shot || (!shot.selected.video && (!shot.revision.lines?.length || ["original","mute"].includes(shot.revision.audioMode))) || !draft.operations.every(op => op.op === "update" && op.shotId === key)) return "";
  const proposed = Object.assign({},shot.revision,...draft.operations.map(op=>op.fields));
  const spoken = rev => rev.lines?.length ? rev.lines.map(line=>[line.speakerAssetId,line.text]) : rev.dialogue;
  if (!(draft.sourceVoiceExport && proposed.audioMode==="selectedVoice") && JSON.stringify(spoken(shot.revision)) === JSON.stringify(spoken(proposed))) return "";
  const handle = draft.audition?.revision === draft.draftRevisionId && draft.audition;
  const task = handle && episode.tasks.find(item=>item.id===handle.taskId);
  if (task?.state === "succeeded") {
    const refresh = !handle.voiceMix && !handle.recorded && !handle.shortTaskId && Object.values(shot.selectedSpeech ?? {}).some(Boolean)
      ? `<button type="button" data-do="make-audition" data-mode="refresh" data-id="${draft.id}" data-version="${draft.draftRevisionId}">用已选录音重新试听</button>` : "";
    return `<button type="button" data-do="listen-audition" data-target="${draft.id}" data-version="${draft.draftRevisionId}" data-mode="${handle.recorded ? "recorded" : "local"}" data-id="${task.id}">对听原稿与候选</button>${refresh}`;
  }
  if (task && task.state !== "failed") return '<span role="status">正在合成本地试听…</span>';
  return `${task?.error ? '<span class="danger">'+esc(task.error)+'</span>' : ''}<button type="button" data-do="make-audition" data-id="${draft.id}" data-version="${draft.draftRevisionId}">生成本镜对白试听</button>`;
}
function draftMarkup(draft) {
  if (!draft) return '<p class="empty">草案会在这里等待确认。</p>';
  const checks = draft.storyboardChecks?.map((check, index) => {
    const shots = [...new Set(check.findings.map(item => item.shot))];
    return `<li>${index ? "复检" : "初检"} · ${shots.length ? "退回第 " + shots.join("、") + " 镜" : "通过"}${check.findings.map(item => `<div>${esc(item.name)} · ${esc(item.evidence)}</div>`).join("")}</li>`;
  }).join("");
  const comparison = draft.comparison?.candidates.length ? `<section><h4>导演比较过的方案</h4><ul>${draft.comparison.candidates.map(c =>
    `<li><strong>${esc(c.label)}</strong> · 镜头 ${c.shotNumbers.join("、")} · 视频重做 ${c.video} 项 · 媒体步骤 ${c.media} 项${c.manual ? " · 人工复核 "+c.manual+" 项" : ""}${c.id === draft.comparison.selectedId ? " · 导演选用" : ""}${c.video > draft.maxVideoRegenerations ? " · 超出上限" : ""}${c.lockConflict ? " · "+esc(c.lockConflict) : ""}${c.blockers.length ? " · "+esc(c.blockers.join("、")) : ""}</li>`
  ).join("")}</ul></section>` : "";
  const trace = comparison + directorTraceMarkup(draft) + (checks ? `<details><summary>查看分镜检查记录</summary><ol>${checks}</ol></details>` : "");
  const review = draft.reviewContext?.timelineExportId ? `<p class="small">四轨成片第 ${esc(draft.reviewContext.frame)} 帧 · 片段 ${esc(draft.reviewContext.renderedShotNumber)} · 源片第 ${esc(draft.reviewContext.sourceFrame)} 帧</p>` : draft.reviewContext ? `<p class="small">来自成片审看 · ${timecode(draft.reviewContext.timeMs)} · 镜头 ${draft.reviewContext.renderedShotNumber}</p>`
    : draft.scriptFocus ? `<p class="small">来自剧本变更 · ${shotNumber(draft.scriptFocus.shotId)}</p>` : "";
  if (draft.state !== "open") return `<div class="card"><p>${draft.state === "failed" ? esc(draft.error) : "正在生成草案…"}</p>
    ${review}${trace}
    <button data-do="discard" data-id="${draft.id}">放弃草案</button></div>`;
  const stale = draft.baseEpisodeRevisionId !== episode.episodeRevisionId;
  const chainTurns = (draft.previousTurns ?? 0) + (draft.trace?.length ?? 0);
  const canResume = draft.decision === "clarify" && draft.comparison && (!draft.chainLimit || chainTurns < draft.chainLimit) && !draft.reviewContext && !draft.scriptFocus;
  const title = draft.type === "storyboard" ? "分镜草案" :
    ({ clarify: "需要补充目标", no_change: "分析结论" })[draft.decision] ?? "修改草案";
  return `<div class="card"><h3>${title} ${draft.local ? '<span class="badge">本地拆分</span>' : ""}</h3>
    ${stale ? (canResume ? '<p>剧集已有修改。继续时会核对原方案涉及的镜头；也可重新分析。</p>' : '<p class="danger">草案依据已变化，请放弃后重新生成。</p>') : ""}
    ${draft.lockedShotIds?.length ? `<p>本次锁定：第 ${draft.lockedShotIds.map(key=>(episode.order.indexOf(key)+1)+" 镜（"+(draft.pictureOnlyShotIds?.includes(key) ? "仅画面" : "整镜")+"）").join("、")}</p>` : ""}
    ${draft.continuedFrom ? `<p>已沿用上次 ${draft.reusedReceipts} 条工具回执。你的答复：${esc(draft.answer)}</p>${draft.changedShots?.length ? `<p>续接时已核对第 ${draft.changedShots.join("、")} 镜的改动。</p>` : ""}` : ""}
    ${draft.chainLimit ? `<p>本次比较累计 ${chainTurns} / ${draft.chainLimit} 轮${chainTurns >= draft.chainLimit && draft.decision === "clarify" ? "，继续探索需新建分析" : ""}。</p>` : ""}
    ${draft.droppedOptions?.length ? `<p>已撤销旧候选：${esc(draft.droppedOptions.join("、"))}。比较结果基于当前分镜。</p>` : ""}
    ${review}${draft.message ? `<p>${esc(draft.message)}</p>` : ""}${trace}
    ${draft.storyWarnings.map(w => `<article><p><span class="badge">剧情待核对</span> <button class="link" data-do="shot" data-id="${w.shotId}">${shotNumber(w.shotId)}</button> ${esc(w.reason)}</p>
      ${w.evidence ? `<button class="link" data-do="evidence" data-version="${w.evidence.scriptRevisionId}" data-start="${w.evidence.startOffset}" data-end="${w.evidence.endOffset}">${esc(w.evidence.quote)}</button>` : '<p class="small">原文依据待核实</p>'}</article>`).join("")}
    ${draft.dependencyImpacts?.map(w => `<p><span class="badge">素材待复核</span> ${shotNumber(w.shotId)} · ${esc(w.reason)}</p>`).join("") ?? ""}
    ${draft.decision && draft.decision !== "propose" ? `<div class="actions">
      ${canResume ?
        `<form data-form="resume-comparison" data-id="${draft.id}" data-editable>
          <label class="field"><span>回复导演</span><textarea name="answer" maxlength="1500" required></textarea></label>
          <label class="field"><span>最多重做几个已有视频</span><input type="number" name="limit" min="0" max="100" required value="${draft.maxVideoRegenerations}"></label>
          ${directorLocks(draft.lockedShotIds,draft.pictureOnlyShotIds)}<button class="primary">沿用候选继续分析</button></form>${stale ? `<button data-do="clarify-goal" data-id="${draft.id}">重新分析当前版本</button>` : ""}` :
        draft.decision === "clarify" && !draft.reviewContext?.timelineExportId ? `<button data-do="clarify-goal" data-id="${draft.id}">补充目标</button>` : ""}
      <button data-do="discard" data-id="${draft.id}">关闭分析</button></div>` : `<form data-form="draft" data-id="${draft.id}" data-editable>
      ${draft.operations.map((op, index) => {
        const prior = op.shotId ? episode.shots[op.shotId]?.revision ?? {} : {};
        return `<details class="draft-op" data-index="${index}"><summary>${op.op === "reorder" ? "调整顺序" : esc(op.fields?.title ?? prior.title ?? "新增镜头")} · ${esc(op.op)}</summary>
          ${op.op === "reorder" ? esc(op.order.map(shotNumber).join(" → ")) : `${op.op === "update" ? draftDiff(prior, op.fields, episode.assets) : ""}${shotForm({ durationMs: 5000, ...prior, ...op.fields }, episode.assets)}`}</details>`;
      }).join("")}
      <div class="actions">${auditionControl(draft,stale)}<button name="intent" value="save" ${stale ? "disabled" : ""}>保存草案</button>
        <button class="primary" name="intent" value="apply" ${stale ? "disabled" : ""}>应用草案</button>
        ${draft.type === "revision" ? `<button name="intent" value="repair" ${stale ? "disabled" : ""}>预览局部返工</button>` : ""}
        <button type="button" data-do="discard" data-id="${draft.id}">放弃草案</button></div>
    </form>`}</div>`;
}

function characterLookCard(asset) {
  const look = asset.look ?? {};
  return `<details class="reference-check"><summary>角色设定卡</summary>
    <form data-form="character-look" class="stack" data-editable>
      <label class="field"><span>固定服装</span><input name="outfit" value="${esc(look.outfit)}" maxlength="500"></label>
      <label class="field"><span>标志道具</span><input name="prop" value="${esc(look.prop)}" maxlength="500"></label>
      ${[["front", "正面"], ["side", "侧面"], ["full", "全身"]].map(([view, label]) => `
        <label class="field"><span>${label}参考图</span><select name="${view}">
          <option value="">未设置</option>
          ${assetCandidates.map(item => `<option value="${item.id}" ${look.views?.[view] === item.id ? "selected" : ""}>
            ${item.id.slice(0,8)}${item.id === asset.selected ? " · 主参考图" : ""}</option>`).join("")}</select></label>
        ${look.views?.[view] ? preview(base(), "referenceImage", look.views[view]) : ""}`).join("")}
      <button>保存角色设定</button>
    </form></details>`;
}
function assetsCard() {
  const asset = episode.assets[assetId];
  const linked = asset ? episode.order.filter(id => episode.shots[id].revision.assetIds.includes(asset.id)) : [];
  return `<section class="card" id="assets-card"><div class="section-head"><h2>参考素材</h2><button data-do="new-asset">添加素材</button></div>
    ${assetDraftMarkup(episode.assetDrafts?.[0])}
    <div class="row">${Object.values(episode.assets).map(item => `<button data-do="asset" data-id="${item.id}">${esc(item.name)}</button>`).join("")}</div>
    ${asset ? `<h3>${esc(asset.name)} · ${labels[asset.category]}</h3><p class="small">${esc(asset.description)}</p>
      ${linked.length ? `<div class="row"><span class="small">使用此素材的镜头</span>${linked.map(id =>
        `<button class="link" data-do="shot" data-id="${id}">${shotNumber(id)}</button>`).join("")}</div>` : '<p class="small">还没有镜头使用此素材</p>'}
      ${assetUsage.length ? `<p class="small">本项目其他剧集 · ${assetUsage.map(row =>
        esc(row.title) + (row.shotCount ? "（" + row.shotCount + " 镜引用）" : "（已加入素材库）")).join("、")}。当前集的修改单独保存。</p>` : ""}
      ${asset.category === "character" && episode.voicePresets?.length ? `<form data-form="voice" class="stack">
        <label class="field"><span>角色音色</span><select name="voicePresetId" required><option value="">选择音色</option>
          ${episode.voicePresets.map(item => `<option value="${esc(item.id)}" ${asset.voiceBinding?.presetId === item.id ? "selected" : ""}>${esc(item.label)}</option>`).join("")}</select></label>
        <button>保存角色音色</button></form>` : ""}
      ${asset.category === "character" ? characterLookCard(asset) : ""}
      <button data-do="generate" data-kind="referenceImage" data-id="${asset.id}">生成参考图</button>
      ${uploadForm(asset.id, true)}<div id="asset-candidates">${renderCandidates(base(), assetCandidates, asset.selected, true)}</div>` : ""}
  </section>`;
}
function assetDraftMarkup(draft) {
  if (!draft) return "";
  if (draft.state === "generating") return '<p role="status">正在从剧本提取资产…</p>';
  if (draft.state === "failed") return '<p class="danger">' + esc(draft.error) + '</p>';
  if (draft.baseEpisodeRevisionId !== episode.episodeRevisionId) return '<p class="danger">资产草案依据已变化，请按当前剧本重新提取。</p>';
  return `<form data-form="asset-draft" data-id="${draft.id}" data-editable>
    <h3>资产草案</h3>
    ${draft.candidates.map(row => {
      const assets = Object.values(episode.assets).filter(asset => asset.category === row.category);
      const normalize = value => value.normalize("NFKC").toLowerCase();
      const names = [row.name, ...(row.aliases ?? [])].map(normalize);
      const matches = assets.filter(asset => [asset.name, ...(asset.aliases ?? [])].some(name => names.includes(normalize(name))));
      return `<fieldset data-candidate="${row.id}" class="stack">
      <legend>${esc(labels[row.category])} · ${esc(row.name)}</legend>
      <label class="field"><span>名称</span><input name="name" value="${esc(row.name)}" maxlength="180"></label>
      <label class="field"><span>描述</span><textarea name="description" maxlength="2000">${esc(row.description)}</textarea></label>
      <label class="field"><span>处理方式</span><select name="mapping"><option value="create">新建资产</option><option value="skip">跳过</option>
        ${assets.map(asset =>
          `<option value="link:${asset.id}" ${matches.length === 1 && matches[0].id === asset.id ? "selected" : ""}>关联 ${esc(asset.name)}</option>`).join("")}
        ${draft.candidates.filter(other => other.id !== row.id && other.category === row.category).map(other =>
          `<option value="merge:${other.id}">合并到 ${esc(other.name)}</option>`).join("")}</select></label>
      ${row.evidence ? `<button type="button" class="link" data-do="evidence" data-version="${row.evidence.scriptRevisionId}"
        data-start="${row.evidence.startOffset}" data-end="${row.evidence.endOffset}">${esc(row.evidence.quote)}</button>` : '<p class="small">原文证据待核实</p>'}
      ${episode.order.map(id => `<label><input type="checkbox" name="shotIds" value="${id}" ${row.shotIds.includes(id) ? "checked" : ""}>
        ${shotNumber(id)} · ${esc(episode.shots[id].revision.title)}</label>`).join("")}
    </fieldset>`;
    }).join("")}
    ${draft.candidates.length ? "" : '<p>本次未提取到资产，可以在素材区手动添加。</p>'}
    <button class="primary">应用资产草案</button>
  </form>`;
}
function render() {
  if (access.required && !access.user) {
    nav.replaceChildren();
    const heading = recovering ? "找回账号" : registering ? "接受邀请" : "登录工作台";
    root.innerHTML = '<div class="shell hero"><section class="card"><h1>' + heading + '</h1>' +
      '<form class="stack" data-form="access">' +
      '<label class="field"><span>用户名</span><input name="username" autocomplete="username" required minlength="3" maxlength="48" autocapitalize="none"></label>' +
      '<label class="field"><span>密码</span><input name="password" type="password" autocomplete="' +
      (recovering || registering ? 'new-password' : 'current-password') + '" required minlength="12" maxlength="128"></label>' +
      (recovering ? '<label>一次性恢复码<input name="token" autocomplete="off" required maxlength="64"></label><p>请联系邀请你的管理员核实身份并领取恢复码。上方密码栏填写新密码。</p>' : '') +
      (registering ? (pendingInvite ? '<p class="small">使用邀请链接注册</p>' :
        '<label class="field"><span>邀请码</span><input name="inviteCode" type="password" required maxlength="256" autocomplete="off"></label>') : '') +
      '<div class="actions"><button class="primary" type="submit">' + (recovering ? '设置新密码' : registering ? '注册并进入' : '登录') +
      '</button><button type="button" data-do="toggle-invite">' + (registering ? '返回登录' : '使用邀请码') +
      '</button><button type="button" data-do="recover-account">' + (recovering?'返回登录':'忘记密码') + '</button></div></form></section></div>';
    return;
  }
  if (linkedTrial) {
    nav.replaceChildren();
    root.innerHTML = `<div class="shell"><section class="card"><h1>本次试拍</h1>
      <ul class="tasks" id="task-list">${taskMarkup(episode?.tasks, linkedTrial)}</ul></section></div>`;
    return;
  }
  nav.innerHTML = projects.length ? `<label>项目 <select id="project-select" aria-label="项目">
    ${projects.map(item => `<option value="${item.id}" ${item.id === projectId ? "selected" : ""}>${esc(item.title)}</option>`).join("")}</select></label>
    <button data-do="acceptance">项目验收</button><button data-do="home">剧集概览</button><button data-do="open-intake">用已有剧本开始</button><button data-do="new-project">新建项目</button><button data-do="video-intake">用自己的视频开始</button>` : "";
  nav.insertAdjacentHTML("beforeend", '<a href="/continuity">剧情改版台</a><button data-do="library-projects">项目管理</button><button data-do="service-status">服务状态</button>');
  if (access.user) {
    const user = document.createElement("span");
    user.className = "small";
    user.textContent = access.user.username;
    const logout = document.createElement("button");
    logout.dataset.do = "logout";
    logout.textContent = "退出";
    nav.append(user, logout);
  }
  if (!projectId) {
    root.innerHTML = '<div class="shell hero"><h1>把已有短片剪出下一版</h1><p>导入自己的片段，选一处切特写，保留原声并导出新版本。这个操作无需模型 Key。</p><button class="primary" data-do="video-intake">用自己的视频开始</button><section class="card">' +
      (access.textConfigured ? themeForm("theme-project") : '<p>配置文本模型后，可从主题构思短剧。</p>') +
      '</section><section class="card"><h2>用已有剧本开始</h2>' + intakeMarkup() +
      '</section><button data-do="new-project">创建短剧项目</button></div>';
    return;
  }
  if (!episode) {
    root.innerHTML = `<div class="shell"><div class="section-head"><h1>剧集概览</h1><button class="primary" data-do="new-episode">新建剧集</button></div>
      <div id="development-panel">${developmentMarkup(development, developmentId)}</div>
      ${episodes.map(e => `<article class="card section-head"><div><h2>${esc(e.title)}</h2><p class="small">已选视频 ${e.selectedCount}/${e.shotCount} · 待复核 ${e.reviewCount}</p></div>
        <div class="actions">${e.latestExport ? `<a href="${base()}/exports/${e.latestExport}/download">下载最近制作包</a>` : ""}<button data-do="episode" data-id="${e.id}">继续制作</button></div></article>`).join("") || '<p class="empty">这个项目还没有制作剧集。</p>'}
      ${sourceRecords.map(e => `<article class="card section-head"><h2>${esc(e.approved.title)}</h2><button data-do="open-source" data-id="${e.id}">从定稿开始制作</button></article>`).join("")}</div>`;
    return;
  }
  root.innerHTML = `<div class="shell"><div class="section-head"><div><h1>${esc(episode.title)}</h1>
    <p class="small no-margin">${episode.order.length} 个镜头 · ${episode.review.length} 项待复核
      ${episode.capabilities.media ? "" : " · 可上传已有素材，媒体生成服务待配置"}</p></div>
    <div class="actions"><button data-do="new-episode">新建剧集</button><button data-do="refresh">刷新工作台</button><button data-do="export">导出制作包</button>
      ${access.timelineEditing ? '<a class="primary" href="/timeline?' +
        new URLSearchParams({ project: projectId, episode: episodeId }) + '">四轨剪辑</a>' : ""}
      <button data-do="rough-cut" title="优先使用选中的动态镜头和原声，缺画面的镜头使用静帧或文字卡">${episode.order.length ? "生成有声粗剪" : "从剧本拆镜并生成有声粗剪"}</button>
      <button data-do="export" data-kind="mp4">合成成片</button>
      <a href="/studio?${new URLSearchParams({project:projectId,episode:episodeId})}">导演室与审片</a> <a href="/series?${new URLSearchParams({project:projectId,episode:episodeId})}">整剧制作</a><button data-do="open-mix">对白与配乐</button>
      ${episode.order.length ? '<button data-do="previsual">静帧预演</button><button data-do="trial-start">试拍关键镜头</button>' : ""}
      <button data-do="episode-production">制作整集样片</button></div></div>
    <div id="client-journey">${journeyMarkup()}</div>
    <div id="guide-panel">${creatorGuide(episode)}</div>
    <div id="production-progress">${productionProgress(episode.tasks)}</div>
    ${playbackMilestonesMarkup(episode.playbackMilestones)}
    <div class="columns"><div>${scriptCard()}${assetsCard()}</div><div>${shotsCard()}</div>
    <aside class="assistant"><section class="card"><h2>导演 Agent</h2>
      <form data-form="agent" data-editable><label class="field"><span>制作目标</span><textarea name="request" required placeholder="例如，检查账本在第 1 和第 2 镜头之间交代得是否清楚，尽量复用已有画面"></textarea></label>
      <label class="field"><span id="director-plan-mode">返工方案</span><select name="videoLimit" aria-labelledby="director-plan-mode"><option value="">直接分析</option><option value="0">比较方案 · 保留已选视频</option><option value="1">比较方案 · 最多重做 1 个视频</option></select></label>
      ${directorLocks()}<button ${episode.capabilities.model ? "" : "disabled"}>分析剧情修改</button></form>
      ${episode.capabilities.model ? "" : '<span class="small">配置文本模型后可分析剧情，当前可直接编辑镜头。</span>'}
      <button type="button" data-do="director-metrics">本集 Agent 观测</button>
      ${scriptDriftMarkup()}<div id="draft-area" tabindex="-1">${draftPanel()}</div></section>
      <section class="card"><h2>任务与导出</h2><ul class="tasks" id="task-list">${taskMarkup()}</ul></section></aside></div></div>`;
}

async function load(nextShot = shotId) {
  if (!projectId) { episode = null; render(); return; }
  const pid = projectId, eid = episodeId;
  if (!eid) {
    const [list, project, ideaData] = await Promise.all([api(base() + "/episodes"), api(projectApi()), api(base() + "/development")]);
    if (pid !== projectId || episodeId) return;
    episodes = list;
    development = ideaData;
    if (developmentId && !development.runs.some(run => run.id === developmentId)) {
      developmentId = null;
      urlState();
    }
    const present = new Set(list.map(row => row.sourceEpisodeId));
    sourceRecords = project.records.filter(row => row.kind === "episode" && row.approved && !present.has(row.id));
    render(); return;
  }
  const value = await api(episodePath());
  if (pid !== projectId || eid !== episodeId) return;
  episode = value;
  if (linkedTrial) {
    reloadWaiting = false;
    render();
    return;
  }
  shotId = value.order.includes(nextShot) ? nextShot : value.order[0];
  if (!value.assets[assetId]) assetId = Object.keys(value.assets)[0];
  const assetPath = assetId && base() + "/assets/" + assetId;
  const selectedId=pid===draftProject && eid===draftEpisode ? pinnedDraftId : null;
  const [shotMedia, assetMedia, otherEpisodes, selectedDraft] = await Promise.all([
    shotId ? api(base() + "/shots/" + shotId + "/versions?episodeId=" + eid) : [],
    assetPath ? api(assetPath + "/versions?episodeId=" + eid) : [],
    assetPath ? api(assetPath + "/usage?episodeId=" + eid) : [],
    selectedId ? api(base()+"/drafts/"+encodeURIComponent(selectedId)+"?"+new URLSearchParams({episodeId:eid})).catch(error=>{
      if(error.status===404)return null;
      throw error;
    }) : null
  ]);
  if (pid !== projectId || eid !== episodeId) return;
  pinnedDraft=selectedDraft;
  candidates = shotMedia; assetCandidates = assetMedia; assetUsage = otherEpisodes;
  dirty = false; reloadWaiting = false;
  urlState(); render();
  if(pinnedDraftId && focusDraftOnLoad){
    focusDraftOnLoad=false;
    const panel=$("#draft-area");
    panel.focus({preventScroll:true});
    panel.scrollIntoView({block:"center"});
  }
}
function clearPrevisual() {
  stopPrevisual?.();
  stopPrevisual = null;
}
dialog.addEventListener("close", () => { if (!dialog.open) clearPrevisual(); });

function showModal(title, markup) {
  clearPrevisual();
  reviewFlow = null;
  dialog.innerHTML = `<div class="section-head"><h2 id="confirm-title">${esc(title)}</h2><button type="button" data-do="close-modal">关闭</button></div>${markup}`;
  if (!dialog.open) dialog.showModal();
}
async function showDirectorMetrics() {
  const path=episodePath("director-metrics"), data=await api(path);
  if(path!==episodePath("director-metrics"))return;
  const ms=value=>value==null?"暂无":value+" ms";
  const tools=Object.entries(data.byTool).map(([tool,n])=>`<tr><td>${esc(tool)}</td><td>${n.turns}</td><td>${n.rejected}</td><td>${n.errors}</td></tr>`).join("");
  const coverage={partial:"部分记录",unavailable:"历史记录不完整",in_progress:"运行中"};
  const runs=data.recent.map(r=>`<li>${esc(directorEnd[r.endReason]??coverage[r.coverage])} · ${r.committedTurns} 轮 ·
    <a download href="${esc(base()+"/drafts/"+r.draftId+"/agent-trace")}">下载轨迹 ${esc(r.traceId.slice(0,8))}</a></li>`).join("");
  showModal("本集 Agent 观测",data.drafts?`<p>最近 ${data.drafts} 个修改草案 · 完整 ${data.completed} · 运行中 ${data.running} · 记录不足 ${data.incomplete}</p>
    <p>已记录 ${data.turns} 轮。模型调用耗时（${data.modelLatency.count} 轮） P50 ${ms(data.modelLatency.p50Ms)}，P95 ${ms(data.modelLatency.p95Ms)}。</p>
    <table><thead><tr><th>工具</th><th>轮数</th><th>拒绝</th><th>执行错误</th></tr></thead><tbody>${tools}</tbody></table>
    <h3>最近任务</h3><ol>${runs}</ol>`:"<p>本集暂无导演修改草案。</p>");
}

async function showPrevisual() {
  const value = await api(episodePath("previsualization"));
  showModal("静帧预演", (dirty ? '<p class="small">预演使用已保存的分镜。当前编辑尚未保存。</p>' : "") + previsualMarkup(value));
  stopPrevisual = mountPrevisual($("[data-previsual]", dialog), value, base(), shotId);
}
async function compareRepair(id) {
  const { steps, adopted, undone, canAdopt, episodeRevisionId } = await api(base() + "/tasks/" + id + "/comparison");
  const groups = Map.groupBy(steps, step => step.shotId);
  const card = (label, slot, media, empty) => `<div data-version="${media?.id ?? ""}">
    <h4>${label}</h4>${media ? preview(base(), slot, media.id) +
      (media.text ? `<p class="small">${esc(media.text)}</p>` : "") : `<p class="small">${empty}</p>`}</div>`;
  showModal("返工素材对比", `<section class="repair-review">
    <p>${groups.size} 个镜头 · ${steps.length} 项素材${undone ? " · 这批素材已撤回" : adopted ? " · 这批素材已采用" : ""}</p>
    ${groups.size > 1 ? `<label class="field"><span>对比镜头</span><select data-compare-shot>${[...groups.keys()].map(shotId =>
      `<option value="${shotId}">${shotNumber(shotId)} · ${esc(episode.shots[shotId]?.revision.title ?? "")}</option>`).join("")}</select></label>` : ""}
    <div data-compare-pairs></div>
    ${canAdopt ? `<button class="primary" data-do="adopt-reviewed-repair" data-id="${id}" data-version="${episodeRevisionId}">采用这批素材</button>`
      : adopted ? "" : '<p class="danger">剧集已更新。可以对比这批素材，请用当前版本重新制作。</p>'}
  </section>`);
  function renderPairs(group) {
    $("[data-compare-pairs]", dialog).innerHTML = (group ?? []).map(({ shotId, kind, hasBaseline, before, after }) => `<article>
      <h3>${shotNumber(shotId)} · ${labels[kind]}</h3>
      <div class="repair-pair">
        ${card("返工前", kind, before, hasBaseline ? "返工前无选用素材" : "此任务未记录原素材版本")}
        ${card("候选素材", kind, after, "素材暂不可用")}
      </div></article>`).join("");
    const players = [...dialog.querySelectorAll("audio, video")];
    for (const player of players) player.addEventListener("play", () => {
      for (const other of players) if (other !== player) other.pause();
    });
  }
  renderPairs(groups.values().next().value);
  $("[data-compare-shot]", dialog)?.addEventListener("change", event => {
    for (const player of dialog.querySelectorAll("audio, video")) player.pause();
    renderPairs(groups.get(event.target.value));
  });
}
async function playRender(id, trialPosition) {
  const source = base() + "/exports/" + id;
  const { shots, modelReady, visualReady, candidate, trial, trialVideoEvidence } = await api(source + "/timeline");
  const trialTasks = trial ? await api(episodePath("tasks")) : [];
  const trialTask = trialTasks.find(item => item.repair?.trialShotIds && item.repair.renderId === id);
  const mode = trialTask?.repair.trialReferenceMode;
  const opposite = mode === "primary" ? "multi-angle" : "primary";
  const companion = mode && trialTasks.find(item => item.repair?.trialReferenceMode === opposite &&
    item.state !== "discarded" && item.repair.trialShotIds.join() === trialTask.repair.trialShotIds.join() &&
    item.repair.trialBaseRevisionId === trialTask.repair.trialBaseRevisionId &&
    item.repair.videoProviderId === trialTask.repair.videoProviderId);
  const switchTrial = companion?.state === "succeeded" ?
    `<button type="button" data-switch-trial>播放${trialModeLabels[opposite]}组</button>` :
    mode && !companion && !trialTask.repair.stale && !trialTask.repair.adopted && trialTask.state === "succeeded" ?
      `<button data-do="trial-companion" data-id="${trialTask.id}">预检${trialModeLabels[opposite]}组</button>` : "";
  showModal(mode ? trialModeLabels[mode] + "组试拍" : trial ? "试拍预览" : "成片预览", `<video class="preview" controls playsinline preload="metadata" src="${source}/play">
    <track kind="subtitles" srclang="zh" label="中文字幕" src="${source}/subtitles" default></video>
    <label class="field"><span>跳到镜头</span><select data-render-seek>${shots.map(shot =>
      `<option value="${shot.startMs}">${timecode(shot.startMs)} · 镜头 ${shot.episodeShotNumber ?? shot.number} · ${esc(shot.title)}</option>`).join("")}</select></label>
    <p class="small" data-review-position></p>
    ${candidate ? "" : `<div class="actions">
      <button type="button" data-do="trim-shot" data-review-trim>裁切当前镜头</button>
      <button type="button" data-do="open-subtitles" data-review-subtitles>精修当前镜头字幕</button>
      <button type="button" data-do="open-mix">调整对白与配乐</button>
    </div>`}
    ${trialTask?.repair.stale ? '<p class="small">本集已更新，可重新试拍当前版本。</p>' : ""}
    ${switchTrial}
    ${companion?.state === "succeeded" && trialTask.state === "succeeded" ?
      `<a href="${base()}/tasks/${trialTask.id}/trial-comparison?peer=${companion.id}">下载两组验收证据</a>` : ""}
    ${trial ? trialVideoEvidenceMarkup(trialVideoEvidence, shots) : ""}
    ${trialTask && !trialTask.repair.stale && !trialTask.repair.adopted && trialTask.state === "succeeded" ?
      `<div class="actions"><button class="primary" data-do="adopt-trial" data-id="${trialTask.id}">采用试拍素材，继续制作</button>
       <button data-do="discard-trial" data-id="${trialTask.id}">放弃试拍候选</button></div>` : ""}
    ${trialTask?.state === "succeeded" ? trialFeedbackMarkup(trialTask, shots) : ""}
    ${trialPrevisualMarkup(trialTask?.repair.trialPrevisualization, base())}
    <form class="stack" data-form="render-review" data-id="${id}">
      <label class="field"><span>这个位置要改什么</span><textarea name="request" required maxlength="4000" rows="3"></textarea></label>
      ${modelReady ? '<label class="field"><span>返工范围</span><select name="adjacentShotId"></select></label><div class="actions" data-review-boundary></div>' :
        `<p class="small">${trial ? "核对试拍效果后，可采用素材并继续制作整集。" :
          candidate ? "采用样片后，可提交审看反馈。" : "配置文本模型后，可发送审看反馈给导演 Agent。"}</p>`}
      ${visualReady ? `<label><input type="checkbox" name="inspectImages" checked> 让 Agent 查看标记点画面</label>
        <label><input type="checkbox" name="includeAdjacent"> 加入相邻镜头首尾帧</label>` : ""}
      <p class="danger" role="alert" hidden></p>
      <div class="actions"><button class="primary" ${modelReady ? "" : "disabled"}>交给导演 Agent 分析</button>
        <a href="${source}/download">下载 MP4</a></div>
    </form>
    <section data-review-flow class="review-flow" aria-label="本次返工" hidden></section>`);
  const video = $("video", dialog), select = $("[data-render-seek]", dialog), form = $('[data-form="render-review"]', dialog);
  const switchButton = $("[data-switch-trial]", dialog);
  switchButton?.addEventListener("click", () => {
    void run(() => {
      video.pause();
      const timeMs = Math.floor(video.currentTime * 1000);
      const shot = shots.find(shot => timeMs < shot.endMs) ?? shots.at(-1);
      return playRender(companion.repair.renderId, { shotId: shot.shotId, offsetMs: Math.max(0, timeMs - shot.startMs) });
    }, switchButton);
  });
  function locate() {
    if (video.dataset.previewing) return;
    const timeMs = Math.min(Math.floor(video.currentTime * 1000), shots.at(-1).endMs - 1);
    const target = shots.find(shot => timeMs < shot.endMs);
    form.dataset.timeMs = timeMs;
    form.dataset.shotId = target.shotId;
    form.dataset.lineId = target.lines?.find(line => timeMs >= line.startMs && timeMs < line.endMs)?.lineId ?? "";
    const trim = $("[data-review-trim]", dialog);
    if (trim) {
      trim.dataset.id = target.shotId;
      trim.disabled = !episode.shots[target.shotId]?.selected.video;
    }
    const subtitle = $("[data-review-subtitles]", dialog);
    if (subtitle) {
      subtitle.dataset.id = target.shotId;
      subtitle.disabled = !episode.shots[target.shotId]?.selected.video;
    }
    const scope = $('[name="adjacentShotId"]', form);
    if (scope && scope.dataset.shotId !== target.shotId) {
      const neighbours = [shots[target.number - 2], shots[target.number]].filter(Boolean);
      scope.innerHTML = '<option value="">只修改标记镜头</option>' + neighbours.map(shot =>
        `<option value="${shot.shotId}">与第 ${shot.number} 镜头联合审看 · ${esc(shot.title)}</option>`).join("");
      scope.dataset.shotId = target.shotId;
      $("[data-review-boundary]", form).replaceChildren();
    }
    select.value = target.startMs;
    $("[data-review-position]", dialog).textContent = timecode(timeMs) + " · 镜头 " + (target.episodeShotNumber ?? target.number);
  }
  video.addEventListener("timeupdate", locate);
  video.addEventListener("seeked", locate);
  select.addEventListener("change", () => {
    video.pause();
    video.currentTime = Number(select.value) / 1000;
    locate();
  });
  $('[name="adjacentShotId"]', form)?.addEventListener("change", event => {
    const neighbour = shots.find(shot => shot.shotId === event.target.value);
    const target = shots.find(shot => shot.shotId === form.dataset.shotId);
    const holder = $("[data-review-boundary]", form);
    const boundary = neighbour && (neighbour.number < target.number ? target.startMs : target.endMs);
    holder.innerHTML = neighbour ? `<button type="button" data-do="review-boundary" data-start="${Math.max(0, boundary - 1000)}"
      data-end="${Math.min(shots.at(-1).endMs, boundary + 1000)}">回看两镜衔接</button>` : "";
  });
  $("textarea", form).addEventListener("focus", () => video.pause());
  video.addEventListener("play", () => $("[data-review-flow] video", dialog)?.pause());
  locate();
  const matchingShot = trialPosition && trial && shots.find(shot => shot.shotId === trialPosition.shotId);
  if (matchingShot) {
    const seekToMatch = () => {
      const endMs = Math.min(matchingShot.endMs, Math.floor(video.duration * 1000));
      if (endMs > matchingShot.startMs) video.currentTime = Math.min(endMs - 1,
        matchingShot.startMs + trialPosition.offsetMs) / 1000;
    };
    if (video.readyState >= 1) seekToMatch();
    else video.addEventListener("loadedmetadata", seekToMatch, { once: true });
  }
  const ongoing = episode.tasks.find(item => item.repair?.previewFilm && item.repair.sourceRenderId === id &&
    !item.repair.adopted && item.state !== "discarded");
  const prior = episode.drafts.find(item => item.reviewContext?.exportId === id);
  if (modelReady && (ongoing || prior)) {
    reviewFlow = { renderId: id, draftId: prior?.id, taskId: ongoing?.id };
    await syncReview();
  }
}

function reviewPanel(markup) {
  const panel = $("[data-review-flow]", dialog);
  if (!panel || !reviewFlow || reviewFlow.markup === markup) return;
  reviewFlow.markup = markup;
  panel.hidden = false;
  panel.innerHTML = markup;
  const original = $("video", dialog);
  const comparison = $("video", panel);
  if (comparison) {
    comparison.addEventListener("loadedmetadata", () => {
      comparison.currentTime = Math.min(original.currentTime, comparison.duration);
    }, { once: true });
    comparison.addEventListener("play", () => original.pause());
  }
}

async function syncReview(tasks = episode.tasks) {
  const flow = reviewFlow;
  if (!dialog.open || !flow || flow.plan) return;
  if (flow.taskId) {
    const job = tasks.find(item => item.id === flow.taskId);
    if (job) reviewPanel(reviewTaskMarkup(job, base()));
    return;
  }
  if (!flow.draftId) return;
  const path = base() + "/drafts/" + flow.draftId;
  const draft = await api(path);
  if (!dialog.open || reviewFlow !== flow || flow.plan) return;
  flow.draft = draft;
  flow.path = path;
  reviewPanel(reviewDraftMarkup(draft, shotNumber));
}
async function openRoughCloseup(id) {
  if (dirty) return say("请先保存正在编辑的分镜", true);
  const shot = episode.shots[id], revision = episode.episodeRevisionId;
  const range = await api(base() + "/shots/" + id + "/trim?episodeId=" + episodeId);
  const start = range.startMs, end = shot.trim ? range.endMs : Math.min(range.endMs, shot.revision.durationMs);
  if (end - start < 100) return say("这段视频不足 100 毫秒，无法设置特写", true);
  const old = shot.roughCloseup;
  const begin = old ? Math.max(start, Math.min(end - 100, old.startMs)) : Math.max(start, end - 2000);
  showModal("原片局部特写", `<form class="stack" data-form="rough-closeup" data-id="${id}" data-version="${range.videoVersionId}" data-revision="${revision}">
    <label class="field">修改要求<input name="instruction" maxlength="300" placeholder="例如：最后一次停顿时切右侧特写"></label>
    <button type="button" data-suggest-crop>预览修改范围</button>
    <p data-suggestion role="status" hidden></p><div data-audition hidden><label>试听原声切点<audio aria-label="试听原声切点" controls preload="none"></audio></label></div><div data-cue-choices class="actions" hidden></div>
    <p>点击画面选择放大位置。框内区域在指定时段放大两倍，沿用本镜音轨。</p>
    <div class="rough-crop"><video muted playsinline preload="auto" src="${base()}/media/${range.videoVersionId}/content"></video><span></span></div>
    <div class="editor-fields">
      <label class="field">特写起点（毫秒）<input type="number" name="startMs" min="${start}" max="${end-100}" value="${begin}" required></label>
      <label class="field">特写终点（毫秒）<input type="number" name="endMs" min="${start+100}" max="${end}" value="${old ? Math.max(begin+100,Math.min(end,old.endMs)) : end}" required></label>
      <label class="field">水平位置（左到右）<input type="range" name="x" min="0" max="100" value="${old?.x ?? 50}"></label>
      <label class="field">垂直位置（上到下）<input type="range" name="y" min="0" max="100" value="${old?.y ?? 50}"></label>
    </div>
    <div role="alert" class="danger" hidden></div>
    <div class="actions"><button class="primary" value="save">保存并生成粗剪</button>
      <button type="button" data-do="journey-subtitles" data-id="${id}">编辑原片字幕</button>
      ${old ? '<button value="reset" formnovalidate>移除特写并生成粗剪</button>' : ""}</div></form>`);
  const form = $("form", dialog), crop = $(".rough-crop", form), box = $("span", crop), video = $("video", crop);
  const { startMs, x, y } = form.elements;
  function position() {
    box.style.left = Number(x.value) / 2 + "%";
    box.style.top = Number(y.value) / 2 + "%";
  }
  function seek() { if (video.readyState && startMs.validity.valid) video.currentTime = Number(startMs.value) / 1000; }
  video.addEventListener("loadedmetadata", seek);
  startMs.addEventListener("input", seek);
  x.addEventListener("input", position);
  y.addEventListener("input", position);
  crop.addEventListener("click", event => {
    const rect = crop.getBoundingClientRect();
    const anchor = fraction => Math.max(0, Math.min(100, Math.round((fraction - 0.25) * 200)));
    x.value = anchor((event.clientX - rect.left) / rect.width);
    y.value = anchor((event.clientY - rect.top) / rect.height);
    position();
  });
  const status = $("[data-suggestion]", form), choices = $("[data-cue-choices]", form);
  function clearProposal() {
    const audition = $("[data-audition]",form); audition.hidden=true; $("audio",audition).pause();
    choices.replaceChildren();
    choices.hidden = true;
    status.hidden = true;
    $('[role="alert"]', form).hidden = true;
    delete form.dataset.appliedInstruction;
  }
  form.elements.instruction.addEventListener("input", clearProposal);
  function applyPlan(plan, instruction) {
    for (const key of ["startMs","endMs","x","y"]) {
      if (plan[key] !== undefined) form.elements[key].value = plan[key];
    }
    seek();
    position();
    form.dataset.appliedInstruction = instruction;
    $('[role="alert"]', form).hidden = true;
    if(plan.anchor==="audio-pause"){
      const audition=$("[data-audition]",form),audio=$("audio",audition);
      audition.hidden=false;audio.src=video.src;audio.currentTime=Math.max(start,plan.startMs-800)/1000;
    }
    status.textContent = (plan.anchor === "audio-pause" ? "原声音轨检出 "+plan.pauseCount+" 处停顿，" : "") + (plan.anchor === "subtitle" ? "按已保存字幕的结束时间，" : "") +
      "用原片裁出 " + timecode(plan.startMs) + "–" + timecode(plan.endMs) +
      " 的特写，预计新增视频生成 0 秒。请在画面上核对人物位置。";
  }
  $("[data-suggest-crop]", form).addEventListener("click", event => run(async () => {
    const instruction = form.elements.instruction.value.trim();
    clearProposal();
    const plan = await api(base() + "/shots/" + id + "/rough-closeup-preview", {
      episodeId, baseEpisodeRevisionId: revision, videoVersionId: range.videoVersionId, instruction
    });
    if (!form.isConnected || form.elements.instruction.value.trim() !== instruction) return;
    status.hidden = false;
    if (plan.action === "crop") return applyPlan(plan, instruction);
    if (plan.action === "choose") {
      status.textContent = "这句字幕出现多次，请选择要在哪一句之后切特写。";
      choices.hidden = false;
      for (const cue of plan.candidates) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = timecode(cue.cueStartMs) + "–" + timecode(cue.startMs) + " " + cue.text +
          (cue.available ? "" : "（余量不足）");
        button.disabled = !cue.available;
        button.addEventListener("click", () => applyPlan({ ...plan, ...cue, anchor:"subtitle" }, instruction));
        choices.append(button);
      }
    } else status.textContent = plan.reason;
  }, event.currentTarget));
  seek();
  position();
}

async function openTrim(id) {
  const path = base() + "/shots/" + id + "/trim";
  const { videoVersionId, startMs, endMs, durationMs } = await api(path + "?episodeId=" + episodeId);
  $("video", dialog)?.pause();
  showModal("裁切镜头", `<video class="preview" controls playsinline preload="metadata"
    src="${base()}/media/${videoVersionId}/content"></video>
    <form class="stack" data-form="trim-shot" data-id="${id}" data-version="${videoVersionId}">
      <div class="editor-fields">
        <label class="field"><span>保留起点（毫秒）</span><input name="startMs" type="number" min="0" max="${durationMs - 100}" value="${startMs}" required></label>
        <label class="field"><span>保留终点（毫秒）</span><input name="endMs" type="number" min="100" max="${durationMs}" value="${endMs}" required></label>
      </div>
      <p class="small">原片 ${timecode(durationMs)}。区间外的画面、对白和字幕将被裁掉。</p>
      <div class="actions"><button type="button" data-set-point="startMs">以当前位置为起点</button>
        <button type="button" data-set-point="endMs">以当前位置为终点</button>
        <button type="button" data-play-range>试播区间</button></div>
      <p class="danger" role="alert" hidden></p>
      <div class="actions"><button class="primary" value="compose">保存并重合成</button>
        <button value="save">保存裁切</button><button value="reset" formnovalidate>恢复原片</button></div>
    </form>`);
  const video = $("video", dialog);
  const form = $("form", dialog);
  let previewEnd;
  for (const button of form.querySelectorAll("[data-set-point]")) button.addEventListener("click", () => {
    const field = form.elements[button.dataset.setPoint];
    field.value = Math.min(Number(field.max), Math.max(Number(field.min), Math.round(video.currentTime * 1000)));
  });
  $("[data-play-range]", form).addEventListener("click", () => {
    const start = Number(form.elements.startMs.value);
    const end = Number(form.elements.endMs.value);
    if (!form.reportValidity() || end - start < 100) return;
    previewEnd = end / 1000;
    video.currentTime = start / 1000;
    video.play().catch(() => {});
  });
  video.addEventListener("timeupdate", () => {
    if (previewEnd != null && video.currentTime >= previewEnd) {
      previewEnd = undefined;
      video.pause();
    }
  });
}
dialog.addEventListener("close", () => $("video", dialog)?.pause());
const inputField = (name, label) => `<label class="field"><span>${esc(label)}</span><input name="${name}" required></label>`;

function openMix(draft = {}) {
  const mix = { ...episode.mix, ...draft };
  showModal("对白与配乐", `<form class="stack" data-form="audio-mix">
    <label class="field"><span>对白与原声（%）</span><input type="number" name="dialoguePercent" min="0" max="150"
      value="${mix.dialoguePercent ?? 100}" required></label>
    <label class="field"><span>背景音乐（%）</span><input type="number" name="musicPercent" min="0" max="100"
      value="${mix.musicPercent ?? 20}" required></label>
    ${mix.musicVersionId ? `<audio controls preload="none" aria-label="当前配乐" src="${base()}/media/${mix.musicVersionId}/content"></audio>` : ""}
    <div class="actions"><button class="primary">保存混音</button><button value="compose">保存并预检成片</button>
      ${mix.musicVersionId ? '<button value="remove">移除配乐</button>' : ""}</div></form>
    <form class="stack" data-form="mix-upload">
      <label class="field"><span>${mix.musicVersionId ? "更换配乐" : "上传配乐"}（WAV 或 MP3）</span>
      <input name="file" type="file" accept=".wav,.mp3,audio/wav,audio/mpeg" required></label>
      ${rightsFields}<button>上传并试听配乐</button>
    </form>`);
}

async function openSubtitles(shotId, { continueToRough = false } = {}) {
  const currentEpisode = episodeId;
  const shotPath = base() + "/shots/" + shotId;
  const values = await api(shotPath + "/subtitles?episodeId=" + currentEpisode);
  if (currentEpisode !== episodeId || shotPath !== base() + "/shots/" + shotId) return;
  const video = values.videoVersionId;
  showModal(shotNumber(shotId) + " · 字幕与对白", `${preview(base(), "video", video)}
    <p class="small">原片时码。成片保留 ${values.startMs}–${values.endMs} 毫秒。${values.automatic && values.subtitles.length ? "当前时间来自对白配音。" : ""}</p>
    <form class="stack" data-form="shot-subtitles" data-id="${shotId}" data-duration="${values.durationMs}"
      data-max-cues="${values.maxCues}" data-revision="${values.episodeRevisionId}" data-video="${video}">
      <div class="actions">
        <button type="button" data-transcribe disabled>识别原片对白</button>
        <button type="button" data-use-transcript hidden>用转写草稿替换表单字幕</button>
      </div>
      <p class="small" data-transcript-status role="status"></p>
      <label class="field">搜索对白<input data-cue-search type="search" maxlength="100" placeholder="输入原片里说过的话"></label>
      <div data-cue-matches class="actions" aria-live="polite"></div>
      <div class="stack" data-cues>${values.subtitles.map(row => subtitleRow(row, values.durationMs)).join("")}</div>
      <div class="actions">
        <button type="button" data-do="cue-add">新增字幕</button><button class="primary">保存字幕</button>
        ${continueToRough ? '<button value="rough">保存并制作粗剪</button>' : '<button value="compose">保存并预检成片</button>'}<button value="auto" formnovalidate>恢复自动字幕</button>
      </div>
    </form>`);
  const form = $('[data-form="shot-subtitles"]', dialog);
  const player = $("video", dialog), list = $("[data-cues]", form);
  const transcribe = $("[data-transcribe]", form), use = $("[data-use-transcript]", form);
  const status = $("[data-transcript-status]", form);
  const search = $("[data-cue-search]", form), matches = $("[data-cue-matches]", form);
  const source = shotPath + "/source-transcript";
  const revision = values.episodeRevisionId;
  const request = { episodeId: currentEpisode, baseEpisodeRevisionId: revision, videoVersionId: video };
  const query = new URLSearchParams({ episodeId: currentEpisode, baseEpisodeRevisionId: revision });
  let transcript;
  const searchText = value => value.trim().normalize("NFKC").toLocaleLowerCase();
  function showMatches() {
    matches.replaceChildren();
    const term = searchText(search.value);
    if (!term) return;
    for (const row of list.children) {
      const text = $('[name="text"]', row).value;
      if (!searchText(text).includes(term)) continue;
      const startMs = Number($('[name="startMs"]', row).value);
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `${timecode(startMs)} · ${text}`;
      button.addEventListener("click", () => { player.currentTime = Math.max(0, startMs) / 1000; });
      matches.append(button);
    }
    if (!matches.childElementCount) matches.textContent = "未找到匹配对白。";
  }
  form.addEventListener("input", showMatches);
  new MutationObserver(showMatches).observe(list, { childList: true });
  use.addEventListener("click", () => {
    list.innerHTML = transcript.map(row => subtitleRow(row, values.durationMs)).join("");
    use.hidden = true;
    status.textContent = "转写草稿已载入。试听核对文字和时码后保存。";
  });
  function showTranscript({ ready, job }) {
    if (!form.isConnected || !dialog.open) return;
    const pending = ["queued", "rendering"].includes(job?.state);
    transcript = job?.state === "succeeded" ? job.subtitles : undefined;
    transcribe.disabled = !ready || pending;
    use.hidden = !transcript?.length;
    status.textContent = pending ? "本地转写进行中，可以关闭窗口，稍后继续。" :
      transcript ? (transcript.length ? `识别了 ${transcript.length} 段对白，可载入并核对。` : "未识别到对白。") :
        job?.error || (ready ? "" : "本机未配置原声转写。仍可手动添加和搜索字幕。");
    if (pending) window.setTimeout(refresh, 1000);
  }
  function showError(error) {
    if (!form.isConnected || !dialog.open) return;
    if (error.status === 401) return errorMessage(error);
    status.textContent = error.message;
    transcribe.disabled = error.status === 409 || !episode.capabilities.sourceTranscript;
  }
  async function refresh() {
    if (!form.isConnected || !dialog.open) return;
    try { showTranscript(await api(source + "?" + query)); }
    catch (error) { showError(error); }
  }
  transcribe.addEventListener("click", async () => {
    transcribe.disabled = true;
    try { showTranscript(await api(source, request)); }
    catch (error) { showError(error); }
  });
  void refresh();
}

function referencePreflight(rows = []) {
  const warnings = rows.filter(row => row.suggestions.length);
  if (!warnings.length) return "";
  return `<details open class="reference-check"><summary>请核对可能漏绑的角色</summary><ul class="metadata">${warnings.map(row => `
    <li><button class="link" data-do="jump-export" data-id="${row.shotId}">${shotNumber(row.shotId)}</button>
      ${row.suggestions.map(ref => esc(ref.name)).join("、")}</li>`).join("")}</ul></details>`;
}

function generationBlockers(blockers) {
  return '<ul class="danger">' + blockers.map(({ targetId, reason, assetIds }) => `<li>
    ${targetId && episode.shots[targetId] ? `<button class="link" data-do="jump-export" data-id="${targetId}">${shotNumber(targetId)}</button>` : ""}
    ${esc(reason)}
    ${(assetIds ?? []).map(id => `<button class="link" data-do="asset" data-id="${id}">打开${esc(episode.assets[id]?.name)}</button>`).join("")}</li>`).join("") + "</ul>";
}

async function generation(kind, targets, baseEpisodeRevisionId = episode.episodeRevisionId) {
  if (!targets.length) throw new Error("至少选择一个镜头");
  const value = await api(episodePath("generation-plans"), { kind, targets, baseEpisodeRevisionId });
  plan = { ...value, kind, key: crypto.randomUUID() };
  const quote = value.estimatedCost;
  const costText = quote?.status === "estimated"
    ? "预计 " + quote.currency + " " + quote.amount + "（" + quote.unitPrice + " / " +
        (quote.unit === "second" ? "秒" : quote.unit === "line" ? "句" : "张") + " × " + quote.quantity + "，按配置费率估算）"
    : "供应商费用未知";
  const quotaText = value.quota ? "<p>今日剩余 " + esc(value.quota.remaining) + " 项</p>" : "";
  showModal("确认生成", `<p>${labels[kind]} · ${targets.length} 项</p><ul>${targets.map(key => "<li>" + esc(episode.assets[key]?.name ?? shotNumber(key)) + "</li>").join("")}</ul>
    ${quotaText}${referencePreflight(value.references)}
    ${value.blockers.length ? generationBlockers(value.blockers)
      : '<form data-form="submit-plan" class="stack"><label><input type="checkbox" name="cost" required> ' +
        esc(costText) + '，我确认提交</label><button class="primary">提交生成</button></form>'}`);
}
async function exportPreview(format = "zip") {
  const value = await api(episodePath("export-plans"), withBase({ format }));
  plan = { ...value, kind: "export", key: crypto.randomUUID() };
  const list = value.manifest.shots.map(s => `<li>${shotNumber(s.shotId)} · ${esc(s.title)} · ${s.durationMs} ms · ${esc(s.videoVersionId.slice(0, 8))}</li>`).join("");
  const render = format === "mp4";
  showModal(render ? "合成成片" : "导出制作包", `${render ? "<p>按当前镜头顺序合成 9:16 MP4，保留字幕。已选配音优先使用。</p>" : ""}<ul>${list}</ul><form data-form="submit-plan" class="stack">
    ${value.blockers.map(b => `<p class="danger">${b.shotId ? `<button type="button" class="link" data-do="jump-export" data-id="${b.shotId}">${shotNumber(b.shotId)}</button>` : ""} ${esc(b.reason)}</p>`).join("")}
    ${value.review.map(r => `<label><input type="checkbox" name="issues" value="${esc(r.id)}" required> 确认使用 ${shotNumber(r.shotId)} · ${esc(r.reason)}</label>`).join("")}
    <button class="primary" ${value.blockers.length ? "disabled" : ""}>${render ? "开始合成" : "确认导出"}</button></form>`);
}
async function showRepair(path, draftRevisionId) {
  const value = await api(path + "/repair-plan", withBase({ draftRevisionId }));
  plan = { ...value, key: crypto.randomUUID() };
  const cost = value.costs.map(({ kind, count, quote }) => `<li>${labels[kind]} · ${count} 项 ·
    ${quote.status === "estimated" ? esc(quote.currency + " " + quote.amount) : "费用未知"}</li>`).join("");
  showModal("确认局部返工", `<p>确认后暂存分镜草案，按顺序生成候选素材。采用时提交分镜和素材。范围依据本次修改涉及的已选素材。</p>
    <ol>${value.steps.map(step => `<li>${shotNumber(step.shotId ?? step.targetId)} · ${labels[step.kind]}</li>`).join("")}</ol>
    ${value.manual.length ? `<p>需人工复核音频的镜头 ${value.manual.map(shotNumber).join("、")}</p>` : ""}
    <ul>${cost}</ul>
    ${referencePreflight(value.references)}
    ${value.blockers.length ? generationBlockers(value.blockers)
      : '<form data-form="submit-plan" class="stack"><label><input type="checkbox" name="cost" required> 我已核对返工范围与费用</label><button class="primary">暂存草案并启动返工</button></form>'}`);
}
async function showEpisodeProduction({ trialShotIds, trialReferenceMode, videoProfile, baseEpisodeRevisionId = episode.episodeRevisionId, ...budget } = {}) {
  const value = await api(episodePath("episode-production"), { ...budget, trialShotIds, trialReferenceMode, videoProfile, baseEpisodeRevisionId });
  plan = { ...value, kind: "episode-production", baseEpisodeRevisionId, key: crypto.randomUUID() };
  const items = rows => rows.map(step => `<li>${shotNumber(step.shotId ?? step.targetId)} · ${labels[step.kind]}</li>`).join("");
  const costs = value.costs.map(({ kind, count, quote }) => `<li>${labels[kind]} · ${count} 项 ·
    ${quote.status === "estimated" ? esc(quote.currency + " " + quote.amount) : "费用未知"}</li>`).join("");
  showModal(trialShotIds ? "关键镜头试拍" : "制作整集样片", `
    ${trialShotIds ? "<p>试拍 " + trialShotIds.length + " 个镜头。采用后的素材可用于整集制作。</p>" : ""}
    ${trialReferenceMode ? `<p>${trialModeLabels[trialReferenceMode]}组 · 两个镜头均重做首帧和视频，各组分别确认费用。</p>` : ""}
    ${value.videoChoices?.length > 1 ? `<form class="row" data-form="production-provider">
      <label>视频工作流 <select name="profile">${value.videoChoices.map(option => `<option value="${esc(option.key)}" ${option.key === value.videoProfile ? "selected" : ""}>${esc(option.label)}</option>`).join("")}</select></label>
      <button>切换并重新报价</button></form>` : ""}
    ${["CNY", "USD", "SGD", "EUR"].includes(value.currency) ? `<form class="row" data-form="production-budget" data-currency="${esc(value.currency)}">
      <label>本次预算（${esc(value.currency)}） <input name="amount" type="number" min="0" max="1000000" step="0.01"
        value="${value.budgetMinor === undefined ? "" : (value.budgetMinor / 100).toFixed(2)}"></label>
      <button>按预算重新检查</button></form>` : ""}
    <p class="production-impact">共 ${value.videoImpact.total} 个镜头 · 复用 ${value.videoImpact.reused} · 需生成 ${value.videoImpact.regenerate}</p>
    ${value.reused.length ? '<details><summary>复用素材</summary><ul>' + items(value.reused) + '</ul></details>' : ""}
    ${value.steps.length ? '<h3>补做镜头</h3><ol>' + items(value.steps) + '</ol><ul>' + costs + '</ul>' :
      !value.blockers.length ? '<p>直接用已有镜头合成样片。</p>' : ""}
    ${!episode.order.length ? '<button data-do="guide-start">查看当前制作步骤</button>' : ""}
    ${referencePreflight(value.references)}
    ${value.blockers.length ? generationBlockers(value.blockers) : `
      <form data-form="submit-plan" class="stack">
        ${value.review.map(r => `<label><input type="checkbox" name="issues" value="${esc(r.id)}" required> 确认使用 ${shotNumber(r.shotId)} · ${esc(r.reason)}</label>`).join("")}
        <label><input type="checkbox" name="cost" required> 我已核对复用、补做范围与费用</label>
        <button class="primary">${trialShotIds ? "确认并试拍" : "确认并制作样片"}</button>
      </form>`}`);
}

async function requestRoughCut() {
  if (dirty) return say("请先保存剧本或分镜，再生成这版有声粗剪", true);
  const job = await api(episodePath("rough-cuts"), withBase({}));
  await load();
  say(job.available ? "这版有声粗剪已可播放" : "已加入本地粗剪队列，可在制作流程查看");
  document.getElementById("task-" + job.id)?.focus();
}

async function handleButton(button) {
  const { do: action, id, kind, dir, slot, target, version, mode, start, end } = button.dataset;
  if (action === "acceptance") return showAcceptance(projectId,showModal);
  if (action === "service-status") {
    const response = await fetch("/api/readiness");
    const value = await response.json();
    const names = {text:"文本模型",referenceImage:"角色参考图",frame:"首帧",video:"视频",speech:"语音",render:"成片合成",timeline:"Java 时间线与数据库",director:"导演工作流、Python Worker 与对象存储",storyboardImage:"分镜图"};
    const rows = Object.entries({...value.dependencies,timeline:value.dependencies.timeline ?? false});
    return showModal("服务状态", rows.map(([key,ok])=>"<p>"+esc(names[key] ?? key)+" · "+(ok?"已就绪":"待配置或服务不可用")+"</p>").join(""));
  }
  if (action === "library-projects") {
    const groups = await Promise.all(["active","archived","trashed"].map(state=>api("/api/projects?state="+state)));
    return showModal("项目管理",groups.map((rows,i)=>"<h3>"+["制作中","归档","回收站"][i]+"</h3>"+(rows.map(p=>
      '<button data-do="project-impact" data-id="'+p.id+'">'+esc(p.title)+'</button>').join(" ") || "<p>暂无项目</p>")).join(""));
  }
  if (action === "project-impact") {
    const v = await api("/api/projects/"+id+"/lifecycle");
    const actions = v.state==="active"?["archive","trash"]:v.state==="archived"?["restore","trash"]:["restore"];
    return showModal("项目操作 · "+v.title, '<p>涉及 '+v.episodes+' 集、'+v.films+' 个成片版本、'+v.media+' 个素材版本、'+v.tasks+' 个制作任务。</p>'+
      '<p>归档后暂停访问，删除后移入回收站。恢复项目后可以继续制作。</p>'+
      (v.pending?'<p>有 '+v.pending+' 项任务尚待处理。</p>':'')+actions.map(a=>
      '<button data-do="change-project" data-id="'+id+'" data-token="'+v.token+'" data-mode="'+a+'">'+
        ({archive:"确认归档",trash:"确认移入回收站",restore:"恢复制作"})[a]+'</button>').join(" "));
  }
  if (action === "change-project") {
    if (!leaveEditor()) return;
    await api("/api/projects/"+id+"/lifecycle",{action:mode,token:button.dataset.token});
    dialog.close(); await openWorkspace(); return;
  }
  if (action === "recover-account") {recovering=!recovering;registering=false;pendingInvite=null;render();return;}
  if (action === "toggle-invite") {
    recovering=false;
    registering = !registering;
    if (!registering) pendingInvite = null;
    render();
    return;
  }
  if (action === "logout") {
    if (!leaveEditor()) return;
    await api("/api/auth/logout", {});
    access.user = null;
    registering = false;
    clearWorkspace();
    urlState();
    render();
    return;
  }
  if (action === "director-metrics") return showDirectorMetrics();
  if (action === "close-modal") { dialog.close(); return; }
  if (action === "add-line" || action === "remove-line") {
    if (action === "add-line") $("[data-dialogue-rows]", button.closest("fieldset")).insertAdjacentHTML("beforeend", dialogueRow({}, episode.assets));
    else button.closest("[data-dialogue-line]").remove();
    dirty = true;
    return;
  }
  if (action === "move-line") {
    const row = button.closest("[data-dialogue-line]");
    const neighbor = dir === "-1" ? row.previousElementSibling : row.nextElementSibling;
    if (neighbor) {
      if (dir === "-1") neighbor.before(row); else neighbor.after(row);
      button.focus();
      dirty = true;
    }
    return;
  }
  if (action === "speech-versions") {
    const versions = await api(base() + "/shots/" + shotId + "/versions?episodeId=" + episodeId + "&slot=speech&lineId=" + id);
    const selected = episode.shots[shotId].selectedSpeech?.[id];
    showModal("对白配音候选", `${renderCandidates(base(), versions, { speech: selected })}
      <form data-form="upload" data-target="${id}" class="stack"><input type="hidden" name="slot" value="speech">${rightsFields}
        <label class="field"><span>上传对白音频</span><input name="file" type="file" accept="audio/wav,audio/mpeg" required></label>
        <button>上传配音</button></form>`);
    return;
  }
  if (action === "theme-again") {
    const prior = development.runs.find(item => item.id === developmentId);
    const result = await api(base() + "/development", { theme: prior.theme, notes: prior.notes, duration: prior.duration });
    developmentId = result.id;
    urlState();
    return load();
  }
  if (action === "clarify-goal") {
    const draft = episode.drafts.find(item => item.id === id);
    const field = $('form[data-form="agent"] textarea');
    if (!draft || !field || !leaveEditor()) return;
    field.value = draft.request + "\n补充说明：";
    field.form.dataset.scriptDriftShotId = draft.scriptFocus?.shotId ?? "";
    field.form.elements.videoLimit.value = draft.maxVideoRegenerations ?? "";
    for (const select of field.form.querySelectorAll("[data-lock-shot]")) {
      const key = select.dataset.lockShot;
      select.value = draft.pictureOnlyShotIds?.includes(key) ? "picture" : draft.lockedShotIds?.includes(key) ? "whole" : "";
    }
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    dirty = true;
    return;
  }
  if (action === "draft-demo-script-change") {
    const field = $("#script-text");
    if (!field || !leaveEditor()) return;
    field.value = episode.script.text.replace(demoScriptChange.before, demoScriptChange.after);
    const start = field.value.indexOf(demoScriptChange.after);
    field.focus();
    field.setSelectionRange(start, start + demoScriptChange.after.length);
    dirty = true;
    say("示例已填入。保存后可查看受影响的镜头。");
    return;
  }
  if (action === "video-intake") {
    if (!leaveEditor()) return;
    return showModal("用自己的视频开始", `<form data-form="video-intake" class="stack">
      <label>选择 MP4 片段<input name="file" type="file" accept="video/mp4,.mp4" required></label>
      <p>0.5–120 秒，最大 256 MB。超过 32 MB 的文件按分块上传，中断后可重新选择同一文件继续。将创建独立工程，并保留原片。</p>
      <output data-video-upload-progress aria-live="polite" hidden></output>
      ${access.required ? rightsFields : ""}
      <p role="alert" class="danger" hidden></p><button class="primary">导入并编辑</button></form>`);
  }
  if (action === "open-intake") return showModal("用已有剧本开始", intakeMarkup());
  if (action === "guide-start" || action === "guide-assets" || action === "guide-draft") {
    if (dialog.open) dialog.close();
    const target = $(action === "guide-start" ? "#creator-guide" : action === "guide-assets" ? "#assets-card" : "#draft-area");
    target?.scrollIntoView({ block: "start" });
    $("[data-form='asset-draft'], [data-form='draft']", target ?? document)?.querySelector("summary, input, button")?.focus();
    return;
  }
  if (action === "guide-reference-generate" || action === "guide-reference-selection") {
    const linked = new Set(episode.order.flatMap(key => episode.shots[key].revision.assetIds));
    const needed = assetId => !episode.order.length || linked.has(assetId);
    const { missing, ready } = referenceIntake(episode);
    if (action === "guide-reference-generate") return generation("referenceImage",
      missing.filter(asset => needed(asset.id)).slice(0, 25).map(asset => asset.id));
    return showModal("选择参考图", `<form class="stack" data-form="guide-reference-selection">
      ${ready.filter(item => needed(item.targetId)).slice(0, 25).map(item => `<article class="candidate">
        ${preview(base(), "referenceImage", item.resultVersionId)}
        <label><input type="checkbox" name="versionIds" value="${item.resultVersionId}" checked>
          采用 ${esc(episode.assets[item.targetId].name)}</label></article>`).join("")}
      <button class="primary">采用选中的参考图</button></form>`);
  }
  if (action === "short-dialogue" || action === "use-short-dialogue") {
    const creating = action === "short-dialogue";
    const body = creating ? {captionSplit:mode==="caption",keep:$("[name=short-keep]",dialog).value} : {shortTaskId:button.dataset.short};
    await api(base()+"/drafts/"+target+"/"+action,withBase({...body,taskId:id,draftRevisionId:version}));
    dialog.close();
    await load();
    say(creating ? "导演正在写短稿并复测时长，完成后可再次打开对白对听。" : "短稿已保存，可应用或放弃。");
    return;
  }
  if (action === "borrow-pause") {
    await api(base()+"/drafts/"+target+"/borrow-pause",withBase({taskId:id,draftRevisionId:version,keepOriginal:mode==="original"}));
    dialog.close();
    await load();
    say(mode==="original" ? "草案已恢复原停顿。" : "已将借用停顿的方案保存到草案，可应用或放弃。");
    return;
  }
  if (action === "make-audition" || action === "listen-audition") {
    if (dirty) return say("请先保存草案，再试听保存的版本",true);
    if (action === "make-audition") {
      await api(base()+"/drafts/"+id+"/audition",withBase({draftRevisionId:version,refreshMix:mode==="refresh"}));
      await load();
      return;
    }
    const path = base()+"/exports/"+id+"/play?take=";
    const pacing = episode.tasks.find(row=>row.id===id)?.pacing;
    const options = [["before","原稿"],["after","候选 · 保留停顿"]];
    let timing = "";
    if (pacing && !pacing.borrowMs) timing = `<p>自然朗读 ${pacing.naturalMs} ms，可用时段 ${pacing.slotMs} ms。</p>`;
    if (pacing?.borrowMs>0) {
      options.push(["borrow","候选 · 借用下一句前的停顿"]);
      const {naturalMs,slotMs,borrowMs} = pacing;
      timing = `<p>本地自然朗读 ${naturalMs} ms，原时段 ${slotMs} ms。借用 ${borrowMs} ms 后，所需语速由 ${(naturalMs/slotMs).toFixed(2)} 倍降至 ${(naturalMs/(slotMs+borrowMs)).toFixed(2)} 倍。</p>`;
      const saved = episode.drafts.find(d=>d.id===target)?.audition?.borrowed;
      timing += `<button data-do="borrow-pause" data-target="${target}" data-id="${id}" data-version="${version}" data-mode="${saved ? "original" : "borrow"}">${saved ? "恢复草案原停顿" : "将借用停顿保存到草案"}</button>`;
    }
    const audition = (episode.drafts.find(d=>d.id===target) ?? pinnedDraft)?.audition;
    const short = episode.tasks.find(task=>task.id===audition?.shortTaskId);
    let shortPlayer = "";
    if (pacing && pacing.naturalMs>pacing.slotMs+pacing.borrowMs && !audition?.borrowed) {
      const attrs = `data-target="${target}" data-id="${id}" data-version="${version}"`;
      if (short?.state==="succeeded") {
        shortPlayer = `<h3>导演短稿 · ${esc(short.shortText)}</h3><video class="preview" controls playsinline preload="metadata" src="${base()}/exports/${short.id}/play">${short.clueCaption ? '<track default kind="subtitles" srclang="zh" label="剧情字幕" src="'+base()+'/exports/'+short.id+'/subtitles">' : ""}</video>
          ${short.clueCaption ? "<p>保留字幕 · "+esc(short.clueCaption)+"</p>" : ""}
          <p>自然朗读 ${short.pacing.naturalMs} ms，原时段 ${short.pacing.slotMs} ms。</p>`+
          ((short.clueCaption ? short.pacing.naturalMs<=pacing.slotMs : short.pacing.naturalMs<pacing.naturalMs) ? `<button data-do="use-short-dialogue" data-short="${short.id}" ${attrs}>将短稿保存到草案</button>` : "<p>此次改写未达到该方案的时长要求。</p>");
      }
      if (short && !["failed","succeeded"].includes(short.state)) timing+="<p>导演短稿正在准备。</p>";
      else timing+=`${short?.error ? "<p>"+esc(short.error)+"</p>" : ""}<label class="field"><span>短稿必留词（可选）</span><input name="short-keep" maxlength="100"></label><button data-do="short-dialogue" ${attrs}>让导演写短稿并试听（1 次文本调用）</button>${episode.tasks.find(t=>t.id===id)?.captionSplitAvailable ? `<button data-do="short-dialogue" data-mode="caption" ${attrs}>原句留作字幕，让导演另写短对白（1 次文本调用）</button>` : ""}`;
    }
    const shared = episode.tasks.find(row=>row.id===id)?.sharedTiming;
    timing += dialogueTiming(shared?.before,"原稿对白排时")+dialogueTiming(shared?.after,"候选对白排时");
    const mix = audition?.voiceMix;
    if (audition?.sourceComparison) { options[0][1]="当前粗剪 · 视频原声"; options[1][1]="候选 · 逐句配音"; }
    const context = audition?.sourceComparison ? "第一段保留视频原声，第二段使用分镜对白。应用草案后，本镜将使用第二段的音轨。" : mix ? `原稿：已选录音 ${mix.before.recorded} 句，临时朗读 ${mix.before.temporary} 句。候选：已选录音 ${mix.after.recorded} 句，临时朗读 ${mix.after.temporary} 句。` :
      mode==="recorded" ? "原稿播放已选逐句录音。候选保留未改句，改句使用本地临时朗读。" : "两版均为本地临时朗读。";
    showModal("本镜对白试听","<p>"+context+"听完可回到草案应用或放弃修改。</p>"+
      timing+options.map(([side,title])=>
        `<h3>${title}</h3><video class="preview" controls playsinline preload="metadata" src="${path+side}"></video>`).join("")+shortPlayer);
    const players = [...dialog.querySelectorAll("video")];
    for (const player of players) player.addEventListener("play",()=>players.forEach(other=>{if(other!==player) other.pause();}));
    return;
  }
  if (action === "journey-material") {
    const panel = $(episode.order.length ? "#shots-card" : "#creator-guide") ?? $("#guide-panel");
    panel?.scrollIntoView({ block: "start", behavior: "smooth" });
    panel?.querySelector("button, a")?.focus({ preventScroll: true });
    return;
  }
  if (action === "journey-timeline") {
    if (dirty) return say("请先保存当前分镜编辑。", true);
    location.assign(timelineLink());
    return;
  }
  if (action === "journey-subtitles") {
    if (dirty) return say("请先保存当前分镜编辑。", true);
    return openSubtitles(id, { continueToRough: true });
  }
  if (action === "rough-cut") return requestRoughCut();
  if (action === "play-rough") {
    const url = base() + "/exports/" + id;
    const manifest = await api(url+"/manifest");
    const missing = manifest.shots.flatMap((shot,i)=>(shot.pendingVoices ?? []).map(line=>
      `<li>第 ${i+1} 镜 · ${esc(line.text)} · 原片 ${(line.startMs/1000).toFixed(2)}–${(line.endMs/1000).toFixed(2)} 秒 · ${!line.visible ? "在裁切区间外" : line.needsRetake ? "原录音已过期，临时朗读" : "临时朗读"}</li>`));
    const label = manifest.shots.some(shot=>shot.allVoicesMissing) ? "待录对白" : "部分配音镜头待补录";
    const pending = missing.length ? `<details><summary>${label}（${missing.length} 句）</summary><ul>${missing.join("")}</ul></details>` : "";
    const risks = (manifest.recordingPriority ?? []).map(row=>{
      const goal = `只修改第 ${row.shotNumber} 镜的「${row.text}」。缺录时段 ${row.slotMs} 毫秒，本地自然朗读 ${row.naturalMs} 毫秒。保留剧情线索、画面和其他对白，提出能自然读完的短句。`;
      const revise = episode.episodeRevisionId===manifest.episodeRevisionId ? `<button data-do="rough-line-goal" data-shot="${row.shotId}" data-goal="${esc(goal)}">带入导演改词目标</button>` : "";
      return `<li>第 ${row.shotNumber} 镜 · ${esc(row.text)} · 自然朗读 ${row.naturalMs} ms / 时段 ${row.slotMs} ms（${(row.naturalMs/row.slotMs).toFixed(2)} 倍速）${revise}</li>`;
    });
    const pairTiming = manifest.shots.map((shot,i)=>dialogueTiming(shot.sharedTiming,`第 ${i+1} 镜 · 对白排时`,episode.episodeRevisionId===manifest.episodeRevisionId ? shot.shotId : null)).join("");
    const soundChoices=manifest.shots.map((shot,i)=>shot.sourceVoiceChoice && episode.episodeRevisionId===manifest.episodeRevisionId ?
      `<p>第 ${i+1} 镜已保留视频原声。<button data-do="source-voice" data-id="${id}" data-shot="${shot.shotId}">对听原声与逐句配音</button></p>` : "").join("");
    const extensions = (manifest.dialogueExtensions ?? []).map(plan =>
      `<p>第 ${plan.shotNumber} 镜 · 保留原词和句前停顿，全片增加 ${plan.extraMs} ms。<button data-do="extend-dialogue" data-id="${id}" data-shot="${plan.shotId}">按自然读速延长到 ${plan.durationMs} ms</button></p>`).join("");
    const priorities = risks.length ? `<h3>录音前优先改词</h3><ol>${risks.join("")}</ol>` : "";
    return showModal("有声粗剪", `<video class="preview" controls preload="metadata" src="${url}/play">
      <track kind="captions" srclang="zh" label="粗剪字幕" src="${url}/subtitles" default></video>${soundChoices}${pairTiming}${priorities}${extensions}${pending}
      <p class="small">可在镜头工作台裁切原片、设置局部特写或修改临时对白，再生成一版。</p>
      ${access.timelineEditing ? `<button data-do="rough-to-timeline" data-id="${id}">在四轨继续剪辑</button><p data-rough-handoff-status role="status"></p>` : ""}
      <a href="${url}/download">下载粗剪 MP4</a>`);
  }
  if (action === "rough-to-timeline") {
    const status = $("[data-rough-handoff-status]", dialog);
    if (dirty) { status.textContent = "请先保存正在编辑的内容。"; return; }
    button.disabled = true;
    status.textContent = "正在拆分镜头和音轨…";
    try {
      await api(episodePath("timeline/rough-cut"), { taskId: id });
      location.assign("/timeline?" + new URLSearchParams({ project: projectId, episode: episodeId }));
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
    return;
  }
  if (action==="extend-dialogue") {
    if (dirty) return say("请先保存正在编辑的内容",true);
    await api(base()+"/exports/"+id+"/extend-dialogue",withBase({shotId:button.dataset.shot}));
    dialog.close();
    await load();
    say("已保留原词并延长分镜，生成有声粗剪即可听新版。");
    return;
  }
  if (action==="source-voice") {
    if (dirty) return say("请先保存正在编辑的内容",true);
    const draft=await api(base()+"/exports/"+id+"/source-voice",withBase({shotId:button.dataset.shot}));
    await api(base()+"/drafts/"+draft.id+"/audition",withBase({draftRevisionId:draft.draftRevisionId}));
    dialog.close();
    pinnedDraftId=draft.id;
    focusDraftOnLoad=true;
    await load();
    say("已创建本镜配音候选。试听就绪后可对听并选择应用或放弃。");
    return;
  }
  if (action === "rough-line-goal") {
    const target = $('form[data-form="agent"] textarea[name="request"]');
    if (!target) return say("请先打开导演工作台。",true);
    dialog.close();
    target.value = [target.value.trim(),button.dataset.goal].filter(Boolean).join("\n");
    // Group rehearsal uses the ordinary guarded director draft. A paid repair
    // comparison would require a speech provider even for a local audition.
    const group = button.dataset.mode==="group";
    target.form.elements.videoLimit.value=group ? "" : "0";
    if (group) for (const other of target.form.querySelectorAll("[data-lock-shot]")) {
      if (other.dataset.lockShot!==button.dataset.shot) other.value="whole";
    }
    const lock = [...target.form.querySelectorAll("[data-lock-shot]")].find(select=>select.dataset.lockShot===button.dataset.shot);
    if (lock && lock.value!=="whole") lock.value="picture";
    target.dispatchEvent(new Event("input",{bubbles:true}));
    target.scrollIntoView({block:"center"});target.focus();
    return;
  }
  if (action === "previsual") return showPrevisual();
  if (action === "previsual-frame") return generation("frame", [id], button.dataset.revision);
  if (action === "trial-start") {
    const shots = episode.order.map(id => ({ id, title: episode.shots[id].revision.title }));
    return showModal("关键镜头试拍", trialSelectionMarkup(shots, episode.episodeRevisionId));
  }
  if (action === "trial-companion") {
    const { trialShotIds, trialReferenceMode, videoProfile } = episode.tasks.find(item => item.id === id).repair;
    return showEpisodeProduction({ trialShotIds, videoProfile, trialReferenceMode: trialReferenceMode === "primary" ? "multi-angle" : "primary" });
  }
  if (action === "new-project") return showModal("新建项目", `<form data-form="project" class="stack">${inputField("title", "项目名称")}<button class="primary">创建项目</button></form>`);
  if (action === "new-episode") {
    if (!leaveEditor()) return;
    episodes = await api(base() + "/episodes");
    const sources = episodes.filter(item => item.reusableAssets.length);
    const source = sources.find(item => item.id === episodeId) ?? sources[0];
    return showModal("新建剧集", `<form data-form="episode" class="stack">${inputField("title", "剧集名称")}
      <label class="field"><span>剧本正文</span><textarea name="scriptText" rows="8" maxlength="40000" required></textarea></label>
      <label class="field"><span>或导入文本文件</span><input data-import-script type="file" accept=".txt,.md,text/plain,text/markdown"></label>
      ${sources.length ? `<label class="field"><span>素材来源</span><select name="assetSourceEpisodeId" data-asset-source>
        <option value="">从空素材库开始</option>${sources.map(item => `<option value="${item.id}" ${item === source ? "selected" : ""}>${esc(item.title)}</option>`).join("")}
      </select></label><div data-reuse-assets>${reuseAssetChoices(source)}</div>` : ""}
      <p class="danger" role="alert" hidden></p><button class="primary">创建剧集</button></form>`);
  }
  if (action === "new-asset") return showModal("添加参考素材", `<form data-form="asset" class="stack">${inputField("name", "素材名称")}
     <label class="field"><span>分类</span><select name="category"><option value="character">角色</option><option value="scene">场景</option><option value="prop">道具</option></select></label>
     <label class="field"><span>外观描述</span><textarea name="description"></textarea></label><button class="primary">添加素材</button></form>`);
  if (action === "new-shot") return showModal("新增镜头", `<form data-form="new-shot" class="stack">${shotForm({ durationMs: 5000 }, episode.assets)}<button class="primary">插入镜头</button></form>`);
  if (action === "home") {
    if (!leaveEditor()) return;
    episodeId = shotId = null; episode = null; checked.clear(); urlState(); return load();
  }
  if (action === "episode" || action === "open-source") {
    if (!leaveEditor()) return;
    episodeId = action === "episode" ? id : (await api(base() + "/episodes", { sourceEpisodeId: id })).id;
    checked.clear(); return load(null);
  }
  if (["shot", "asset", "jump-export", "refresh"].includes(action)) {
    if (!leaveEditor()) return;
    if (dialog.open && ["asset", "jump-export"].includes(action)) dialog.close();
    if (action === "asset") assetId = id;
    await load(["shot", "jump-export"].includes(action) ? id : shotId);
    if (action !== "refresh") $(action === "asset" ? "#assets-card" : "#shots-card")?.scrollIntoView({ block: "nearest" });
    return;
  }
  if (action === "evidence") {
    const script = episode.scriptHistory.find(item => item.id === version);
    if (!script) return;
    $("#evidence").textContent = script.text.slice(Number(start), Number(end));
    if (script.id === episode.script.id && $("#script-text").value === script.text) {
      $("#script-text").focus(); $("#script-text").setSelectionRange(Number(start), Number(end));
    } else $("#evidence").scrollIntoView({ block: "nearest" });
    return;
  }
  if (action === "jump-task") {
    const task = document.getElementById("task-" + id);
    task?.focus({ preventScroll: true });
    task?.scrollIntoView({ block: "center" });
    return;
  }
  if (action === "export") return exportPreview(kind);
  if (action === "episode-production") return showEpisodeProduction();
  if (action === "play-render") return playRender(id);
  if (action === "review-workspace" && reviewFlow) {
    const focus = reviewFlow.draft?.reviewContext?.shotId;
    pinnedDraftId=reviewFlow.draftId;
    draftProject=projectId;draftEpisode=episodeId;
    dialog.close();
    await load(focus);
    $("#draft-area")?.scrollIntoView({ block: "nearest" });
    return;
  }
  if (action === "review-boundary") {
    const video = $("video", dialog);
    if (video.dataset.previewing) return;
    const mark = video.currentTime;
    video.dataset.previewing = "true";
    const stop = () => {
      if (video.currentTime * 1000 >= Number(end)) video.pause();
    };
    const restore = () => {
      video.removeEventListener("timeupdate", stop);
      video.removeEventListener("pause", restore);
      video.currentTime = mark;
      delete video.dataset.previewing;
    };
    video.currentTime = Number(start) / 1000;
    video.addEventListener("timeupdate", stop);
    video.addEventListener("pause", restore);
    try { await video.play(); } catch (error) { restore(); throw error; }
    return;
  }
  if (action === "review-seek") {
    const video = $("video", dialog);
    video.pause();
    video.currentTime = Number(start) / 1000;
    return;
  }
  if (action === "review-plan" && reviewFlow?.draft) {
    const value = await api(reviewFlow.path + "/repair-plan", withBase({
      draftRevisionId: reviewFlow.draft.draftRevisionId, previewFilm: true
    }));
    reviewFlow.plan = { ...value, key: crypto.randomUUID() };
    return reviewPanel(reviewPlanMarkup(value, shotNumber, generationBlockers));
  }
  if (action === "review-plan-back" && reviewFlow?.draft) {
    reviewFlow.plan = null;
    return reviewPanel(reviewDraftMarkup(reviewFlow.draft, shotNumber));
  }
  if (action === "review-adopt") {
    const position = $("video", dialog).currentTime;
    await api(base() + "/tasks/" + id + "/adopt-repair", withBase({}));
    await load();
    await playRender(version);
    const player = $("video", dialog);
    player.currentTime = position;
    say("已采用新版成片");
    return;
  }
  if (action === "discard-repair") {
    const original = reviewFlow?.renderId;
    await api(base() + "/tasks/" + id + "/discard-repair", {});
    await load();
    if (original) await playRender(original);
    else if (dialog.open) dialog.close();
    say("本次返工已放弃");
    return;
  }
  if (action === "review-resume" && reviewFlow) {
    if (mode === "resubmit" && !window.confirm("再次提交可能产生费用，继续？")) return;
    await api(base() + "/tasks/" + id + "/resume", withBase({ stepId: target, mode, acknowledgeCost: mode === "resubmit" }),
      { headers: { "Idempotency-Key": crypto.randomUUID() } });
    return syncReview(await api(episodePath("tasks")));
  }
  if (action === "undo-repair") {
    const result = await api(base() + "/tasks/" + id + "/undo-repair", withBase({}));
    await load();
    if (result.renderId) await playRender(result.renderId);
    say("已恢复返工前的分镜和素材");
    return;
  }
  if (action === "compare-repair") return compareRepair(id);
  if (action === "adopt-trial" || action === "discard-trial") {
    const adopt = action === "adopt-trial";
    await api(base() + "/tasks/" + id + (adopt ? "/adopt-repair" : "/discard-production"), withBase({}));
    dialog.close();
    await load();
    say(adopt ? "试拍素材已采用，整集预检会优先复用。" : "本次试拍已放弃，可重新选择镜头试拍。");
    return;
  }
  if (action === "open-mix") return openMix();
  if (action === "open-subtitles") return openSubtitles(id);
  if (action === "cue-add" || action === "cue-seek" || action === "cue-remove") {
    const form = button.closest("form");
    if (action === "cue-add") {
      const list = $("[data-cues]", form);
      if (list.children.length < Number(form.dataset.maxCues)) list.insertAdjacentHTML("beforeend", subtitleRow({}, Number(form.dataset.duration)));
    } else if (action === "cue-remove") button.closest("[data-cue]").remove();
    else $("video", dialog).currentTime = Number($('[name="startMs"]', button.closest("[data-cue]")).value) / 1000;
    return;
  }
  if (action === "rough-closeup") return openRoughCloseup(id);
  if (action === "trim-shot") return openTrim(id);
  if (action === "generate") return generation(kind, [id]);
  if (action === "batch-frames") return generation("frame", [...checked]);
  if (action === "batch-video") return generation("video", [...checked]);
  if (!leaveEditor()) return;
  if (action === "move") {
    const order = [...episode.order], from = order.indexOf(shotId), to = from + Number(dir);
    if (to < 0 || to >= order.length) return;
    [order[from], order[to]] = [order[to], order[from]];
    await api(episodePath("shot-edits"), withBase({ operations: [{ op: "reorder", order }] }));
  } else if (action === "bind-reference") {
    await api(episodePath("reference-bindings"), withBase({ shotId: id, assetId: target }));
  } else if (action === "storyboard") {await api(episodePath("drafts"), withBase({ type: "storyboard" }));pinnedDraftId=null;}
  else if (action === "confirm-script") await api(episodePath("script-confirmations"), withBase({ scriptRevisionId: episode.script.id }));
  else if (action === "repair-script-drift") {
    await api(episodePath("drafts"), withBase({ type: "revision", scriptDriftShotId: id,
      request: "根据最新版剧本修订被标记的镜头，保留可复用的素材。" }));
    pinnedDraftId=null;
    await load(id);
    $("#draft-area")?.scrollIntoView({ block: "nearest" });
    return;
  }
  else if (action === "import-source") await api(episodePath("script-versions"), withBase({ importSource: true }));
  else if (action === "discard") await api(base() + "/drafts/" + id + "/discard", {});
  else if (action === "adopt-repair") await api(base() + "/tasks/" + id + "/adopt-repair", withBase({}));
  else if (action === "adopt-reviewed-repair") {
    await api(base() + "/tasks/" + id + "/adopt-repair", { baseEpisodeRevisionId: version });
    dialog.close();
  }
  else if (action === "discard-production") await api(base() + "/tasks/" + id + "/discard-production", {});
  else if (action === "select-media") {
    const asset = slot === "referenceImage";
    await api(base() + (asset ? "/assets/" : "/shots/") + (slot === "speech" ? shotId : target) + "/selection",
      withBase(asset ? { episodeId, assetVersionId: version } : { mediaVersionId: version, slot, lineId: slot === "speech" ? target : undefined }));
    if (slot === "speech") dialog.close();
  } else if (action === "retry") {
    if (mode === "resubmit" && !window.confirm("再次提交可能产生费用，继续？")) return;
    await api(base() + "/tasks/" + id + "/retry", { mode, acknowledgeCost: mode === "resubmit" });
  } else if (action === "resume-production") {
    if (mode === "resubmit" && !window.confirm("再次提交可能产生费用，继续？")) return;
    await api(base() + "/tasks/" + id + "/resume", withBase({ stepId: target, mode,
      acknowledgeCost: mode === "resubmit" }), { headers: { "Idempotency-Key": crypto.randomUUID() } });
  }
  await load();
}

async function handleForm(form, submitter) {
  const data = new FormData(form);
  const values = Object.fromEntries(data);
  const kind = form.dataset.form;
  if (kind === "video-intake") {
    const alert = form.querySelector('[role="alert"]');
    function problem(message) { alert.textContent = message; alert.hidden = false; }
    if (values.file.size > largeVideoLimit) return problem("素材超出 256 MB，请先截取要修改的片段");
    if (!values.file.size) return problem("请选择非空 MP4 文件");
    const signature = JSON.stringify([values.file.name,values.file.size,values.file.lastModified,values.source,values.rights]);
    if (form.dataset.signature !== signature) {
      form.dataset.signature = signature;
      form.dataset.requestKey = crypto.randomUUID();
    }
    let result;
    alert.hidden = true;
    const progress = form.querySelector("[data-video-upload-progress]");
    const useChunks = values.file.size > smallVideoLimit;
    try {
      if (useChunks) {
        progress.hidden = false;
        progress.textContent = "正在检查续传记录…";
        result = await uploadVideoInParts(values.file, {
          owner: access.user?.id ?? "local", rights: values.rights, source: values.source,
          onProgress(received, size) {
            progress.textContent = received === size ? "上传完成，正在校验原片…" :
              "已上传 " + Math.floor(received / size * 100) + "%";
          }
        });
      } else result = await api("/api/projects/from-video", data, { headers: { "Idempotency-Key": form.dataset.requestKey } });
    } catch (error) {
      if (error.status === 401) throw error;
      progress.hidden = true;
      return problem(error.message + (useChunks && ![400, 413, 422].includes(error.status) ?
        "。再次点击导入可继续上传。" : ""));
    }
    projects = await api("/api/projects");
    projectId = result.projectId; episodeId = result.episodeId; shotId = result.shotId;
    developmentId = assetId = null; checked.clear(); dirty = false;
    dialog.close(); urlState(); await load(shotId);
    await openRoughCloseup(shotId);
    return;
  }
  if (kind === "rough-closeup") {
    const instruction = values.instruction.trim();
    if (submitter?.value !== "reset" && instruction && instruction !== form.dataset.appliedInstruction) {
      const alert = $('[role="alert"]', form);
      alert.textContent = $("[data-cue-choices]", form).hidden ? "请先预览修改范围；手动选框时可清空修改要求。" :
        "请先选择要使用的字幕时间。";
      alert.hidden = false;
      return;
    }
    let saved;
    try {
      saved = await api(base() + "/shots/" + form.dataset.id + "/rough-closeup", {
        episodeId, baseEpisodeRevisionId: form.dataset.revision, videoVersionId: form.dataset.version,
        startMs: Number(values.startMs), endMs: Number(values.endMs), x: Number(values.x), y: Number(values.y),
        reset: submitter?.value === "reset"
      });
    } catch (error) {
      if (error.status === 401) throw error;
      const alert = $('[role="alert"]', form);
      alert.textContent = error.message;
      alert.hidden = false;
      return;
    }
    dialog.close();
    await load(form.dataset.id);
    const job = await api(episodePath("rough-cuts"), { baseEpisodeRevisionId: saved.episodeRevisionId });
    await load(form.dataset.id);
    say("已保存本镜修改，可在任务列表对比两版粗剪");
    document.getElementById("task-" + job.id)?.focus();
    return;
  }
  if (kind === "trim-shot") {
    if (!leaveEditor()) return;
    const action = submitter?.value;
    try {
      await api(base() + "/shots/" + form.dataset.id + "/trim", withBase({
        episodeId, videoVersionId: form.dataset.version, reset: action === "reset",
        startMs: Number(values.startMs), endMs: Number(values.endMs)
      }));
    } catch (error) {
      if (error.status === 401) throw error;
      const alert = $('[role="alert"]', form);
      alert.textContent = error.message;
      alert.hidden = false;
      return;
    }
    dialog.close();
    await load(form.dataset.id);
    if (action === "compose") await exportPreview("mp4");
    else say(action === "reset" ? "已恢复原片，可重新合成。" : "已保存裁切，可重新合成。");
    return;
  }
  if (kind === "trial-feedback") {
    const continuity = Object.fromEntries(["characterAppearance", "actionContinuity"]
      .filter(field => values[field]).map(field => [field, values[field]]));
    const result = await api(base() + "/tasks/" + form.dataset.id + "/trial-feedback", {
      usableShotIds: data.getAll("usableShotIds"), note: values.note, currency: values.currency, continuity,
      costMinor: values.amount === "" ? undefined : Math.round(Number(values.amount) * 100)
    });
    const trialTask = episode.tasks.find(item => item.id === form.dataset.id);
    if (trialTask) trialTask.repair.trialFeedback = result;
    $("[data-trial-result]", form).textContent = trialFeedbackStatus(result);
    return;
  }
  if (kind === "mix-upload") {
    const data = new FormData(form);
    data.set("baseEpisodeRevisionId", episode.episodeRevisionId);
    await api(episodePath("music"), data);
    await load();
    const pending = new FormData($('[data-form="audio-mix"]', dialog));
    openMix({ dialoguePercent: Number(pending.get("dialoguePercent")), musicPercent: Number(pending.get("musicPercent")) });
    say("配乐已上传。");
    return;
  }
  if (kind === "audio-mix" || kind === "shot-subtitles") {
    if (kind === "audio-mix") {
      await api(episodePath("mix"), withBase({ dialoguePercent: Number(values.dialoguePercent),
        musicPercent: Number(values.musicPercent), removeMusic: submitter?.value === "remove" }));
    } else {
      const look = row => ({ startMs: Number($('[name="startMs"]', row).value), endMs: Number($('[name="endMs"]', row).value),
        text: $('[name="text"]', row).value });
      const subtitles = submitter?.value === "auto" ? [] : [...form.querySelectorAll("[data-cue]")].map(look);
      await api(base() + "/shots/" + form.dataset.id + "/subtitles", {
        episodeId, subtitles, videoVersionId: form.dataset.video, baseEpisodeRevisionId: form.dataset.revision
      });
    }
    await load();
    if (submitter?.value === "compose") return exportPreview("mp4");
    dialog.close();
    if (submitter?.value === "rough") return requestRoughCut();
    say("已保存，可重新合成成片。");
    return;
  }
  if (kind === "trial-start") {
    const trialShotIds = new FormData(form).getAll("trialShotIds");
    const trialReferenceMode = values.trialReferenceMode || undefined;
    if (trialShotIds.length >= 1 && trialShotIds.length <= 2 && (!trialReferenceMode || trialShotIds.length === 2)) {
      return showEpisodeProduction({ trialShotIds, trialReferenceMode, baseEpisodeRevisionId: form.dataset.revision });
    }
    const alert = $('[role="alert"]', form);
    alert.textContent = trialReferenceMode ? "参考图对照需要选择两个镜头。" : "请选择 1–2 个镜头。";
    alert.hidden = false;
    return;
  }
  if (kind === "production-provider") {
    return showEpisodeProduction({ trialShotIds: plan.trialShotIds, trialReferenceMode: plan.trialReferenceMode,
      baseEpisodeRevisionId: plan.baseEpisodeRevisionId, videoProfile: values.profile,
      ...(plan.budgetMinor === undefined ? {} : { budgetMinor: plan.budgetMinor, currency: plan.currency }) });
  }
  if (kind === "production-budget") {
    return showEpisodeProduction({ trialShotIds: plan.trialShotIds, trialReferenceMode: plan.trialReferenceMode, videoProfile: plan.videoProfile,
      baseEpisodeRevisionId: plan.baseEpisodeRevisionId, ...(values.amount === "" ? {} :
      { budgetMinor: Math.round(Number(values.amount) * 100), currency: form.dataset.currency }) });
  }
  if (kind === "render-review") {
    const alert = $('[role="alert"]', form);
    if (!leaveEditor()) return;
    try {
      const result = await api(base() + "/exports/" + form.dataset.id + "/review", withBase({
        request: values.request, timeMs: Number(form.dataset.timeMs), shotId: form.dataset.shotId,
        lineId: values.adjacentShotId ? undefined : form.dataset.lineId || undefined, adjacentShotId: values.adjacentShotId || undefined,
        inspectImages: values.inspectImages === "on", includeAdjacent: values.includeAdjacent === "on"
      }));
      reviewFlow = { renderId: form.dataset.id, draftId: result.draftId };
      form.reset();
      $("[data-review-boundary]", form).replaceChildren();
      await syncReview();
    } catch (error) {
      if (error.status === 401) throw error;
      alert.textContent = error.message;
      alert.hidden = false;
      return;
    }
    return;
  }
  if (kind === "review-submit" && reviewFlow?.plan) {
    const current = reviewFlow.plan;
    const result = await api(base() + "/generation-plans/" + current.planId + "/submit", {
      [current.estimatedCost.status === "estimated" ? "acknowledgeEstimate" : "acknowledgeUnknownCost"]: values.cost === "on"
    }, { headers: { "Idempotency-Key": current.key } });
    reviewFlow.taskId = result.tasks[0].id;
    reviewFlow.plan = null;
    return syncReview(result.tasks);
  }
  if (kind === "access") {
    if(recovering){await api("/api/auth/reset",values);recovering=false;render();showModal("密码已更新","<p>请使用新密码登录。</p>");return;}
    if (registering && pendingInvite) values.inviteCode = pendingInvite;
    if (!registering) pendingInvite = null;
    const result = await api("/api/auth/" + (registering ? "register" : "login"), values);
    pendingInvite = null;
    access.user = result.user;
    registering = false;
    await openWorkspace();
    return;
  }
  if (kind === "script-intake") {
    const data = { title: values.title, scriptText: values.scriptText };
    const fingerprint = JSON.stringify(data);
    if (form.dataset.fingerprint !== fingerprint) {
      form.dataset.fingerprint = fingerprint;
      form.dataset.requestKey = crypto.randomUUID();
    }
    const result = await api("/api/projects/from-script", data, { headers: { "Idempotency-Key": form.dataset.requestKey } });
    projects = await api("/api/projects");
    projectId = result.project.id;
    episodeId = result.episodeId;
    shotId = developmentId = assetId = null;
    checked.clear();
  } else if (kind === "guide-reference-selection") {
    await api(episodePath("reference-selections"), withBase({ versionIds: new FormData(form).getAll("versionIds") }));
  } else if (kind === "project") {
    const result = await api("/api/projects", { title: values.title, format: "comic" });
    projects = await api("/api/projects"); projectId = result.id; episodeId = shotId = developmentId = null; episode = null; checked.clear();
  } else if (kind === "theme-project") {
    const result = await api("/api/projects", values);
    projects = await api("/api/projects");
    projectId = result.id;
    developmentId = result.developmentId;
  } else if (kind === "theme") {
    developmentId = (await api(base() + "/development", values)).id;
  } else if (["theme-choose", "theme-refine", "theme-adopt"].includes(kind)) {
    const active = development.runs.find(item => item.id === developmentId);
    const step = kind.slice(6);
    const value = await api(base() + "/development/" + active.id + "/" + step, {
      ...values, revisionId: active.revisionId, index: Number(form.dataset.index), acknowledge: values.acknowledge === "on"
    });
    if (step === "adopt") {
      episodeId = value.episodeId;
      shotId = null;
      checked.clear();
    }
  } else if (kind === "episode") {
    const { title, scriptText, assetSourceEpisodeId } = values;
    const source = episodes.find(item => item.id === assetSourceEpisodeId);
    const reuseAssetIds = new FormData(form).getAll("reuseAssetIds");
    try {
      const result = await api(base() + "/episodes", { title, scriptText, reuseAssetIds, assetSourceEpisodeId,
        assetSourceRevisionId: source?.episodeRevisionId });
      episodeId = result.id; shotId = assetId = developmentId = null; checked.clear();
    } catch (error) {
      if (error.status === 401) throw error;
      const alert = $('[role="alert"]', form);
      if (error.status === 409) {
        episodes = await api(base() + "/episodes");
        const refreshed = episodes.find(item => item.id === assetSourceEpisodeId);
        $('[data-reuse-assets]', form).innerHTML = reuseAssetChoices(refreshed);
        alert.textContent = "素材来源已更新，请重新勾选素材。剧本已保留。";
      } else alert.textContent = error.message;
      alert.hidden = false;
      return;
    }
  } else if (kind === "script") await api(episodePath("script-versions"), withBase(values));
  else if (kind === "asset-draft") {
    const draft = episode.assetDrafts.find(item => item.id === form.dataset.id);
    const mappings = [...form.querySelectorAll("[data-candidate]")].map(row => {
      const [action, target] = $('[name="mapping"]', row).value.split(":");
      return { action, candidateId: row.dataset.candidate, assetId: action === "link" ? target : undefined,
        mergeIntoCandidateId: action === "merge" ? target : undefined,
        fields: { name: $('[name="name"]', row).value, description: $('[name="description"]', row).value },
        shotIds: [...row.querySelectorAll('[name="shotIds"]:checked')].map(input => input.value) };
    });
    await api(episodePath("asset-drafts/" + draft.id + "/apply"), withBase({ draftRevisionId: draft.draftRevisionId, mappings }));
  }
  else if (kind === "voice") await api(base() + "/assets/" + assetId + "/voice", withBase({ ...values, episodeId }));
  else if (kind === "character-look") {
    const { front, side, full, outfit, prop } = values;
    await api(base() + "/assets/" + assetId + "/look", withBase({ episodeId, outfit, prop, views: { front, side, full } }));
  }
  else if (kind === "resume-comparison") {
    const draft = episode.drafts.find(item => item.id === form.dataset.id);
    await api(base()+"/drafts/"+draft.id+"/resume",{draftRevisionId:draft.draftRevisionId,
      answer:values.answer,...readDirectorLocks(form),maxVideoRegenerations:Number(values.limit)});
    pinnedDraftId=null;
  }
  else if (kind === "agent") {await api(episodePath("drafts"), withBase({ type: "revision", request: values.request,
    ...readDirectorLocks(form), maxVideoRegenerations: values.videoLimit ? Number(values.videoLimit) : undefined,
    scriptDriftShotId: form.dataset.scriptDriftShotId || undefined }));pinnedDraftId=null;}
  else if (kind === "asset") assetId = (await api(episodePath("assets"), withBase(values))).asset.id;
  else if (kind === "new-shot" || kind === "shot") {
    const op = kind === "shot" ? { op: "update", shotId } : { op: "insert", afterShotId: shotId };
    const updated = await api(episodePath("shot-edits"), withBase({ operations: [{ ...op, fields: readShot(form) }] }));
    if (kind === "new-shot") shotId = updated.order.find(key => !episode.shots[key]);
  } else if (kind === "upload") {
    if (values.file.size > episode.capabilities.uploadMaxBytes) throw new Error("素材超出 32 MB");
    const body = new FormData(form);
    body.append("targetId", form.dataset.target);
    body.append("baseEpisodeRevisionId", episode.episodeRevisionId);
    await api(episodePath("uploads"), body);
  } else if (kind === "draft") {
    const draft = pinnedDraftId===form.dataset.id ? pinnedDraft : episode.drafts.find(item => item.id === form.dataset.id);
    const operations = draft.operations.map((op, index) => op.op === "reorder" ? op :
      { ...op, fields: readShot($('[data-index="' + index + '"]', form)) });
    const path = base() + "/drafts/" + draft.id;
    const saved = await api(path + "/edit", withBase({ draftRevisionId: draft.draftRevisionId, operations }));
    if (submitter?.value === "apply") await api(path + "/apply", withBase({ draftRevisionId: saved.draftRevisionId }));
    if (submitter?.value === "repair") {
      await load();
      await showRepair(path, saved.draftRevisionId);
      return;
    }
  } else if (kind === "submit-plan") {
    if (dirty && !window.confirm("有未保存的编辑。按已保存版本开始，并放弃未保存编辑？")) return;
    const output = plan.kind === "export";
    const body = output ? { acknowledgedIssueIds: new FormData(form).getAll("issues") }
      : { [plan.estimatedCost?.status === "estimated" ? "acknowledgeEstimate" : "acknowledgeUnknownCost"]: values.cost === "on" };
    if (plan.kind === "episode-production") body.acknowledgedIssueIds = new FormData(form).getAll("issues");
    await api(base() + (output ? "/export-plans/" : "/generation-plans/") + plan.planId + "/submit", body,
      { headers: { "Idempotency-Key": plan.key } });
  }
  if (dialog.open) dialog.close();
  dirty = false; urlState(); await load();
}

async function run(operation, control) {
  if (mutation) return;
  mutation = true;
  if (control) control.disabled = true;
  say();
  try {
    await operation();
  } catch (error) { errorMessage(error); }
  finally {
    mutation = false;
    if (control) control.disabled = false;
  }
}
document.addEventListener("click", event => {
  const button = event.target.closest("[data-do]");
  if (button && !button.disabled) run(() => handleButton(button), button);
});
document.addEventListener("submit", event => {
  event.preventDefault();
  run(() => handleForm(event.target, event.submitter), event.submitter);
});
document.addEventListener("input", event => {
  if (event.target.closest("[data-editable]") || event.target.matches('input[type="file"]:not([data-import-script])')) dirty = true;
});
document.addEventListener("change", event => {
  const pick = event.target.dataset.pick;
  if (event.target.hasAttribute("data-import-script")) {
    const file = event.target.files[0];
    if (!file) return;
    const form = event.target.form;
    const alert = $('[role="alert"]', form);
    run(async () => {
      let text = "";
      if (file.size <= 160000) {
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
        catch { /* Report unreadable text in the form. */ }
      }
      alert.hidden = Boolean(text.trim() && text.length <= 40000);
      if (alert.hidden) $('[name="scriptText"]', form).value = text;
      else alert.textContent = "请导入 40,000 字符以内的 UTF-8 文本。";
    });
  } else if (event.target.hasAttribute("data-asset-source")) {
    const source = episodes.find(item => item.id === event.target.value);
    $('[data-reuse-assets]', event.target.form).innerHTML = reuseAssetChoices(source);
  } else if (pick) {
    if (event.target.checked) checked.add(pick); else checked.delete(pick);
  } else if (event.target.id === "development-select") {
    if (!leaveEditor()) { event.target.value = developmentId ?? ""; return; }
    developmentId = event.target.value || null;
    urlState(); render();
  } else if (event.target.id === "project-select") run(async () => {
    if (!leaveEditor()) { event.target.value = projectId; return; }
    projectId = event.target.value; episodeId = shotId = developmentId = null; episode = null; checked.clear();
    urlState(); await load();
  });
});

async function sync() {
  if (document.hidden || pollBusy || mutation) return;
  if (!episode) {
    const active = development.runs.find(item => item.id === developmentId);
    if (!projectId || !active || !["queued", "running"].includes(active.state)) return;
    const pid = projectId, did = developmentId;
    pollBusy = true;
    try {
      const result = await api(base() + "/development/" + did);
      if (pid !== projectId || did !== developmentId || episodeId || mutation || dirty) return;
      const panel = $("#development-panel");
      development.runs = development.runs.map(item => item.id === did ? result : item);
      if (panel && (active.state !== result.state || active.revisionId !== result.revisionId)) {
        panel.innerHTML = developmentMarkup(development, did);
      }
      if (failures) say();
      failures = 0;
    } catch (error) {
      if (error.status === 401) errorMessage(error);
      else { failures++; say("连接中断，正在尝试恢复", true); }
    } finally { pollBusy = false; }
    return;
  }
  pollBusy = true;
  const id = episodeId;
  try {
    const list = await api(episodePath("tasks"));
    if (episodeId !== id || !episode || mutation) return;
    if (failures) say();
    failures = 0;
    const taskListChanged = JSON.stringify(list) !== JSON.stringify(episode.tasks);
    const was = new Map(episode.tasks.map(task => [task.id, task]));
    if (list.some(task => was.get(task.id)?.directorTurn !== task.directorTurn ||
      (was.get(task.id)?.state !== task.state && ["succeeded", "failed"].includes(task.state)))) reloadWaiting = true;
    const taskList = $("#task-list");
    if (taskListChanged && taskList) taskList.dataset.pending = "true";
    const progress = $("#production-progress");
    if (progress && productionProgress(episode.tasks) !== productionProgress(list)) {
      progress.innerHTML = productionProgress(list);
    }
    episode.tasks = list;
    const journey = $("#client-journey");
    if (journey) {
      const markup = journeyMarkup();
      if (journey.dataset.markup !== markup && !journey.contains(document.activeElement)) {
        journey.dataset.markup = markup;
        journey.innerHTML = markup;
      }
    }
    const guide = $("#guide-panel");
    const guideMarkup = creatorGuide(episode);
    if (guide && (guide.dataset.markup ?? "") !== guideMarkup) {
      guide.dataset.markup = guideMarkup;
      guide.innerHTML = guideMarkup;
    }
    await syncReview(list);
    const playing = [...document.querySelectorAll("video, audio")].some(media => !media.paused);
    if (reloadWaiting && !dirty && !dialog.open && !playing) await load();
    else if (taskList?.dataset.pending && !playing) {
      taskList.innerHTML = taskMarkup(list, linkedTrial);
      delete taskList.dataset.pending;
    }
  } catch (error) {
    if (error.status === 401) { errorMessage(error); return; }
    failures++;
    say("连接中断，正在尝试恢复", true);
  } finally { pollBusy = false; }
}
async function polling() {
  await sync();
  setTimeout(polling, Math.min(16000, 2000 * (2 ** failures)));
}
root.addEventListener("click",event=>{
  if(event.target.closest("a[data-back-to-note]") && !leaveEditor())event.preventDefault();
});
document.addEventListener("visibilitychange", sync);
function clearWorkspace() {
  projectId = episodeId = shotId = assetId = developmentId = null;
  development = { ready: false, runs: [] };
  episode = null;
  projects = episodes = sourceRecords = candidates = assetCandidates = assetUsage = [];
  checked.clear();
  dirty = reloadWaiting = false;
  plan = null;
}
async function openWorkspace() {
  projects = await api("/api/projects");
  if (!projects.some(item => item.id === projectId)) { projectId = projects[0]?.id; episodeId = shotId = developmentId = null; }
  urlState(); await load();
}
run(async () => {
  access = await api("/api/session");
  if (document.body.hasAttribute("data-quick-demo") && location.hostname === "127.0.0.1" &&
      !access.required && !projectId && !params.has("advanced")) {
    const { demoExport, demoProject, demoEpisode } = document.body.dataset;
    const render = demoExport ? "/api/projects/" + demoProject + "/production/exports/" + demoExport : null;
    showQuickDemo(root, render ? { video: render + "/play", subtitles: render + "/subtitles",
      download: render + "/download", workspace: "/?project=" + demoProject + "&episode=" + demoEpisode } : null);
    return;
  }
  if (access.required && !access.user) render();
  else await openWorkspace();
});
polling();

if (embeddedTimeline && !linkedTrial) {
  window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== "timeline-select") return;
    if (event.data.episode !== episodeId || !episode?.shots[event.data.shot] || dirty || mutation) return;
    void load(event.data.shot);
  });
  document.addEventListener("click", event => {
    const button = event.target.closest?.('[data-do="shot"]');
    if (button) window.parent.postMessage({ type: "production-shot", episode: episodeId, shot: button.dataset.id }, location.origin);
  });
}
