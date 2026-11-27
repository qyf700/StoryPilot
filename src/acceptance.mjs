import { identifier, integer, requireValue, shortText, Problem } from "./validation.mjs";

const text = (v,name,max=300) => shortText(v,name,max,true);
const choice = (v,values,name) => {requireValue(values.includes(v),name+"无效");return v;};
const median = values => {
  if (!values.length) return null;
  const sorted=[...values].sort((a,b)=>a-b), i=Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[i] : (sorted[i-1]+sorted[i])/2;
};
export function acceptance(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS acceptance_records(project_id TEXT NOT NULL REFERENCES projects(id),
    id TEXT NOT NULL, created_at TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY(project_id,id))`);
  const films = db.prepare(`SELECT t.id,t.kind,t.doc,e.doc AS episode FROM production_tasks t
    JOIN production_episodes e ON e.id=t.episode_id WHERE e.project_id=? AND t.state='succeeded'
    AND t.kind IN ('render','timeline-export') ORDER BY t.rowid DESC`);
  function listFilms(id) {
    return films.all(id).map(row=>{
      const job=JSON.parse(row.doc), manifest=job.input.manifest;
      const frames = manifest.clips ?? manifest.shots ?? [];
      return {id:row.id,title:JSON.parse(row.episode).title,episode:job.episodeId,kind:row.kind,
        version:manifest.timelineRevisionId ?? manifest.episodeRevisionId,createdAt:job.createdAt,
        shots:frames.map((clip,i)=>({id:clip.clipId ?? clip.shotId,title:clip.title || String(i+1),
          durationMs:clip.durationMs ?? Math.round((clip.endFrame-clip.startFrame)*1000/30)}))};
    });
  }
  const rows = db.prepare("SELECT id,created_at,doc FROM acceptance_records WHERE project_id=? ORDER BY rowid");
  function report(projectId) {
    const records=rows.all(projectId).map(v=>({id:v.id,createdAt:v.created_at,...JSON.parse(v.doc)}));
    const latest=new Map();
    for(const r of records)latest.set(JSON.stringify([r.type,r.person,r.filmId,r.shotId,r.platform,r.round]),r);
    const unique=[...latest.values()];
    const trials=new Map(unique.filter(r=>r.type==="trial").map(r=>[r.person,r]));
    const done=[...trials.values()].filter(r=>r.firstDone && r.repairDone && !r.assisted);
    const first=unique.filter(r=>r.type==="quality" && r.round==="first");
    const shots=new Map();
    for(const r of first) {const k=r.filmId+"/"+r.shotId;const group=shots.get(k)??[];group.push(r);shots.set(k,group);}
    const pairs=[...shots.values()].filter(group=>group.length>=2);
    return {projectId,films:listFilms(projectId),records,summary:{
      participants:trials.size,independentCompletions:done.length,medianFirstActiveSec:median(done.map(r=>r.firstSec)),
      medianRepairActiveSec:median(done.map(r=>r.repairSec)),doubleReviewedFirstShots:pairs.length,
      agreedUsableFirstShots:pairs.filter(group=>group.every(r=>Object.values(r.checks).every(Boolean))).length,
      firstReviewDisagreements:pairs.filter(group=>new Set(group.map(r=>JSON.stringify(r.checks))).size>1).length}};
  }
  function record(projectId,v) {
    const id=identifier(v.id,"记录编号"), type=choice(v.type,["quality","trial","benchmark","client"],"记录类型");
    const row={type,person:text(v.person,"参与者代号",64)};
    if(type==="trial"){
      for(const field of ["firstDone","repairDone","assisted"]) {requireValue(typeof v[field]==="boolean","完成情况无效");row[field]=v[field];}
      for(const field of ["firstSec","repairSec","waitSec"])row[field]=integer(v[field],0,86400,field);
      row.notes=shortText(v.notes??"","卡点",1500);
    } else {
      const film=listFilms(projectId).find(f=>f.id===v.filmId);
      requireValue(film,"请选择本项目已完成的成片");
      row.filmId=film.id;
      if(type==="quality"){
        const shot=film.shots.find(s=>s.id===v.shotId);requireValue(shot,"镜头不属于此版成片");
        row.shotId=shot.id;row.round=choice(v.round,["first","final"],"审片轮次");
        row.offsetMs=integer(v.offsetMs,0,Math.max(0,shot.durationMs-1),"镜头内时间");
        row.checks={};
        for(const k of ["identity","scene","action","speech","captions"]){
          requireValue(typeof v.checks?.[k]==="boolean","请逐项评价");row.checks[k]=v.checks[k];}
      } else if(type==="benchmark"){
        row.platform=text(v.platform,"产品与模型");row.fixture=text(v.fixture,"同题剧本与参考素材");
        for(const k of ["shots","usable","remade","activeSec","waitSec","costMinor"])row[k]=integer(v[k],k==="shots"?1:0,100000000,k);
        requireValue(row.usable<=row.shots,"可用镜头数超出总镜头");row.currency=choice(v.currency,["CNY","USD","SGD","EUR"],"币种");
      } else {
        row.platform=text(v.platform,"系统及浏览器版本");row.viewport=choice(v.viewport,["1440×900","1280×720"],"视口");
        row.result=choice(v.result,["pass","fail"],"结论");
      }
      row.evidence=text(v.evidence,"依据或凭据",1500);
    }
    const doc=JSON.stringify(row);
    const previous=db.prepare("SELECT doc FROM acceptance_records WHERE project_id=? AND id=?").get(projectId,id);
    if(previous && previous.doc!==doc)throw new Problem(409,"record_conflict","记录编号已被使用");
    if(!previous)db.prepare("INSERT INTO acceptance_records VALUES(?,?,?,?)").run(projectId,id,new Date().toISOString(),doc);
    return {id,...row};
  }
  return {report,record};
}
