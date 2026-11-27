import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db.mjs";
import { createSources, splitText } from "../src/sources.mjs";
import { createStory } from "../src/story.mjs";
import { openSample } from "../src/sample.mjs";

function create(t) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const sources = createSources(db);
  return { db, sources, story: createStory(db, sources) };
}

test("long source is stored losslessly and split on headings without breaking Unicode", t => {
  const { sources, story } = create(t);
  const project = story.createProject({ title: "长篇验证", format: "comic" });
  const text = Array.from({ length: 24 }, (_, index) => "第" + (index + 1) + "章\n" + "灯一直亮着，直到有人开门。".repeat(700) + "🕯️\n").join("");
  assert.ok(text.length > 200_000);
  const source = sources.add(project.id, { title: "完整原文", text, rights: "original" });
  const duplicate = sources.add(project.id, { title: "重复导入", text, rights: "original" });
  assert.equal(source.id, duplicate.id);
  assert.equal(source.sections, 24);
  const segments = splitText(text);
  assert.equal(segments.map(s => text.slice(s.start, s.end)).join(""), text);
  assert.equal(splitText("甲".repeat(2399) + "𠮷" + "乙").at(0).end, 2399);
  const last = sources.listChunks(project.id, source.id, source.chunks - 1, 1).page[0];
  assert.match(sources.chunk(project.id, last.id).text, /🕯️/u);
});

test("changing approved knowledge finds direct and indirect scenes while retaining prior script revisions", t => {
  const { db, story, sources } = create(t);
  const project = openSample(db, story, sources);
  assert.equal(openSample(db, story, sources).id, project.id);
  const records = story.list(project.id);
  const fact = records.find(item => item.kind === "event");
  const lin = records.find(item => item.head.title === "林遥");
  const scene = records.find(item => item.head.title === "值班室认领");
  assert.equal(story.productionPackage(project.id).episodes.length, 3);
  const draft = story.save(project.id, fact.id, {
    baseRevisionId: fact.head.id, title: fact.head.title, summary: "只有林遥看清落款。",
    data: { order: 30, visibility: "limited", knowers: [lin.id] }
  });
  assert.equal(story.review(project.id).length, 0);
  assert.ok(story.impact(project.id, fact.id).some(item => item.id === scene.id && item.depth === 1));
  story.approve(project.id, fact.id, draft.head.id);
  const effects = story.impact(project.id, fact.id);
  assert.ok(effects.some(item => item.title === "物品栏" && item.depth === 2 && item.needsReview));
  assert.ok(story.review(project.id).some(issue => issue.code === "speaker_knowledge" && issue.entityId === scene.id));
  assert.equal(story.get(project.id, scene.id).head.id, scene.head.id);
  assert.throws(() => story.productionPackage(project.id), { code: "export_blocked" });
  assert.throws(() => story.save(project.id, fact.id, { baseRevisionId: fact.head.id, title: "覆盖" }), { code: "revision_conflict" });
  const restored = story.restore(project.id, fact.id, { baseRevisionId: draft.head.id, revisionId: fact.head.id });
  assert.equal(restored.head.version, 3);
  assert.equal(restored.approved.id, draft.head.id);
  assert.equal(restored.head.evidence[0].quote, fact.head.evidence[0].quote);
});

test("only exact source quotes and same-project references can be attached", t => {
  const { story, sources } = create(t);
  const first = story.createProject({ title: "项目甲", format: "live" });
  const second = story.createProject({ title: "项目乙", format: "comic" });
  const foreign = story.add(second.id, { kind: "character", title: "另一个项目的人物" });
  const source = sources.add(first.id, { title: "资料", text: "档案馆里有一盏灯。", rights: "original" });
  const chunk = sources.listChunks(first.id, source.id, 0, 10).page[0];
  assert.throws(() => story.add(first.id, { kind: "event", title: "虚构证据", evidence: [{ chunkId: chunk.id, quote: "外面下了雪" }] }), { code: "invalid_input" });
  assert.throws(() => story.add(first.id, { kind: "event", title: "外部引用", dependencies: [foreign.id] }), { code: "not_found" });
  assert.equal(story.list(first.id).length, 0);
});
