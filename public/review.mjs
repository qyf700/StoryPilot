import { esc, labels } from "./workspace.mjs";

export function reviewDraftMarkup(draft, shotNumber) {
  if (draft.state === "generating") return '<p role="status">导演 Agent 正在分析审看反馈…</p>';
  if (draft.state === "failed") return `<p role="alert">${esc(draft.error)}</p>`;
  if (draft.state !== "open") return "";
  const affected = [...new Set((draft.operations ?? []).map(op => op.shotId).filter(Boolean))];
  const references = draft.visualReview?.references;
  return `<h3>审看建议</h3>
    <p>${esc(draft.message)}</p>
    ${draft.visualReview?.state === "unavailable" ? '<p class="small">画面证据暂不可用，已根据审看备注和分镜分析。</p>' : ""}
    ${draft.visualReview?.state === "reviewed" ? `<details open><summary>画面证据</summary>
      ${references?.total ? `<p class="small">本次用于对照的角色参考图 ${references.samples.length}/${references.total}${
        references.samples.length ? " · " + references.samples.map(ref => esc(ref.label)).join("、") : ""}</p>` : ""}
      ${draft.visualReview.findings.length ? `<ul>${draft.visualReview.findings.map(({ source, observation, certainty }) =>
        `<li>${source.timeMs === undefined ? esc(source.label) : `<button type="button" class="link" data-do="review-seek"
          data-start="${source.timeMs}">${esc(source.label)} · ${(source.timeMs / 1000).toFixed(2)} 秒</button>`}
        ${certainty === "uncertain" ? "（待核对）" : ""} ${esc(observation)}</li>`).join("")}</ul>` : "<p>所抽取画面中暂无可确认的问题。</p>"}
      </details>` : ""}
    ${draft.reviewContext?.scope?.length > 1 ? `<p class="small">审看范围 ${draft.reviewContext.scope.map(shotNumber).join("、")}</p>` : ""}
    ${affected.length ? `<p class="small">涉及 ${affected.map(shotNumber).join("、")}</p>` : ""}
    <div class="actions">
      ${draft.decision === "propose" ? '<button class="primary" data-do="review-plan">查看返工范围</button>' : ""}
      <button data-do="review-workspace">在工作台查看分析</button>
    </div>`;
}

export function reviewPlanMarkup(plan, shotNumber, blockersMarkup) {
  const affected = [...new Set(plan.steps.map(step => step.shotId ?? step.targetId))];
  const costs = plan.costs.map(({ quote, kind, count }) => `<li>${labels[kind]} × ${count} · ${quote.status === "estimated" ?
    esc(quote.currency + " " + quote.amount) : "费用待供应商确认"}</li>`).join("");
  return `<h3>返工范围</h3>
    ${affected.length ? `<ul>${plan.steps.map(step =>
      `<li>${shotNumber(step.shotId ?? step.targetId)} · ${labels[step.kind]}</li>`).join("")}</ul>` : "<p>复用现有素材，只重新合成。</p>"}
    ${plan.impact ? `<p class="small">重做视频 ${plan.impact.regenerateVideo.map(shotNumber).join("、") || "0 个"} ·
      复用视频 ${plan.impact.reusedVideo.map(shotNumber).join("、") || "0 个"}</p>` : ""}
    ${plan.manual.length ? `<p class="small">请核对镜头配音 ${plan.manual.map(shotNumber).join("、")}</p>` : ""}
    ${costs ? `<ul>${costs}</ul>` : ""}
    ${plan.blockers.length ? blockersMarkup(plan.blockers) : `<form data-form="review-submit" class="stack">
      <label><input type="checkbox" name="cost" required> 确认本次返工范围${costs ? "与费用" : ""}</label>
      <button class="primary">生成候选成片</button>
    </form>`}
    <button type="button" data-do="review-plan-back">返回审看建议</button>`;
}

export function reviewTaskMarkup(job, base) {
  const { repair } = job;
  if (job.state === "succeeded" && repair.renderId && !repair.adopted) {
    const source = base + "/exports/" + repair.renderId;
    return `<h3>返工后候选</h3><video class="preview" controls playsinline preload="metadata" src="${source}/play">
      <track kind="subtitles" srclang="zh" label="中文字幕" src="${source}/subtitles" default>
      </video><div class="actions">
      <button class="primary" data-do="review-adopt" data-id="${job.id}" data-version="${repair.renderId}">采用并预览新版</button>
      <button data-do="discard-repair" data-id="${job.id}">放弃这次返工</button>
      </div>`;
  }
  if (job.state === "failed") {
    return `<p role="alert">${esc(job.error)}</p><div class="actions">
      ${repair.canRetryRender ? `<button data-do="review-resume" data-id="${job.id}" data-target="${repair.renderId}" data-mode="render">仅重试候选合成</button>` : ""}
      ${repair.steps.flatMap(step => (step.allowedActions ?? []).map(mode => `<button data-do="review-resume"
        data-id="${job.id}" data-target="${step.taskId}" data-mode="${mode}">${labels[step.kind]} ·
        ${({ download: "重试下载", query: "恢复查询", resubmit: "重新生成" })[mode]}</button>`)).join("")}
      <button data-do="discard-repair" data-id="${job.id}">放弃这次返工</button></div>`;
  }
  if (job.state === "discarded" || repair.adopted) return "";
  const done = repair.steps.filter(item => item.state === "succeeded").length;
  const status = repair.renderId || !repair.steps.length ? "正在合成候选成片…" : `返工素材 ${done}/${repair.steps.length}…`;
  return `<p role="status">${status}</p><button data-do="discard-repair" data-id="${job.id}">放弃这次返工</button>`;
}
