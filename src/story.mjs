import { randomUUID } from "node:crypto";
import { transaction } from "./db.mjs";
import { identifier, integer, items, missing, object, Problem, requireValue, shortText } from "./validation.mjs";

export const KIND_NAMES = Object.freeze({
  character: "人物", relationship: "人物关系", world: "世界观", event: "故事事件",
  thread: "伏笔", adaptation: "改编方向", episode: "分集", scene: "场次"
});

function timestamp() {
  return new Date().toISOString();
}

function projectView(row) {
  return {
    id: row.id, title: row.title, logline: row.logline, format: row.format,
    sample: Boolean(row.is_sample), createdAt: row.created_at
  };
}

function prepareFields(kind, fields) {
  object(fields, "结构化字段");
  switch (kind) {
    case "character":
      return {
        aliases: [...new Set(items(fields.aliases ?? [], 24, "别名").map(name => shortText(name, "别名", 80, true)))],
        arc: shortText(fields.arc ?? "", "人物动机", 1200)
      };
    case "relationship":
      return { from: identifier(fields.from, "关系人物"), to: identifier(fields.to, "关系对象") };
    case "event":
      requireValue(["public", "limited", "unspecified"].includes(fields.visibility ?? "unspecified"), "知情范围无效");
      return {
        order: integer(fields.order ?? 1, 1, 100_000, "时间线顺序"),
        visibility: fields.visibility ?? "unspecified",
        knowers: fields.visibility === "limited"
          ? [...new Set(items(fields.knowers ?? [], 30, "知情者").map(id => identifier(id, "知情者")))] : []
      };
    case "thread":
      requireValue(["planted", "resolved", "planned"].includes(fields.stage ?? "planned"), "伏笔状态无效");
      return { stage: fields.stage ?? "planned" };
    case "episode":
      return { duration: integer(fields.duration ?? 90, 15, 1200, "预估秒数"), hook: shortText(fields.hook ?? "", "集尾钩子", 500) };
    case "scene":
      return {
        location: shortText(fields.location ?? "", "场景", 160),
        claims: items(fields.claims ?? [], 24, "对白事实").map(value => {
          const claim = object(value, "对白事实");
          return {
            speakerId: identifier(claim.speakerId, "说话人"),
            eventId: identifier(claim.eventId, "对应事件"),
            line: shortText(claim.line ?? "", "对白", 500, true)
          };
        })
      };
    default:
      return {};
  }
}

function prepareRevision(kind, input) {
  object(input);
  return {
    title: shortText(input.title, "标题", 180, true),
    summary: shortText(input.summary ?? "", "摘要", 2400),
    body: shortText(input.body ?? "", "正文", 40_000),
    data: prepareFields(kind, input.data ?? {}),
    dependencies: [...new Set(items(input.dependencies ?? [], 60, "依赖").map(id => identifier(id, "依赖")))],
    evidence: items(input.evidence ?? [], 30, "原文证据")
  };
}

export function createStory(db, sources) {
  const selectProject = db.prepare("SELECT * FROM projects WHERE id = ?");
  const selectEntity = db.prepare("SELECT * FROM entities WHERE project_id = ? AND id = ?");
  const selectRevision = db.prepare("SELECT * FROM revisions WHERE entity_id = ? AND id = ?");
  const selectRefs = db.prepare("SELECT target_id, target_revision_id FROM revision_refs WHERE revision_id = ? ORDER BY target_id");

  function project(id) {
    const row = selectProject.get(id);
    if (!row) throw missing("项目");
    return projectView(row);
  }

  function entry(projectId, id) {
    const row = selectEntity.get(projectId, id);
    if (!row) throw missing("故事记录");
    return row;
  }

  function revisionRow(entityId, id) {
    const row = selectRevision.get(entityId, id);
    if (!row) throw missing("版本");
    return row;
  }

  function snapshot(row) {
    const evidence = db.prepare(`SELECT e.chunk_id, e.start_offset start, e.end_offset end, c.chapter_label label,
      s.title, s.id source_id, s.content, c.start_offset chunk_start FROM evidence e
      JOIN chunks c ON c.id = e.chunk_id JOIN sources s ON s.id = c.source_id
      WHERE e.revision_id = ? ORDER BY c.ordinal, e.start_offset`).all(row.id);
    return {
      id: row.id, version: row.version, title: row.title, summary: row.summary, body: row.body,
      data: JSON.parse(row.data_json), origin: row.origin, createdAt: row.created_at,
      dependencies: selectRefs.all(row.id).map(ref => ({ entityId: ref.target_id, revisionId: ref.target_revision_id })),
      evidence: evidence.map(ref => ({
        chunkId: ref.chunk_id, sourceId: ref.source_id, source: ref.title, label: ref.label,
        start: ref.start, end: ref.end, quote: ref.content.slice(ref.chunk_start + ref.start, ref.chunk_start + ref.end)
      }))
    };
  }

  function record(row) {
    const head = snapshot(revisionRow(row.id, row.head_id));
    const accepted = row.approved_id && revisionRow(row.id, row.approved_id);
    return {
      id: row.id, kind: row.kind, parentId: row.parent_id, order: row.sort_no, head,
      approved: accepted ? { id: accepted.id, version: accepted.version, title: accepted.title, at: row.approved_at } : null
    };
  }

  function activeEdges(projectId) {
    return db.prepare(`SELECT e.id source_id, r.target_id FROM entities e
      JOIN revision_refs r ON r.revision_id = e.head_id OR r.revision_id = e.approved_id
      WHERE e.project_id = ? GROUP BY e.id, r.target_id`).all(projectId);
  }

  function linksFor(row, draft) {
    const ids = new Set(draft.dependencies);
    const typed = [];
    if (row.kind === "relationship") {
      requireValue(draft.data.from !== draft.data.to, "两个人物必须不同");
      typed.push([draft.data.from, "character"], [draft.data.to, "character"]);
    }
    if (row.kind === "event") {
      for (const id of draft.data.knowers) typed.push([id, "character"]);
    }
    if (row.kind === "scene") {
      typed.push([row.parent_id, "episode"]);
      for (const claim of draft.data.claims) {
        requireValue(draft.body.includes(claim.line), "对白事实须对应场次正文中的台词");
        typed.push([claim.speakerId, "character"], [claim.eventId, "event"]);
      }
    }
    for (const [id, type] of typed) {
      requireValue(entry(row.project_id, id).kind === type, KIND_NAMES[type] + "类型不匹配");
      ids.add(id);
    }
    const graph = new Map();
    for (const edge of activeEdges(row.project_id)) {
      if (!graph.has(edge.source_id)) graph.set(edge.source_id, []);
      graph.get(edge.source_id).push(edge.target_id);
    }
    const visited = new Set();
    const pending = [...ids];
    for (let at = 0; at < pending.length; at += 1) {
      const id = pending[at];
      requireValue(id !== row.id, "这组依赖会形成循环，请调整引用");
      if (visited.has(id)) continue;
      visited.add(id);
      pending.push(...(graph.get(id) ?? []));
    }
    return [...ids].map(id => {
      const target = entry(row.project_id, id);
      return { target_id: id, target_revision_id: target.approved_id ?? target.head_id };
    });
  }

  function write(row, draft, origin, oldRevisionId = null) {
    const id = randomUUID();
    const previous = row.head_id ? revisionRow(row.id, row.head_id).version : 0;
    const refs = oldRevisionId ? selectRefs.all(oldRevisionId) : linksFor(row, draft);
    const citations = oldRevisionId
      ? db.prepare("SELECT chunk_id chunkId, start_offset start, end_offset end FROM evidence WHERE revision_id = ?").all(oldRevisionId)
      : draft.evidence.map(quote => sources.locate(row.project_id, quote));
    db.prepare("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, row.id, previous + 1, draft.title, draft.summary, draft.body, JSON.stringify(draft.data), origin, timestamp());
    const pin = db.prepare("INSERT INTO revision_refs VALUES (?, ?, ?)");
    const cite = db.prepare("INSERT OR IGNORE INTO evidence VALUES (?, ?, ?, ?)");
    for (const ref of refs) pin.run(id, ref.target_id, ref.target_revision_id);
    for (const value of citations) cite.run(id, value.chunkId, value.start, value.end);
    db.prepare("UPDATE entities SET head_id = ? WHERE id = ?").run(id, row.id);
    return record(entry(row.project_id, row.id));
  }

  function createRecord(projectId, input, origin = "author") {
    object(input);
    requireValue(Object.hasOwn(KIND_NAMES, input.kind), "故事记录类型无效");
    const kind = input.kind;
    const draft = prepareRevision(kind, input);
    let parentId = null;
    if (kind === "scene") {
      parentId = identifier(input.parentId, "分集");
      requireValue(entry(projectId, parentId).kind === "episode", "场次需要归属某一集");
    }
    const order = db.prepare(`SELECT COALESCE(MAX(sort_no), 0) + 1 n FROM entities
      WHERE project_id = ? AND kind = ? AND parent_id IS ?`).get(projectId, kind, parentId).n;
    const id = randomUUID();
    db.prepare("INSERT INTO entities (id, project_id, kind, parent_id, sort_no) VALUES (?, ?, ?, ?, ?)")
      .run(id, projectId, kind, parentId, order);
    return write(entry(projectId, id), draft, origin);
  }

  function requireCurrent(row, expected) {
    if (expected !== row.head_id) throw new Problem(409, "revision_conflict", "草稿已更新，请刷新后编辑");
  }

  function reviewRevision(row, revision) {
    const issues = [];
    const inspected = new Set();
    function checkReferences(revisionId, path) {
      if (inspected.has(revisionId)) return;
      inspected.add(revisionId);
      for (const ref of selectRefs.all(revisionId)) {
        const target = entry(row.project_id, ref.target_id);
        const next = [...path, target.id];
        if (!target.approved_id || target.approved_id !== ref.target_revision_id) {
          const prior = revisionRow(target.id, ref.target_revision_id);
          const approved = target.approved_id && revisionRow(target.id, target.approved_id);
          issues.push({
            code: approved ? "stale_dependency" : "unapproved_dependency",
            targetId: target.id, path: next,
            message: approved
              ? `「${prior.title}」已定稿至 v${approved.version}，当前引用 v${prior.version}`
              : `请先定稿「${prior.title}」`
          });
        } else {
          checkReferences(ref.target_revision_id, next);
        }
      }
    }
    checkReferences(revision.id, [row.id]);
    if (row.kind !== "scene") return issues;
    for (const claim of JSON.parse(revision.data_json).claims) {
      const event = entry(row.project_id, claim.eventId);
      if (!event.approved_id) continue;
      const eventRevision = revisionRow(event.id, event.approved_id);
      const fact = JSON.parse(eventRevision.data_json);
      if (fact.visibility !== "limited" || fact.knowers.includes(claim.speakerId)) continue;
      const speaker = entry(row.project_id, claim.speakerId);
      const name = revisionRow(speaker.id, speaker.approved_id ?? speaker.head_id).title;
      issues.push({
        code: "speaker_knowledge", targetId: event.id, path: [row.id, event.id],
        line: claim.line, message: `「${name}」当前不知晓「${eventRevision.title}」`
      });
    }
    return issues;
  }

  const story = {
    projects(ownerId) {
      const rows = ownerId ? db.prepare(`SELECT p.* FROM projects p
        JOIN storypilot_project_owners o ON o.project_id=p.id
        WHERE o.user_id=? ORDER BY p.created_at DESC, p.id`).all(ownerId)
        : db.prepare("SELECT * FROM projects ORDER BY created_at DESC, id").all();
      return rows.map(projectView);
    },
    project,
    createProject(input, isSample = false) {
      object(input);
      const title = shortText(input.title, "项目名称", 180, true);
      const logline = shortText(input.logline ?? "", "故事梗概", 2400);
      requireValue(["live", "comic"].includes(input.format), "请选择制作风格");
      const id = randomUUID();
      db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?)").run(id, title, logline, input.format, Number(isSample), timestamp());
      return project(id);
    },
    list(projectId) {
      project(projectId);
      return db.prepare("SELECT * FROM entities WHERE project_id = ? ORDER BY sort_no, id").all(projectId).map(record);
    },
    get(projectId, id) {
      return record(entry(projectId, id));
    },
    add(projectId, input, origin = "author") {
      project(projectId);
      return transaction(db, () => createRecord(projectId, input, origin));
    },
    addInTransaction: createRecord,
    save(projectId, id, input) {
      return transaction(db, () => {
        const row = entry(projectId, id);
        const draft = prepareRevision(row.kind, input);
        requireCurrent(row, input.baseRevisionId);
        return write(row, draft, "author");
      });
    },
    approve(projectId, id, expected) {
      return transaction(db, () => {
        const row = entry(projectId, id);
        requireCurrent(row, expected);
        const issues = reviewRevision(row, revisionRow(id, row.head_id));
        if (issues.length) throw new Problem(409, "review_blocked", "当前稿件有待处理的审查问题", issues);
        if (row.approved_id !== expected) {
          const date = timestamp();
          db.prepare("UPDATE entities SET approved_id = ?, approved_at = ? WHERE id = ?").run(expected, date, id);
          db.prepare("INSERT INTO approvals(entity_id, revision_id, approved_at) VALUES (?, ?, ?)").run(id, expected, date);
        }
        return record(entry(projectId, id));
      });
    },
    revisions(projectId, id) {
      entry(projectId, id);
      const rows = db.prepare("SELECT * FROM revisions WHERE entity_id = ? ORDER BY version DESC").all(id);
      const approved = new Set(db.prepare("SELECT revision_id FROM approvals WHERE entity_id = ?").all(id).map(row => row.revision_id));
      return rows.map(row => ({ ...snapshot(row), wasApproved: approved.has(row.id) }));
    },
    restore(projectId, id, input) {
      object(input);
      return transaction(db, () => {
        const row = entry(projectId, id);
        requireCurrent(row, input.baseRevisionId);
        const old = revisionRow(id, identifier(input.revisionId, "旧版本"));
        return write(row, {...old, data: JSON.parse(old.data_json)}, "restore", old.id);
      });
    },
    impact(projectId, id) {
      entry(projectId, id);
      const graph = new Map();
      for (const edge of activeEdges(projectId)) {
        if (!graph.has(edge.target_id)) graph.set(edge.target_id, []);
        graph.get(edge.target_id).push(edge.source_id);
      }
      const visited = new Set([id]);
      const pending = [[id]];
      const impacts = [];
      for (let n = 0; n < pending.length; n += 1) {
        const path = pending[n];
        for (const downstream of graph.get(path.at(-1)) ?? []) {
          if (visited.has(downstream)) continue;
          visited.add(downstream);
          const next = [...path, downstream];
          pending.push(next);
          const row = entry(projectId, downstream);
          impacts.push({
            id: row.id, title: revisionRow(row.id, row.head_id).title, kind: row.kind, parentId: row.parent_id,
            path: next, depth: next.length - 1, needsReview: reviewRevision(row, revisionRow(row.id, row.head_id)).length > 0
          });
        }
      }
      return impacts;
    },
    review(projectId) {
      return story.list(projectId).flatMap(item => {
        const row = entry(projectId, item.id);
        return reviewRevision(row, revisionRow(row.id, row.head_id)).map(issue => ({
          ...issue, entityId: item.id, title: item.head.title, kind: item.kind, parentId: item.parentId
        }));
      });
    },
    approvedContext(projectId) {
      return story.list(projectId).filter(item => item.approved && !["episode","scene"].includes(item.kind)).map(item => {
        const rev = snapshot(revisionRow(item.id, item.approved.id));
        return { id: item.id, kind: item.kind, revisionId: rev.id, title: rev.title, summary: rev.summary, data: rev.data };
      });
    },
    productionPackage(projectId) {
      const records = story.list(projectId);
      const finished = records.filter(item => item.approved);
      const episodes = [];
      for (const episode of finished.filter(item => item.kind === "episode")) {
        const scenes = finished.filter(item => item.parentId === episode.id);
        if (!scenes.length) continue;
        const selected = [episode, ...scenes].map(item => ({
          entity: item, row: entry(projectId, item.id), rev: revisionRow(item.id, item.approved.id)
        }));
        const issues = selected.flatMap(item => reviewRevision(item.row, item.rev));
        if (issues.length) throw new Problem(409, "export_blocked", "定稿引用已变化，请处理审查问题后导出", issues);
        episodes.push({
          id: episode.id, order: episode.order, revision: snapshot(selected[0].rev),
          scenes: selected.slice(1).map(item => ({ id: item.entity.id, order: item.entity.order, revision: snapshot(item.rev) }))
        });
      }
      if (!episodes.length) throw new Problem(409, "no_approved_script", "请先定稿一集和该集的至少一场戏");
      const used = new Set();
      function includeDependencies(rev) {
        for (const ref of rev.dependencies) {
          if (used.has(ref.entityId)) continue;
          used.add(ref.entityId);
          includeDependencies(snapshot(revisionRow(ref.entityId, ref.revisionId)));
        }
      }
      const exported = new Set();
      for (const episode of episodes) {
        exported.add(episode.id);
        includeDependencies(episode.revision);
        for (const scene of episode.scenes) {
          exported.add(scene.id);
          includeDependencies(scene.revision);
        }
      }
      return {
        schemaVersion: 1, project: project(projectId), exportedAt: timestamp(), episodes,
        references: finished.filter(item => used.has(item.id) && !exported.has(item.id)).map(item => ({
          id: item.id, kind: item.kind, revision: snapshot(revisionRow(item.id, item.approved.id))
        })),
        omitted: records.filter(item => ["episode","scene"].includes(item.kind) && !exported.has(item.id))
          .map(item => ({ id: item.id, title: item.head.title, kind: item.kind }))
      };
    }
  };
  return story;
}
