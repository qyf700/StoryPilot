import {createHash} from "node:crypto";
import {mkdir,open,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {selectPilot} from "../../src/production/pilot-selection.mjs";
import curated from "./curated.mjs";
import {boards} from "./synthetic.mjs";

const output=process.argv[2]??"pilot-eval";
const count=Number(process.argv[3]??10000),seed=Number(process.argv[4]??20261126);
if(!Number.isSafeInteger(count)||count<1||count>100000||!Number.isSafeInteger(seed))throw Error("usage: node evaluation/pilot/run.mjs OUTPUT [boards 1..100000] [integer seed]");
await mkdir(output,{recursive:true});
const data=await open(join(output,"boards.jsonl"),"w"), traces=await open(join(output,"decisions.jsonl"),"w");
const digest=createHash("sha256"),seen=new Set(),cases={};
const file=async(name,value)=>writeFile(join(output,name),JSON.stringify(value,null,2)+"\n");
const targetsOnly=process.argv.includes("--targets-only");
const budgets=[0,50,90,140], policies=["order","lexical","production","textOnly","oracle"];
function prepare(shots,drop){
  const assets={a:{id:"a",category:"character",name:"甲"},b:{id:"b",category:"character",name:"乙"}};
  const e={assets,shots:{},order:shots.map((_,i)=>String(i+1))}, quotes={};
  shots.forEach((s,i)=>{
    const id=e.order[i];
    if(s.prop)assets[s.prop]={id:s.prop,name:s.prop,category:"prop"};
    e.shots[id]={revisions:[{title:"第"+id+"镜",action:s.action,
      assetIds:drop?[]:[...(s.cast?["a","b"]:[]),...(s.prop?[s.prop]:[])],
      lines:!drop&&s.lines?[{speakerAssetId:"a"},{speakerAssetId:"b"}]:[],useCharacterAngles:!drop&&s.angles}]};
    quotes[id]={blockers:s.block==="missing"?[{reason:"缺素材"}]:[],review:s.block==="review"?[{reason:"待确认"}]:[],
      costs:[{kind:"frame",quote:{status:s.block==="unknown"?"unknown":"estimated",quantity:s.price,unitPrice:0.01,amount:s.price/100}}]};
  });
  return [e,({order:[id]})=>quotes[id]];
}
const gram=text=>new Set([...text.matchAll(/(?=([\p{L}\p{N}]{2}))/gu)].map(m=>m[1]));
function options(shots,budget){
  const available=shots.map((s,i)=>i).filter(i=>!shots[i].block&&shots[i].price<=budget);
  const opts=[[]];
  for(const [k,i] of available.entries()){
    opts.push([i]);for(const j of available.slice(k+1))if(shots[i].price+shots[j].price<=budget)opts.push([i,j]);
  }return opts;
}
const score=(ids,shots)=>new Set(ids.flatMap(i=>shots[i].gold)).size;
function best(opts,rank){
  let highest=-Infinity,pick=[];
  for(const ids of opts){const value=rank(ids);if(value>highest){highest=value;pick=ids;}}
  return pick;
}
function decide(parts,goal,budget){
  try{return selectPilot(parts[0],goal,budget,parts[1],targetsOnly);}
  catch(e){if(e.code==="pilot_unavailable")return {shots:[],matches:[],reason:e.message};throw e;}
}
function group(key){return cases[key]??={cases:0,possible:0,goals:0,infeasible:0,paraphrasePairs:0,changedChoice:0,lossOnParaphrase:0,win:0,tie:0,loss:0,policies:Object.fromEntries(policies.map(p=>[p,{hits:0,full:0,optimal:0,violations:0,correctStop:0,missedAll:0}]))};}
async function runSet(name,corpus){
  const storyDiff=[],failures=[];
  for(const board of corpus){
    const {id,goals,shots}=board;
    const json=JSON.stringify(board)+"\n";digest.update(json);await data.write(json);
    const signature=createHash("sha256").update(JSON.stringify([goals,shots.map(({gold,...s})=>s)])).digest("hex");
    if(seen.has(signature))throw Error("duplicate board "+id);seen.add(signature);
    if(goals.length!==2||![0,1].every(k=>shots.some(s=>s.gold.includes(k))))throw Error("missing label "+id);
    const prod=prepare(shots,false),textOnly=prepare(shots,true);
    const all=group(name),story={advantage:0,opportunity:0,plain:{advantage:0,opportunity:0}};let buffered="";
    for(const budget of budgets){
      const opts=options(shots,budget), oracle=best(opts,ids=>score(ids,shots)),possible=score(oracle,shots);
      let first;
      for(const [v,goal] of goals.entries()){
        const keys=[all,group(name+"/"+(v?"paraphrase":"standard")),group(name+"/budget-"+budget)];
        const target=gram(goal);
        const tokens=shots.map(s=>[...gram(s.action)].filter(x=>target.has(x)));
        const lexical=best(opts,ids=>new Set(ids.flatMap(i=>tokens[i])).size*10+ids.length);
        const order=best(opts,ids=>ids.length);
        const decision=decide(prod,goal,budget);
        const numbers=plan=>plan.shots.map(s=>s.number-1);
        const picked={order,lexical,production:numbers(decision),textOnly:numbers(decide(textOnly,goal,budget)),oracle};
        const hits=score(picked.production,shots),lexHits=score(lexical,shots);
        if(possible){
          story.advantage+=hits-lexHits;story.opportunity+=possible;
          if(v){story.plain.advantage+=hits-lexHits;story.plain.opportunity+=possible;}
        }
        for(const g of keys){
          g.cases++;g.possible+=possible;if(possible)g.goals+=2;if(opts.length===1)g.infeasible++;
          if(possible)g[hits>lexHits?"win":hits<lexHits?"loss":"tie"]++;
          for(const [p,ids] of Object.entries(picked)){
            const m=g.policies[p],h=score(ids,shots);
            if(ids.length>2||new Set(ids).size!==ids.length||ids.some(i=>!shots[i]||shots[i].block)||ids.reduce((s,i)=>s+shots[i].price,0)>budget)m.violations++;
            m.hits+=h;if(possible){if(h===2)m.full++;if(h===possible)m.optimal++;if(!h)m.missedAll++;}
            if(!ids.length&&opts.length===1)m.correctStop++;
          }
          if(first&&possible){g.paraphrasePairs++;if(first.ids.join()!==picked.production.join())g.changedChoice++;if(hits<first.hits)g.lossOnParaphrase++;}
        }
        if(name==="curated"&&possible&&hits<possible&&failures.length<18)failures.push({id,goal,budget,picked:picked.production.map(i=>i+1),hits,possible,oracle:oracle.map(i=>i+1)});
        if(!v)first={ids:picked.production,hits};
        const outcome=opts.length===1?"no_feasible_shot":!possible?"no_reachable_goal":hits===possible?"optimal":decision.matches.length?"miss_with_matching_rule":"miss_without_matching_rule";
        buffered+=JSON.stringify({set:name,id,wording:v?"paraphrase":"standard",budget,possible,outcome,
          evidence:{matched:decision.matches,reasons:decision.shots.map(s=>s.reasons),blocked:decision.reason},
          decisions:Object.fromEntries(Object.entries(picked).map(([p,ids])=>[p,{shots:ids.map(i=>i+1),hits:score(ids,shots),cost:ids.reduce((s,i)=>s+shots[i].price,0)}]))})+"\n";
      }
    }
    await traces.write(buffered);storyDiff.push(story);
  }
  return {storyDiff,failures};
}
const a=await runSet("curated",curated),b=await runSet("synthetic",boards(count,seed));
await Promise.all([data.close(),traces.close()]);
// Resample whole storyboards, preserving correlated budgets and paraphrases within each draw.
function interval(rows){
  let state=846211,dist=[];const r=()=>{state=(Math.imul(1664525,state)+1013904223)>>>0;return state/4294967296;};
  for(let i=0;i<1000;i++){let n=0,d=0;for(let j=0;j<rows.length;j++){const s=rows[Math.floor(r()*rows.length)];n+=s.advantage;d+=s.opportunity;}if(d)dist.push(100*n/d);}
  dist.sort((a,b)=>a-b);return [dist[Math.floor(.025*dist.length)],dist[Math.min(dist.length-1,Math.floor(.975*dist.length))]];
}
const report={version:1,...(targetsOnly&&{targetsOnly}),seed,budgets,uniqueBoards:seen.size,sha256:digest.digest("hex"),curated:curated.length,synthetic:count,
  groups:cases,pairedGainVsLexical95pp:{curated:interval(a.storyDiff),synthetic:interval(b.storyDiff),
    syntheticParaphrase:interval(b.storyDiff.map(row=>row.plain))},exampleMisses:a.failures};
await file("pilot-summary.json",report);
console.log(JSON.stringify({uniqueBoards:report.uniqueBoards,sha256:report.sha256,curated:cases.curated,synthetic:cases.synthetic,ci:report.pairedGainVsLexical95pp}));
if(Object.values(cases).some(g=>g.policies.production.violations||g.infeasible!==g.policies.production.correctStop))process.exitCode=1;
