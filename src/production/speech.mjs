import { limitedBytes, mediaLimit } from "./media.mjs";

// Synchronous speech responses are staged durably until the ordinary download
// step has installed the audio as a versioned production asset.
export function directSpeech(db, env) {
  const url = new URL(env.STORYPILOT_TTS_BASE_URL || "https://api.openai.com/v1");
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1","localhost"].includes(url.hostname))))
    throw Error("配音服务需要 HTTPS 或本机地址");
  const endpoint = url.href.replace(/\/$/, "") + "/audio/speech";
  const model = env.STORYPILOT_TTS_MODEL || "gpt-4o-mini-tts";
  db.exec("CREATE TABLE IF NOT EXISTS speech_responses (task_id TEXT PRIMARY KEY, receipt TEXT UNIQUE NOT NULL, audio BLOB NOT NULL)");
  const cached = db.prepare("SELECT receipt FROM speech_responses WHERE task_id=?");
  return {
    id: "tts:" + endpoint + "#" + model, ready: Boolean(env.STORYPILOT_TTS_API_KEY), reportsSubmission:true,
    receipt: id => cached.get(id)?.receipt,
    release: id => db.prepare("DELETE FROM speech_responses WHERE task_id=?").run(id),
    async submit(job, refs, onSubmit) {
      const existing = cached.get(job.id);
      if (existing) return existing.receipt;
      onSubmit();
      const res = await fetch(endpoint, {method:"POST", redirect:"error", signal:AbortSignal.timeout(90000),
        headers:{Authorization:"Bearer "+env.STORYPILOT_TTS_API_KEY,"Content-Type":"application/json"},
        body:JSON.stringify({model, voice:job.input.voiceBinding.presetId, input:job.input.text, response_format:"mp3"})});
      if (!res.ok) {
        const error = Error("配音服务返回 HTTP "+res.status);
        error.definitive = [400,401,403,404,422].includes(res.status);
        throw error;
      }
      const audio = await limitedBytes(res.body, mediaLimit);
      const receipt = res.headers.get("x-request-id") || "local:"+job.id;
      db.prepare("INSERT INTO speech_responses VALUES (?,?,?)").run(job.id,receipt,audio);
      return receipt;
    },
    async status(receipt) {return {status:db.prepare("SELECT 1 FROM speech_responses WHERE receipt=?").get(receipt)?"succeeded":"failed"};},
    async download(receipt) {
      const row=db.prepare("SELECT audio FROM speech_responses WHERE receipt=?").get(receipt);
      if (!row) throw Error("缺少已保存的配音回包");
      return Buffer.from(row.audio);
    }
  };
}
