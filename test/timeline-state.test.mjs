import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { apply, clipLayout } from "../timeline-web/src/editor-state.ts";

const shared = JSON.parse(await readFile(new URL("../contracts/timeline/edit-v1.json", import.meta.url), "utf8"));
const lengths = Object.fromEntries(shared.catalog.media.map(item => [item.id, item.length]));

test("the browser reducer matches the Java contract for a split and reorder", () => {
  const { draft, inverse } = apply(shared.initial, shared.commands, lengths);
  assert.deepEqual(draft, shared.expected);
  assert.deepEqual(apply(draft, inverse, lengths).draft, shared.initial);
  assert.deepEqual(clipLayout(shared.initial.clips).map(span => [span.start, span.end]), [[0, 180], [180, 240]]);
});

test("a browser split crossing attached dialogue preserves the prior draft", () => {
  assert.throws(() => apply(shared.initial, [{ type: "splitClip", clipId: "c1", atFrame: 130, newClipId: "c3" }], lengths),
    { objectId: "voice1" });
  assert.equal(shared.initial.clips.length, 2);
});
