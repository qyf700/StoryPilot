import {trackBox,trackCommands} from "./face-track.mjs";
import {prepareDialogueCues} from "./lip-sync-plan.mjs";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp,readFile,rm,mkdir,writeFile,stat} from "node:fs/promises";
import {existsSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {requireValue,integer,shortText,Problem} from "../validation.mjs";
import {limitedBytes,mediaLimit} from "./media.mjs";
const exec=promisify(execFile);
const ff=(args,cwd)=>exec(process.env.STORYPILOT_FFMPEG||"ffmpeg",["-nostdin","-hide_banner","-loglevel","error","-y","-filter_complex_threads","1",...args],{cwd,timeout:120000,maxBuffer:1024*1024});
const boundedFile=async path=>{requireValue((await stat(path)).size<=mediaLimit,"候选超过素材大小限制");return readFile(path);};
async function temp(fn){const dir=await mkdtemp(join(tmpdir(),"storypilot-shot-"));try{return await fn(dir);}finally{await rm(dir,{recursive:true,force:true});}}
async function size(path){
  const {stdout}=await exec(process.env.STORYPILOT_FFPROBE||"ffprobe",["-v","error","-select_streams","v:0","-show_entries","stream=width,height","-of","json",path],{timeout:8000});
  const {width:w,height:h}=JSON.parse(stdout).streams[0];requireValue(w>0&&h>0&&w*h<=16777216,"画面尺寸过大");return {w,h};
}
export const lipReady=()=>!!(process.env.STORYPILOT_LIP_EXEC || (process.env.STORYPILOT_WAV2LIP_DIR && existsSync(join(process.env.STORYPILOT_WAV2LIP_DIR,"inference.py")) && existsSync(process.env.STORYPILOT_WAV2LIP_CHECKPOINT||"")));
export const activeSpeakerReady = () => Boolean(process.env.STORYPILOT_ACTIVE_SPEAKER_EXEC?.trim());
const speakerThreshold = 0.75;

function usableFaceBox(box, { w, h }) {
  return box && [box.left, box.top, box.right, box.bottom].every(Number.isSafeInteger) &&
    box.left >= 0 && box.top >= 0 && box.right <= w && box.bottom <= h &&
    box.right - box.left >= 4 && box.bottom - box.top >= 4;
}

export async function activeSpeakerSuggestions({ turns, source, files }) {
  if (!activeSpeakerReady()) throw new Problem(409, "active_speaker_unconfigured", "未配置本地说话人识别，请在原片上框选。");
  const video = resolve(files.path(source.filename));
  const dimensions = await size(video);
  const windows = turns.map(({ line, voice, startMs, endMs }) => ({ lineId: line.id, voiceId: voice.id, startMs, endMs }));
  return temp(async dir => {
    const input = join(dir, "request.json");
    await writeFile(input, JSON.stringify({ video, width: dimensions.w, height: dimensions.h, windows }));
    const script = process.env.STORYPILOT_ACTIVE_SPEAKER_SCRIPT?.trim();
    let output;
    try {
      const { stdout } = await exec(process.env.STORYPILOT_ACTIVE_SPEAKER_EXEC.trim(), [
        ...(script ? [resolve(script)] : []), input
      ], { cwd: dir, windowsHide: true, timeout: 60000, maxBuffer: 512 * 1024 });
      output = JSON.parse(stdout);
      if (!Array.isArray(output?.suggestions) || output.suggestions.length > 72) throw Error("invalid speaker evidence");
    } catch {
      throw new Problem(502, "active_speaker_unavailable", "本地说话人识别未返回有效结果，请重试或手动框选。");
    }
    return windows.map(window => {
      const matches = output.suggestions.filter(item => item?.lineId === window.lineId);
      const supplied = matches[0];
      if (matches.length !== 1 || !(Number.isFinite(supplied.confidence) && supplied.confidence >= speakerThreshold &&
          supplied.confidence <= 1 && supplied.anchorMs === window.startMs && Number.isSafeInteger(supplied.evidenceMs) &&
          supplied.evidenceMs >= window.startMs && supplied.evidenceMs < window.endMs && usableFaceBox(supplied.faceBox, dimensions))) {
        return { ...window, status: "unresolved" };
      }
      const { left, top, right, bottom } = supplied.faceBox;
      return { ...window, status: "suggested", confidence: supplied.confidence, evidenceMs: supplied.evidenceMs,
        faceBox: { left, top, right, bottom } };
    });
  });
}

export const paintReady=()=>!!((process.env.STORYPILOT_INPAINT_URL || process.env.STORYPILOT_COMFY_URL) && process.env.STORYPILOT_INPAINT_CHECKPOINT);
export async function performLine({b,source,files}){
  const speed=integer(b.speed,65,150,"语速百分比")/100;
  const pitch=2**(integer(b.pitch,-5,5,"音高半音")/12);
  const gain=integer(b.gain,-12,6,"增益分贝");
  return temp(async dir=>{
    const out=join(dir,"performance.wav");
    const filters=["aresample=48000","asetrate="+Math.round(48000*pitch),"aresample=48000",
      "atempo="+Math.sqrt(speed/pitch),"atempo="+Math.sqrt(speed/pitch),"volume="+gain+"dB","alimiter=limit=0.98:level=false:latency=true"];
    await ff(["-i",files.path(source.filename),"-vn","-af",filters.join(","),"-ac","1","-c:a","pcm_s16le",out],dir);
    return boundedFile(out);
  });
}
export async function lipCandidate({b,shot,source,store,files}){
  requireValue(typeof b.voice==="string","请选择有已采用配音的对白");
  const [turn] = prepareDialogueCues([{lineId:b.lineId,voiceId:b.voice,startMs:b.startMs,faceBox:b.faceBox}],shot,source,store.media);
  return renderLipTurns({turns:[turn],trackFaces:Boolean(b.trackFace),source,files});
}

async function renderLipTurn(dir, video, dimensions, turn, files, trackFace) {
  await mkdir(join(dir,"temp"),{recursive:true});
  const duration=turn.voice.durationMs/1000, start=turn.startMs/1000;
  const clip=join(dir,"face.mp4"), wav=join(dir,"voice.wav"), out=join(dir,"synced.mp4");
  await ff(["-ss",String(start),"-i",video,"-t",String(duration),"-an","-vf","fps=30","-c:v","libx264",clip],dir);
  await ff(["-i",files.path(turn.voice.filename),"-ac","1","-ar","16000",wav],dir);
  let faceClip=clip,synced=out,track;
  const box=turn.faceBox;
  if (box && trackFace) {
    track=await trackBox(clip,box,dimensions.w,dimensions.h);
    faceClip=join(dir,"tracked.mp4");synced=join(dir,"tracked-result.mp4");
    await writeFile(join(dir,"crop.cmd"),trackCommands(track,"crop@face"));
    const p=track.positions[0];
    await ff(["-i",clip,"-vf","sendcmd=f=crop.cmd,crop@face="+track.width+":"+track.height+":"+p.x+":"+p.y,"-an","-c:v","libx264",faceClip],dir);
  }
  if (process.env.STORYPILOT_LIP_EXEC) {
    await exec(process.env.STORYPILOT_LIP_EXEC,[faceClip,wav,synced],{cwd:dir,timeout:480000,maxBuffer:4*1024*1024});
  } else {
    const faceArgs=track ? ["--box","0",String(track.height),"0",String(track.width)] :
      box ? ["--box",...["top","bottom","left","right"].map(key=>String(box[key]))] : [];
    await exec(process.env.STORYPILOT_LIP_PYTHON||"python3",[resolve(process.env.STORYPILOT_WAV2LIP_DIR,"inference.py"),
      "--checkpoint_path",resolve(process.env.STORYPILOT_WAV2LIP_CHECKPOINT),"--face",faceClip,"--audio",wav,"--outfile",synced,...faceArgs],
      {cwd:dir,timeout:480000,maxBuffer:4*1024*1024});
  }
  if (track) {
    await writeFile(join(dir,"overlay.cmd"),trackCommands(track,"overlay@face"));
    const p=track.positions[0];
    await ff(["-i",clip,"-i",synced,"-filter_complex","[0:v]sendcmd=f=overlay.cmd[whole];[1:v]scale="+track.width+":"+track.height+
      "[part];[whole][part]overlay@face="+p.x+":"+p.y+":shortest=1","-an","-c:v","libx264",out],dir);
  }
  const syncedDuration=Number((await probe(out)).find(stream=>stream.codec_type==="video")?.duration);
  requireValue(Number.isFinite(syncedDuration) && syncedDuration+0.12>=duration,"口型推理回片过短，请检查引擎");
  return ["-i",out,"-i",wav];
}

function soundFilters(turns, durationMs, hasAudio) {
  const format="aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
  const filters=[], pieces=[], gaps=[];
  let cursor=0;
  function addGap(endMs){
    if (endMs<=cursor) return;
    const label="gap"+gaps.length;
    gaps.push({label,startMs:cursor,endMs});
    pieces.push(label);
  }
  for (const [i,turn] of turns.entries()) {
    addGap(turn.startMs);
    const label="voice"+i;
    filters.push("["+(2*i+2)+":a:0]"+format+",apad,atrim=end_sample="+turn.voice.durationMs*48+",asetpts=PTS-STARTPTS["+label+"]");
    pieces.push(label);
    cursor=turn.endMs;
  }
  addGap(durationMs);
  if (gaps.length) {
    const source=hasAudio?"[0:a:0]":"anullsrc=r=48000:cl=stereo,";
    const selectors=gaps.map((_,i)=>"[bed"+i+"]");
    filters.push(source+format+",apad,atrim=end_sample="+durationMs*48+
      (gaps.length===1?selectors[0]:",asplit="+gaps.length+selectors.join("")));
    for (const [i,gap] of gaps.entries()) {
      filters.push(selectors[i]+"atrim=start_sample="+gap.startMs*48+":end_sample="+gap.endMs*48+",asetpts=PTS-STARTPTS["+gap.label+"]");
    }
  }
  filters.push(pieces.map(label=>"["+label+"]").join("")+"concat=n="+pieces.length+":v=0:a=1[a]");
  return filters;
}

async function renderLipTurns({turns,trackFaces,source,files}) {
  requireValue(lipReady(),"请配置本机口型推理服务，或导入已同步的镜头");
  const video=files.path(source.filename), dimensions=await size(video);
  for (const turn of turns) {
    const box=turn.faceBox;
    if (!box) continue;
    const min=trackFaces?4:1;
    integer(box.left,0,dimensions.w-min,"脸框左界");
    integer(box.top,0,dimensions.h-min,"脸框上界");
    integer(box.right,box.left+min,dimensions.w,"脸框右界");
    integer(box.bottom,box.top+min,dimensions.h,"脸框下界");
  }
  const hasAudio=(await probe(video)).some(stream=>stream.codec_type==="audio");
  return temp(async dir=>{
    const inputs=["-i",video], videoFilters=["[0:v]fps=30,setpts=PTS-STARTPTS[base0]"];
    for (const [i,turn] of turns.entries()) {
      inputs.push(...await renderLipTurn(join(dir,String(i)),video,dimensions,turn,files,trackFaces));
      const a=turn.startMs/1000,end=turn.endMs/1000,d=turn.voice.durationMs/1000;
      videoFilters.push("["+(2*i+1)+":v]scale="+dimensions.w+":"+dimensions.h+
        ",setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=1,trim=duration="+d+
        ",setpts=PTS-STARTPTS+"+a+"/TB[s"+i+"]");
      videoFilters.push("[base"+i+"][s"+i+"]overlay=eof_action=pass:enable='gte(t,"+a+")*lt(t,"+end+")'[base"+(i+1)+"]");
    }
    const result=join(dir,"candidate.mp4");
    const filters=[...videoFilters,...soundFilters(turns,source.durationMs,hasAudio)].join(";");
    await ff([...inputs,"-filter_complex",filters,"-map","[base"+turns.length+"]","-map","[a]",
      "-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac","-movflags","+faststart",result],dir);
    return boundedFile(result);
  });
}
export async function paintFrame({b,source,files}){
  requireValue(paintReady(),"请配置 ComfyUI 和局部重绘模型");
  const prompt=shortText(b.prompt,"修改要求",600,true),sourcePath=files.path(source.filename);
  const {w,h}=await size(sourcePath);
  const x=integer(b.rect?.x,0,w-1,"选区左侧"),y=integer(b.rect?.y,0,h-1,"选区顶部");
  const rw=integer(b.rect?.w,1,w-x,"选区宽度"),rh=integer(b.rect?.h,1,h-y,"选区高度");
  const base=(process.env.STORYPILOT_INPAINT_URL || process.env.STORYPILOT_COMFY_URL).replace(/\/$/,"");
  async function call(path,option){const r=await fetch(base+path,{...option,redirect:"error",signal:AbortSignal.timeout(30000)});if(!r.ok)throw Error("ComfyUI HTTP "+r.status);return r;}
  return temp(async dir=>{
    const mask=join(dir,"mask.png");
    const filter="[1:v]format=gray,drawbox=x="+x+":y="+y+":w="+rw+":h="+rh+":color=black:t=fill[m];[0:v][m]alphamerge[out]";
    await ff(["-i",sourcePath,"-f","lavfi","-i","color=white:s="+w+"x"+h,"-filter_complex",filter,"-map","[out]","-frames:v","1",mask],dir);
    const form=new FormData();form.append("image",new Blob([await readFile(mask)],{type:"image/png"}),randomUUID()+".png");
    const uploaded=await (await call("/upload/image",{method:"POST",body:form})).json();
    requireValue(typeof uploaded.name==="string","ComfyUI 上传失败");
    const node=(class_type,inputs)=>({class_type,inputs});
    const graph={1:node("CheckpointLoaderSimple",{ckpt_name:process.env.STORYPILOT_INPAINT_CHECKPOINT}),
      2:node("LoadImage",{image:[uploaded.subfolder,uploaded.name].filter(Boolean).join("/")}),
      3:node("CLIPTextEncode",{text:prompt,clip:["1",1]}),4:node("CLIPTextEncode",{text:"",clip:["1",1]}),
      5:node("VAEEncodeForInpaint",{pixels:["2",0],vae:["1",2],mask:["2",1],grow_mask_by:6}),
      6:node("KSampler",{model:["1",0],positive:["3",0],negative:["4",0],latent_image:["5",0],seed:Math.floor(Math.random()*2**30),steps:24,cfg:7,sampler_name:"euler",scheduler:"normal",denoise:1}),
      7:node("VAEDecode",{samples:["6",0],vae:["1",2]}),8:node("SaveImage",{images:["7",0],filename_prefix:"storypilot-edit"})};
    const job=await (await call("/prompt",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({prompt:graph,client_id:randomUUID()})})).json();
    requireValue(typeof job.prompt_id==="string","局部重绘未受理");
    const until=Date.now()+300000;
    while(Date.now()<until){
      const history=await (await call("/history/"+encodeURIComponent(job.prompt_id))).json(),record=history[job.prompt_id];
      if(record?.status?.status_str==="error")throw Error("局部重绘工作流失败");
      const image=record?.outputs?.["8"]?.images?.[0];if(image){
        const q=new URLSearchParams({filename:image.filename,subfolder:image.subfolder||"",type:"output"});
        const path=join(dir,"model.png");await writeFile(path,await limitedBytes((await call("/view?"+q)).body,mediaLimit));
        const out=join(dir,"result.png");
        await ff(["-i",sourcePath,"-i",path,"-filter_complex","[1:v]scale="+w+":"+h+",format=rgba,crop="+rw+":"+rh+":"+x+":"+y+"[p];[0:v]format=rgba[bg];[bg][p]overlay="+x+":"+y+":format=rgb","-frames:v","1",out],dir);
        return boundedFile(out);
      }
      await new Promise(r=>setTimeout(r,700));
    }
    throw Error("重绘等候超时，请检查本机工作流");
  });
}

async function probe(path){
  const {stdout}=await exec(process.env.STORYPILOT_FFPROBE||"ffprobe",["-v","error","-show_entries","stream=codec_type,width,height,duration","-of","json",path],{timeout:10000});
  return JSON.parse(stdout).streams;
}
export async function spliceTake({source,patch,startMs,endMs,mode,patchStartMs=0}){
  const original=await probe(source),replacement=await probe(patch),video=original.find(s=>s.codec_type==="video");
  const duration=Number(video?.duration);
  requireValue(Number.isFinite(duration)&&duration>0,"无法读取原片时长");
  integer(startMs,0,Math.round(duration*1000)-1,"起点");integer(endMs,startMs+1,Math.round(duration*1000),"终点");
  requireValue(["video","audio","both"].includes(mode),"请选择替换画面、声音或两者");
  const sec=(endMs-startMs)/1000,a=startMs/1000,z=endMs/1000;
  const filters=[],maps=[];
  if(mode!=="audio"){
    const v=replacement.find(s=>s.codec_type==="video");
    requireValue(v && Number(v.duration)+0.034>=sec+patchStartMs/1000,"替换画面时长不足");
    filters.push("[1:v]trim=start="+patchStartMs/1000+":duration="+sec+",setpts=PTS-STARTPTS,fps=30,scale="+video.width+":"+video.height+",setsar=1,tpad=stop_mode=clone:stop_duration=0.1,setpts=PTS+"+a+"/TB[p]",
      "[0:v]fps=30[v0];[v0][p]overlay=eof_action=pass:enable='gte(t,"+a+")*lt(t,"+z+")'[v]");
    maps.push("-map","[v]","-c:v","libx264","-crf","17","-pix_fmt","yuv420p");
  }else maps.push("-map","0:v:0","-c:v","copy");
  if(mode==="video")maps.push("-map","0:a:0?","-c:a","copy");
  else{
    const audio=replacement.find(s=>s.codec_type==="audio");
    requireValue(audio && Number(audio.duration)+0.03>=sec+patchStartMs/1000,"替换音轨缺失或过短");
    if(original.some(s=>s.codec_type==="audio"))filters.push("[0:a]aresample=48000,apad,atrim=duration="+duration+",volume=0:enable='gte(t,"+a+")*lt(t,"+z+")'[bed]");
    else filters.push("anullsrc=r=48000:cl=stereo,atrim=duration="+duration+"[bed]");
    filters.push("[1:a]atrim=start="+patchStartMs/1000+":duration="+sec+",asetpts=PTS-STARTPTS,aresample=48000,adelay="+startMs+":all=1[voice]","[bed][voice]amix=inputs=2:duration=first:normalize=0[a]");
    maps.push("-map","[a]","-c:a","aac");
  }
  return temp(async dir=>{const out=join(dir,"edit.mp4");await ff(["-i",source,"-i",patch,"-filter_complex",filters.join(";"),...maps,"-t",String(duration),"-movflags","+faststart",out],dir);return boundedFile(out);});
}
export async function finishTake(path){
  return temp(async dir=>{const out=join(dir,"master.mp4");
    await ff(["-i",path,"-map","0:v:0","-map","0:a:0?","-vf","scale='if(gte(iw,ih),-2,1080)':'if(gte(iw,ih),1080,-2)':flags=lanczos","-c:v","libx264","-crf","17","-c:a","copy","-movflags","+faststart",out],dir);
    return boundedFile(out);
  });
}
export async function inspectAV(path,windows){
  const streams=await probe(path),audio=streams.some(s=>s.codec_type==="audio");
  const {stderr}=await exec(process.env.STORYPILOT_FFMPEG||"ffmpeg",["-nostdin","-hide_banner","-loglevel","info","-i",path,"-vf","freezedetect=n=-55dB:d=0.7,blackdetect=d=0.18:pix_th=0.05",...(audio?["-af","silencedetect=n=-42dB:d=0.20"]:[]),"-f","null","-"],{timeout:120000,maxBuffer:4*1024*1024});
  const findings=[];
  for(const m of stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g))findings.push({kind:"黑场",startMs:Math.round(+m[1]*1000),endMs:Math.round(+m[2]*1000)});
  for(const m of stderr.matchAll(/freeze_start: ([\d.]+)/g))findings.push({kind:"画面静止",startMs:Math.round(+m[1]*1000)});
  const silence=[],length=Number(streams.find(s=>s.codec_type==="video")?.duration)*1000;
  let start=null;for(const m of stderr.matchAll(/silence_(start|end): ([\d.]+)/g)){if(m[1]==="start")start=+m[2]*1000;else if(start!==null){silence.push([start,+m[2]*1000]);start=null;}}
  if(start!==null)silence.push([start,length]);if(!audio)silence.push([0,length]);
  for(const w of windows){const quiet=silence.reduce((s,[a,z])=>s+Math.max(0,Math.min(w.endMs,z)-Math.max(w.startMs,a)),0);
    if(quiet>150 && quiet>0.55*(w.endMs-w.startMs))findings.push({...w,kind:"对白时段大部分无声"});}
  return {audio,windows:windows.length,findings:findings.slice(0,150)};
}
export async function dialogueEnsemble({turns,source,files}){
  return renderLipTurns({turns,trackFaces:true,source,files});
}

export async function renderReference(scene,durationMs){
  const {sceneSVG}=await import("./virtual-set.mjs");
  const duration=Math.min(durationMs/1000,30),frames=Math.ceil(duration*12);
  return temp(async dir=>{
    for(let i=0;i<frames;i++)await writeFile(join(dir,"s"+String(i).padStart(4,"0")+".svg"),sceneSVG(scene,i/Math.max(1,frames-1)));
    const out=join(dir,"reference.mp4");await ff(["-framerate","12","-i","s%04d.svg","-c:v","libx264","-pix_fmt","yuv420p","-movflags","+faststart",out],dir);return boundedFile(out);
  });
}
