import {readFile} from "node:fs/promises";
import {limitedBytes,mediaLimit} from "./media.mjs";
const root="https://api.ltx.io";
export function ltxRetake(key=process.env.STORYPILOT_LTX_KEY,request=fetch){
  async function call(url,options={}){
    const r=await request(url,{redirect:"error",signal:AbortSignal.timeout(90000),...options});
    if(!r.ok){const err=Error("LTX 请求失败 HTTP "+r.status);err.definitive=r.status>=400&&r.status<500&&![408,429].includes(r.status);throw err;}return r;
  }
  const auth={Authorization:"Bearer "+key},job=id=>call(root+"/v2/retake/"+encodeURIComponent(id),{headers:auth}).then(r=>r.json());
  const signed=url=>{if(new URL(url).protocol!=="https:")throw Error("无效的 LTX 媒体地址");return url;};
  return {id:"ltx:retake-v2",ready:Boolean(key),reportsSubmission:true,pollIntervalMs:2500,
    async submit({retake},refs,onSubmit){
      const u=await (await call(root+"/v1/upload",{method:"POST",headers:auth})).json();
      await call(signed(u.upload_url),{method:"PUT",headers:{...u.required_headers,"Content-Type":"video/mp4"},body:await readFile(refs[0].path)});
      onSubmit();const j=await (await call(root+"/v2/retake",{method:"POST",headers:{...auth,"Content-Type":"application/json"},
        body:JSON.stringify({video_uri:u.storage_uri,prompt:retake.prompt,start_time:retake.startMs/1000,duration:(retake.endMs-retake.startMs)/1000,
          mode:{video:"replace_video",audio:"replace_audio",both:"replace_audio_and_video"}[retake.mode]})})).json();
      if(!j.id)throw Error("LTX 未返回受理编号");return j.id;
    },
    async status(id){const j=await job(id);return {status:j.status==="completed"?"succeeded":j.status==="failed"?"failed":"running",error:j.error?.message};},
    async download(id){const j=await job(id);return limitedBytes((await call(signed(j.result.video_url))).body,mediaLimit);}
  };
}
