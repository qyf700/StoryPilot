import { readFile, stat } from "node:fs/promises";
import { limitedBytes, mediaLimit } from "./media.mjs";

const endpoint = "https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks";
const models = ["doubao-seedance-2-5-260628", "doubao-seedance-2-5-flash-261115"];
const frameLimit = 30_000_000;
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const rejected = message => Object.assign(new Error(message), { definitive: true });

function inputIssue(input) {
  const duration = input.durationMs / 1000;
  return Number.isInteger(duration) && duration >= 4 && duration <= 30 ? null
    : "Seedance 2.5 视频时长须为 4–30 秒的整数，请编辑镜头时长";
}

export function createSeedanceProvider(env = process.env, request = fetch) {
  const key = env.STORYPILOT_SEEDANCE_API_KEY?.trim();
  const configuredModel = env.STORYPILOT_SEEDANCE_MODEL?.trim();
  if (!key && !configuredModel) return null;
  if (!key) throw new Error("请配置 STORYPILOT_SEEDANCE_API_KEY");
  const model = configuredModel || models[0];
  if (!models.includes(model)) throw new Error("STORYPILOT_SEEDANCE_MODEL 须为 Seedance 2.5 或 2.5 flash 的模型 ID");

  async function ark(path, payload, onSubmit) {
    const body = payload ? JSON.stringify(payload) : undefined;
    onSubmit?.();
    const response = await request(endpoint + path, {
      method: payload ? "POST" : "GET",
      headers: { Authorization: "Bearer " + key, ...(payload && { "Content-Type": "application/json" }) },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) {
      const message = "火山方舟返回 HTTP " + response.status;
      if (response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) throw rejected(message);
      throw new Error(message);
    }
    return response.json();
  }
  const task = id => ark("/" + encodeURIComponent(id));
  return {
    id: "seedance:" + model,
    ready: true,
    pollIntervalMs: 3000,
    inputIssue,
    reportsSubmission: true,
    async submit({ input }, refs, onSubmit) {
      const issue = inputIssue(input);
      if (issue) throw rejected(issue);
      const frame = refs.find(ref => ref.versionId === input.frameVersionId);
      if (!frame || !imageTypes.has(frame.mime)) throw rejected("Seedance 2.5 需要选用 PNG、JPEG 或 WebP 首帧");
      let bytes;
      try {
        if ((await stat(frame.path)).size >= frameLimit) throw new Error();
        bytes = await readFile(frame.path);
      } catch { throw rejected("无法读取 Seedance 首帧，或文件达到 30 MB 上限"); }
      if (!bytes.length || bytes.length >= frameLimit) throw rejected("Seedance 首帧须小于 30 MB");
      const result = await ark("", {
        model,
        content: [
          { type: "text", text: [input.motion || input.image?.action, input.image?.framing].filter(Boolean).join("\n") },
          { type: "image_url", role: "first_frame", image_url: { url: "data:" + frame.mime + ";base64," + bytes.toString("base64") } }
        ],
        ratio: "adaptive",
        resolution: "720p",
        duration: input.durationMs / 1000,
        generate_audio: false
      }, onSubmit);
      if (typeof result.id !== "string" || !result.id) throw new Error("火山方舟未返回生成任务编号");
      return result.id;
    },
    async status(id) {
      const result = await task(id);
      const status = result.status;
      if (["failed", "expired", "cancelled"].includes(status)) {
        const code = result.error?.code;
        return { status: "failed", error: typeof code === "string" && /^[\w.:-]{1,80}$/.test(code)
          ? "Seedance " + code : "Seedance 任务已" + ({ failed: "失败", expired: "超时", cancelled: "取消" })[status] };
      }
      if (!["queued", "running", "succeeded"].includes(status)) throw new Error("火山方舟返回了未知任务状态");
      return { status };
    },
    async download(id) {
      const result = await task(id);
      let url;
      try { url = new URL(result.content?.video_url); }
      catch { throw rejected("火山方舟未返回有效的视频地址"); }
      if (url.protocol !== "https:" || url.port || url.username || url.password ||
          !/^[a-z0-9-]+\.tos-[a-z0-9-]+\.volces\.com$/.test(url.hostname)) throw rejected("火山方舟视频地址不受支持");
      const response = await request(url.href, { redirect: "error", signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error("火山方舟视频下载返回 HTTP " + response.status);
      return limitedBytes(response.body, mediaLimit);
    }
  };
}
