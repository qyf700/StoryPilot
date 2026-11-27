import { esc, labels } from "./workspace.mjs";

export function intakeMarkup() {
  return `<form class="stack" data-form="script-intake">
    <label class="field"><span>项目名称（可选）</span><input name="title" maxlength="100"></label>
    <label class="field"><span>已有剧本</span><textarea name="scriptText" rows="5" maxlength="40000" required
      placeholder="粘贴剧情、动作和对白"></textarea></label>
    <label class="field"><span>或导入文本文件</span><input data-import-script type="file" accept=".txt,.md,text/plain,text/markdown"></label>
    <p class="danger" role="alert" hidden></p>
    <button class="primary">用这份剧本开始制作</button>
  </form>`;
}

export function reuseAssetChoices(source) {
  if (!source) return "";
  return `<fieldset class="stack"><legend>在本集复用的素材</legend>
    ${source.reusableAssets.map(asset => `<label><input type="checkbox" name="reuseAssetIds" value="${esc(asset.id)}">
      ${esc(asset.name)} · ${labels[asset.category]}${asset.hasImage ? " · 已选图" : ""}${asset.hasVoice ? " · 已绑音色" : ""}
    </label>`).join("")}
    <p class="small">勾选后沿用来源集的参考图版本和角色设定。采用新版本只更新本集。</p></fieldset>`;
}

const busy = new Set(["queued", "submitting", "providerRunning", "downloading", "rendering"]);

export function referenceIntake(episode) {
  const missing = Object.values(episode.assets).filter(asset => !asset.selected);
  const latest = new Map();
  for (const task of episode.tasks) {
    if (task.kind === "referenceImage" && !latest.has(task.targetId)) latest.set(task.targetId, task);
  }
  return { missing,
    ready: missing.map(asset => latest.get(asset.id)).filter(task => task?.state === "succeeded"),
    pending: missing.some(asset => busy.has(latest.get(asset.id)?.state)),
    blocked: missing.filter(asset => ["submissionUnknown", "downloadFailed", "failed"].includes(latest.get(asset.id)?.state))
  };
}

export function creatorGuide(episode) {
  const action = (name, label, id) => `<button class="primary" data-do="${name}"${id ? ` data-id="${id}"` : ""}>${label}</button>`;
  const state = (label, message, button = "") => `<section class="card creator-guide" id="creator-guide">
    <div><h2>${label}</h2><p class="small">${message}</p></div>${button}</section>`;
  const current = item => item?.baseEpisodeRevisionId === episode.episodeRevisionId;
  const active = episode.tasks.find(task => task.repair?.episodeProduction && !task.repair.stale && task.state !== "discarded" && !task.repair.adopted);
  if (active && (busy.has(active.state) || active.state === "succeeded")) {
    const name = active.repair.trialShotIds ? "关键镜头试拍" : "整集样片";
    return state(name, active.state === "succeeded" ? "样片已就绪。预览后决定是否采用。" : "后台正在制作，重新打开本集可继续查看进度。",
      active.repair.renderState === "succeeded" ? action("play-render", "打开样片预览", active.repair.renderId) :
        action("jump-task", "查看本次进度", active.id));
  }
  if (active?.state === "failed" && (active.repair.canRetryRender || active.repair.steps.some(step => step.allowedActions?.length))) {
    return state("恢复制作", "打开任务查看中断的步骤和已有结果。", action("jump-task", "打开恢复入口", active.id));
  }
  if (episode.tasks.some(task => task.kind === "render" && !task.candidate && task.available &&
    (task.episodeRevisionId === episode.episodeRevisionId || task.id === episode.restoredFilm?.id))) return "";
  if (!episode.order.length) {
    const assetDraft = episode.assetDrafts.find(current);
    if (assetDraft?.state === "generating") return state("提取角色与场景", "后台正在读取剧本。");
    if (assetDraft?.state === "open") return state("确认角色与场景", "核对名称和外观，应用需要的资产。", action("guide-assets", "检查角色与场景"));
    if (episode.capabilities.model && (episode.confirmedScriptRevisionId !== episode.script.id || assetDraft?.state === "failed")) {
      return state("从剧本确认角色和场景", "核对剧本后，提取本集会复用的角色和场景。", action("confirm-script", "开始提取人物和场景"));
    }
    const draft = episode.drafts.find(item => current(item) && item.type === "storyboard");
    if (draft?.state === "generating") return state("生成分镜", "后台正在把剧本拆成可制作的镜头。");
    if (draft?.state === "open") return state("确认分镜", "检查动作、对白、时长和参考图绑定。", action("guide-draft", "审阅分镜草案"));
  }
  const refs = referenceIntake(episode);
  const linked = new Set(episode.order.flatMap(id => episode.shots[id].revision.assetIds));
  const needed = asset => !episode.order.length || linked.has(asset.id);
  const missing = refs.missing.filter(needed);
  const ready = refs.ready.filter(task => missing.some(asset => asset.id === task.targetId));
  if (ready.length) return state("参考图已就绪", "打开参考素材可以逐张核对。采用后才进入镜头生成。",
    action("guide-reference-selection", "查看待选参考图"));
  if (missing.length && refs.pending) return state("生成参考图", "后台正在制作角色和场景图。可以打开任务查看进度。",
    action("guide-assets", "打开参考素材"));
  const blocked = refs.blocked.find(asset => missing.some(item => item.id === asset.id));
  if (blocked) return state("处理参考图任务", "可在任务区恢复生成，或到素材区上传已有参考图。",
    action("asset", "处理 " + esc(blocked.name), blocked.id));
  if (missing.length) return state("准备参考图", "为本集的角色和场景选用参考图。", episode.capabilities.referenceImage ?
    action("guide-reference-generate", "预检参考图生成") : action("asset", "打开缺图素材", missing[0].id));
  if (!episode.order.length) return state("把剧本拆成镜头", "先生成分镜草案，再预演并选择关键镜头试拍。", action("storyboard", "开始设计分镜"));
  const missingVoice = episode.order.flatMap(id => {
    const { revision, selectedSpeech } = episode.shots[id];
    return ["original", "mute"].includes(revision.audioMode) ? [] : revision.lines.filter(line => !selectedSpeech[line.id]);
  }).map(line => episode.assets[line.speakerAssetId]).find(asset => asset && !asset.voiceBinding);
  if (missingVoice && episode.voicePresets.length) return state("为对白选择音色", "选好角色音色后，可在试拍时听到对应对白。",
    action("asset", "选择 " + esc(missingVoice.name) + " 的音色", missingVoice.id));
  const hasTrial = episode.tasks.some(task => task.repair?.trialShotIds && task.repair.adopted);
  if (!hasTrial && !episode.order.every(id => episode.shots[id].selected.video)) {
    return state("预演并选择试拍镜头", "用分镜图和参考图检查节奏，再选 1–2 个镜头核对试拍范围和费用。", action("previsual", "进入静帧预演"));
  }
  return state("制作整集样片", "预检会显示已经可用的镜头、本次需要生成的素材和费用。", action("episode-production", "预检整集制作"));
}

export function playbackMilestonesMarkup(playbackMilestones) {
  const { firstTrial, firstFull } = playbackMilestones ?? {};
  const labels = [];
  if (firstTrial) labels.push("首个试拍 " + (firstTrial.elapsedMs / 1000).toFixed(2) + " 秒");
  if (firstFull) labels.push("首个整集样片 " + (firstFull.elapsedMs / 1000).toFixed(2) + " 秒");
  return labels.length ? '<p class="small" id="playback-milestones">从创建剧集到可播放 · ' + labels.join(" · ") + "</p>" : "";
}

export function trialFeedbackStatus(record) {
  return record ? `已记录 ${record.usableShotCount}/${record.trialShotCount} 个可用镜头` : "";
}

export function trialFeedbackMarkup(task, shots) {
  const record = task.repair.trialFeedback ?? {};
  const currencies = ["CNY", "USD", "SGD", "EUR"];
  const verdict = (field, label) => `<label class="field"><span>${label}</span><select name="${field}">
    ${[["", "未评估"], ["pass", "通过"], ["issue", "有问题"]].map(([value, title]) =>
      `<option value="${value}" ${(record.continuity?.[field] ?? "") === value ? "selected" : ""}>${title}</option>`).join("")}
    </select></label>`;
  const cut = shots[1]?.startMs;
  return `<details><summary>记录试拍验收</summary><form class="stack" data-form="trial-feedback" data-id="${task.id}">
    <fieldset><legend>可采用的镜头</legend>
      ${shots.map(shot => `<label class="field"><span>S${String(shot.episodeShotNumber ?? shot.number).padStart(2, "0")} · ${esc(shot.title)}</span>
        <input name="usableShotIds" type="checkbox" value="${shot.shotId}" ${record.usableShotIds?.includes(shot.shotId) ? "checked" : ""}></label>`).join("")}
    </fieldset>
    <p class="small">保存记录后，采用操作会保留勾选的镜头。</p>
    <fieldset><legend>两镜一致性</legend>
      ${cut === undefined ? "" : `<button type="button" data-do="review-boundary" data-start="${Math.max(0, cut - 1000)}"
        data-end="${Math.min(shots[1].endMs, cut + 1000)}">回看片段切点</button>`}
      <div class="row">${verdict("characterAppearance", "角色外观")}${verdict("actionContinuity", "动作衔接")}</div>
    </fieldset>
    <label class="field"><span>画面与声音备注</span><textarea name="note" maxlength="1000"
      placeholder="核对角色外观、动作衔接、对白和字幕">${esc(record.note)}</textarea></label>
    <div class="row"><label class="field"><span>账单金额（选填）</span><input name="amount" type="number" min="0" max="1000000" step="0.01"
      value="${record.costMinor === undefined ? "" : (record.costMinor / 100).toFixed(2)}"></label>
    <label class="field"><span>币种</span><select name="currency">${currencies.map(value =>
      `<option ${record.currency === value ? "selected" : ""}>${value}</option>`).join("")}</select></label></div>
    <button>保存试拍记录</button>
    <output role="status" data-trial-result>${trialFeedbackStatus(task.repair.trialFeedback)}</output>
  </form></details>`;
}

export function subtitleRow(row = {}, durationMs) {
  return `<fieldset class="subtitle-cue" data-cue>
    <label class="field"><span>起点（毫秒）</span><input name="startMs" type="number" min="0" max="${durationMs - 1}" value="${row.startMs ?? 0}" required></label>
    <label class="field"><span>终点（毫秒）</span><input name="endMs" type="number" min="1" max="${durationMs}" value="${row.endMs ?? Math.min(1000, durationMs)}" required></label>
    <label class="field"><span>字幕</span><textarea name="text" rows="2" maxlength="500" required>${esc(row.text)}</textarea></label>
    <div class="actions"><button type="button" data-do="cue-seek">定位到起点</button>
    <button type="button" data-do="cue-remove">删除字幕</button></div>
  </fieldset>`;
}

export function clientJourneyMarkup(episode, { shotId, timelineHref, studioHref }) {
  const current = episode.episodeRevisionId;
  const shots = episode.order.map(id => episode.shots[id]);
  const selected = shots.find(shot => shot.id === shotId);
  const withVideo = shots.filter(shot => shot.selected.video);
  const source = selected?.selected.video ? selected : withVideo[0];
  const subtitles = source?.revision.subtitles?.length ?? 0;
  const speakerReview = source && Object.values(source.selectedSpeech ?? {}).some(Boolean)
    ? `<a href="${esc(studioHref(source.id))}" target="_blank" rel="noopener">校对说话人与口型</a>` : "";
  const roughTask = episode.tasks.find(task => task.kind === "rough-cut" && task.episodeRevisionId === current);
  const step = (title, description, next) => `<li><strong>${title}</strong><p>${description}</p><div class="journey-actions">${next}</div></li>`;
  const act = (action, label, id) => `<button type="button" data-do="${action}"${id ? ` data-id="${esc(id)}"` : ""}>${label}</button>`;
  const story = withVideo.length ? `${withVideo.length} 镜已选用视频。` : shots.length ? `${shots.length} 个分镜，可用静帧或文字卡排演。` : "已保存剧本，待拆成分镜。";
  let roughText = "生成画面、对白和字幕的可播放版本。";
  let roughAction = act("rough-cut", "制作本版粗剪");
  if (roughTask?.available && roughTask.state === "succeeded") {
    roughText = "当前分镜已有可播放粗剪。";
    roughAction = act("play-rough", "打开本版粗剪", roughTask.id);
  } else if (roughTask?.state === "failed") {
    roughText = "上次合成失败，可使用本版输入重试。";
    roughAction = act("rough-cut", "重试本版粗剪") + act("jump-task", "查看失败原因", roughTask.id);
  } else if (roughTask) {
    roughText = "本版粗剪正在制作。";
    roughAction = act("jump-task", "查看粗剪进度", roughTask.id);
  }
  return `<section class="card client-journey" aria-labelledby="client-journey-title">
    <h2 id="client-journey-title">制作流程</h2>
    <ol>${step("素材与分镜", story, act("journey-material", shots.length ? "检查镜头素材" : "查看分镜准备"))}
      ${step("原声与字幕", source ? (subtitles ? `${subtitles} 条已保存字幕，可回看原片校对。` : "可识别原声或手动添加字幕。") : "选用镜头视频后可校对原声字幕。",
        source ? act("journey-subtitles", "编辑原片字幕", source.id) + speakerReview : "")}
      ${step("有声粗剪", roughText, roughAction)}
      ${step("精剪与交付", timelineHref ? "在粗剪播放器交接到四轨，精剪后导出并在成片上留返工意见。" : "四轨服务待配置。可先下载粗剪 MP4。",
        timelineHref ? act("journey-timeline", "打开四轨交付") : act("service-status", "查看剪辑服务"))}</ol>
  </section>`;
}
