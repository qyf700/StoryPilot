import assert from "node:assert/strict";
import test from "node:test";
import { previsualization } from "../src/production/previsualization.mjs";
import { shotInput } from "../src/production/store.mjs";

test("static rehearsal pins same-episode images and estimates captions without changing the saved shots", () => {
  const shot = (id, fields, selected = {}) => ({ id, selected,
    revisions: [{ id: "revision-" + id, title: id, durationMs: 1500, assetIds: [], ...fields }] });
  const episode = {
    id: "episode", episodeRevisionId: "saved", order: ["first", "second", "third", "fourth"],
    assets: {
      character: { name: "店员", category: "character", selected: "actor-picture" },
      scene: { name: "照相馆", category: "scene", selected: "scene-picture" },
      foreign: { name: "异地场景", category: "scene", selected: "foreign-picture" }
    },
    shots: {
      first: shot("first", { subtitles: [{ startMs: 1000, endMs: 1600, text: "已保存" }] }, { frame: "current" }),
      second: shot("second", { dialogue: "你好\n这里打烊了" }, { frame: "old" }),
      third: shot("third", { assetIds: ["character", "scene"] }),
      fourth: shot("fourth", { assetIds: ["foreign"] })
    }
  };
  const pictures = {
    current: { id: "current", episodeId: "episode", targetId: "first", slot: "frame",
      input: shotInput(episode, episode.shots.first, "frame") },
    old: { id: "old", episodeId: "episode", targetId: "second", slot: "frame", input: {} },
    "actor-picture": { id: "actor-picture", episodeId: "episode", targetId: "character", slot: "referenceImage" },
    "scene-picture": { id: "scene-picture", episodeId: "episode", targetId: "scene", slot: "referenceImage" },
    "foreign-picture": { id: "foreign-picture", episodeId: "another-episode", targetId: "foreign", slot: "referenceImage" }
  };
  const before = structuredClone(episode);
  const value = previsualization(episode, id => pictures[id]);
  assert.deepEqual(episode, before);
  assert.equal(value.episodeRevisionId, "saved");
  assert.equal(value.durationMs, 6000);
  assert.deepEqual(value.shots.map(item => [item.startMs, item.endMs]), [[0, 1500], [1500, 3000], [3000, 4500], [4500, 6000]]);
  assert.deepEqual(value.shots.map(item => item.image), [
    { id: "current", kind: "frame" }, { id: "old", kind: "previousFrame" },
    { id: "scene-picture", kind: "reference", name: "照相馆" }, null
  ]);
  assert.deepEqual(value.shots[0].captions, { kind: "saved", cues: [{ text: "已保存", startMs: 1000, endMs: 1500 }] });
  assert.deepEqual(value.shots[1].captions, { kind: "estimated", cues: [
    { text: "你好", startMs: 0, endMs: 428 }, { text: "这里打烊了", startMs: 428, endMs: 1500 }
  ] });
  assert.equal(value.shots[3].captions.kind, "none");
});
