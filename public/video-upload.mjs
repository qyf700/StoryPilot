import { api } from "./workspace.mjs";

const endpoint = "/api/video-uploads";
export const smallVideoLimit = 32 * 1024 * 1024;
export const largeVideoLimit = 256 * 1024 * 1024;

async function resumeIdentity(file, owner, rights, source) {
  const fields = [owner, file.name, file.size, file.lastModified, rights, source];
  const blocks = [JSON.stringify(fields)];
  const blockBytes = 4 * 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += blockBytes) {
    const bytes = await file.slice(offset, offset + blockBytes).arrayBuffer();
    blocks.push(await crypto.subtle.digest("SHA-256", bytes));
  }
  const identity = await new Blob(blocks).arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", identity));
  return "storypilot-video-upload-" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function sendPart(path, bytes) {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message ?? "上传分块失败");
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function uploadVideoInParts(file, { owner, rights, source, onProgress }) {
  const storageKey = await resumeIdentity(file, owner, rights, source);
  let key;
  try { key = localStorage.getItem(storageKey); } catch {}
  if (!key) {
    key = crypto.randomUUID();
    try { localStorage.setItem(storageKey, key); } catch {}
  }
  const clearKey = () => { try { localStorage.removeItem(storageKey); } catch {} };
  const upload = await api(endpoint, { name: file.name, size: file.size, rights, source },
    { headers: { "Idempotency-Key": key } });
  if (upload.receipt) { clearKey(); return upload.receipt; }

  const path = endpoint + "/" + upload.id;
  let received = upload.received;
  onProgress(received, file.size);
  try {
    while (received < file.size) {
      const end = Math.min(file.size, received + upload.chunkBytes);
      const result = await sendPart(path + "/parts/" + Math.floor(received / upload.chunkBytes), file.slice(received, end));
      if (result.receipt) { clearKey(); return result.receipt; }
      if (result.received < end || result.received > file.size) throw new Error("服务端返回无效的续传进度");
      received = result.received;
      onProgress(received, file.size);
    }
    const result = await api(path + "/finish", {});
    clearKey();
    return result;
  } catch (error) {
    if ([400, 413, 422].includes(error.status)) {
      await api(path + "/cancel", {}).catch(() => {});
      clearKey();
    }
    throw error;
  }
}

