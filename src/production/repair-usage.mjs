// A plan owns a repair only through a finding produced by its own queued scan.
export function repairUsage(db, model) {
  db.exec(`CREATE TABLE IF NOT EXISTS series_repair_calls(
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, issue TEXT NOT NULL, draft TEXT NOT NULL,
    stage TEXT NOT NULL, status TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS series_repair_calls_run ON series_repair_calls(run,stage);`);
  const source = db.prepare(`SELECT audit.run, issue.id AS issue
    FROM studio_notes issue JOIN studio_series_audits audit ON audit.film=issue.film
    JOIN studio_notes scan ON scan.episode=issue.episode AND scan.film=issue.film AND scan.kind='scan'
    JOIN json_each(scan.doc,'$.issueIds') found ON found.value=issue.id
    WHERE issue.id=? AND issue.kind='issue' AND EXISTS (
      SELECT 1 FROM studio_audit_attempts a WHERE a.film=scan.film
      AND a.clip=json_extract(scan.doc,'$.index') AND a.status='completed')`);
  const linked = db.prepare(`SELECT id FROM studio_notes WHERE episode=? AND film=? AND kind='issue'
    AND json_extract(doc,'$.director.draftId')=?`);
  const start = db.prepare("INSERT INTO series_repair_calls(run,issue,draft,stage,status) VALUES(?,?,?,?,'started')");
  const finish = db.prepare("UPDATE series_repair_calls SET status=? WHERE id=?");
  const totals = db.prepare(`SELECT stage,COUNT(*) AS attempts,SUM(status='failed') AS failed
    FROM series_repair_calls WHERE run=? GROUP BY stage`);
  const origin = issue => issue ? source.get(issue) ?? null : null;

  return {
    origin,
    modelFor(draft) {
      if (!draft.reviewContext?.exportId) return model;
      // Jobs already queued before the upgrade retain their validated link on the issue.
      const owner = Object.hasOwn(draft,"planRepair") ? draft.planRepair :
        origin(linked.get(draft.episodeId,draft.reviewContext.exportId,draft.id)?.id);
      if (!owner) return model;
      return {async generate(prompt,input,...args) {
        const stage = {visual_review:"visual",revision_agent:"director"}[input.type];
        if (!stage) return model.generate(prompt,input,...args);
        const attempt = start.run(owner.run,owner.issue,draft.id,stage).lastInsertRowid;
        let result;
        try {
          result = await model.generate(prompt,input,...args);
        } catch (error) {
          finish.run("failed",attempt);
          throw error;
        }
        finish.run("returned",attempt);
        return result;
      }};
    },
    report(run) {
      const result = {coverage:run.repairUsageVersion===1?"complete":"since-upgrade",
        visual:{attempts:0,failed:0},director:{attempts:0,failed:0}};
      for (const {stage,...counts} of totals.all(run.id)) result[stage]=counts;
      return result;
    }
  };
}
