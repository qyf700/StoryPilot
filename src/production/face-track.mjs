import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {integer,requireValue} from "../validation.mjs";
const exec=promisify(execFile);
export async function trackBox(clip,box,w,h){
  const left=integer(box.left,0,w-4,"脸框左界"),top=integer(box.top,0,h-4,"脸框上界");
  const width=2*Math.floor((integer(box.right,left+4,w,"脸框右界")-left)/2);
  const height=2*Math.floor((integer(box.bottom,top+4,h,"脸框下界")-top)/2);
  const sw=Math.min(160,w),sh=2*Math.max(1,Math.round(Math.min(320,h*sw/w)/2));
  const {stdout}=await exec(process.env.STORYPILOT_FFMPEG||"ffmpeg",["-nostdin","-loglevel","error","-i",clip,"-an","-vf","fps=5,scale="+sw+":"+sh+",format=gray","-f","rawvideo","pipe:1"],{encoding:"buffer",timeout:45000,maxBuffer:40e6});
  const stride=sw*sh;
  requireValue(stdout.length>=stride,"无法跟踪脸框");
  let x=Math.round(left*sw/w),y=Math.round(top*sh/h);
  const bw=Math.max(2,Math.floor(width*sw/w)),bh=Math.max(2,Math.floor(height*sh/h));
  const positions=[{t:0,x:left,y:top}];
  let lastMatched=0, missed=0;
  for(let at=stride;at+stride<=stdout.length;at+=stride){
    let best=Infinity,nx=x,ny=y;
    for(let dy=-4;dy<=4;dy++)for(let dx=-4;dx<=4;dx++){
      if(x+dx<0||y+dy<0||x+dx+bw>sw||y+dy+bh>sh)continue;
      let error=0,n=0;
      for(let py=1;py<Math.max(2,Math.floor(bh*.66));py+=2)for(let px=1;px<bw;px+=2){
        const i=(y+py)*sw+x+px;
        error+=Math.abs(stdout[lastMatched+i]-stdout[at+i+dy*sw+dx]);n++;
      }
      const score=error/Math.max(1,n)+(Math.abs(dx)+Math.abs(dy))*.45;
      if(score<best){best=score;nx=x+dx;ny=y+dy;}
    }
    if (best >= 35) {
      // Keep comparing to the last reliable region so an occluder does not
      // become the reference on the next sample.
      requireValue(++missed < 3, "无法持续跟踪说话人脸框，请缩短时段或重新框选");
      continue;
    }
    missed=0; lastMatched=at; x=nx; y=ny;
    const next={t:at/stride/5,x:Math.max(0,Math.min(w-width,2*Math.round(x*w/sw/2))),y:Math.max(0,Math.min(h-height,2*Math.round(y*h/sh/2)))};
    if(next.x!==positions.at(-1).x||next.y!==positions.at(-1).y)positions.push(next);
  }
  return {width,height,positions};
}
export function trackCommands(track,filter){
  return track.positions.map(p=>p.t.toFixed(3)+" "+filter+" x "+p.x+", "+filter+" y "+p.y+";").join("\n");
}
