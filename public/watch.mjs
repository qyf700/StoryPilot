import {api} from "./workspace.mjs";
const token=location.hash.slice(1),path="/screening/"+encodeURIComponent(token),player=document.querySelector("video"),form=document.querySelector("form"),status=document.querySelector("#status");
const key="storypilot.comments."+token.slice(0,16);
let ids=[];try{ids=JSON.parse(localStorage.getItem(key)||"[]");}catch{}
async function historyList(){
  const list=document.querySelector("#history");list.replaceChildren();
  for(const id of ids.slice(-30)){
    const entry=await api(path+"/comment-status",{id}).catch(()=>null);if(!entry)continue;
    const li=document.createElement("li");li.textContent=(entry.ms/1000).toFixed(1)+" 秒 · "+entry.text+" · "+(entry.resolvedFilm?"已处理，交付版本 "+entry.resolvedFilm.slice(0,8):"待处理");list.append(li);
  }
}
try{
  const info=await api(path+"/info");document.querySelector("#title").textContent=info.title;
  document.querySelector("#version").textContent="固定成片版本 "+info.version+" · 有效至 "+new Date(info.expires).toLocaleString();
  player.src=path+"/play";await historyList();
}catch(e){status.textContent=e.message;form.hidden=true;}
let request;
form.addEventListener("submit",async e=>{
  e.preventDefault();player.pause();const fd=new FormData(form),text=fd.get("text"),author=fd.get("author");
  const ms=Math.max(0,Math.min(Math.floor(player.currentTime*1000),Math.ceil(player.duration*1000)-1));
  if(!Number.isFinite(ms)){status.textContent="请先播放成片";return;}
  if(!request || request.ms!==ms || request.text!==text || request.author!==author) request={id:crypto.randomUUID(),ms,text,author};
  form.querySelector("button").disabled=true;
  try{await api(path+"/comment",request);ids.push(request.id);try{localStorage.setItem(key,JSON.stringify(ids));}catch{}
    request=null;form.elements.text.value="";status.textContent="反馈已保存";await historyList();}
  catch(error){status.textContent=error.message;}finally{form.querySelector("button").disabled=false;}
});
