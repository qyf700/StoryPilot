import { createApp } from "../src/server.mjs";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { demoScriptChange } from "../public/development.mjs";

const script = ["夜里的旧照相馆，阿禾从抽屉里拿出一张合照。", demoScriptChange.before, "阿禾把相片凑近灯光，看到明天的日期。"].join("\n");
const lines = script.split("\n");

function demoRevision(input) {
  const { scriptFocus, observations } = input;
  const clarify = { tool: "finish", args: { decision: "clarify",
    message: "当前使用本地演示模型。剧本改动演示以《明日照相馆》的示例为准。" } };
  if (scriptFocus?.previous?.quote !== demoScriptChange.before) return clarify;
  switch (observations.length) {
    case 0: return { tool: "inspect_shots", args: { shotNumbers: [scriptFocus.shotNumber] } };
    case 1: return { tool: "read_script", args: { query: demoScriptChange.after } };
    case 2: {
      if (!observations[1].result.found) return clarify;
      const { revision } = observations[0].result.shots[0];
      const revise = row => row.text === demoScriptChange.before ? { ...row, text: demoScriptChange.after } : row;
      return { tool: "check_patch", args: { operations: [{
        op: "update", shotId: scriptFocus.shotId, fields: { action: demoScriptChange.after, quote: demoScriptChange.after,
          lines: revision.lines.map(revise), subtitles: revision.subtitles.map(revise) }
      }] } };
    }
    default: return observations[2].result.ok ? { tool: "finish", args: { decision: "propose",
      message: "新版剧本里老周留在门外，相片从门缝递入。第 2 镜头的动作需要随之调整。" } } : clarify;
  }
}
const model = { info: { ready: true, model: "local-placeholder" }, fingerprint: "storypilot-local-demo",
  async generate(_system, input) {
    switch (input.type) {
      case "development_concepts":
        return { directions: ["明日来信", "失物认领", "最后一张照片"].map((title, index) => ({
          title, premise: input.theme + ["。一张照片指向第二天。", "。一位访客来找失物。", "。主角试图留住最后的线索。"][index],
          protagonist: "阿禾", conflict: "相信线索还是按原计划关店", twist: "线索来自未来",
          hook: "照片显影时日期变了", tradeoff: "两个角色，一处室内场景"
        })) };
      case "development_compare":
        return { recommended: 0, reason: "第一条最适合用一个场景呈现。", notes: ["有可见线索", "依赖对话", "节奏更慢"] };
      case "development_script":
        return { title: "明日照相馆", characters: [{name:"阿禾",role:"店员"},{name:"老周",role:"访客"}],
          beats:["发现照片","看见日期"], locations:["旧照相馆"], script, hook:"照片日期来自明天" };
      case "development_audit": return { issues: [] };
      case "asset-extraction":
        return { candidates: [
          { category:"character", name:"阿禾", description:"照相馆店员", quote:lines[0] },
          { category:"character", name:"老周", description:"照相馆访客", quote:lines[1] },
          { category:"scene", name:"旧照相馆", description:"夜晚室内，暖色灯光", quote:"夜里的旧照相馆" }
        ] };
      case "storyboard": {
        const source = input.script.split("\n").map(line => line.trim()).filter(Boolean).slice(0, 6);
        const chars = input.assets.filter(asset => asset.category === "character");
        const scenes = input.assets.filter(asset => asset.category === "scene");
        return { operations: source.map((line, index) => {
          const speaker = chars[index % chars.length];
          return { op:"insert", fields: { title:"镜头 " + (index+1), action:line, quote:line,
            framing:"中景", durationMs:5000, assetIds:[...(speaker ? [speaker.id] : []), ...scenes.map(asset => asset.id)],
            ...(speaker ? { lines:[{speakerAssetId:speaker.id,text:line.slice(0, 80)}] } : {}) } };
        }) };
      }
      case "revision_agent": return demoRevision(input);
      default: throw new Error("本地演示仅支持工作台制作链路");
    }
  }
};
const [png, mp4, wav] = await Promise.all(["placeholder.png","placeholder.mp4","placeholder.wav"].map(name =>
  readFile(new URL("./demo-media/" + name, import.meta.url))));
const provider = {
  ready:true,
  supports: kind => ["referenceImage","frame","video","speech"].includes(kind),
  async submit(job) { return job.kind + ":" + randomUUID(); },
  async status() { return { status:"succeeded" }; },
  async download(id) { return id.startsWith("speech:") ? wav : id.startsWith("video:") ? mp4 : png; }
};
process.env.STORYPILOT_VOICE_PRESETS = JSON.stringify([{id:"a",label:"占位音 A"},{id:"b",label:"占位音 B"}]);
const app = createApp({model,provider,accessConfig:{},quickDemo:true,workerInterval:80,
  dbPath: process.env.STORYPILOT_DEMO_DB_PATH || fileURLToPath(new URL("../data/demo/storypilot.sqlite", import.meta.url)) });
const port = Number(process.env.STORYPILOT_PORT || 47831);
app.server.listen(port, "127.0.0.1", () => console.log("StoryPilot local placeholder mode on http://127.0.0.1:" + port));
for (const signal of ["SIGINT","SIGTERM"]) process.once(signal, () => app.close());

