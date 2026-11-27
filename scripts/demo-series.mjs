import {once} from "node:events";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {mkdtemp,mkdir,readFile,writeFile,rm} from "node:fs/promises";
import {resolve,join} from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as wait} from "node:timers/promises";
import {createApp} from "../src/server.mjs";

const output=resolve(process.argv[2]||"series-preview");
const source=fileURLToPath(new URL("../examples/Tomorrow-Photo-Studio-v1.mp4",import.meta.url));
const revised=fileURLToPath(new URL("../examples/Tomorrow-Photo-Studio-v2.mp4",import.meta.url));
const fixture=[
  {name:"未登记的合照",offset:0,script:"关门前，阿禾在照相馆找到一张老照片。翻到背面时，她看见了父亲留下的印章。"},
  {name:"雨夜来客",offset:12,script:"老周从雨中走进来，递给阿禾另一张照片，并留下一句警告。"},
  {name:"明日的日期",offset:24,script:"阿禾读出明天的日期，再看玻璃窗，门口只剩一道影子。"}
];
const temp=await mkdtemp(join(tmpdir(),"storypilot-series-demo-")),exec=promisify(execFile);
const app=createApp({dbPath:join(temp,"demo.db"),mediaDirectory:join(temp,"media"),accessConfig:{},workerInterval:80,
  model:{info:{ready:false,vision:false}},provider:{ready:false},videoProvider:null});
app.server.listen(0,"127.0.0.1");await once(app.server,"listening");
const url="http://127.0.0.1:"+app.server.address().port;
async function api(path,value,key){
  const form=value instanceof FormData;
  const response=await fetch(url+path,{method:value?"POST":"GET",headers:{...(!form&&value?{"content-type":"application/json"}:{}),...(key?{"Idempotency-Key":key}:{})},body:value?(form?value:JSON.stringify(value)):undefined});
  if(!response.ok)throw Error(path+" · "+await response.text());return response.json();
}
async function clip(input,offset,duration,name){
  const path=join(temp,name);
  await exec(process.env.STORYPILOT_FFMPEG||"ffmpeg",["-nostdin","-loglevel","error","-y","-ss",String(offset),"-i",input,"-t",String(duration),
    "-vf","scale=360:640,fps=30","-c:v","libx264","-crf","22","-c:a","aac","-movflags","+faststart",path]);return readFile(path);
}
try{
  await mkdir(output,{recursive:true});
  const {project,episodeId}=await api("/api/projects/from-script",{title:"明日照相馆 · 三集制作验收",scriptText:fixture[0].script},randomUUID());
  const root="/api/projects/"+project.id,prod=root+"/production",ids=[];
  const sourceMedia=[];
  for(const [i,item] of fixture.entries()){
    let e=i===0?await api(prod+"/episodes/"+episodeId):await api(prod+"/episodes",{title:item.name,scriptText:item.script});
    const path=prod+"/episodes/"+e.id;
    e=await api(path+"/shot-edits",{baseEpisodeRevisionId:e.episodeRevisionId,operations:[{op:"insert",fields:{title:item.name,action:item.script,durationMs:12000,audioMode:"original"}}]});
    const shotId=e.order[0];
    async function upload(bytes){
      const form=new FormData();for(const [k,v] of Object.entries({slot:"video",targetId:shotId,baseEpisodeRevisionId:e.episodeRevisionId,source:"包内《明日照相馆》样片",rights:"original"}))form.set(k,v);
      form.set("file",new Blob([bytes],{type:"video/mp4"}),"clip.mp4");return api(path+"/uploads",form);
    }
    const m=await upload(await clip(source,item.offset,12,"part"+i+".mp4"));sourceMedia.push(m.id);
    if(i===1){
      const patch=await upload(await clip(revised,19,2,"patch.mp4"));
      const candidate=await api(root+"/studio/"+e.id+"/splice",{shotId,baseEpisodeRevisionId:e.episodeRevisionId,source:m.id,patch:patch.id,startMs:7000,endMs:9000,mode:"audio"});
      sourceMedia[i]=candidate.id;
    }
    await api(prod+"/shots/"+shotId+"/selection",{episodeId:e.id,baseEpisodeRevisionId:e.episodeRevisionId,slot:"video",mediaVersionId:sourceMedia[i]});
    ids.push(e.id);
  }
  const plan=await api(root+"/series/plan",{requestId:randomUUID(),goal:"连续制作明日照相馆三集可审样片",episodeIds:ids,count:3,skill:"mystery",budgetMinor:0,trial:false});
  await api(root+"/series/start",{run:plan.id});
  const until=Date.now()+180000;let run;
  while(Date.now()<until){
    run=(await api(root+"/series/state")).runs[0];if(run.state==="done")break;
    if(run.state==="paused")throw Error(run.error);await wait(250);
  }
  if(run?.state!=="done")throw Error("本地演示超时");
  for(const item of run.episodes){
    const e=await api(prod+"/episodes/"+item.id);
    await api(prod+"/tasks/"+item.job+"/adopt-repair",{baseEpisodeRevisionId:e.episodeRevisionId});
    await api(root+"/series/delivery",{run:plan.id,number:item.number,film:item.film});
    const response=await fetch(url+prod+"/exports/"+item.film+"/play");if(!response.ok)throw Error("成片不可用");
    await writeFile(join(output,"episode-"+item.number+".mp4"),Buffer.from(await response.arrayBuffer()));
  }
  run=(await api(root+"/series/state")).runs[0];
  const report={source:"包内原样片剪辑；第二集第 7–9 秒使用返工版原声。无外部模型调用。",episodes:run.episodes.map(({number,title,film})=>({number,title,film,filename:"episode-"+number+".mp4"})),metrics:run.metrics,events:run.events};
  await writeFile(join(output,"verification.json"),JSON.stringify(report,null,2)+"\n");console.log(JSON.stringify(report.metrics));
}finally{await app.close();await rm(temp,{recursive:true,force:true});}
