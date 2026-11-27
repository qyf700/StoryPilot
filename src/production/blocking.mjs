import {integer,requireValue,shortText} from "../validation.mjs";

const text=(value,label,max=250)=>shortText(value??"",label,max);
export function blocking(input){
  const inputActors=input.actors??[];
  requireValue(Array.isArray(inputActors)&&inputActors.length<=8,"每镜最多八个人物或道具");
  const point=v=>integer(v,0,100,"画幅内位置");
  const actors=inputActors.map(a=>({name:shortText(a.name,"人物或道具",60,true),
    x:point(a.x),y:point(a.y),endX:point(a.endX),endY:point(a.endY)}));
  requireValue(new Set(actors.map(a=>a.name)).size===actors.length,"同一镜头请使用不同的主体名称");
  const movement=["固定","推近","拉远","左移","右移"].includes(input.movement)?input.movement:"固定";
  return {movement,scene:shortText(input.scene,"场次",80,true),camera:text(input.camera,"机位与运动"),
    action:text(input.action,"动作与视线"),actors,facts:text(input.facts,"道具与服装状态",500),
    inherited:input.inherited??null};
}
export function stagingPrompt(e,shotId){
  const b=e.staging?.[shotId];if(!b)return "";
  const previous=e.staging[e.order[e.order.indexOf(shotId)-1]];
  const positions=actors=>actors.map(a=>a.name+"("+a.x+","+a.y+")→("+a.endX+","+a.endY+")").join("；");
  return ["场次 "+b.scene,"机位 "+b.camera+" · "+(b.movement??"固定"),"动作与视线 "+b.action,"开始至结束位置（画幅百分比）"+positions(b.actors),
    b.facts && "状态 "+b.facts,b.inherited && "已引用场记 "+b.inherited.text,
    previous?.scene===b.scene && "接上镜末位 "+previous.actors.map(a=>a.name+"("+a.endX+","+a.endY+")").join("；")+" "+previous.facts].filter(Boolean).join("\n");
}
