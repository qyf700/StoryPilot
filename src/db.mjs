import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(filename) {
  if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      logline TEXT NOT NULL DEFAULT '',
      format TEXT NOT NULL CHECK(format IN ('live', 'comic')),
      is_sample INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      rights TEXT NOT NULL CHECK(rights IN ('original', 'licensed', 'public_domain')),
      digest TEXT NOT NULL,
      content TEXT NOT NULL,
      character_count INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, digest)
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL REFERENCES sources(id),
      chapter_number INTEGER NOT NULL,
      chapter_label TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      UNIQUE(source_id, ordinal)
    );
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      kind TEXT NOT NULL CHECK(kind IN ('character','relationship','world','event','thread','adaptation','episode','scene')),
      parent_id TEXT REFERENCES entities(id),
      sort_no INTEGER NOT NULL,
      head_id TEXT REFERENCES revisions(id),
      approved_id TEXT REFERENCES revisions(id),
      approved_at TEXT,
      CHECK((kind = 'scene') = (parent_id IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS entities_project_sort ON entities(project_id, sort_no);
    CREATE TABLE IF NOT EXISTS revisions (
      id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL REFERENCES entities(id),
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      body TEXT NOT NULL,
      data_json TEXT NOT NULL,
      origin TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(entity_id, version)
    );
    CREATE TABLE IF NOT EXISTS revision_refs (
      revision_id TEXT NOT NULL REFERENCES revisions(id),
      target_id TEXT NOT NULL REFERENCES entities(id),
      target_revision_id TEXT NOT NULL REFERENCES revisions(id),
      PRIMARY KEY(revision_id, target_id)
    );
    CREATE INDEX IF NOT EXISTS revision_refs_target ON revision_refs(target_id);
    CREATE TABLE IF NOT EXISTS evidence (
      revision_id TEXT NOT NULL REFERENCES revisions(id),
      chunk_id TEXT NOT NULL REFERENCES chunks(id),
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      PRIMARY KEY(revision_id, chunk_id, start_offset, end_offset)
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id INTEGER PRIMARY KEY,
      entity_id TEXT NOT NULL REFERENCES entities(id),
      revision_id TEXT NOT NULL REFERENCES revisions(id),
      approved_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      kind TEXT NOT NULL CHECK(kind IN ('extract','outline','script')),
      target_id TEXT,
      model_key TEXT NOT NULL,
      context_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_project ON jobs(project_id, created_at);
    CREATE TABLE IF NOT EXISTS job_steps (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      ordinal INTEGER NOT NULL,
      input_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','uncertain')),
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL,
      lease_until INTEGER,
      lease_token TEXT,
      result_json TEXT,
      error TEXT,
      UNIQUE(job_id, ordinal)
    );
    CREATE INDEX IF NOT EXISTS job_steps_ready ON job_steps(status, available_at);
    CREATE TABLE IF NOT EXISTS candidate_applications (
      step_id TEXT NOT NULL REFERENCES job_steps(id),
      candidate_index INTEGER NOT NULL,
      entity_id TEXT NOT NULL REFERENCES entities(id),
      PRIMARY KEY(step_id, candidate_index)
    );
  `);
  return db;
}

export function transaction(db, action) {
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT storypilot_operation" : "BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec(nested ? "RELEASE storypilot_operation" : "COMMIT");
    return result;
  } catch (error) {
    db.exec(nested ? "ROLLBACK TO storypilot_operation; RELEASE storypilot_operation" : "ROLLBACK");
    throw error;
  }
}
