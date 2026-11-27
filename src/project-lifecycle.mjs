import { createHash } from "node:crypto";
import { transaction } from "./db.mjs";
import { Problem, requireValue } from "./validation.mjs";

export function projectLifecycle(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_lifecycle (
    project_id TEXT PRIMARY KEY REFERENCES projects(id), state TEXT NOT NULL, changed_at TEXT NOT NULL)`);
  const read = db.prepare("SELECT state FROM project_lifecycle WHERE project_id=?");
  const state = id => read.get(id)?.state ?? "active";
  function impact(project) {
    const episodes = db.prepare("SELECT id,doc FROM production_episodes WHERE project_id=? ORDER BY id").all(project.id);
    const tasks = db.prepare(`SELECT t.kind,t.state,t.id FROM production_tasks t JOIN production_episodes e
      ON t.episode_id=e.id WHERE e.project_id=? ORDER BY t.id`).all(project.id);
    const assets = db.prepare(`SELECT COUNT(*) AS n FROM production_media m JOIN production_episodes e
      ON m.episode_id=e.id WHERE e.project_id=?`).get(project.id).n;
    const pending = tasks.filter(t => !["failed","succeeded","discarded","cancelled"].includes(t.state)).length +
      db.prepare("SELECT COUNT(*) AS n FROM story_development WHERE project_id=? AND state IN ('queued','running')").get(project.id).n +
      db.prepare(`SELECT COUNT(*) AS n FROM job_steps s JOIN jobs j ON j.id=s.job_id
        WHERE j.project_id=? AND s.status IN ('queued','running','uncertain')`).get(project.id).n +
      db.prepare(`SELECT COUNT(*) AS n FROM production_drafts d JOIN production_episodes e ON e.id=d.episode_id
        WHERE e.project_id=? AND json_extract(d.doc,'$.state')='generating'`).get(project.id).n;
    const value = { title:project.title, state:state(project.id), episodes:episodes.length, media:assets, tasks:tasks.length,
      films:tasks.filter(t => ["render","timeline-export"].includes(t.kind) && t.state==="succeeded").length, pending };
    const token = createHash("sha256").update(JSON.stringify([project.id,value,episodes.map(row=>JSON.parse(row.doc).episodeRevisionId),tasks])).digest("hex");
    return {...value, token};
  }
  function change(project,input) {
    return transaction(db,()=>{
      const previous = impact(project);
      requireValue(["archive","trash","restore"].includes(input.action),"未知项目操作");
      if (input.token !== previous.token) throw new Problem(409,"impact_changed","项目已变化，请重新查看影响");
      const target = {archive:"archived",trash:"trashed",restore:"active"}[input.action];
      requireValue(target !== previous.state && (target !== "archived" || previous.state === "active"),"项目状态不支持本次操作");
      if (target !== "active" && previous.pending) throw new Problem(409,"project_busy","请处理进行中或待核对的任务");
      db.prepare(`INSERT INTO project_lifecycle VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE
        SET state=excluded.state,changed_at=excluded.changed_at`).run(project.id,target,new Date().toISOString());
      return impact(project);
    });
  }
  return {state,impact,change};
}
