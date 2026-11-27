import {DatabaseSync} from "node:sqlite";
import {join} from "node:path";
const threshold=Number(process.env.STORYPILOT_TASK_ALERT_MINUTES || 60)*60000;
if(!Number.isFinite(threshold)||threshold<=0) throw Error("任务告警阈值无效");
const db=new DatabaseSync(join(process.env.STORYPILOT_DATA_DIR||"data","storypilot.sqlite"),{readOnly:true});
try{
  const cutoff=Date.now()-threshold;
  const rows=db.prepare(`SELECT id,state,doc FROM production_tasks WHERE state IN
    ('queued','submitting','providerRunning','downloading','rendering','submissionUnknown')`).all();
  // Polling updates updatedAt even when the provider has produced no result.
  const slow=rows.filter(row=>Date.parse(JSON.parse(row.doc).createdAt)<cutoff);
  if(slow.length){console.error("超时或待核对任务",slow.map(r=>r.id+" "+r.state).join("\n"));process.exitCode=1;}
}finally{db.close();}
