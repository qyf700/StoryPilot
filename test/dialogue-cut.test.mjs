import test from "node:test";
import assert from "node:assert/strict";
import { planRoughCloseup } from "../src/production/rough-cut.mjs";

test("dialogue cue choices respect source trims, speaker tags, punctuation and the available tail", () => {
  const range = { startMs:1000,endMs:4000 };
  const cues = [
    {text:"火箭：来了。",startMs:100,endMs:900},
    {text:"灭霸：来了！",startMs:1300,endMs:1600},
    {text:"火箭：来了！",startMs:800,endMs:1850},
    {text:"来了？",startMs:2400,endMs:3950},
    {text:"火箭：来了！",startMs:3800,endMs:4100}
  ];
  const run = (instruction,selection=cues) => planRoughCloseup(instruction,range,selection);
  const plan = run("火箭说完「来了」之后切到右侧特写");
  assert.equal(plan.action,"choose"); assert.equal(plan.x,100);
  assert.deepEqual(plan.candidates.map(c=>[c.startMs,c.available]),[[1850,true],[3950,false]]);
  assert.equal(run("说完『来了』后切特写").candidates.length,3);
  assert.equal(run("说完“12:30见”后切特写", [{text:"12:30见",startMs:1200,endMs:2000}]).startMs,2000);
  assert.deepEqual(run("火箭说完‘来了’以后切特写", [cues[2]]),{action:"crop",anchor:"subtitle",startMs:1850,endMs:4000});
  for (const selection of [[],[cues[0]],[cues[1]],[cues[3]],[cues[4]]])
    assert.equal(run("火箭说完“来了”以后切特写",selection).action,"review");
  for (const ambiguous of ["火箭说完“来”以后切特写","火箭说完“来了’以后切特写","火箭说完“来了”以后重新生成一镜"])
    assert.equal(run(ambiguous).action,"review");
});
