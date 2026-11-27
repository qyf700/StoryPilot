import {Problem} from "../validation.mjs";

// Text markers supplement speaker, cast and reference bindings on the saved shot.
const checks = [
  ["多人同镜", /多人|双人|两人|两位|相似角色|同框|对手戏|two[- ]shot|lookalike|肩并肩|并肩|并排(?:站|坐|走)|(?:一起|一同|同时)(?:入画|出镜|出现在画面)|站在同一画面/i,
    (r,e)=>(r.assetIds??[]).filter(id=>e.assets[id]?.category==="character").length>=2],
  ["对白衔接", /对话|对白|正反打|对口型|lip.sync|dialogue/i,
    r=>new Set((r.lines??[]).map(line=>line.speakerAssetId)).size>=2],
  ["动作与道具交接", /交接(?!班)|递给|递出|接过|交还|抢过|换手|hand.?off|(?:放|塞|交|递|传|移|转|落|滑)(?:进|到|入|至|给)[^，。！？；]{0,8}(?:手中|手里|手上|掌心|只手)|(?:到了?|转到|递到)(?:谁|哪一只|另一只)手|谁接走/i],
  ["时空与造型变化", /闪回|回忆段|换装|变装|换景|造型切换|flashback|costume change/i],
  ["角色多角度", /多角度|侧脸|背影|转身露|侧面特写|profile shot/i, r=>r.useCharacterAngles===true]
];

// Quoted lettering and explicit negative directions do not describe a filmed action.
function withoutExcludedActions(text) {
  return text.replace(/(?:不要|没有|禁止|未曾|并未|避免|不再|不必)(?:让)?(?:两人|两位角色)?(?:同框|交接|并肩|递给|交还)/gu," ");
}

function visibleAction(text) {
  const scene=text.replace(/(?:写着|写有|印着|标有|标着|印有|写下|贴着|贴有)\s*[“「『‘"][^”」』’"\n]{0,100}[”」』’"]/gu," ");
  return withoutExcludedActions(scene);
}

export function quoteMinor(costs) {
  return costs.reduce((sum,{quote})=>sum+Math.ceil(quote.amount*100-1e-8),0);
}

// Combine quantities before rounding, as the actual media quote bills each kind separately.
function pairMinor(a,b) {
  const kinds=new Map();
  for(const {kind,quote} of [...a.costs,...b.costs]){
    const quantity=(kinds.get(kind)?.quantity??0)+quote.quantity;
    kinds.set(kind,{quantity,amount:Number((quantity*quote.unitPrice).toFixed(6))});
  }
  return quoteMinor(Array.from(kinds.values(),quote=>({quote})));
}

function better(rank,best){
  if(!best)return true;
  for(let i=0;i<rank.length;i++)if(rank[i]!==best[i])return rank[i]>best[i];
  return false;
}

export function selectPilot(episode,goal,budget,preview,targetsOnly=false) {
  const requested=withoutExcludedActions(goal);
  const wanted=new Set(checks.filter(([,pattern])=>pattern.test(requested)).map(([label])=>label));
  const named=new Map(Object.values(episode.assets)
    .filter(asset=>asset.name && goal.includes(asset.name))
    .map(asset=>[asset.id,"目标素材："+asset.name]));
  for(const label of named.values())wanted.add(label);
  const stopped=reason=>({shots:[],matches:[],costMinor:0,reason});
  if(targetsOnly && !wanted.size)return stopped("未识别到可核对的目标。请明确动作、同场人物、造型或已绑定的素材。");
  const eligible=[];
  let firstBlock, best;
  for(const [index,id] of episode.order.entries()){
    const r=episode.shots[id].revisions.at(-1);
    const quote=preview({...episode,order:[id]});
    const blocked=quote.blockers[0]?.reason || quote.review[0]?.reason ||
      (quote.costs.some(c=>c.quote.status!=="estimated") && "存在未配置单价的媒体步骤");
    if(blocked){firstBlock??=blocked;continue;}
    const text=[r.title,r.action,r.framePrompt,r.videoPrompt,r.framing].filter(Boolean).map(visibleAction).join("。");
    const reasons=checks.filter(([,pattern,bound])=>pattern.test(text)||bound?.(r,episode)).map(([label])=>label);
    for(const asset of new Set([...(r.assetIds??[]),...(r.lines??[]).map(line=>line.speakerAssetId)])){
      if(named.has(asset))reasons.push(named.get(asset));
    }
    if(targetsOnly && !reasons.some(reason=>wanted.has(reason)))continue;
    eligible.push({id,number:index+1,title:r.title,reasons,costs:quote.costs});
  }
  function consider(shots,costMinor){
    if(costMinor>budget)return;
    const covered=new Set(shots.flatMap(s=>s.reasons));
    const matches=[...covered].filter(label=>wanted.has(label));
    const rank=targetsOnly ? [matches.length,-costMinor,-shots.length] : [matches.length,covered.size,shots.length,-costMinor];
    // Enumeration order breaks equal-score and equal-cost ties by storyboard order.
    if(better(rank,best?.rank))best={shots,rank,costMinor,matches};
  }
  for(const [i,a] of eligible.entries()){
    consider([a],quoteMinor(a.costs));
    for(let j=i+1;j<eligible.length;j++)consider([a,eligible[j]],pairMinor(a,eligible[j]));
  }
  if(!best && targetsOnly)return stopped(eligible.length?"命中目标的镜头超过剩余预算，请调整预算或镜头。":"就绪镜头中没有命中目标的候选，请核对分镜动作、素材绑定和报价。");
  if(!best)throw new Problem(409,"pilot_unavailable",eligible.length?"剩余媒体预算不足，无法安排单镜试拍":firstBlock??"请先采用一份分镜");
  return {shots:best.shots.map(({costs,...shot})=>shot),matches:best.matches,costMinor:best.costMinor};
}
