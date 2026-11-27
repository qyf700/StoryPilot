// Semantic event templates are labelled when authored; labels do not come from the planner.
const types=[
 {name:"双人同框",variant:"两个角色同时入画时能不能分清",yes:["两位证人并肩入画","两人的身影挤在同一扇窗里","姐姐和弟弟肩并肩站着"],no:"墙上贴着‘双人同框’海报，现场无人"},
 {name:"对白衔接",variant:"一问一答剪起来是否连贯",yes:["隔墙传来交替对白","电话两端分别发问和回答","隔门传出接连的问答"],no:"空桌上摊着写有‘对白’的排练表"},
 {name:"道具交接",variant:"物件究竟在哪一刻转到另一只手",yes:["手部特写：一人接过信物","两只手交换手中的物品","只拍手，盒子从掌心滑进另一只手"],no:"镜头扫过写着‘交接’的空柜台"},
 {name:"闪回换装",variant:"能不能看出已回到过去的装束",yes:["闪回到旧居的冬日造型","镜头回到十年前，衣服换为旧校服","画面叠回童年，那人穿着当年的校服"],no:"镜头只拍一张写着‘闪回’的便签"},
 {name:"侧脸多角度",variant:"人物转过头后轮廓是否清楚",yes:["一束光照亮侧脸","镜头从正面绕到耳际","人物转过头，只剩轮廓留在灯下"],no:"陈列架上标有‘侧脸’，镜头里没有人物"},
 {name:"道具",variant:"那件关键物品在画面里是否清晰",yes:["特写停在物品磨损的边缘","人物将物品举到灯下","镜头停在桌面上的物品"],no:"展柜空着，只有物品的旧价签"}
];
const places=["票房","厨房","书库","隧道","渡口","机房","茶馆","月台","旧剧院","花店","邮局","问询处","照相馆","渡轮","候诊室","修表铺","滑冰场","旧仓库","画室","车库"];
const props=["铜钥匙","旧船票","银手镯","红信封","木口哨","怀表","门牌","琴谱","黑胶唱片","车票夹","借书证","徽章"];
const neutral=["镜头停在空凳上","窗帘缓缓落下","灯泡忽明忽暗","墙上的影子拉长","过道空无一人"];
export const catalog={types,places,props,neutral};
export function randomFrom(seed){
  let state=seed>>>0;
  return limit=>{state=(Math.imul(1664525,state)+1013904223)>>>0;return Math.floor(state*limit/4294967296);};
}
export function *boards(count,seed){
  const rand=randomFrom(seed),pick=arr=>arr[rand(arr.length)];
  for(let n=0;n<count;n++){
    const targets=[rand(types.length)]; targets.push((targets[0]+1+rand(types.length-1))%types.length);
    const place=pick(places),prop=pick(props);
    const goals=[0,1].map(mode=>"请核对"+targets.map(k=>k===5?(mode?"请确认"+prop+"的外观":prop):types[k][mode?"variant":"name"]).join("，以及"));
    const slots=Array.from({length:8+rand(5)},(_,i)=>i);
    for(let i=slots.length-1;i>0;i--){const j=rand(i+1);[slots[i],slots[j]]=[slots[j],slots[i]];}
    const shots=slots.map((slot,i)=>{
      // Two positive shots per target, plus independent negative, distractor and missing-input cases.
      const events=slot<4?[targets[slot%2]]:rand(3)===0?[rand(types.length)]:[];
      if(slot>3 && events.length && rand(4)===0){
        const other=rand(types.length);if(!events.includes(other))events.push(other);
      }
      const foil=slot===4||(!events.length && rand(4)===0);
      const desc=events.length?events.map(k=>pick(types[k].yes)).join("。"):foil?types[pick(targets)].no:pick(neutral);
      const shot={action:place+"。"+desc.replaceAll("物品",prop),price:25+5*rand(12),
        gold:targets.flatMap((k,index)=>events.includes(k)?[index]:[])};
      if(events.includes(0) && rand(4)!==0)shot.cast=true;
      if(events.includes(1) && rand(4)!==0)shot.lines=true;
      if(events.includes(4) && rand(2)===0)shot.angles=true;
      if(events.includes(5))shot.prop=prop;
      if(i>0 && rand(10)===0)shot.block=pick(["review","missing","unknown"]);
      return shot;
    });
    yield {id:"s"+String(n+1).padStart(5,"0"),goals,shots};
  }
}
