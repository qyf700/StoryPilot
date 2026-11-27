"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const ids = ["title","script","prop","cast","target","owner","change"];
  const example = {title:"旧账", prop:"账本",cast:"顾客，店员", target:"1",owner:"顾客",
    script:"店门打烊，顾客把一张收据放在柜台上。\n顾客把账本交给店员。\n店员抬头看了一眼门外。\n店员翻开账本，发现两笔相同的支出。\n顾客把收据推到灯下。\n柜台后的钟停了。",
    change:"顾客把账本藏进自己的包里。"};
  const lines = text => text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const names = text => [...new Set(text.split(/[,，、]/).map(s=>s.trim()).filter(Boolean))].sort((a,b)=>b.length-a.length);
  let review = null, adopted = null, timer = null, recording = false, current = 0;
  function values() {return Object.fromEntries(ids.map(id=>[id,$(id).value.trim()]));}
  function selects(){
    const shots=lines($("script").value), people=names($("cast").value);
    for(const [id,items] of [["target",shots.map((_,i)=>[String(i),"第 "+(i+1)+" 镜"])],["owner",people.map(n=>[n,n])]]){
      const field=$(id),old=field.value; field.replaceChildren(...items.map(([key,label])=>new Option(label,key)));
      if(items.some(([key])=>key===old)) field.value=old;
    }
  }
  function populate(d){for(const id of ids.filter(id=>!["target","owner"].includes(id)))$(id).value=d[id];selects();$("target").value=d.target;$("owner").value=d.owner;}
  function valid(d){
    const shots=lines(d.script), people=names(d.cast);
    if(!/^(0|[1-9]\d*)$/.test(d.target) || !d.title || !d.prop || !d.change || !people.includes(d.owner) || !shots[Number(d.target)] || d.target==="")throw Error("请填写片名、道具、角色、修改镜头和新的动作。");
    if(shots.length>40 || shots.some(s=>s.length>400) || people.length>12 || people.some(s=>s.length>30))throw Error("最多 40 镜，每镜 400 字；角色最多 12 位，每个名字 30 字以内。");
    return shots;
  }
  // Only infer an explicit, positive, named action. Unknown uses require a person's review.
  function action(sentence,prop,people){
    if(!sentence.includes(prop))return null;
    const q=s=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    const actor="("+people.map(q).join("|")+")",object=q(prop);
    const clause=sentence.split(/[。；;，,！？!?]/).filter(s=>s.includes(prop));
    if(clause.length!==1 || /没有|并未|并不|没把|不会|不要|假如|如果|可能|似乎|[“”「」"]/.test(sentence))return {};
    const transfer=new RegExp("^"+actor+"(?:把|将)"+object+"(?:交给|递给|还给|转交给)"+actor+"$").exec(clause[0]);
    if(transfer)return {needs:transfer[1],gives:transfer[2]};
    const use=new RegExp("^"+actor+"(?:翻开|打开|举起|拿着|合上|收起|藏起|撕开|翻看)"+object+"(?:$|[上的里])").exec(clause[0]);
    if(use)return {needs:use[1]};
    return {};
  }
  function evaluate(d,edits){
    const shots=valid(d), start=Number(d.target), people=names(d.cast);
    const changed=action(d.change,d.prop,people);
    if((changed?.gives || changed?.needs) && (changed.gives || changed.needs)!==d.owner)
      throw Error("修改后的动作与所选持有人不一致，请核对角色。");
    const source=action(shots[start],d.prop,people);
    let evidenceShot=start;
    let before=source?.gives || source?.needs || null, after=d.owner;
    const issues=[];
    for(let i=start+1;i<shots.length;i++){
      const state=edits[i],content=state?.text.trim() || shots[i];
      // Consider an object pronoun only when substitution yields a supported named action.
      function pronounUse(sentence){
        if(sentence.includes(d.prop) || sentence.split("它").length!==2)return null;
        const resolved=action(sentence.replace("它",()=>d.prop),d.prop,people);
        return resolved?.needs ? resolved : null;
      }
      const original=action(shots[i],d.prop,people) || (state?.referent==="prop" && content===shots[i] ? pronounUse(shots[i]) : null);
      const pronoun=pronounUse(content);
      const next=action(content,d.prop,people) || (state?.referent==="prop" ? pronoun : null);
      if(pronoun && after!==before && !state?.referent){
        issues.push({i,reference:true,conflict:false,note:"“它”指什么？第 "+(evidenceShot+1)+" 镜："+(evidenceShot===start?d.change:(edits[evidenceShot]?.text || shots[evidenceShot]))+" 当前记录由"+after+"持有"+d.prop+"。"});
      }
      if(next && (after!==before || content!==shots[i]) && (!next.needs || next.needs!==after)){
        const conflict=Boolean(next.needs && after);
        const note=conflict?"此镜需要"+next.needs+"持有"+d.prop+"；按修改后的前文，目前由"+after+"持有。":
          "分镜提到了"+d.prop+"，但文字不足以确定它由谁持有。";
        // Reassign a simple action only when its actor opens the shot. A suggested change still needs approval.
        const suggestion=conflict && !next.gives && content.startsWith(next.needs) ? after+(pronoun ? content.slice(next.needs.length).replace("它",()=>d.prop) : content.slice(next.needs.length)) : null;
        issues.push({i,note,conflict,suggestion});
      }
      if(original?.gives)before=original.gives;
      if(next?.gives && next.needs===after){after=next.gives;evidenceShot=i;}
    }
    return issues;
  }
  function download(blob,file){
    const a=document.createElement("a"),url=URL.createObjectURL(blob);a.href=url;a.download=file;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  function element(tag,text){const node=document.createElement(tag);node.textContent=text;return node;}
  function displayIssues(){
    const d=values(),shots=valid(d),pending=evaluate(d,review.edits);
    const list=$("issues");list.replaceChildren();
    for(const issue of pending)review.seen.add(issue.i);
    for(const i of [...review.seen].sort((a,b)=>a-b)){
      const issue=pending.find(v=>v.i===i), state=review.edits[i]??={text:shots[i],confirmed:false};
      const row=element("div","");row.className="issue";
      row.append(element("strong","第 "+(i+1)+" 镜"),element("p","第一版 · "+shots[i]),element("p",issue?.note || "本次检查通过，可保留这项修改。"));
      if(issue?.reference || state.referent){
        const choices=element("div","");
        for(const [value,label] of [["prop","指"+d.prop],["other","指其他物件"]]){
          const choice=element("button",label);choice.setAttribute("aria-pressed",String(state.referent===value));
          choice.onclick=()=>{state.referent=value;state.confirmed=false;invalidateCandidate();displayIssues();};
          choices.append(choice);
        }
        if(state.referent)choices.append(element("p","已确认："+(state.referent==="prop"?d.prop:"其他物件")));
        row.append(choices);
      }
      const label=element("label","第二版分镜");
      const field=element("textarea","");field.rows=2;field.maxLength=400;field.value=state.text;
      field.oninput=()=>{state.text=field.value;delete state.referent;state.confirmed=false;invalidateCandidate();$("adopt").disabled=false;};
      label.append(field);row.append(label);
      if(issue?.suggestion){
        const suggestion=element("button","试用建议 · "+issue.suggestion);
        suggestion.onclick=()=>{state.text=issue.suggestion;delete state.referent;state.confirmed=false;invalidateCandidate();displayIssues();};
        row.append(suggestion);
      }
      if(issue && !issue.conflict && !issue.reference){
        const check=element("input","");check.type="checkbox";check.checked=state.confirmed;
        check.onchange=()=>{state.confirmed=check.checked;invalidateCandidate();};
        const confirmation=element("label"," 已看片确认，这一镜可沿用");confirmation.prepend(check);row.append(confirmation);
      }
      list.append(row);
    }
    $("adopt").hidden=false;return pending;
  }
  function analyze(){
    valid(values());invalidateCandidate();review={edits:{},seen:new Set()};
    const pending=displayIssues();
    $("status").textContent=pending.length?"发现 "+pending.length+" 镜需要复核。修改下方分镜后采用。":"已检查后续分镜，未检出与本次道具持有变化相关的冲突。";
  }
  function adopt(){
    if(!review)return;
    if(Object.values(review.edits).some(e=>!e.text.trim()))throw Error("请填写第二版分镜，或恢复第一版文字。");
    const unresolved=displayIssues().filter(s=>s.reference || s.conflict || !review.edits[s.i]?.confirmed);
    if(unresolved.length)throw Error("第 "+unresolved.map(x=>x.i+1).join("、")+" 镜仍待处理。可改写为不依赖该道具的动作；文字不明确时请看片确认。");
    const d=values(),shots=valid(d);adopted=shots.slice();adopted[Number(d.target)]=d.change;
    for(const [i,e] of Object.entries(review.edits))adopted[i]=e.text.trim();
    const count=shots.filter((s,i)=>s!==adopted[i]).length;
    $("version").options[1].disabled=false;$("version").value="1";stop();
    $("status").textContent="已采用第二版 · 修改 "+count+" 镜，沿用 "+(shots.length-count)+" 镜。";
  }
  function invalidateCandidate(){adopted=null;$("version").options[1].disabled=true;$("version").value="0";stop();}
  function reset(){review=null;invalidateCandidate();$("issues").replaceChildren();$("adopt").hidden=true;$("status").textContent="分镜已载入，点击「检查后续镜头」。";}
  const canvas=document.querySelector("canvas"),ctx=canvas.getContext("2d");
  function board(){return $("version").value==="1"&&adopted?adopted:lines($("script").value);}
  function draw(index){
    const shots=board(), w=canvas.width,h=canvas.height;
    current=Math.min(index,Math.max(0,shots.length-1));
    ctx.fillStyle="#142526";ctx.fillRect(0,0,w,h);ctx.fillStyle="#9fd4ba";ctx.font="18px sans-serif";
    ctx.fillText($("title").value.slice(0,16),25,47);ctx.fillText("S"+String(current+1).padStart(2,"0"),25,143);
    // Size each card to fit the longest supported shot, including literal spaces.
    const text=shots[current]||"输入分镜后预演";let rows=[],size=28;
    for(;size>=11;size--){
      ctx.font=size+"px sans-serif";rows=[""];
      for(const c of text){const i=rows.length-1;if(ctx.measureText(rows[i]+c).width>w-50)rows.push(c);else rows[i]+=c;}
      if(rows.length*(size+8)<380)break;
    }
    ctx.fillStyle="#fff5e1";rows.forEach((row,i)=>ctx.fillText(row,25,203+i*(size+8)));
    ctx.fillStyle="#98b4ab";ctx.font="16px sans-serif";ctx.fillText(($("version").value==="1"?"第二版":"第一版")+"   /   无声分镜预演",25,h-34);
    $("position").textContent=shots.length?"第 "+(current+1)+" / "+shots.length+" 镜 · 每镜 3 秒":"尚无分镜";
  }
  function stop(){clearInterval(timer);timer=null;$("play").textContent="播放";draw(0);}
  function play(){if(timer){stop();return;}if(!board().length)return;draw(0);$("play").textContent="停止";
    timer=setInterval(()=>{if(current+1>=board().length)stop();else draw(current+1);},3000);}
  async function video(){
    const shots=board();if(!shots.length || shots.length>40)throw Error("请使用 1–40 镜的分镜表。");
    const mime=["video/webm;codecs=vp9","video/webm;codecs=vp8","video/mp4"].find(m=>window.MediaRecorder?.isTypeSupported(m));
    if(!mime || !canvas.captureStream)throw Error("此浏览器不能导出视频。请用桌面版 Chrome 或 Edge，也可导出分镜文本。");
    stop();const stream=canvas.captureStream(10),chunks=[];let controls=[];
    try{
      const recorder=new MediaRecorder(stream,{mimeType:mime});
      const done=new Promise((resolve,reject)=>{recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
        recorder.onstop=resolve;recorder.onerror=()=>reject(Error("浏览器录制失败，请重试。"));});
      recording=true; controls=[...document.querySelectorAll("button,input,textarea,select")].filter(n=>!n.disabled);
      controls.forEach(n=>n.disabled=true);recorder.start();draw(0);
      for(let i=0;i<shots.length;i++){
        draw(i);$("progress").textContent="正在导出 "+(i+1)+" / "+shots.length+" 镜，请保持此页在前台。";
        // Redraw during held shots so a variable-frame-rate encoder keeps the final shot's full duration.
        for(let tick=0;tick<10;tick++){await new Promise(r=>setTimeout(r,300));draw(i);}
      }
      recorder.stop();await done;
      if(!chunks.length)throw Error("浏览器未生成视频。");
      download(new Blob(chunks,{type:mime}),$("title").value+"-"+$("version").selectedOptions[0].text+"."+(mime.startsWith("video/mp4")?"mp4":"webm"));
      $("progress").textContent="视频已导出。";
    }finally{stream.getTracks().forEach(t=>t.stop());controls.forEach(n=>n.disabled=false);recording=false;stop();}
  }
  function guarded(fn){return async()=>{try{await fn();}catch(e){$("status").textContent=e.message;}};}
  for(const id of ids)$(id).oninput=()=>{if(id==="cast" || id==="script")selects();reset();};
  $("analyze").onclick=guarded(analyze);$("adopt").onclick=guarded(adopt);$("version").onchange=stop;$("play").onclick=play;$("export").onclick=guarded(video);
  $("text").onclick=()=>download(new Blob([board().join("\n")],{type:"text/plain;charset=utf-8"}),$("title").value+"-"+$("version").selectedOptions[0].text+".txt");
  function snapshot(){return JSON.stringify({format:"storypilot-continuity-1",draft:values(),edits:review?.edits??null,adopted:Boolean(adopted)});}
  let savedSnapshot;
  $("save").onclick=()=>{savedSnapshot=snapshot();download(new Blob([savedSnapshot],{type:"application/json"}),$("title").value+".storypilot.json");};
  const studioKeys=new Map();
  if(location.pathname==="/continuity" && ["https:","http:"].includes(location.protocol)){
    $("studio").hidden=false;
    $("studio").onclick=guarded(async()=>{
      const shots=board(),title=$("title").value.trim().slice(0,80);
      if(!shots.length || !title)throw Error("请先填写片名和分镜。");
      const body=JSON.stringify({title:title+" · "+$("version").selectedOptions[0].text,scriptText:shots.join("\n")});
      if(!studioKeys.has(body))studioKeys.set(body,crypto.randomUUID());
      $("studio").disabled=true;
      try{
        const response=await fetch("/api/projects/from-script",{method:"POST",headers:{"Content-Type":"application/json","Idempotency-Key":studioKeys.get(body)},body});
        const data=await response.json();if(!response.ok)throw Error(data.message || "无法新建工程。");
        const link=element("a","打开新建的制作工程");link.target="_blank";link.rel="noopener";link.href="/?"+new URLSearchParams({project:data.project.id,episode:data.episodeId});
        $("progress").replaceChildren(link);
      }finally{$("studio").disabled=false;}
    });
  }
  $("open").onchange=guarded(async()=>{
    const file=$("open").files[0];$("open").value="";if(!file)return;
    if(file.size>150000)throw Error("工程过大。");const data=JSON.parse(await file.text()),d=data.draft;
    if(!data || data.format!=="storypilot-continuity-1" || !d || ids.some(k=>typeof d[k]!=="string"))throw Error("请选择 StoryPilot 剧情改版工程。");
    const shots=lines(d.script), edits=data.edits;
    if(edits!==null || data.adopted) valid(d);
    if(edits!==null && (!edits || typeof edits!=="object" || Array.isArray(edits) || Object.entries(edits).some(([k,e])=> !/^(0|[1-9]\d*)$/.test(k)||+k<=Number(d.target)||+k>=shots.length||!e||typeof e.text!=="string"||e.text.length>400||(e.referent!==undefined && !["prop","other"].includes(e.referent))||typeof e.confirmed!=="boolean")))throw Error("工程内的分镜修改无效。");
    populate(d);reset();if(edits){analyze();review.edits=structuredClone(edits);review.seen=new Set(Object.keys(edits).map(Number));displayIssues();if(data.adopted)adopt();}savedSnapshot=snapshot();
  });
  window.addEventListener("beforeunload",e=>{if(recording || snapshot()!==savedSnapshot){e.preventDefault();e.returnValue="";}});
  populate(example);draw(0);savedSnapshot=snapshot();
})();
