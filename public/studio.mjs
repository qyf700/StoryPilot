import {api,esc} from "./workspace.mjs";
const params=new URLSearchParams(location.search),pid=params.get("project"),eid=params.get("episode");
const base="/api/projects/"+encodeURIComponent(pid)+"/production",ep=base+"/episodes/"+encodeURIComponent(eid);
const room="/api/projects/"+encodeURIComponent(pid)+"/studio/"+encodeURIComponent(eid);
const $=s=>document.querySelector(s),panel=$("#panel"),status=$("#status");
$("#back").href="/?"+new URLSearchParams({project:pid,episode:eid});
$("#series").href="/series?"+new URLSearchParams({project:pid,episode:eid});
let framePlan;
const sections=["场次预演","跨集场记","首帧局改","对白口型","整集审片","分享与反馈"];
const requestedSection = params.get("panel") === "dialogue" ? "对白口型" : params.get("tab");
let e,data,section=sections.includes(requestedSection)?requestedSection:sections[0],shotId=params.get("shot"),
  filmId=params.get("film"),busy=false,timer,actors=[],mark=0,bitmap=null,rect=null;
const opt=(v,t,sel)=>'<option value="'+esc(v)+'" '+(sel===v?'selected':'')+'>'+esc(t)+'</option>';
const button=(key,label,disabled=false)=>'<button type="button" data-action="'+key+'" '+(disabled?'disabled':'')+'>'+label+'</button>';
const shot=()=>e.shots[shotId],film=()=>data.films.find(f=>f.id===filmId),media=id=>base+"/media/"+encodeURIComponent(id)+"/content";
const films=()=>'<label>成片版本<select id="films">'+data.films.map(f=>opt(f.id,f.date.slice(0,19)+" · "+f.id.slice(0,8),filmId)).join("")+'</select></label>';
const shots=()=>'<label>分镜<select id="shots">'+e.order.map((id,i)=>opt(id,(i+1)+" · "+e.shots[id].revision.title,shotId)).join("")+'</select></label>';
const text=(id,label,v="",limit=250)=>'<label>'+label+'<input id="'+id+'" maxlength="'+limit+'" value="'+esc(v??"")+'"></label>';
const video=(url,label)=>'<label>'+label+'<video class="preview" controls playsinline preload="metadata" src="'+esc(url)+'"></video></label>';
async function load(){[e,data]=await Promise.all([api(ep),api(room+"/state")]);shotId=e.order.includes(shotId)?shotId:e.order[0];filmId=film()?.id??data.films[0]?.id;$("#title").textContent=e.title+" · 导演室";}
function tabs(){ $("#tabs").innerHTML=sections.map(t=>'<button type="button" data-tab="'+t+'" aria-pressed="'+(section===t)+'">'+t+'</button>').join("");}
function show(){
  $("#back").href="/?"+new URLSearchParams({ project: pid, episode: eid, ...(shotId && {shot:shotId}) });
  framePlan=null;
  clearInterval(timer);timer=null;tabs();
  if(["场次预演","首帧局改","对白口型","跨集场记"].includes(section)&&!shot()){panel.textContent="先在剧集中确认至少一个分镜。";return;}
  if(["整集审片","分享与反馈"].includes(section)&&!film()){panel.textContent="先合成一版成片，再进入审片。";return;}
  if(section==="场次预演"){const plan=e.staging?.[shotId]??{};
    actors=structuredClone(plan.actors??[]);mark=0;
    panel.innerHTML=shots()+text("scene","场次",plan.scene??"第一场",80)+text("camera","机位和取景",plan.camera)+'<label>运镜<select id="movement">'+["固定","推近","拉远","左移","右移"].map(v=>opt(v,v,plan.movement??"固定")).join("")+'</select></label>'+text("action","动作与视线",plan.action)+text("facts","道具与服装状态",plan.facts,"500")+
      '<label>引用跨集状态<select id="fact"><option value="">独立场记</option>'+data.facts.map(f=>opt(f.id,f.episodeTitle+" · "+f.text,plan.inherited?.id)).join("")+'</select></label>'+
      '<canvas id="board" class="studio-board" width="270" height="480" aria-label="调度预演画布"></canvas><label>当前主体<select id="actor"></select></label>'+
      text("actorName","新增人物或道具","","60")+button("addActor","添加主体")+button("removeActor","移除主体")+
      '<label>编辑位置<select id="position"><option value="start">起点</option><option value="end">终点</option></select></label><p>点画面为当前主体设置位置。整场预演按已保存的站位和分镜时长播放。</p>'+
      button("saveStage","保存到生成输入")+button("playScene","播放同场预演")+button("stop","停止")+
      '<label>从当前镜起连续规划几镜<input id="count" type="number" min="1" max="8" value="'+Math.min(3,e.order.length-e.order.indexOf(shotId))+'"></label>'+button("propose","导演规划整场",!e.capabilities.model)+
      button("frames","预检本场关键帧")+'<div id="planResult"></div>'+button("versions","查看本镜关键帧")+'<div id="keyframes"></div>';
    const draft=data.notes.find(n=>n.kind==="proposal"&&n.revision===e.episodeRevisionId&&n.plans.some(r=>r.shotId===shotId));
    if(draft)$("#planResult").innerHTML='<h3>待确认的场次草案</h3>'+draft.plans.map((r,i)=>'<p>'+esc((i+1)+" · "+r.plan.camera+" · "+r.plan.action+" · "+r.plan.facts)+'</p>').join("")+'<button data-proposal="'+esc(draft.id)+'">采用整场调度草案</button>';
    actorList();drawBoard(actors,0,shot().revision.title);
  }else if(section==="跨集场记"){
    panel.innerHTML=shots()+text("factText","记录此镜结束时的状态","","500")+button("saveFact","存入项目场记")+
      '<ul>'+data.facts.map(f=>'<li>'+esc(f.episodeTitle+" / "+f.shotTitle+" · "+f.text)+'</li>').join("")+'</ul><p>在「场次预演」中选择所承接的记录。闪回可选择更早的版本。</p>';
  }else if(section==="首帧局改"){
    rect=bitmap=null;panel.innerHTML=shots()+(shot().selected.frame?
      '<canvas id="image" class="studio-board" width="270" height="480"></canvas><p>在原首帧上拖出矩形。选区以外保留原画面。</p>'+
      text("prompt","只修改选区内的内容","","600")+button("paint","本机模型重绘",!data.paint)+(!data.paint?'<p>自然语言重绘需配置 ComfyUI 局部重绘模型。</p>':'')+
      '<label>或导入替换区域图片<input type="file" id="overlay" accept="image/*"></label>'+text("source","替换素材来源")+
      '<label>使用授权<select id="rights"><option value="original">本人原创</option><option value="licensed">已获授权</option><option value="public_domain">公有领域</option></select></label>'+button("paste","合成局部候选"):'<p>先在镜头工作台选用首帧。</p>')+'<div id="candidate"></div>';
    if(shot().selected.frame)void openImage().catch(err=>status.textContent=err.message);
  }else if(section==="对白口型"){
    const lines=shot().revision.lines?.filter(l=>shot().selectedSpeech?.[l.id])??[];
    const original=shot().selected.video;
    panel.innerHTML=shots()+(lines.length?
      '<label>已配音对白<select id="line">'+lines.map(l=>opt(l.id,l.text)).join("")+'</select></label><audio id="voice" controls></audio>'+
      '<label>语速（百分比）<input id="speed" type="number" min="65" max="150" value="100"></label><label>音高（半音）<input id="pitch" type="number" min="-5" max="5" value="0"></label><label>音量（分贝）<input id="gain" type="number" min="-12" max="6" value="0"></label>'+button("performance","试听调整后的对白")+
      (original?'<div id="lipSource">'+video(media(original),"原镜头")+'</div><section id="lipTurns"><p>正在读取选用配音的起点…</p></section>':'<p>请在镜头工作台选用视频。</p>')+
      (original&&!data.lip?'<p>生成候选需要在部署机配置本地口型推理引擎。</p>':''):'<p>请先为此镜至少一句对白选用配音。</p>')+'<div id="candidate"></div>';
    if($("#line")){const sync=()=>$("#voice").src=media(shot().selectedSpeech[$("#line").value]);$("#line").onchange=sync;sync();}
    if($("#lipTurns"))void showLipTurns($("#lipTurns"),original);
    const previous = data.notes.find(note => note.kind === "candidate" && note.action === "ensemble" &&
      note.shotId === shotId && note.sourceId === original && note.episodeRevisionId === e.episodeRevisionId);
    if (previous) candidate(previous.mediaId, "video", previous.cues);
  }else if(section==="整集审片"){
    const job=data.auditJobs.find(j=>j.film===filmId);
    const reviewed=data.notes.filter(n=>n.film===filmId&&n.kind==="scan").length;
    panel.innerHTML=films()+'<p>已审 '+reviewed+' / '+film().shots.length+' 个片段。每个未审片段调用一次视觉模型。</p>'+button("scan",job?.status==="paused"?"继续剩余审查":"后台审查本版剩余镜头",!data.vision||["queued","running","done"].includes(job?.status))+
      (job?.error?'<p>'+esc(job.error)+'</p>':'')+(!data.vision?'<p>需要支持图像输入的导演模型。</p>':'')+
      '<p>人工复核本版 · 确认 '+data.notes.filter(n=>n.kind==="issue"&&n.film===filmId&&n.rating==="confirmed").length+' 项 · 误报 '+data.notes.filter(n=>n.kind==="issue"&&n.film===filmId&&n.rating==="false_positive").length+' 项 · 漏查 '+data.notes.filter(n=>n.kind==="missed"&&n.film===filmId).length+' 项</p>'+
      '<details><summary>记录人工发现的漏查</summary><label>成片位置（毫秒）<input id="missMs" type="number" min="0"></label>'+text("missText","实际问题","","600")+button("missed","登记漏查")+'</details>'+
      data.notes.filter(n=>n.kind==="issue"||n.kind==="missed").map(n=>reviewRow(n)).join("")+
      data.notes.filter(n=>n.kind==="recheck" && n.film===filmId).map(n=>'<p>复核 '+esc(({resolved:"已修复",persists:"仍存在",uncertain:"需人工判断"})[n.verdict])+' · '+esc(n.reason)+'</p>'+(n.comparison??[]).map(p=>'<img loading="lazy" width="140" alt="'+esc(p.role)+'" src="'+esc(room+"/frame?"+new URLSearchParams({film:p.film,ms:p.ms}))+'">').join("")).join("");
  }else{
    panel.innerHTML=films()+button("share","生成 7 天审片链接")+'<p id="shareUrl"></p>'+
      data.shares.filter(g=>g.film===filmId).map(g=>'<p>有效至 '+esc(new Date(g.expires).toLocaleString())+' <button data-revoke="'+esc(g.hash)+'">撤销链接</button></p>').join("")+
      data.notes.filter(n=>n.kind==="comment").map(n=>reviewRow(n)).join("");
  }
  if(section==="整集审片" && data.auditJobs.some(j=>j.film===filmId&&["queued","running"].includes(j.status))){
    timer=setTimeout(async()=>{if(busy){show();return;}try{await load();if(section==="整集审片")show();}catch(err){status.textContent=err.message;}},2400);
  }
  if($("#shots"))$("#shots").onchange=()=>{shotId=$("#shots").value;show();};
  if($("#films"))$("#films").onchange=()=>{filmId=$("#films").value;show();};
}
function reviewRow(n){
  const frame=p=>room+"/frame?"+new URLSearchParams({film:p.film,ms:p.ms});
  const matches=film()?.shots.map((s,i)=>s.shotId && s.shotId===n.shotId?opt(String(i),"新版片段 "+(i+1)):null).filter(Boolean)??[];
  const source=data.films.find(f=>f.id===n.film);
  const repairHint=source?.trial?"采用试拍素材并合成整集样片后，可从整集样片发起返工。":"采用本版样片素材后可生成返工草案。";
  return '<article class="card" id="note-'+esc(n.id)+'" tabindex="-1"><p>'+esc((n.author?n.author+" · ":"")+n.description)+'</p><p>版本 '+esc(n.film.slice(0,8))+' · '+(n.ms/1000).toFixed(2)+' 秒</p>'+
    (n.evidence??[{film:n.film,ms:n.ms,role:"反馈位置"}]).map(p=>'<figure><img loading="lazy" width="140" src="'+esc(frame(p))+'" alt="'+esc(p.role)+'"><figcaption>'+esc(p.role)+' · '+(p.ms/1000).toFixed(2)+' 秒</figcaption></figure>').join("")+
    (n.kind==="issue"?'<p>人工判定 '+esc(({confirmed:"属实",false_positive:"误报"})[n.rating]??"待核对")+'</p><button data-rate="'+n.id+'" data-value="confirmed">确认问题</button><button data-rate="'+n.id+'" data-value="false_positive">标为误报</button>':'')+
    (n.director?'<p><a href="/?'+esc(new URLSearchParams({project:pid,episode:eid,draft:n.director.draftId,shot:n.shotId}))+'">打开返工草案</a></p>':'')+
    (n.shotId?(source?.candidate?'<p>'+repairHint+'</p>':
      '<button data-repair="'+esc(n.id)+'">交给导演生成返工草案</button>'):'')+
    (n.kind==="issue"&&n.film!==filmId&&matches.length?'<select id="match-'+n.id+'">'+matches.join("")+'</select><button data-check="'+n.id+'">用当前成片复核</button>':'')+
    (n.kind==="comment"?(n.resolvedFilm?'<p>已交付 '+esc(n.resolvedFilm.slice(0,8))+'</p>':n.film!==filmId?'<button data-resolve="'+n.id+'">标记当前版已处理</button>':''):'')+'</article>';
}
function actorList(){const sel=$("#actor");sel.innerHTML=actors.map((a,i)=>opt(String(i),a.name)).join("");}
function drawBoard(rows,t,title,movement="固定"){const canvas=$("#board");if(!canvas)return;const ctx=canvas.getContext("2d");
  ctx.fillStyle="#162333";ctx.fillRect(0,0,270,480);ctx.strokeStyle="#526572";
  for(let i=1;i<=2;i++){ctx.beginPath();ctx.moveTo(i*90,0);ctx.lineTo(i*90,480);ctx.moveTo(0,i*160);ctx.lineTo(270,i*160);ctx.stroke();}
  ctx.fillStyle="#fff";ctx.font="14px sans-serif";ctx.fillText(title.slice(0,26),8,22);
  const zoom=movement==="推近"?1+.35*t:movement==="拉远"?1.35-.35*t:1;
  const pan=(movement==="左移"?1:movement==="右移"?-1:0)*42*t;
  ctx.save();ctx.translate(135+pan,240);ctx.scale(zoom,zoom);ctx.translate(-135,-240);
  rows.forEach((a,i)=>{const x=(a.x+(a.endX-a.x)*t)*2.7,y=(a.y+(a.endY-a.y)*t)*4.8;
    ctx.beginPath();ctx.fillStyle=i%2?"#e8ac64":"#55d7bf";ctx.arc(x,y,9,0,2*Math.PI);ctx.fill();ctx.fillStyle="#fff";ctx.fillText(a.name,Math.min(215,x+10),Math.max(16,y));});ctx.restore();
}
function playScene(){clearInterval(timer);const scene=e.staging?.[shotId]?.scene;if(!scene)throw Error("请先保存场次与站位");
  const start=e.order.indexOf(shotId);let a=start,z=start;
  while(a>0&&e.staging?.[e.order[a-1]]?.scene===scene)a--;while(z<e.order.length-1&&e.staging?.[e.order[z+1]]?.scene===scene)z++;
  const ids=e.order.slice(a,z+1),since=performance.now();timer=setInterval(()=>{let time=performance.now()-since;
    for(const id of ids){const r=e.shots[id].revision;if(time<r.durationMs){drawBoard(e.staging[id].actors,time/r.durationMs,r.title+" · "+e.staging[id].camera,e.staging[id].movement);return;}time-=r.durationMs;}
    clearInterval(timer);timer=null;},40);
}
function point(event,c){const box=c.getBoundingClientRect();return {x:Math.max(0,Math.min(1,(event.clientX-box.left)/box.width)),y:Math.max(0,Math.min(1,(event.clientY-box.top)/box.height))};}
async function openImage(){
  const c=$("#image"),img=new Image();img.src=media(shot().selected.frame);await img.decode();if(!c.isConnected)return;bitmap=img;
  c.width=img.naturalWidth;c.height=img.naturalHeight;const ctx=c.getContext("2d");
  const draw=()=>{ctx.drawImage(img,0,0);if(rect){ctx.strokeStyle="#19dbb4";ctx.lineWidth=Math.max(2,c.width/200);ctx.strokeRect(rect.x,rect.y,rect.w,rect.h);}};
  let begin=null;draw();
  c.onpointerdown=ev=>{c.setPointerCapture(ev.pointerId);begin=point(ev,c);rect=null;};
  c.onpointermove=ev=>{if(!begin)return;const end=point(ev,c);rect={x:Math.min(c.width-1,Math.floor(Math.min(begin.x,end.x)*c.width)),y:Math.min(c.height-1,Math.floor(Math.min(begin.y,end.y)*c.height)),w:Math.max(1,Math.floor(Math.abs(begin.x-end.x)*c.width)),h:Math.max(1,Math.floor(Math.abs(begin.y-end.y)*c.height))};draw();};
  c.onpointerup=c.onpointercancel=()=>{begin=null;};
}
const lipReviews = new WeakMap();

async function showLipTurns(scope,source) {
  try {
    const plan=await api(room+"/lip-plan",{shotId,source,baseEpisodeRevisionId:e.episodeRevisionId});
    if (!scope.isConnected) return;
    const rows=plan.turns.filter(turn=>turn.voiceId);
    const disabled=plan.turns.length-rows.length;
    const hint={subtitle:"采用同文字幕的起点",speech:"按选用配音和句前停顿估排，请核对原片"};
    scope.innerHTML='<h2>整镜对白口型</h2>'+
      '<p>核对每句时间，在原片上确认要同步的说话人。口型候选按错开后的句序合成。未被所选对白覆盖的部分沿用原声。</p>'+
      (disabled?'<p>'+disabled+' 句尚未选用配音。</p>':'')+
      '<div class="stack">'+rows.map(turn=>'<fieldset data-lip-turn="'+esc(turn.lineId)+'" data-lip-voice="'+esc(turn.voiceId)+'" data-duration-ms="'+turn.durationMs+'"><legend>'+
        esc((e.assets[turn.speakerAssetId]?.name??"角色")+" · "+turn.text)+'</legend>'+
        '<p class="small">'+esc(hint[turn.basis]??turn.reason)+' · 配音 '+turn.durationMs+' 毫秒</p>'+
        '<div class="row"><label><input type="checkbox" class="lip-include" checked> 本次处理</label>'+
        '<label>起点（毫秒）<input type="number" class="lip-offset" min="0" max="'+Math.max(0,plan.durationMs-turn.durationMs)+
        '" step="1" value="'+esc(turn.startMs??"")+'"></label>'+
        '<button type="button" data-action="locateLip">定位并框选说话人</button>'+
        '<label>脸框（左、上、右、下）<input class="lip-coordinates" placeholder="可拖动框选或输入坐标"></label></div>'+
        '<div data-speaker-review></div><p class="danger" data-lip-conflict hidden>与另一句已选对白重叠</p></fieldset>').join("")+
      '</div><div id="lipCapture" hidden><p id="lipCaptureHint"></p><canvas id="lipFaceFrame" class="studio-board" aria-label="当前对白的原片框选画面"></canvas></div>'+
      '<p class="danger" data-lip-overlap role="status"></p><div class="actions">'+
      button("staggerLip","错开已选重叠对白",true)+
      (plan.activeSpeakerReady?button("suggestSpeakers","识别说话人并提出建议"):"")+
      button("ensembleLip","生成整镜口型候选",true)+'</div>';
    scope.addEventListener("input", event => {
      const row = event.target.closest("[data-lip-turn]");
      if (!row) return;
      if (event.target.matches(".lip-offset")) clearLipReview(row);
      if (event.target.matches(".lip-coordinates")) delete row.dataset.speakerReviewId;
      updateLipLayout(scope);
    });
    updateLipLayout(scope);
  } catch(err) {
    if (scope.isConnected) scope.textContent=err.message;
  }
}
function lipOffset(row) {
  const offset=row.querySelector(".lip-offset");
  const n=offset.valueAsNumber;
  if (!Number.isSafeInteger(n) || n<0 || n>Number(offset.max)) throw Error("请填写能容纳本句配音的原片起点");
  return n;
}
function lipBox(row) {
  const value=row.querySelector(".lip-coordinates").value.trim();
  if (!value) return undefined;
  const parts=value.split(/[,，]/).map(s=>s.trim());
  if (parts.length!==4 || parts.some(s=>!/^\d+$/.test(s)||!Number.isSafeInteger(Number(s)))) throw Error("脸框应包含四个非负整数");
  const [left,top,right,bottom]=parts.map(Number);
  if (right-left<4 || bottom-top<4) throw Error("脸框宽高至少需要四个像素");
  return {left,top,right,bottom};
}
function clearLipReview(row) {
  lipReviews.delete(row);
  delete row.dataset.speakerReviewId;
  row.querySelector(".lip-coordinates").value = "";
  row.querySelector("[data-speaker-review]").replaceChildren();
  if (row.nextElementSibling?.id === "lipCapture") $("#lipCapture").hidden = true;
}

function selectedLipRows(scope) {
  return [...scope.querySelectorAll("[data-lip-turn]")].filter(row => row.querySelector(".lip-include").checked);
}

function updateLipLayout(scope) {
  const selected = selectedLipRows(scope);
  const timed = selected.map(row => {
    const start = row.querySelector(".lip-offset").valueAsNumber;
    return { row, start, end: start + Number(row.dataset.durationMs) };
  });
  const positioned = timed.filter(turn => Number.isSafeInteger(turn.start) && turn.start >= 0 &&
    turn.start <= Number(turn.row.querySelector(".lip-offset").max));
  const overlapping = new Set(positioned.filter((turn, index) => positioned.some((other, peer) =>
    index !== peer && turn.start < other.end && other.start < turn.end)).map(turn => turn.row));
  for (const row of scope.querySelectorAll("[data-lip-turn]")) {
    row.querySelector("[data-lip-conflict]").hidden = !overlapping.has(row);
  }
  let end = 0;
  const shifts = positioned.sort((a,b) => a.start-b.start).map(turn => {
    const start = Math.max(end, turn.start);
    end = start + turn.end - turn.start;
    return { row: turn.row, start };
  });
  const fit = positioned.length === timed.length &&
    shifts.every(({ row, start }) => start <= Number(row.querySelector(".lip-offset").max));
  const btn = action => scope.querySelector('[data-action="'+action+'"]');
  btn("staggerLip").disabled = !overlapping.size || !fit;
  btn("ensembleLip").disabled = !data.lip || !selected.length || positioned.length !== timed.length || overlapping.size > 0;
  if (btn("suggestSpeakers")) btn("suggestSpeakers").disabled = !selected.length || positioned.length !== timed.length;
  scope.querySelector("[data-lip-overlap]").textContent = overlapping.size ?
    overlapping.size+" 句对白重叠。"+(fit?"可以按原顺序错开，也可以取消其中一句。":"原片剩余时长不足，需手动调整、缩短配音或取消其中一句。") :
    positioned.length !== timed.length ? "请为已选对白填写有效的原片起点。" : "";
  return fit && overlapping.size ? shifts : [];
}

function showSpeakerSuggestions(scope, review) {
  for (const row of selectedLipRows(scope)) {
    const suggestion = review.suggestions.find(item => item.lineId === row.dataset.lipTurn);
    const area = row.querySelector("[data-speaker-review]");
    lipReviews.delete(row);
    if (suggestion?.status !== "suggested") {
      area.textContent = "本句没有稳定的说话人建议，可以手动框选。";
      continue;
    }
    lipReviews.set(row, { ...suggestion, reviewId: review.id });
    area.innerHTML = '<p class="small">证据时刻 '+suggestion.evidenceMs+' 毫秒 · 模型置信 '+Math.round(suggestion.confidence*100)+'%</p><div class="actions">'+
      button("playSpeakerEvidence","回看说话证据")+button("previewSpeakerBox","预览建议脸框")+
      button("acceptSpeakerBox","采用建议脸框")+'</div>';
  }
}

async function seekLipSource(seconds) {
  const source=$("#lipSource video");
  source.pause();
  await new Promise((resolve,reject)=>{
    const events=["loadeddata","seeked","timeupdate","error"], maxWait=setTimeout(()=>finish(Error("无法读取这个原片画面")),8000);
    function finish(err) {
      clearTimeout(maxWait);
      for (const event of events) source.removeEventListener(event,ready);
      if (err) reject(err); else resolve();
    }
    function ready() {
      if (source.error) return finish(Error("原片无法播放"));
      if (source.readyState<2 || source.seeking) return;
      if (Math.abs(source.currentTime-seconds)>0.015) source.currentTime=seconds;
      else finish();
    }
    for (const event of events) source.addEventListener(event,ready);
    ready();
  });
  return source;
}

async function locateLipFrame(row, suggestedBox) {
  const seconds = lipOffset(row) / 1000;
  const source = await seekLipSource(seconds);
  const canvas=$("#lipFaceFrame"), coordinates=row.querySelector(".lip-coordinates");
  row.after($("#lipCapture"));
  $("#lipCapture").hidden=false;
  $("#lipCaptureHint").textContent=row.querySelector("legend").textContent+" · "+Math.round(seconds*1000)+" 毫秒 · 在画面上拖框";
  const scale=Math.min(1,800/Math.max(source.videoWidth,source.videoHeight));
  canvas.width=Math.round(source.videoWidth*scale);canvas.height=Math.round(source.videoHeight*scale);
  const ctx=canvas.getContext("2d");
  const still=document.createElement("canvas");still.width=canvas.width;still.height=canvas.height;
  still.getContext("2d").drawImage(source,0,0,still.width,still.height);
  function draw(box) {
    ctx.drawImage(still,0,0);
    if (!box) return;
    const sx=canvas.width/source.videoWidth, sy=canvas.height/source.videoHeight;
    ctx.strokeStyle="#19dbb4";ctx.lineWidth=2;
    ctx.strokeRect(box.left*sx,box.top*sy,(box.right-box.left)*sx,(box.bottom-box.top)*sy);
  }
  let begin,preview;
  let previous;
  try { previous=suggestedBox??lipBox(row); } catch { /* A new rectangle replaces invalid typed coordinates. */ }
  draw(previous);
  const pixel=event=>{
    const hit=point(event,canvas);
    return {x:Math.round(hit.x*source.videoWidth),y:Math.round(hit.y*source.videoHeight)};
  };
  canvas.onpointerdown=event=>{canvas.setPointerCapture(event.pointerId);begin=pixel(event);preview=undefined;};
  canvas.onpointermove=event=>{
    if (!begin) return;
    const end=pixel(event);
    preview={left:Math.min(begin.x,end.x),top:Math.min(begin.y,end.y),right:Math.max(begin.x,end.x),bottom:Math.max(begin.y,end.y)};
    draw(preview);
  };
  canvas.onpointerup=()=>{
    if (preview && preview.right-preview.left>=4 && preview.bottom-preview.top>=4) {
      previous=preview;
      coordinates.value=[preview.left,preview.top,preview.right,preview.bottom].join(",");
      delete row.dataset.speakerReviewId;
    }
    begin=preview=undefined;draw(previous);
  };
  canvas.onpointercancel=()=>{begin=preview=undefined;draw(previous);};
}

function candidate(id, slot, cues) {
  const evidence = cues?.filter(cue => cue.speakerReviewId) ?? [];
  const evidenceList = evidence.length ? '<details><summary>已确认 '+evidence.length+' 句说话人证据</summary><ul>'+
    evidence.map(cue => {
      const text = shot().revision.lines.find(line => line.id === cue.lineId)?.text ?? "对白";
      return "<li>"+esc(text)+" · "+cue.evidenceMs+" 毫秒</li>";
    }).join("")+'</ul></details>' : "";
  $("#candidate").innerHTML='<h3>候选版本</h3>'+(slot==="video"?video(media(id),"口型候选 · 已合入所选对白"):'<img class="studio-board" alt="局改首帧候选" src="'+esc(media(id))+'">')+
    evidenceList+(cues?'<button data-action="adoptLip" data-candidate="'+esc(id)+'">采用此候选</button>':
      '<button data-select="'+esc(id)+'" data-slot="'+slot+'">采用此候选</button>');
}
async function repair(n){
  const f=data.films.find(x=>x.id===n.film);if(!f)throw Error("成片不可用");
  const prefix=ep+"/timeline/exports/"+f.id;
  if(f.kind==="timeline-export"){
    const clip=f.shots.find(c=>n.ms>=c.startMs && n.ms<c.endMs);
    const frame=Math.max(clip.startFrame,Math.min(clip.endFrame-1,Math.floor(n.ms*30/1000)));
    await api(prefix+"/notes",{requestId:n.id,frame,text:n.description});
    const handle=await api(prefix+"/director",{noteId:n.id,visual:n.kind==="issue"&&data.vision});
    await api(room+"/link-director",{note:n.id,draftId:handle.draftId});
  }else{
    await api(base+"/exports/"+f.id+"/review",{baseEpisodeRevisionId:e.episodeRevisionId,shotId:n.shotId,timeMs:n.ms,request:n.description,studioNoteId:n.id,inspectImages:n.kind==="issue"&&data.vision});
  }
  await load();show();status.textContent="已提交导演分析。返回剧集查看草案，核对后再生成候选。";
}
async function act(el){
  if(el.dataset.tab){section=el.dataset.tab;status.textContent="";show();return;}
  if(el.dataset.select){await api(base+"/shots/"+shotId+"/selection",{episodeId:eid,baseEpisodeRevisionId:e.episodeRevisionId,slot:el.dataset.slot,mediaVersionId:el.dataset.select,...(el.dataset.line?{lineId:el.dataset.line}:{})});
    await load();show();status.textContent="已采用候选。";return;}
  if(el.dataset.proposal){await api(room+"/apply-proposal",{id:el.dataset.proposal});await load();show();status.textContent="已采用场次草案，可以预演并预检关键帧。";return;}
  if(el.dataset.rate){await api(room+"/rate",{issue:el.dataset.rate,rating:el.dataset.value});await load();show();return;}
  if(el.dataset.repair){await repair(data.notes.find(n=>n.id===el.dataset.repair));return;}
  if(el.dataset.revoke){await api(room+"/revoke",{hash:el.dataset.revoke});await load();show();status.textContent="链接已撤销。";return;}
  if(el.dataset.resolve){await api(room+"/resolve",{note:el.dataset.resolve,film:filmId});await load();show();return;}
  if(el.dataset.check){await api(room+"/recheck",{film:filmId,index:Number($("#match-"+el.dataset.check).value),issue:el.dataset.check});await load();show();return;}
  switch(el.dataset.action){
    case "addActor":{const name=$("#actorName").value.trim();if(!name||actors.some(a=>a.name===name)||actors.length>=8)throw Error("请填写不同的主体名，每镜最多八个");
      actors.push({name,x:40,y:50,endX:40,endY:50});actorList();$("#actor").value=String(actors.length-1);drawBoard(actors,0,shot().revision.title);return;}
    case "removeActor":if(actors.length)actors.splice(Number($("#actor").value),1);actorList();drawBoard(actors,0,shot().revision.title);return;
    case "propose":await api(room+"/scene-proposal",{shotId,scene:$("#scene").value,count:Number($("#count").value)});break;
    case "performance":{
      const lineId=$("#line").value;
      const r=await api(room+"/performance",{lineId,shotId,baseEpisodeRevisionId:e.episodeRevisionId,source:shot().selectedSpeech[lineId],
        speed:Number($("#speed").value),pitch:Number($("#pitch").value),gain:Number($("#gain").value)});
      $("#candidate").innerHTML='<p>调整后的对白</p><audio controls src="'+esc(media(r.id))+'"></audio><button data-select="'+esc(r.id)+'" data-slot="speech" data-line="'+esc(lineId)+'">采用此句配音</button>';return;}
    case "versions":{
      const versions=await api(base+"/shots/"+shotId+"/versions?episodeId="+encodeURIComponent(eid));
      const frames=versions.filter(v=>v.slot==="frame");
      $("#keyframes").innerHTML=frames.map(v=>'<figure><img loading="lazy" width="135" src="'+esc(media(v.id))+'" alt="分镜关键帧"><figcaption>'+
        (v.id===shot().selected.frame?'当前关键帧':'<button data-select="'+esc(v.id)+'" data-slot="frame">采用此关键帧</button>')+'</figcaption></figure>').join("")||"<p>此镜尚无关键帧。</p>";return;}
    case "frames":{
      const scene=e.staging?.[shotId]?.scene;if(!scene)throw Error("请先保存场次");
      let a=e.order.indexOf(shotId),z=a;while(a>0&&e.staging?.[e.order[a-1]]?.scene===scene)a--;while(z+1<e.order.length&&e.staging?.[e.order[z+1]]?.scene===scene)z++;
      const targets=e.order.slice(a,z+1);const plan=await api(ep+"/generation-plans",{kind:"frame",targets,baseEpisodeRevisionId:e.episodeRevisionId});
      const q=plan.estimatedCost;framePlan={...plan,key:crypto.randomUUID()};$("#planResult").innerHTML="<p>"+targets.length+" 个关键帧 · "+esc(q?.status==="estimated"?q.currency+" "+q.amount:"费用未知")+"</p>"+(plan.blockers?.length?plan.blockers.map(x=>"<p>"+esc(x.reason)+"</p>").join(""):button("confirmFrames","确认费用并生成关键帧"));return;}
    case "confirmFrames":{if(!framePlan)return;const known=framePlan.estimatedCost?.status==="estimated";await api(base+"/generation-plans/"+framePlan.planId+"/submit",{[known?"acknowledgeEstimate":"acknowledgeUnknownCost"]:true},{headers:{"Idempotency-Key":framePlan.key}});
      framePlan=null;show();status.textContent="已提交关键帧任务。完成后点「查看本镜关键帧」预览并选用。";return;}
    case "saveStage":await api(room+"/stage",{baseEpisodeRevisionId:e.episodeRevisionId,shotId,actors,
      movement:$("#movement").value,scene:$("#scene").value,camera:$("#camera").value,action:$("#action").value,facts:$("#facts").value,factId:$("#fact").value});break;
    case "playScene":playScene();return;
    case "stop":clearInterval(timer);timer=null;drawBoard(actors,0,shot().revision.title);return;
    case "missed":await api(room+"/missed",{film:filmId,ms:Number($("#missMs").value),text:$("#missText").value});break;
    case "saveFact":await api(room+"/fact",{shotId,text:$("#factText").value});break;
    case "scan":await api(room+"/queue-audit",{film:filmId});await load();show();status.textContent="审片任务已保存，关闭页面后继续执行。";return;
    case "share":{const {path}=await api(room+"/share",{film:filmId,days:7});await load();show();const a=document.createElement("a");a.href=path;a.textContent=a.href;$("#shareUrl").append(a);status.textContent="可复制此链接发给审片人。";return;}
    case "locateLip":await locateLipFrame(el.closest("[data-lip-turn]"));return;
    case "staggerLip": {
      const scope = $("#lipTurns"), shifts = updateLipLayout(scope);
      for (const { row, start } of shifts) {
        const input = row.querySelector(".lip-offset");
        if (input.valueAsNumber === start) continue;
        input.value = String(start);
        clearLipReview(row);
      }
      updateLipLayout(scope);
      if (shifts.length) status.textContent = "已错开所选对白。请核对移动过的时段和脸框。";
      return;
    }
    case "suggestSpeakers": {
      const scope = $("#lipTurns");
      const cues = selectedLipRows(scope).map(row => ({ lineId: row.dataset.lipTurn, voiceId: row.dataset.lipVoice, startMs: lipOffset(row) }));
      status.textContent = "正在分析所选对白的说话时段…";
      const review = await api(room+"/lip-speakers", { baseEpisodeRevisionId: e.episodeRevisionId, shotId,
        source: shot().selected.video, cues });
      showSpeakerSuggestions(scope, review);
      status.textContent = "已读取说话人建议，请预览原片并逐句确认。";
      return;
    }
    case "playSpeakerEvidence":
    case "previewSpeakerBox":
    case "acceptSpeakerBox": {
      const row = el.closest("[data-lip-turn]"), suggestion = lipReviews.get(row);
      if (!suggestion || suggestion.startMs !== lipOffset(row)) throw Error("时段已更新，请重新识别或手动框选。");
      if (el.dataset.action === "playSpeakerEvidence") {
        const source = await seekLipSource(suggestion.evidenceMs/1000);
        source.scrollIntoView({block:"nearest"});
      } else if (el.dataset.action === "previewSpeakerBox") {
        await locateLipFrame(row, suggestion.faceBox);
      } else {
        const { left, top, right, bottom } = suggestion.faceBox;
        row.querySelector(".lip-coordinates").value = [left, top, right, bottom].join(",");
        row.dataset.speakerReviewId = suggestion.reviewId;
        status.textContent = "已确认本句建议脸框。可手动修正后生成候选。";
      }
      return;
    }
    case "ensembleLip":{
      const cues=selectedLipRows($("#lipTurns")).map(row=>({lineId:row.dataset.lipTurn,voiceId:row.dataset.lipVoice,
        startMs:lipOffset(row),faceBox:lipBox(row),speakerReviewId:row.dataset.speakerReviewId}));
      if (!cues.length) throw Error("请至少选择一句已配音对白");
      status.textContent="正在生成整镜口型候选…";
      const r=await api(room+"/ensemble",{baseEpisodeRevisionId:e.episodeRevisionId,shotId,source:shot().selected.video,cues});
      candidate(r.id,"video",r.cues);status.textContent="整镜口型候选已保存，请播放核对后采用。";return;
    }
    case "adoptLip":
      await api(room+"/adopt-lip", { shotId, candidateId: el.dataset.candidate, baseEpisodeRevisionId: e.episodeRevisionId });
      await load();
      show();
      status.textContent = "已采用候选画面和声音。请在字幕编辑中核对手排字幕的时间。";
      return;
    case "paint":{if(!rect)throw Error("请先拖选需修改的区域");status.textContent="正在重绘选区";
      const r=await api(room+"/paint",{baseEpisodeRevisionId:e.episodeRevisionId,shotId,source:shot().selected.frame,rect,prompt:$("#prompt").value});candidate(r.id,"frame");status.textContent="局改候选已保存。";return;}
    case "paste":{const file=$("#overlay").files[0],source=$("#source").value.trim();if(!rect||!bitmap||!file||!source)throw Error("请选区域、替换图并填写来源");
      if(file.size>32*1024*1024)throw Error("替换图须小于 32 MB");
      const overlay=await createImageBitmap(file),c=document.createElement("canvas");c.width=bitmap.naturalWidth;c.height=bitmap.naturalHeight;
      const ctx=c.getContext("2d");ctx.drawImage(bitmap,0,0);ctx.drawImage(overlay,rect.x,rect.y,rect.w,rect.h);overlay.close();
      const png=await new Promise(resolve=>c.toBlob(resolve,"image/png")),fd=new FormData();
      for(const [k,v] of Object.entries({baseEpisodeRevisionId:e.episodeRevisionId,targetId:shotId,slot:"frame",source,rights:$("#rights").value}))fd.set(k,v);
      fd.set("file",png,"edited-frame.png");const r=await api(ep+"/uploads",fd);candidate(r.id,"frame");status.textContent="局部替换已保存为首帧候选。";return;}
    default:return;
  }
  await load();show();status.textContent="已保存。";
}
document.addEventListener("click",async ev=>{
  if(ev.target.id==="board"){const a=actors[Number($("#actor").value)];if(!a)return;clearInterval(timer);const p=point(ev,ev.target),end=$("#position").value==="end";
    a[end?"endX":"x"]=Math.round(100*p.x);a[end?"endY":"y"]=Math.round(100*p.y);mark=end?1:0;drawBoard(actors,mark,shot().revision.title);return;}
  const el=ev.target.closest("button");if(!el||busy)return;busy=true;panel.inert=true;$("#tabs").inert=true;
  try{await act(el);}catch(err){status.textContent=err.message;}finally{busy=false;panel.inert=false;$("#tabs").inert=false;}
});
try{
  await load();show();
  if(location.hash.startsWith("#note-")){
    const note=document.getElementById(location.hash.slice(1));
    if(note){note.focus({preventScroll:true});note.scrollIntoView({block:"center"});}
  }
}catch(err){status.textContent=err.message;}
