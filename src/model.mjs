import { createHash, randomUUID } from "node:crypto";

export const MODEL_TIMEOUT_MS = 90_000;

export class ModelError extends Error {
  constructor(message, status = "failed", retryAfterMs = null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryDelay(header) {
  if (!header) return 3_000;
  const seconds = Number(header);
  const millis = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(millis) ? Math.max(1000, Math.min(millis, 120_000)) : 3_000;
}

export function createModel(env = process.env, fetcher = fetch) {
  const base = env.STORYPILOT_LLM_BASE_URL?.trim();
  const model = env.STORYPILOT_LLM_MODEL?.trim();
  const key = env.STORYPILOT_LLM_API_KEY?.trim();
  const noThinking = env.STORYPILOT_LLM_DISABLE_THINKING === "1";
  const vision = env.STORYPILOT_LLM_VISION === "1";
  let endpoint;
  let reason = "请填写模型地址和模型名称";
  if (base && model) {
    try {
      const url = new URL(base);
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
        reason = "远程模型地址须使用无凭据的 HTTPS。本地模型可使用回环 HTTP";
      } else if (!key && !loopback) {
        reason = "请填写远程模型 API Key";
      } else {
        url.pathname = url.pathname.replace(/\/+$/, "") + "/chat/completions";
        endpoint = url;
        reason = "";
      }
    } catch {
      reason = "模型地址格式无效";
    }
  }
  const bridge = env.STORYPILOT_AGENT_ORIGIN && new URL(env.STORYPILOT_AGENT_ORIGIN);
  if (bridge && (bridge.origin !== "http://127.0.0.1:47833" || !/^[a-zA-Z0-9_-]{32,128}$/.test(env.STORYPILOT_AGENT_KEY ?? ""))) {
    throw new Error("Invalid private director gateway configuration");
  }
  return {
    info: { ready: Boolean(endpoint), vision: Boolean(endpoint && vision), model: model ?? "", host: endpoint?.host ?? "", reason },
    fingerprint: endpoint ? createHash("sha256").update(JSON.stringify([endpoint.href, model, noThinking])).digest("hex") : null,
    directorReady: bridge ? async () => {
      try {
        const response = await fetcher(new URL("/internal/readiness",bridge),{
          headers:{Authorization:"Bearer "+env.STORYPILOT_AGENT_KEY},signal:AbortSignal.timeout(3500),redirect:"error"
        });
        return response.ok && (await response.json()).ready === true;
      } catch {return false;}
    } : undefined,
    async generate(system, input, maxTokens, images = [], operationId) {
      if (!endpoint) throw new ModelError(reason);
      if (images.length && !vision) throw new ModelError("当前模型未启用图片输入");
      const headers = { "Content-Type": "application/json" };
      if (bridge) {
        headers.Authorization = "Bearer " + env.STORYPILOT_AGENT_KEY;
        headers["Idempotency-Key"] = operationId ?? randomUUID();
      } else if (key) headers.Authorization = "Bearer " + key;
      const text = JSON.stringify(input);
      const contentPart = images.length ? [{ type: "text", text }, ...images.map(image =>
        ({ type: "image_url", image_url: { url: image } }))] : text;
      const payload = {
        model, max_tokens: maxTokens, stream: false, response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: contentPart }]
      };
      if (noThinking) payload.enable_thinking = false;
      let response;
      try {
        response = await fetcher(bridge ? new URL("/v1/chat/completions",bridge) : endpoint, {
          method: "POST", headers, body: JSON.stringify(payload), redirect: "error",
          signal: AbortSignal.timeout(MODEL_TIMEOUT_MS)
        });
      } catch {
        throw new ModelError("模型请求中断，无法确认供应商是否已受理。", "uncertain");
      }
      if (response.status === 429) {
        throw new ModelError("供应商限流或额度不足。", "failed", retryDelay(response.headers.get("Retry-After")));
      }
      if (response.status >= 500 || response.status === 408) {
        throw new ModelError("模型服务返回 HTTP " + response.status + "，调用状态待确认。", "uncertain");
      }
      if (!response.ok) throw new ModelError("模型服务返回 HTTP " + response.status + "。请核对密钥、模型或接口参数。");
      let result;
      try {
        result = await response.json();
      } catch (error) {
        if (error instanceof SyntaxError) throw new ModelError("模型服务返回的响应格式无效。");
        throw new ModelError("模型响应读取中断，调用状态待确认。", "uncertain");
      }
      const choice = result.choices?.[0];
      const content = choice?.message?.content;
      if (choice?.finish_reason === "length") throw new ModelError("模型输出达到长度上限，请缩小任务范围。");
      if (typeof content !== "string") throw new ModelError("模型没有返回可用的文本。");
      try {
        return JSON.parse(content);
      } catch {
        throw new ModelError("模型响应不是有效的 JSON 对象。");
      }
    }
  };
}
