import { createHash, randomUUID } from "node:crypto";
import { transaction } from "./db.mjs";
import { integer, missing, object, requireValue, shortText } from "./validation.mjs";

const MAX_TEXT_SIZE = 1_000_000;
const CHUNK_SIZE = 2400;
const chapterHeading = /^(?:#{1,4}[ \t]+\S.*|第[零〇一二三四五六七八九十百千万两\d]+[部卷章节回集篇][^\r\n]{0,80}|序章|楔子|尾声|后记)[ \t]*$/u;

export function splitText(text, size = CHUNK_SIZE) {
  const sections = [{ start: 0, label: "正文" }];
  const lines = text.matchAll(/^[^\n]+/gm);
  for (const match of lines) {
    const label = match[0].trim();
    if (!chapterHeading.test(label)) continue;
    if (match.index === 0 || (sections.length === 1 && !text.slice(0, match.index).trim())) {
      sections[0].label = label.replace(/^#+[ \t]+/, "");
    } else {
      sections.push({ start: match.index, label: label.replace(/^#+[ \t]+/, "") });
    }
  }
  const chunks = [];
  for (const [index, section] of sections.entries()) {
    const end = sections[index + 1]?.start ?? text.length;
    for (let start = section.start; start < end;) {
      let boundary = Math.min(start + size, end);
      if (boundary < end) {
        const room = text.slice(start, boundary);
        const natural = Math.max(room.lastIndexOf("\n"), room.lastIndexOf("。"), room.lastIndexOf("！"), room.lastIndexOf("？"));
        if (natural > size * 0.55) boundary = start + natural + 1;
        const code = text.charCodeAt(boundary);
        if (code >= 0xdc00 && code <= 0xdfff) boundary -= 1;
      }
      chunks.push({ start, end: boundary, label: section.label, chapter: index + 1, ordinal: chunks.length + 1 });
      start = boundary;
    }
  }
  return chunks;
}

function publicSource(row) {
  return {
    id: row.id, title: row.title, rights: row.rights, characters: row.character_count,
    sections: row.sections, chunks: row.total, createdAt: row.created_at
  };
}

export function createSources(db) {
  const sourceQuery = `SELECT s.id, s.title, s.rights, s.character_count, s.created_at,
    COUNT(c.id) total, COUNT(DISTINCT c.chapter_number) sections
    FROM sources s JOIN chunks c ON c.source_id = s.id`;
  const sources = {
    list(projectId) {
      return db.prepare(sourceQuery + " WHERE s.project_id = ? GROUP BY s.id ORDER BY s.created_at, s.id").all(projectId).map(publicSource);
    },
    add(projectId, input) {
      object(input);
      const title = shortText(input.title, "原文名称", 180, true);
      requireValue(["original", "licensed", "public_domain"].includes(input.rights), "请选择原文授权范围");
      requireValue(typeof input.text === "string" && input.text.length <= MAX_TEXT_SIZE, "原文上限为 100 万 UTF-16 单元");
      const text = input.text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").normalize("NFC");
      requireValue(text.trim().length > 0, "原文不能为空");
      requireValue(!text.includes("\u0000"), "原文包含无效字符，请检查文件编码");
      const digest = createHash("sha256").update(text).digest("hex");
      const id = transaction(db, () => {
        const existing = db.prepare("SELECT id FROM sources WHERE project_id = ? AND digest = ?").get(projectId, digest);
        if (existing) return existing.id;
        const sourceId = randomUUID();
        db.prepare("INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(sourceId, projectId, title, input.rights, digest, text, [...text].length, new Date().toISOString());
        const insert = db.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?, ?)");
        for (const part of splitText(text)) {
          insert.run(randomUUID(), sourceId, part.chapter, part.label, part.ordinal, part.start, part.end);
        }
        return sourceId;
      });
      return sources.summary(projectId, id);
    },
    summary(projectId, id) {
      const row = db.prepare(sourceQuery + " WHERE s.project_id = ? AND s.id = ? GROUP BY s.id").get(projectId, id);
      if (!row) throw missing("原文");
      return publicSource(row);
    },
    listChunks(projectId, id, offset, limit) {
      const source = sources.summary(projectId, id);
      integer(offset, 0, 1_000_000, "页偏移");
      integer(limit, 1, 50, "页大小");
      const chunks = db.prepare(`SELECT id, ordinal, chapter_number chapter, chapter_label label,
        start_offset start, end_offset end FROM chunks
        WHERE source_id = ? ORDER BY ordinal LIMIT ? OFFSET ?`).all(id, limit, offset);
      return { ...source, page: chunks, offset };
    },
    chunk(projectId, id) {
      const row = db.prepare(`SELECT c.*, s.content, s.title, s.project_id FROM chunks c
        JOIN sources s ON s.id = c.source_id WHERE c.id = ? AND s.project_id = ?`).get(id, projectId);
      if (!row) throw missing("原文分片");
      return {
        id: row.id, sourceId: row.source_id, title: row.title, ordinal: row.ordinal,
        chapter: row.chapter_number, label: row.chapter_label,
        start: row.start_offset, end: row.end_offset, text: row.content.slice(row.start_offset, row.end_offset)
      };
    },
    locate(projectId, candidate) {
      object(candidate, "原文证据");
      const part = sources.chunk(projectId, candidate.chunkId);
      const quote = shortText(candidate.quote, "引文", CHUNK_SIZE, true);
      const start = candidate.start === undefined ? part.text.indexOf(quote) : integer(candidate.start, 0, part.text.length, "引文位置");
      requireValue(start >= 0 && part.text.slice(start, start + quote.length) === quote, "引文与该原文分片不匹配");
      if (candidate.start === undefined) requireValue(part.text.indexOf(quote, start + 1) === -1, "引文在分片中出现多次，请扩展引文范围");
      return { chunkId: part.id, start, end: start + quote.length };
    }
  };
  return sources;
}
