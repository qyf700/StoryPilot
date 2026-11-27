import { $, esc } from "./workspace.mjs";

function shotLabel(index) {
  return "S" + String(index + 1).padStart(2, "0");
}

function seconds(ms) {
  const value = (ms / 1000).toFixed(2);
  return value + " 秒";
}

function pictureDescription(picture) {
  if (picture?.kind === "frame") return "已选分镜图";
  if (picture?.kind === "previousFrame") return "旧版分镜图，需复核";
  if (picture?.kind === "reference") return "参考图 · " + picture.name;
  return "缺少分镜图和已选参考图";
}

function imageUrl(base, picture) {
  return base + "/media/" + encodeURIComponent(picture.id) + "/content";
}

export function trialPrevisualMarkup(baseline, base) {
  if (!baseline) return "";
  return `<details><summary>回看试拍前的预演</summary><div class="repair-pair">
    ${baseline.shots.map(shot => `<article>
      <h4>${esc(shot.title)}</h4>
      <p class="small">整集位置 ${seconds(shot.startMs)} – ${seconds(shot.endMs)} · ${esc(pictureDescription(shot.image))}</p>
      ${shot.image ? `<img class="preview" src="${esc(imageUrl(base, shot.image))}" alt="${esc(shot.title)}" loading="lazy">` : ""}
      ${shot.captions.cues.length ? `<p class="small">${shot.captions.kind === "estimated" ? "临时字幕" : "已保存字幕"}</p>
        <ul>${shot.captions.cues.map(cue => `<li>${esc(cue.text)}</li>`).join("")}</ul>` : ""}
    </article>`).join("")}
  </div></details>`;
}

export function trialVideoEvidenceMarkup(evidence, shots) {
  if (!evidence) return '<p class="small">这次试拍未记录源视频画面覆盖。</p>';
  return `<section aria-label="源视频画面覆盖"><h3>源视频画面覆盖（30 fps）</h3><ul>
    ${evidence.map(row => {
      const shot = shots.find(shot => shot.shotId === row.shotId);
      const label = shot ? shotLabel((shot.episodeShotNumber ?? shot.number) - 1) + " · " + shot.title : "试拍镜头";
      const detail = row.status === "short" ? "可用 " + row.decodedFrames + " 帧，源出点需要 " + row.requiredFrames + " 帧" :
        row.status === "covered" ? "至少 " + row.requiredFrames + " 帧，覆盖源出点" : "画面帧数核对未完成";
      return `<li class="${row.status === "short" ? "danger" : ""}">${esc(label)} · ${esc(detail)}</li>`;
    }).join("")}</ul></section>`;
}

export function trialSelectionMarkup(shots, revisionId) {
  return [
    '<form class="stack" data-form="trial-start" data-revision="' + esc(revisionId) + '">',
    '<fieldset class="stack previsual-choices"><legend>选择 1–2 个试拍镜头</legend>',
    shots.map(({ id, title }, index) => '<label><input type="checkbox" name="trialShotIds" value="' + esc(id) + '"' +
      (index < 2 ? " checked" : "") + "> " + shotLabel(index) + " · " + esc(title) + "</label>").join(""),
    '</fieldset><label class="field"><span>角色参考图</span><select name="trialReferenceMode">',
    '<option value="">沿用分镜设置</option><option value="primary">对照试拍 · 仅主图</option>',
    '<option value="multi-angle">对照试拍 · 多角度</option></select></label>',
    '<p class="danger" role="alert" hidden></p><button class="primary">预检所选镜头</button></form>'
  ].join("");
}

export function previsualMarkup(value) {
  const { shots, durationMs, episodeRevisionId } = value;
  if (!shots.length) return '<p class="empty">采用分镜后可预演。</p>';
  return [
    '<section class="previsual" data-previsual><div class="stack">',
    '<div class="previsual-stage"><img data-previsual-image alt="" hidden>',
    '<p class="empty" data-previsual-empty hidden>这个镜头还没有可用图片</p>',
    '<p class="previsual-caption" data-previsual-caption hidden></p></div>',
    '<div class="row"><button type="button" data-previsual-play>播放预演</button><span data-previsual-time></span></div>',
    '<input type="range" aria-label="预演进度" data-previsual-range min="0" max="' + durationMs + '" step="1" value="0">',
    '<div class="previsual-strip" aria-label="镜头位置">',
    shots.map((shot, index) => '<button type="button" data-previsual-seek="' + index + '" aria-label="定位 ' + shotLabel(index) +
      ' ' + esc(shot.title) + '">' + shotLabel(index) + " · " + seconds(shot.endMs - shot.startMs) + "</button>").join(""),
    '</div></div><div class="stack previsual-side"><div>',
    '<h3 data-previsual-title></h3><p class="small" data-previsual-source></p><p data-previsual-action></p>',
    '<div class="actions"><button type="button" data-do="jump-export" data-previsual-shot>打开镜头</button>',
    '<button type="button" data-do="previsual-frame" data-revision="' + esc(episodeRevisionId) +
    '" data-previsual-frame>预检生成分镜图</button></div></div>',
    trialSelectionMarkup(shots, episodeRevisionId), "</div></section>"
  ].join("");
}

export function mountPrevisual(root, { shots, durationMs }, base, initialShotId) {
  if (!root) return null;
  const image = $("[data-previsual-image]", root), empty = $("[data-previsual-empty]", root);
  const caption = $("[data-previsual-caption]", root), play = $("[data-previsual-play]", root);
  const time = $("[data-previsual-time]", root), range = $("[data-previsual-range]", root);
  const title = $("[data-previsual-title]", root), source = $("[data-previsual-source]", root);
  const action = $("[data-previsual-action]", root), edit = $("[data-previsual-shot]", root);
  const generate = $("[data-previsual-frame]", root);
  const links = [...root.querySelectorAll("[data-previsual-seek]")];
  let point = shots.find(shot => shot.id === initialShotId)?.startMs ?? 0;
  let running = false, started = 0, request = 0, displayed = -1;

  function update() {
    const index = point === durationMs ? shots.length - 1 : shots.findIndex(shot => point < shot.endMs);
    const shot = shots[index];
    if (displayed !== index) {
      displayed = index;
      title.textContent = shotLabel(index) + " · " + shot.title;
      action.textContent = shot.action;
      const picture = shot.image;
      image.hidden = !picture;
      empty.hidden = Boolean(picture);
      empty.textContent = "这个镜头还没有可用图片";
      image.alt = shot.title;
      if (picture) image.src = imageUrl(base, picture);
      else image.removeAttribute("src");
      const subtitles = shot.captions.kind === "saved" ? "已保存字幕" : shot.captions.kind === "estimated" ? "临时字幕 · 按计划片长估排" : "";
      source.textContent = [pictureDescription(picture), subtitles].filter(Boolean).join(" · ");
      links.forEach((link, i) => {
        if (i === index) link.setAttribute("aria-current", "true");
        else link.removeAttribute("aria-current");
      });
      edit.dataset.id = generate.dataset.id = shot.id;
      generate.hidden = picture?.kind === "frame";
    }
    const local = point - shot.startMs;
    const cue = shot.captions.cues.find(row => row.startMs <= local && local < row.endMs);
    const text = cue?.text ?? "";
    if (caption.textContent !== text) caption.textContent = text;
    caption.hidden = !text;
    range.value = String(Math.floor(point));
    time.textContent = seconds(Math.floor(point / 10) * 10) + " / " + seconds(durationMs);
  }
  function pause() {
    running = false;
    cancelAnimationFrame(request);
    play.textContent = "播放预演";
  }
  function tick(now) {
    if (!running || !root.isConnected) return;
    point = Math.min(durationMs, now - started);
    update();
    if (point < durationMs) request = requestAnimationFrame(tick);
    else pause();
  }
  function seek(at) {
    pause();
    point = at;
    update();
  }

  image.addEventListener("error", () => {
    image.hidden = true;
    empty.hidden = false;
    empty.textContent = "图片载入失败，请重新核对选用素材";
  });
  play.addEventListener("click", () => {
    if (running) { pause(); return; }
    if (point === durationMs) seek(0);
    started = performance.now() - point;
    running = true;
    play.textContent = "暂停预演";
    request = requestAnimationFrame(tick);
  });
  range.addEventListener("input", () => seek(Number(range.value)));
  links.forEach((link, i) => link.addEventListener("click", () => seek(shots[i].startMs)));
  update();
  return pause;
}
