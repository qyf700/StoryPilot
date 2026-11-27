import {api,esc} from "./workspace.mjs";
const params=new URLSearchParams(location.search),project=params.get("project"),episode=params.get("episode");
const root="/api/projects/"+encodeURIComponent(project),series=root+"/series/",base=root+"/production",ep=base+"/episodes/"+encodeURIComponent(episode),room=root+"/studio/"+encodeURIComponent(episode);
const $=s=>document.querySelector(s),body=$("#body"),msg=$("#status");
const tabs=["整剧计划","片段重拍与选片","空间预演","多人对白与审查"];
let tab=tabs.includes(params.get("tab"))?params.get("tab"):tabs[0],data,e,studio,shotId,versions=[],quote,pending=false;
const button=(id,label)=>'<button type="button" data-act="'+id+'">'+label+'</button>';
const select=(id,label,rows,value)=>'<label>'+label+'<select id="'+id+'">'+rows.map(([v,t])=>'<option value="'+esc(v)+'" '+(v===value?'selected':'')+'>'+esc(t)+'</option>').join("")+'</select></label>';
const num=(id,label,v,min,max)=>'<label>'+label+'<input type="number" id="'+id+'" value="'+v+'" min="'+min+'" max="'+max+'"></label>';
const get=id=>$("#"+id)?.value,val=id=>Number(get(id)),pid=()=>e.shots[shotId],media=id=>base+"/media/"+encodeURIComponent(id)+"/content";
const player=id=>'<video class="preview" controls playsinline preload="metadata" src="'+esc(media(id))+'"></video>';
const shotPicker=()=>select("shot","分镜",e.order.map((id,i)=>[id,(i+1)+" · "+e.shots[id].revision.title]),shotId);
const options=(slot)=>versions.filter(v=>v.slot===slot).map(v=>[v.id,(pid().selected?.[slot]===v.id?"当前 · ":"")+v.id.slice(0,8)+" · "+((v.durationMs??0)/1000).toFixed(1)+" 秒"]);
const states={planned:"待确认",writing:"待编剧",writing_busy:"正在写分集与分镜",comparing:"待对照返工证据",comparing_busy:"对照新旧证据中",queued:"待推进",waiting:"制作中",paused:"待处理",done:"可审样片已齐",stopped:"已停止"};
$("#back").href="/studio?"+params;
async function load(){
  [e,data,studio]=await Promise.all([api(ep),api(series+"state"),api(room+"/state")]);
  shotId=e.order.includes(shotId)?shotId:e.order[0];
  versions=shotId?await api(base+"/shots/"+shotId+"/versions?episodeId="+episode):[];
}
const auditReviewUrl=audit=>"/studio?"+new URLSearchParams({project,episode:audit.episodeId,film:audit.filmId,tab:"整集审片"});
function pilotMarkup(pick,currency){
  if(pick.reason)return '<p>目标试拍将暂停 · '+esc(pick.reason)+' 本次占用 0。</p>';
  return '<p>本次试拍估价 '+(pick.costMinor/100).toFixed(2)+' '+esc(currency)+'</p><ul>'+
    pick.shots.map(shot=>'<li>第 '+shot.number+' 镜 · '+esc(shot.title)+'（'+esc(shot.reasons.join("、")||"常规镜头")+'）</li>').join("")+'</ul>';
}
function runCard(r){
  const continuation=r.pendingSubmissionTaskId ?
    '<button data-act="continue" data-run="'+r.id+'" data-confirm="'+esc(r.pendingSubmissionTaskId)+'">核对后重新提交（可能重复计费）</button>' :
    '<button data-act="continue" data-run="'+r.id+'">已核对，继续</button>';
  const review=r.pendingAudit ? '<a href="'+esc(auditReviewUrl(r.pendingAudit))+'">复核本版审片问题</a> ' : "";
  const adoptBaseline=r.pendingAudit?.baselineTaskId ? '<button data-act="adopt-baseline" data-run="'+
    esc(r.id)+'">采用样片素材作为返工基线</button>' : "";
  const m=r.metrics, rows=r.episodes.map((x,i)=>{
    const go=x.id?' <a href="/?'+esc(new URLSearchParams({project,episode:x.id,...(x.phase==="trial"&&x.job?{trial:x.job}:{})}))+'">打开剧集</a>':'';
    const review=x.continuityReview;
    const reviewActions=review ? '<p>第 '+review.changed.join("、")+' 集已改动，请复核第 '+x.number+' 集</p>'+
      ['keep-script','rewrite-script'].map((act,i)=>'<button data-act="'+act+'" data-run="'+esc(r.id)+'" data-n="'+x.number+'" data-token="'+esc(review.token)+'">'+
        (i?'按最新前集重写':'保留本集稿件')+'</button>').join("") : "";
    let pilot=x.pilotSelection?pilotMarkup(x.pilotSelection,r.currency):'';
    if(x.id && r.state==="planned" && r.pilotStrategy==="risk-budget-v1"){
      pilot='<button data-act="preview-pilot" data-run="'+esc(r.id)+'" data-n="'+x.number+'">预览本集试拍选镜</button><div data-pilot-preview></div>';
    }
    const missing=x.missingPredecessors??[];
    const film=x.acceptedFilm??x.film??x.trialFilm;
    const replay=(id,label)=>id?' <a target="_blank" rel="noopener" href="'+base+'/exports/'+esc(id)+'/play">'+label+'</a>':'';
    return '<li><b>'+esc(x.title)+'</b> '+go+replay(film,"播放样片")+(x.staleFilm!==film?replay(x.staleFilm,"回看旧样片"):'')+
      pilot+reviewActions+(!review && r.affected.includes(x.number)?' · 前集已变，待复核':'')+(x.acceptedFilm?' · 已登记采用版':x.film?'<button data-act="accept-film" data-ep="'+x.id+'" data-run="'+r.id+'" data-n="'+x.number+'" data-job="'+x.job+'" data-id="'+x.film+'">采用并登记本集样片</button>':'')+'<p>'+esc(x.summary)+'</p>'+
      (x.hook?'<p>集尾 · '+esc(x.hook)+'</p>':'')+(x.continuity?'<p>承接 · '+esc(x.continuity)+'</p>':'')+
      (!x.id && r.state==="planned"?(missing.length?'<span>请先编写第 '+missing.join("、")+' 集</span> ':'')+'<button '+(missing.length?'disabled ':'')+'data-act="write" data-run="'+esc(r.id)+'" data-n="'+(i+1)+'">写本集剧本和分镜</button>':'')+'</li>';}).join("");
  const agent=m.agentCalls;
  const callLine=(label,c)=>'<p>'+label+'调用 '+c.attempts+' 次，失败 '+c.failed+' 次，重试 '+c.retries+' 次，并发复用 '+c.joined+' 次</p>';
  const writingReport=(agent.coverage==="since-upgrade"?'<p>以下编创调用仅统计升级后的记录</p>':'')+
    callLine("大纲",agent.outline)+callLine("编剧",agent.screenplay);
  const audit=m.visualAuditCalls;
  const auditReport='<p>逐镜审片调用 '+audit.attempts+' 次，失败 '+audit.failed+' 次，同镜重试 '+audit.retries+' 次'+
    (audit.coverage==="since-upgrade"?'（仅计升级后由计划提交或续审的任务）':'')+'</p>';
  const repair=m.repairAgentCalls;
  const repairReport='<p>局部返工 · 画面分析 '+repair.visual.attempts+' 次（失败 '+repair.visual.failed+' 次），导演 Agent '+repair.director.attempts+
    ' 次（失败 '+repair.director.failed+' 次）'+(repair.coverage==="since-upgrade"?' · 仅统计升级后的调用':'')+'</p>';
  const first=m.firstFullPlayback;
  const playback=first ? '<p>从启动整剧到首个整集样片 '+(first.elapsedMs/1000).toFixed(1)+' 秒 · <a target="_blank" rel="noopener" href="'+base+'/exports/'+esc(first.renderId)+'/play">播放首个整集样片</a></p>' : '';
  const cost=m.acceptedPerMinuteMinor===null
    ? (m.allDelivered?"待完整账单":"待登记交付版")
    : (m.acceptedPerMinuteMinor/100).toFixed(2)+" "+esc(r.currency);
  return '<article class="card" data-plan="'+esc(r.id)+'"><h3>'+esc(r.goal)+'</h3><p>'+(r.targetsOnly?'仅试拍目标镜头 · ':'')+states[r.state]+' · '+r.index+' / '+r.episodes.length+' 集 · 已安排媒体估价 '+(r.spent/100).toFixed(2)+' / '+(r.budget/100).toFixed(2)+' '+esc(r.currency)+'</p>'+
    (r.error?'<p>'+esc(r.error)+'</p>':'')+'<ol>'+rows+'</ol>'+playback+writingReport+auditReport+repairReport+
    '<p>首次双人审片通过 '+m.firstUsable+'/'+m.firstReviewed+' 镜 · 经复核修复 '+m.resolved+'/'+m.rechecked+' 项 · 人工计划决策 '+m.humanDecisions+' 次 · 媒体已核账 '+m.settled+'/'+m.submissions+' 次 · 已采用 '+m.acceptedSeconds+' 秒 · 每采用分钟媒体实付 '+cost+'</p>'+
    '<details><summary>导演执行记录</summary>'+r.events.map(v=>'<p>'+esc(v.time.slice(11,19)+" "+v.message)+'</p>').join("")+'</details>'+
    (r.state==="planned"?'<button '+(r.affected.length?"disabled ":"")+'data-act="start" data-run="'+r.id+'">按预算启动整剧</button>':'')+
    (r.state==="paused"?review+adoptBaseline+continuation+'<label>新的媒体预算<input type="number" id="limit-'+r.id+'" min="0" value="'+(r.budget/100)+'"></label><button data-act="budget" data-run="'+r.id+'">更新预算</button>':'')+
    (["planned","writing","writing_busy","comparing","comparing_busy","queued","waiting","paused"].includes(r.state)?'<button data-act="stop" data-run="'+r.id+'">停止后续集</button>':'')+'</article>';
}
const draftKey="storypilot.series.plan."+project+"."+episode;
const draftFields=["goal","skill","count","budget","trial","targetsOnly","audit","repairOnce"];
function persistDraft(){
  if(!$("#goal"))return;
  const fields=Object.fromEntries(draftFields.map(id=>{
    const field=$("#"+id);
    return [id,field.type==="checkbox"?field.checked:field.value];
  }));
  try{sessionStorage.setItem(draftKey,JSON.stringify({fields,order}));}catch{}
}
function restoreDraft(){
  try{
    const draft=JSON.parse(sessionStorage.getItem(draftKey));
    if(!draft?.fields)return;
    for(const id of draftFields){
      const field=$("#"+id),value=draft.fields[id];
      if(field.type==="checkbox" && typeof value==="boolean")field.checked=value;
      else if(typeof value==="string" && (id!=="skill" || data.skills.some(s=>s.id===value)))field.value=value;
    }
    const choices=Array.from(body.querySelectorAll('input[name=ep]'));
    order=Array.isArray(draft.order)?draft.order.filter(id=>choices.some(box=>box.value===id)):[];
    for(const box of choices)box.checked=order.includes(box.value);
    if(order.length)$("#episode-options").closest("details").open=true;
  }catch{}
}
function episodeChoices(episodes){
  return episodes.map(x=>'<label><input type="checkbox" name="ep" value="'+esc(x.id)+'" '+
    (order.includes(x.id)?'checked':'')+'>'+esc(x.title)+' · '+x.shots+' 镜</label>').join("");
}
let progressEpoch=0, polling=false;
const activeRuns=new Set(["writing","writing_busy","comparing","comparing_busy","queued","waiting"]);
async function refreshProgress(){
  const list=$("#runs"), epoch=progressEpoch;
  const next=await api(series+"state");
  if(!list || list!==$("#runs") || epoch!==progressEpoch)return;
  const previous=new Map(data.runs.map(run=>[run.id,run]));
  const cards=new Map(Array.from(list.children,card=>[card.dataset.plan,card]));
  for(const run of next.runs.slice().reverse()){
    const card=cards.get(run.id), old=previous.get(run.id);
    if(!card){list.insertAdjacentHTML("afterbegin",runCard(run));continue;}
    cards.delete(run.id);
    if(JSON.stringify(old)===JSON.stringify(run))continue;
    const opened=card.querySelector("details")?.open;
    const input=card.querySelector('input[type=number]');
    const edited=input && input.value!==input.defaultValue && old?.budget===run.budget;
    card.insertAdjacentHTML("afterend",runCard(run));
    const replacement=card.nextElementSibling, budget=replacement.querySelector('input[type=number]');
    replacement.querySelector("details").open=Boolean(opened);
    if(edited && budget){budget.value=input.value;if(document.activeElement===input)budget.focus();}
    card.remove();
  }
  for(const card of cards.values())card.remove();
  if(JSON.stringify(data.episodes)!==JSON.stringify(next.episodes)){
    $("#episode-options").innerHTML=episodeChoices(next.episodes);
  }
  if(JSON.stringify(data.skills)!==JSON.stringify(next.skills)){
    const skill=$("#skill"),selected=skill.value;
    skill.replaceChildren(...next.skills.map(x=>new Option(x.name,x.id)));
    if(next.skills.some(x=>x.id===selected))skill.value=selected;
  }
  data=next;
  $("#progress-error").textContent="";
}
async function followProgress(){
  if(pending||polling||document.hidden||!$("#runs")||!data.runs.some(run=>activeRuns.has(run.state)))return;
  polling=true;
  const epoch=progressEpoch;
  try{await refreshProgress();}
  catch{if(epoch===progressEpoch && $("#progress-error"))$("#progress-error").textContent="进度更新暂时失败，正在重试。";}
  finally{polling=false;}
}
function draw(){
  quote=null;$("#nav").innerHTML=tabs.map(x=>'<button data-tab="'+x+'" aria-pressed="'+(tab===x)+'">'+x+'</button>').join("");
  if(tab==="整剧计划"){
    body.innerHTML='<h2>整剧计划</h2><label>创作目标<textarea id="goal" placeholder="例如：三集悬疑漫剧，最后一集揭晓照片的来源"></textarea></label>'+
      select("skill","创作流程",data.skills.map(x=>[x.id,x.name]))+num("count","新剧集数",3,1,24)+num("budget","媒体预算（"+esc(data.currency)+"，不含文本模型）",100,0,1000000)+
      '<details><summary>或使用已有分镜，按勾选顺序制作</summary>'+'<span id="episode-options">'+episodeChoices(data.episodes)+'</span>'+'</details>'+
      '<label><input id="trial" type="checkbox" checked>按目标与可用预算选 1–2 镜试拍，采用后制作全片</label><label><input id="targetsOnly" type="checkbox">只试拍能验证目标的就绪镜头；没有匹配时暂停，保留预算</label><label><input id="audit" type="checkbox">自动视觉审片；试拍画面覆盖达标且未报问题时自动采用</label><label><input id="repairOnce" type="checkbox">每集试拍发现画面内容问题时，允许在预算内自动重拍一次</label>'+
      button("plan","建立整剧计划")+'<details><summary>保存自己的创作流程</summary><label>名称<input id="skillName"></label><label>编剧和分镜规则<textarea id="rules"></textarea></label>'+button("skill","保存流程")+'</details><h2>制作进度</h2>'+button("refresh","刷新进度")+'<span id="progress-error" role="status"></span><div id="runs">'+data.runs.map(runCard).join("")+'</div>';restoreDraft();return;
  }
  if(tab!=="多人对白与审查"&&!shotId){body.textContent="请先在剧集中采用分镜。";return;}
  const video=shotId?options("video"):[];
  if(tab==="片段重拍与选片"){
    body.innerHTML=shotPicker()+'<h2>试拍候选</h2>'+num("takes","同镜候选数量",2,1,4)+button("quote-takes","预检候选费用")+'<div id="takeQuote"></div>'+
      (video.length?select("source","源视频",video,pid().selected.video)+'<div id="sourcePlayer"></div>'+
      num("a","修改起点（毫秒）",0,0,120000)+num("z","修改终点（毫秒）",2000,1,120000)+select("mode","替换内容",[["video","仅画面，保留原声"],["audio","仅声音"],["both","画面和声音"]])+
      '<label>重拍说明<input id="prompt"></label>'+button("quote-retake","预检 LTX 重拍费用")+'<div id="editQuote"></div>'+
      '<details><summary>使用已有替代素材</summary>'+select("patch","从替代素材的开头取用",[...video,...options("audio")])+
      '<label>或上传本镜替代 MP4<input type="file" id="upload" accept="video/mp4"></label><label>素材来源<input id="origin"></label>'+select("rights","使用授权",[["original","原创"],["licensed","已获授权"],["public_domain","公有领域"]])+button("upload","上传替代视频")+button("splice","生成片段替换候选")+'</details>':'<p>请先选用首帧以试拍，或上传原镜头视频。</p>')+
      (video.length>=2?'<details><summary>并排比较两条表演</summary>'+select("leftTake","左侧候选",video,video[0][0])+select("rightTake","右侧候选",video,video[1][0])+'<div class="take-pair"></div>'+button("syncPlay","从同一时间播放")+button("syncPause","同步暂停")+'</details>':'')+
      '<h3>本镜视频版本</h3>'+button("refresh","刷新候选")+video.map(([id,label])=>'<details><summary>'+esc(label)+'</summary>'+player(id)+'<button data-act="adopt" data-id="'+id+'">采用这条表演</button><button data-act="master" data-id="'+id+'">以这条表演输出 1080 精制版</button></details>').join("");
    if($("#leftTake")){
      const pair=$(".take-pair");
      const update=()=>{pair.innerHTML=player(get("leftTake"))+player(get("rightTake"));pair.lastElementChild.muted=true;};
      $("#leftTake").onchange=update;$("#rightTake").onchange=update;update();
    }
    if(video.length){const change=()=>$("#sourcePlayer").innerHTML=player(get("source"));$("#source").onchange=change;change();}
  }else if(tab==="空间预演"){
    const prior=studio.notes.find(n=>n.action==="render-guide"&&n.shotId===shotId);
    const scene=prior?.scene??{from:{x:0,z:-290,yaw:0,height:160,lens:35},to:{x:60,z:-230,yaw:-8,height:140,lens:40},
      subjects:[{name:"角色一",kind:"人",pose:"站立",start:{x:-60,z:60},end:{x:50,z:120}},{name:"角色二",kind:"人",pose:"抬手",start:{x:50,z:180},end:{x:20,z:20}}]};
    const camera=(id,v)=>'<fieldset><legend>'+id+'</legend>'+["x","z","yaw","height","lens"].map((k,i)=>num(id+k,["水平厘米","景深厘米","转角度数","机位高度厘米","焦距毫米"][i],v[k],[-500,-300,-150,30,18][i],[500,800,150,300,100][i])).join("")+'</fieldset>';
    body.innerHTML=shotPicker()+'<h2>三维机位和走位</h2>'+camera("起点",scene.from)+camera("终点",scene.to)+'<div id="actors"></div>'+button("actor","增加主体")+button("render-guide","生成动态参考")+
      (prior?player(prior.mediaId)+button("bind","绑定到视频生成")+button("unbind","解除动态参考绑定"):'');
    scene.subjects.forEach(addActor);
  }else{
    const lines=pid()?.revision.lines??[];let offset=0;
    const directorRoom=shotId?"/studio?"+new URLSearchParams({project,episode,shot:shotId,tab:"对白口型"}):null;
    body.innerHTML=(shotId?shotPicker():"")+'<h2>按说话人处理对白</h2>'+
      (directorRoom?'<p><a href="'+esc(directorRoom)+'">在导演室定位原片并框选说话人</a></p>':'')+
      lines.filter(l=>pid().selectedSpeech?.[l.id]).map(l=>{
      const start=offset+(l.gapMs??0);offset=start;return '<fieldset data-line="'+l.id+'"><legend>'+esc((e.assets[l.speakerAssetId]?.name??"角色")+" · "+l.text)+'</legend><label>起点毫秒<input type="number" class="offset" value="'+start+'"></label><label>说话人脸框（左、上、右、下；单人可留空）<input class="box"></label></fieldset>';}).join("")+button("ensemble","生成整镜多人对白候选")+
      '<h2>逐帧和声音检查</h2>'+select("film","导出版本",studio.films.map(f=>[f.id,f.date+" · "+f.id.slice(0,8)]))+button("inspect-av","检查黑场、静帧和对白静音")+
      studio.notes.filter(n=>n.kind==="av").map(n=>'<article><h3>'+esc(n.film.slice(0,8))+'</h3><p>'+n.windows+' 个对白时段 · '+(n.audio?'有音轨':'无音轨')+'</p>'+n.findings.map(f=>'<p>'+esc(f.kind)+' · '+Math.round(f.startMs)+' ms</p>').join("")+'</article>').join("");
    if(shotId)void fillOffsets(lines);
  }
  if($("#shot"))$("#shot").onchange=async()=>{shotId=get("shot");await load();draw();};
}
async function fillOffsets(lines){
  const id=shotId,container=body.querySelector("[data-line]");let offset=0;
  for(const l of lines){if(!pid()?.selectedSpeech?.[l.id])continue;
    const rows=await api(base+"/shots/"+id+"/versions?"+new URLSearchParams({episodeId:episode,slot:"speech",lineId:l.id})).catch(()=>[]);
    if(!container?.isConnected||id!==shotId)return;
    const i=body.querySelector('[data-line="'+l.id+'"] .offset');offset+=l.gapMs??0;if(i&&i.value===i.defaultValue)i.value=offset;
    offset+=rows.find(r=>r.id===pid().selectedSpeech[l.id])?.durationMs??0;}
}
function addActor(v={name:"新主体",kind:"人",pose:"站立",start:{x:0,z:50},end:{x:0,z:150}}){
  const el=document.createElement("fieldset");el.className="subject";el.innerHTML='<label>主体<input class="name" value="'+esc(v.name)+'"></label><select class="kind">'+["人","道具"].map(x=>'<option '+(v.kind===x?"selected":"")+'>'+x+'</option>').join("")+'</select><select class="pose">'+["站立","坐下","抬手"].map(x=>'<option '+(v.pose===x?"selected":"")+'>'+x+'</option>').join("")+'</select>'+
    ["start","end"].map((t,i)=>["x","z"].map(k=>'<label>'+["起点","终点"][i]+(k==="x"?"水平":"景深")+'厘米<input class="'+t+k+'" type="number" value="'+v[t][k]+'"></label>').join("")).join("")+'<button data-act="removeActor">移除主体</button>';$("#actors").append(el);
}
let order=[];
body.addEventListener("input",ev=>{if(draftFields.includes(ev.target.id))persistDraft();});
body.addEventListener("change",ev=>{if(ev.target.id==="repairOnce" && ev.target.checked){$("#trial").checked=true;$("#audit").checked=true;}
  if(ev.target.id==="targetsOnly" && ev.target.checked)$("#trial").checked=true;
  if(ev.target.id==="trial" && !ev.target.checked)$("#targetsOnly").checked=false;
  if(["trial","audit"].includes(ev.target.id)&&!ev.target.checked)$("#repairOnce").checked=false;
  if(ev.target.name==="ep")order=ev.target.checked?[...order,ev.target.value]:order.filter(id=>id!==ev.target.value);
  if(draftFields.includes(ev.target.id)||ev.target.name==="ep")persistDraft();});
let planKey;
async function act(el){
  const a=el.dataset.act,shared={shotId,baseEpisodeRevisionId:e.episodeRevisionId};
  if(a==="refresh")return;
  if(a==="preview-pilot"){
    const pick=await api(series+a,{run:el.dataset.run,number:Number(el.dataset.n)});
    el.nextElementSibling.innerHTML=pilotMarkup(pick,data.currency)+'<p>按当前素材和余额测算，制作时重新核价。</p>';
    return false;
  }
  if(a==="syncPlay"||a==="syncPause"){
    const [left,right]=body.querySelectorAll(".take-pair video");
    if(a==="syncPause"){left.pause();right.pause();}else{
      const t=Math.min(left.currentTime||0,Number.isFinite(right.duration)?right.duration:Infinity);
      left.currentTime=t;right.currentTime=t;await Promise.all([left.play(),right.play()]);
    }return false;
  }
  if(a==="actor"){addActor();return false;}if(a==="removeActor"){el.closest("fieldset").remove();return false;}
  if(a==="plan"){
    const ids=order.filter(id=>body.querySelector('input[value="'+id+'"]')?.checked);
    const b={goal:get("goal"),skill:get("skill"),count:ids.length||val("count"),budgetMinor:Math.round(val("budget")*100),trial:$("#trial").checked,targetsOnly:$("#trial").checked && $("#targetsOnly").checked,audit:$("#audit").checked,repairOnce:$("#repairOnce").checked,...(ids.length?{episodeIds:ids}:{})};
    const signature=JSON.stringify(b);if(planKey?.signature!==signature)planKey={signature,id:crypto.randomUUID()};await api(series+a,{...b,requestId:planKey.id});planKey=null;
    try{sessionStorage.removeItem(draftKey);}catch{}
  }else if(a==="skill")await api(series+a,{name:get("skillName"),rules:get("rules")});
  else if(a==="adopt-baseline"){
    const audit=data.runs.find(run=>run.id===el.dataset.run)?.pendingAudit;
    if(!audit?.baselineTaskId)throw Error("样片状态已更新，请刷新整剧进度");
    const current=await api(base+"/episodes/"+audit.episodeId);
    await api(base+"/tasks/"+audit.baselineTaskId+"/adopt-repair",{baseEpisodeRevisionId:current.episodeRevisionId});
    location.assign(auditReviewUrl(audit));
    return false;
  }
  else if(a==="accept-film"){
    const current=await api(base+"/episodes/"+el.dataset.ep);
    await api(base+"/tasks/"+el.dataset.job+"/adopt-repair",{baseEpisodeRevisionId:current.episodeRevisionId});
    await api(series+"delivery",{run:el.dataset.run,number:Number(el.dataset.n),film:el.dataset.id});
  }
  else if(a==="budget"){const r=data.runs.find(x=>x.id===el.dataset.run);await api(series+a,{run:r.id,previousMinor:r.budget,budgetMinor:Math.round(val("limit-"+r.id)*100)});}
  else if(["keep-script","rewrite-script"].includes(a))await api(series+a,{run:el.dataset.run,number:Number(el.dataset.n),token:el.dataset.token});
  else if(["start","stop","continue","write"].includes(a))await api(series+a,{run:el.dataset.run,number:Number(el.dataset.n),
    ...(el.dataset.confirm?{confirmResubmitTaskId:el.dataset.confirm}:{})});
  else if(a.startsWith("quote-")){
    const retake=a==="quote-retake";const v=await api(room+"/"+a,{...shared,count:val("takes"),source:get("source"),startMs:val("a"),endMs:val("z"),mode:get("mode"),prompt:get("prompt")});
    quote={...v,key:crypto.randomUUID()};const q=v.estimatedCost;
    for(const s of ["#editQuote","#takeQuote"])if($(s))$(s).replaceChildren();
    $(retake?"#editQuote":"#takeQuote").innerHTML='<p>'+v.count+' 个任务 · '+(q.status==="estimated"?esc(q.currency)+" "+q.amount:"供应商费用未知")+(retake?" · 按原片时长计价":"")+'</p>'+button("submit","确认本次费用并提交");return false;
  }else if(a==="submit"){if(!quote)throw Error("请重新预检");await api(base+"/generation-plans/"+quote.id+"/submit",{[quote.estimatedCost.status==="estimated"?"acknowledgeEstimate":"acknowledgeUnknownCost"]:true},{headers:{"Idempotency-Key":quote.key}});}
  else if(a==="upload"){const f=$("#upload").files[0];if(!f||!get("origin").trim())throw Error("请选择 MP4 并填写来源");const fd=new FormData();for(const [k,v] of Object.entries({targetId:shotId,slot:"video",baseEpisodeRevisionId:e.episodeRevisionId,source:get("origin"),rights:get("rights")}))fd.set(k,v);fd.set("file",f);await api(ep+"/uploads",fd);}
  else if(a==="splice")await api(room+"/splice",{...shared,source:get("source"),patch:get("patch"),startMs:val("a"),endMs:val("z"),mode:get("mode")});
  else if(a==="master")await api(room+"/master",{...shared,source:el.dataset.id});
  else if(a==="adopt")await api(base+"/shots/"+shotId+"/selection",{...shared,episodeId:episode,slot:"video",mediaVersionId:el.dataset.id});
  else if(a==="inspect-av")await api(room+"/"+a,{film:get("film")});
  else if(a==="ensemble"){
    const cues=[...body.querySelectorAll("[data-line]")].map(row=>{const b=row.querySelector(".box").value.trim().split(/[,，]/).map(Number);const [left,top,right,bottom]=b;
      if(b.length!==1&&b.length!==4)throw Error("脸框需填写四个坐标");return {lineId:row.dataset.line,startMs:Number(row.querySelector(".offset").value),...(b.length===4?{faceBox:{left,top,right,bottom}}:{})};});
    await api(room+"/"+a,{...shared,source:pid()?.selected.video,cues});tab="片段重拍与选片";
  }else if(a==="render-guide"){
    const camera=id=>Object.fromEntries(["x","z","yaw","height","lens"].map(k=>[k,val(id+k)]));
    const subjects=[...body.querySelectorAll(".subject")].map(row=>{const v=k=>row.querySelector("."+k).value;
      const pt=t=>({x:Number(v(t+"x")),z:Number(v(t+"z"))});return {name:v("name"),kind:v("kind"),pose:v("pose"),start:pt("start"),end:pt("end")};});
    await api(room+"/"+a,{...shared,scene:{from:camera("起点"),to:camera("终点"),subjects}});
  }else if(a==="bind"||a==="unbind")await api(room+"/bind-guide",{...shared,mediaId:a==="bind"?studio.notes.find(n=>n.action==="render-guide"&&n.shotId===shotId).mediaId:null});
}
document.addEventListener("click",async ev=>{
  const el=ev.target.closest("button");if(!el||pending)return;
  progressEpoch++;
  if(el.dataset.tab){tab=el.dataset.tab;order=[];msg.textContent="";draw();return;}
  pending=true;body.inert=true;msg.textContent="处理中…";
  try{if(await act(el)!==false){
    if($("#runs") && (el.dataset.run || el.dataset.act==="refresh"))await refreshProgress();
    else {await load();order=[];draw();}
  }msg.textContent="已完成。";}catch(err){msg.textContent=err.message;if(err.status===409 && $("#runs"))await refreshProgress().catch(()=>{});}
  finally{pending=false;body.inert=false;}
});
try{await load();draw();}catch(err){msg.textContent=err.message;}

setInterval(followProgress,2000);
document.addEventListener("visibilitychange",followProgress);
