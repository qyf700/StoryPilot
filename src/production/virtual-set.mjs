import {integer,items,requireValue,shortText} from "../validation.mjs";
const clamp=(v,low,high)=>Math.min(high,Math.max(low,v));
const blend=(a,b,t)=>a+(b-a)*t;
function point(v){
  return {x:integer(v?.x,-500,500,"水平位置"),z:integer(v?.z,-300,800,"景深")};
}
export function stageSet(v){
  const subject=a=>({name:shortText(a.name,"主体",50,true),kind:["人","道具"].includes(a.kind)?a.kind:"人",
    pose:["站立","坐下","抬手"].includes(a.pose)?a.pose:"站立",start:point(a.start),end:point(a.end)});
  const subjects=items(v.subjects,8,"主体").map(subject);requireValue(subjects.length,"至少添加一个主体");
  const camera=c=>({...point(c),yaw:integer(c.yaw,-150,150,"水平转角"),height:integer(c.height,30,300,"机位高度"),lens:integer(c.lens,18,100,"焦距")});
  return {subjects,from:camera(v.from),to:camera(v.to)};
}
export function sceneSVG(scene,t){
  const c=Object.fromEntries(Object.keys(scene.from).map(k=>[k,blend(scene.from[k],scene.to[k],t)]));
  const angle=c.yaw*Math.PI/180;
  function project(x,y,z){
    const dx=x-c.x,dz=z-c.z,d=dx*Math.sin(angle)+dz*Math.cos(angle);
    const focal=320*c.lens/36;
    return {x:160+focal*(dx*Math.cos(angle)-dz*Math.sin(angle))/Math.max(10,d),y:240+focal*(c.height-y)/Math.max(10,d),d,scale:focal/Math.max(10,d)};
  }
  const names=["#51d2c4","#f6b36b","#83a9fc","#db91cd"];
  const shapes=scene.subjects.map((a,i)=>{
    const p=project(blend(a.start.x,a.end.x,t),0,blend(a.start.z,a.end.z,t));if(p.d<10)return {d:p.d,svg:""};
    const h=a.pose==="坐下"?105:165,arm=a.pose==="抬手"?-135:-68;
    const shape=a.kind==="道具"?'<rect x="-22" y="-44" width="44" height="44"/>':'<circle cy="'+(-h+15)+'" r="15"/><path d="M0 '+(-h+29)+' V-55 M0 '+(-h+45)+' L-31 '+arm+' M0 '+(-h+45)+' L29 -64 M0 -55 L-22 0 M0 -55 L25 0" stroke-width="12" fill="none" stroke-linecap="round"/>';
    return {d:p.d,svg:'<g fill="'+names[i%4]+'" stroke="'+names[i%4]+'" transform="translate('+p.x+' '+p.y+') scale('+clamp(p.scale,.02,24)+')">'+shape+'</g>'};
  }).sort((a,b)=>b.d-a.d);
  return '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480"><rect width="320" height="480" fill="#1b2737"/><rect y="240" width="320" height="240" fill="#354a51"/>'+shapes.map(s=>s.svg).join("")+'</svg>';
}
