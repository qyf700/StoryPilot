import { readFile } from "node:fs/promises";
const paths=process.argv.slice(2);
if(!paths.length)throw Error("请传入一个或多个从项目验收面板下载的 JSON");
const reports=new Map();
for(const path of paths){
  const report=JSON.parse(await readFile(path,"utf8"));
  if(!report.projectId || !Array.isArray(report.records) || !Array.isArray(report.films) || !Array.isArray(report.ledger))
    throw Error("验收记录格式无效 "+path);
  if(reports.has(report.projectId))throw Error("同一项目只能提供一份最新导出 "+path);
  reports.set(report.projectId,report);
}
const trials=new Map(), pairs=new Map(), projects=[];
for(const r of reports.values()){
  const realBills=r.ledger.filter(x=>x.actualMinor!==null && x.actualMinor!==undefined && x.reference);
  const latest=new Map();
  for(const x of r.records){
    const key=JSON.stringify([x.type,x.person,x.filmId,x.shotId,x.round,x.platform,x.fixture,x.viewport]);
    latest.set(key,x);
    if(x.type==="trial" && (!trials.has(x.person) || trials.get(x.person).createdAt<x.createdAt))trials.set(x.person,x);
  }
  for(const x of latest.values())if(x.type==="benchmark"){
    const key=JSON.stringify([r.projectId,x.fixture,x.currency]), group=pairs.get(key)??[];
    group.push({platform:x.platform,filmId:x.filmId,usableRatio:x.usable/x.shots,remade:x.remade,activeSec:x.activeSec,
      waitSec:x.waitSec,costMinor:x.costMinor,currency:x.currency,evidence:x.evidence});pairs.set(key,group);
  }
  projects.push({id:r.projectId,films:r.films.length,quality:r.summary,clientChecks:[...latest.values()].filter(x=>x.type==="client"),
    mediaCalls:r.calls ? {submissions:r.calls.calls.length,pending:r.calls.pending,totals:r.calls.totals,budgets:r.calls.budgets} : null,
    billing:{tasks:r.ledger.length,withBillEvidence:realBills.length,pending:r.ledger.length-realBills.length}});
}
const independent=[...trials.values()].filter(v=>v.firstDone && v.repairDone && !v.assisted);
const median=k=>{const s=independent.map(v=>v[k]).sort((a,b)=>a-b),i=Math.floor(s.length/2);return s.length?(s.length%2?s[i]:(s[i-1]+s[i])/2):null;};
console.log(JSON.stringify({projects,participants:trials.size,independent:independent.length,medianFirstActiveSec:median("firstSec"),
  medianRepairActiveSec:median("repairSec"),comparisons:[...pairs.entries()].map(([key,entries])=>({group:JSON.parse(key),
    distinctConfigurations:new Set(entries.map(e=>e.platform)).size,entries}))},null,2));
