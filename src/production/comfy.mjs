import { readFileSync } from "node:fs";
import { readFile as readBytes } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { limitedBytes, mediaLimit } from "./media.mjs";

function rejected(message) {
  return Object.assign(new Error(message), { definitive: true });
}

function render(value, fields) {
  if (typeof value === "string") {
    if (Object.hasOwn(fields, value)) return fields[value];
    if (/^\$(?:PROMPT|DURATION_MS|SEED|FRAME|REF_\d+)$/.test(value)) {
      throw rejected("ComfyUI 工作流缺少参数 " + value);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => render(item, fields));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, render(item, fields)]));
  }
  return value;
}

function bindingSlots(value, slots = new Set()) {
  if (typeof value === "string" && /^\$(?:FRAME|REF_\d+)$/.test(value)) slots.add(value);
  if (value && typeof value === "object") for (const child of Object.values(value)) bindingSlots(child, slots);
  return slots;
}

export function createComfyProvider(env) {
  const endpoint = new URL(env.STORYPILOT_COMFY_URL);
  if (endpoint.username || endpoint.password || endpoint.hash || endpoint.search ||
    (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1"].includes(endpoint.hostname)))) {
    throw new Error("STORYPILOT_COMFY_URL must be HTTPS or local HTTP");
  }
  const safeBase = endpoint.href.replace(/\/$/, "");
  const workflows = Object.fromEntries(Object.entries({
    referenceImage: env.STORYPILOT_COMFY_REFERENCE_WORKFLOW,
    frame: env.STORYPILOT_COMFY_FRAME_WORKFLOW,
    video: env.STORYPILOT_COMFY_VIDEO_WORKFLOW
  }).filter(([, path]) => path).map(([kind, path]) => {
    const workflow = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (!workflow || Array.isArray(workflow) || !Object.values(workflow).every(node => node?.class_type && node?.inputs)) {
      throw new Error("ComfyUI 工作流须使用 API 格式: " + kind);
    }
    return [kind, workflow];
  }));
  const slotsByKind = Object.fromEntries(Object.entries(workflows).map(([kind, graph]) => [kind, bindingSlots(graph)]));
  function referenceIssue(kind, referenceCount, hasFrame) {
    const slots = slotsByKind[kind];
    if (!slots) return null;
    if (kind === "video" && !slots.has("$FRAME")) return "视频工作流必须包含 $FRAME 首帧输入";
    if (slots.has("$FRAME") && !hasFrame) return "工作流需要首帧图片";
    for (const slot of slots) {
      if (slot === "$FRAME") continue;
      const index = Number(slot.slice(5));
      if (index < 1 || index > referenceCount || slot !== "$REF_" + index) {
        return "工作流需要 " + slot + "，当前镜头绑定 " + referenceCount + " 张参考图";
      }
    }
    if (kind === "frame" && slots.size - Number(slots.has("$FRAME")) < referenceCount) {
      return "分镜工作流的参考图槽位不足，当前镜头绑定 " + referenceCount + " 张参考图";
    }
    return null;
  }
  const headers = env.STORYPILOT_MEDIA_KEY ? { Authorization: "Bearer " + env.STORYPILOT_MEDIA_KEY } : {};
  async function request(path, options = {}, deadline) {
    const timeout = AbortSignal.timeout(30000);
    const response = await fetch(safeBase + path, { ...options, headers: { ...headers, ...options.headers },
      signal: deadline ? AbortSignal.any([timeout, deadline]) : timeout, redirect: "error" });
    if (!response.ok) {
      const message = "ComfyUI 返回 HTTP " + response.status;
      if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) throw rejected(message);
      throw new Error(message);
    }
    return response;
  }
  const history = async promptId => {
    const result = await (await request("/history/" + encodeURIComponent(promptId))).json();
    return Object.hasOwn(result, promptId) ? result[promptId] : null;
  };
  return {
    ready: Object.keys(workflows).length > 0,
    supports: kind => Boolean(workflows[kind]),
    referenceIssue,
    reportsSubmission: true,
    async submit(job, refs, onSubmit) {
      const graph = workflows[job.kind];
      if (!graph) throw rejected("未配置该类型的 ComfyUI 工作流");
      const { input } = job;
      const image = input.image ?? input;
      const fields = { $PROMPT: [input.name, input.description, image.action, image.framing, image.prompt, image.characterNotes, input.motion]
        .filter(Boolean).join("\n"), $DURATION_MS: input.durationMs ?? 5000, $SEED: Math.floor(Math.random() * 2 ** 31) };
      const frame = refs.find(ref => ref.versionId === input.frameVersionId);
      const reference = refs.filter(ref => ref !== frame);
      const issue = referenceIssue(job.kind, reference.length, Boolean(frame));
      if (issue) throw rejected(issue);
      const slots = slotsByKind[job.kind];
      const used = reference.map((ref, index) => ["$REF_" + (index + 1), ref]);
      if (frame) used.push(["$FRAME", frame]);
      const deadline = AbortSignal.timeout(90000);
      for (const [key, ref] of used) {
        if (!slots.has(key)) continue;
        const form = new FormData();
        const name = randomUUID() + ({ "image/jpeg": ".jpg", "image/webp": ".webp" }[ref.mime] ?? ".png");
        form.append("image", new Blob([await readBytes(ref.path)], { type: ref.mime }), name);
        const upload = await (await request("/upload/image", { method: "POST", body: form }, deadline)).json();
        if (typeof upload.name !== "string") throw rejected("ComfyUI 未返回有效素材名");
        fields[key] = upload.subfolder ? upload.subfolder + "/" + upload.name : upload.name;
      }
      const prompt = render(graph, fields);
      const body = JSON.stringify({ prompt, client_id: job.id });
      onSubmit?.();
      const data = await (await request("/prompt", { method: "POST", headers: { "Content-Type": "application/json" },
        body }, deadline)).json();
      if (typeof data.prompt_id !== "string" || !data.prompt_id) throw new Error("ComfyUI 未返回任务号");
      return data.prompt_id;
    },
    async status(key) {
      const result = await history(key);
      if (result?.status?.status_str === "error") return { status: "failed" };
      return { status: result?.status?.completed ? "succeeded" : "running" };
    },
    async download(key, kind) {
      const result = await history(key);
      const pattern = kind === "video" ? /\.mp4$/i : /\.(png|jpe?g|webp)$/i;
      const outputs = Object.values(result?.outputs ?? {}).flatMap(output =>
        Object.values(output).filter(Array.isArray).flat());
      const media = outputs.find(output => typeof output?.filename === "string" && pattern.test(output.filename));
      if (!media) throw rejected("ComfyUI 历史结果里没有相应的输出文件");
      const query = new URLSearchParams({ filename: media.filename, subfolder: media.subfolder ?? "", type: media.type ?? "output" });
      return limitedBytes((await request("/view?" + query)).body, mediaLimit);
    }
  };
}
