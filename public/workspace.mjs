export const $ = (selector, root = document) => root.querySelector(selector);
export const esc = value => String(value ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
export const labels = {
  frame: "分镜图", video: "视频", audio: "配音", referenceImage: "参考图", draft: "分镜或修改草案", export: "制作包",
  character: "角色", scene: "场景", prop: "道具", queued: "排队中", submitting: "提交中", providerRunning: "生成中",
  downloading: "获取结果中", submissionUnknown: "提交结果待确认", downloadFailed: "结果下载失败", succeeded: "已完成", failed: "失败",
  "short-dialogue":"导演短稿试听", "dialogue-audition":"本镜对白试听", "rough-cut": "有声粗剪", "source-transcript": "原声转写", render: "成片", rendering: "合成中", discarded: "已放弃", "asset-extraction": "资产提取", speech: "逐句配音"
};

export async function api(path, body, settings = {}) {
  const headers = { ...settings.headers };
  if (body !== undefined && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { signal: settings.signal, headers,
    method: body === undefined ? "GET" : "POST",
    body: body instanceof FormData || body === undefined ? body : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message ?? "请求失败");
    error.status = response.status;
    error.details = data.details;
    error.requestId = response.headers.get("X-Request-Id");
    throw error;
  }
  return data;
}

function field(name, label, value, mode = "input") {
  return `<label class="field ${mode === "textarea" ? "wide" : ""}"><span>${esc(label)}</span>${mode === "textarea"
    ? `<textarea name="${name}" rows="2">${esc(value)}</textarea>`
    : `<input name="${name}" value="${esc(value)}" ${mode === "number" ? 'type="number" min="500" max="120000" required' : ""}>`}</label>`;
}

export function shotForm(value, assets) {
  const subtitles = value.subtitles?.map(line => line.startMs + " | " + line.endMs + " | " + line.text.replace(/\n/g, "\\n")).join("\n");
  const selected = new Set(value.assetIds ?? []);
  const orderedAssets = [...selected].map(id => assets[id]).filter(Boolean)
    .concat(Object.values(assets).filter(asset => !selected.has(asset.id)));
  return `<div class="editor-fields">
    ${field("title", "标题", value.title)}${field("framing", "景别", value.framing)}
    ${field("durationMs", "目标片长（毫秒）", value.durationMs, "number")}
    ${field("action", "画面动作", value.action, "textarea")}
    ${field("dialogue", "台词", value.dialogue, "textarea")}
    ${field("framePrompt", "首帧构图", value.framePrompt, "textarea")}
    ${field("videoPrompt", "视频动作", value.videoPrompt, "textarea")}
    ${field("quote", "原文引用", value.quote ?? value.evidence?.quote, "textarea")}
    ${field("subtitles", "字幕（每行 起始毫秒 | 结束毫秒 | 内容）", subtitles, "textarea")}
    <fieldset class="wide"><legend>参考素材</legend>
    ${orderedAssets.map(asset => `<label><input name="assetIds" type="checkbox" value="${asset.id}" ${selected.has(asset.id) ? "checked" : ""}> ${esc(asset.name)}</label> `).join("") || '<span class="small">先在素材面板添加参考图</span>'}
      <label class="wide"><input name="useCharacterAngles" type="checkbox" ${value.useCharacterAngles ? "checked" : ""}> 使用角色设定卡中的多角度参考</label>
    </fieldset>
    <fieldset class="wide"><legend>逐句对白</legend>
      <label class="field"><span>音轨策略</span><select name="audioMode">
        ${[["", "自动"], ["original", "使用原声"], ["selectedVoice", "使用选定配音"], ["mute", "静音"]]
          .map(([id, label]) => `<option value="${id}" ${(value.audioMode ?? "") === id ? "selected" : ""}>${label}</option>`).join("")}</select></label>
      <div data-dialogue-rows>${(value.lines ?? []).map(line => dialogueRow(line, assets)).join("")}</div>
      <button type="button" data-do="add-line">添加对白</button>
    </fieldset></div>`;
}

export function dialogueRow(line, assets) {
  return `<fieldset data-dialogue-line="${line.id ?? ""}" class="stack">
    <label class="field"><span>说话角色</span><select name="speakerAssetId" required>
      <option value="">选择角色</option>${Object.values(assets).filter(asset => asset.category === "character").map(asset =>
        `<option value="${asset.id}" ${asset.id === line.speakerAssetId ? "selected" : ""}>${esc(asset.name)}</option>`).join("")}</select></label>
    <label class="field"><span>对白文字</span><input name="lineText" value="${esc(line.text)}" maxlength="500" required></label>
    <label class="field"><span>句前停顿（毫秒）</span><input name="gapMs" type="number" min="0" max="5000" value="${line.gapMs ?? 0}" required></label>
    <div class="actions">
      <button type="button" data-do="move-line" data-dir="-1">上移对白</button>
      <button type="button" data-do="move-line" data-dir="1">下移对白</button>
      <button type="button" data-do="remove-line">移除对白</button>
    </div>
  </fieldset>`;
}

export function readShot(root) {
  const value = name => root.querySelector(`[name="${name}"]`)?.value ?? "";
  const subtitles = value("subtitles").split("\n").filter(line => line.trim()).map(line => {
    const match = /^\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\S.*)$/.exec(line);
    if (!match) throw new Error("字幕需填写为 起始毫秒 | 结束毫秒 | 内容");
    return { startMs: Number(match[1]), endMs: Number(match[2]), text: match[3].replaceAll("\\n", "\n") };
  });
  const lines = [...root.querySelectorAll("[data-dialogue-line]")].map(row => ({
    id: row.dataset.dialogueLine || undefined, speakerAssetId: row.querySelector('[name="speakerAssetId"]').value,
    text: row.querySelector('[name="lineText"]').value, gapMs: Number(row.querySelector('[name="gapMs"]').value)
  }));
  return { title: value("title"), framing: value("framing"), action: value("action"), dialogue: value("dialogue"),
    lines, audioMode: value("audioMode") || null,
    framePrompt: value("framePrompt"), videoPrompt: value("videoPrompt"), quote: value("quote"),
    durationMs: Number(value("durationMs")), subtitles,
    useCharacterAngles: Boolean(root.querySelector('[name="useCharacterAngles"]:checked')),
    assetIds: [...root.querySelectorAll('[name="assetIds"]:checked')].map(input => input.value) };
}

export function preview(base, slot, version) {
  const url = base + "/media/" + version + "/content";
  if (slot === "video") return `<video class="preview" controls preload="metadata" src="${url}"></video>`;
  if (slot === "audio" || slot === "speech") return `<audio controls preload="none" src="${url}"></audio>`;
  return `<img class="preview" alt="素材预览" loading="lazy" src="${url}">`;
}

export function renderCandidates(base, media, selected, asset = false) {
  return media.map(item => {
    const chosen = asset ? selected === item.id : selected[item.slot] === item.id;
    return `<article class="candidate">
      ${preview(base, item.slot, item.id)}
      <div><strong>${labels[item.slot]}</strong> ${chosen ? '<span class="badge">已选用</span>' : ""}
      ${item.freshness === "stale" ? '<span class="badge">基于旧输入</span>' : ""}
      <p class="small">${item.origin === "uploaded" ? "上传" : "生成"} · ${esc(item.id.slice(0, 8))}${item.durationMs ? " · " + item.durationMs + " ms" : ""}</p>
      ${item.origin === "uploaded" ? '<p class="small">'+(item.declaration ? esc(item.declaration.source)+" · "+esc(({original:"原创",licensed:"已获授权",public_domain:"公有领域"})[item.declaration.rights]) : "授权未登记")+'</p>' : ""}
      <button type="button" data-do="select-media" data-version="${item.id}" data-slot="${item.slot}" data-target="${item.targetId}" ${chosen ? "disabled" : ""}>选用${labels[item.slot]}</button>
      <details class="small"><summary>输入记录</summary><pre>${esc(JSON.stringify(item.input, null, 2))}</pre></details></div>
    </article>`;
  }).join("") || '<p class="empty">暂无候选素材</p>';
}

export const rightsFields = `<label>素材来源<input name="source" maxlength="300" required placeholder="创作者、素材库或授权凭据"></label>
  <label>使用授权<select name="rights" required><option value="">请选择</option><option value="original">本人原创</option>
  <option value="licensed">已获授权</option><option value="public_domain">公有领域</option></select></label>`;

export function uploadForm(targetId, asset = false) {
  return `<form data-form="upload" data-target="${targetId}" class="row">
    ${asset ? '<input type="hidden" name="slot" value="referenceImage">' : '<label>上传类型 <select name="slot"><option value="frame">分镜图</option><option value="video">视频</option><option value="audio">配音</option></select></label>'}
    <input type="file" name="file" aria-label="素材文件" accept="${asset ? "image/png,image/jpeg,image/webp" : "image/png,image/jpeg,image/webp,video/mp4,audio/mpeg,audio/wav"}" required>
    ${rightsFields}<button>上传素材</button></form>`;
}
