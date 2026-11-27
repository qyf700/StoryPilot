import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { requireValue } from "../validation.mjs";
import { previsualization, provisionalCaptions } from "./previsualization.mjs";
import { clipCues } from "./clip-ranges.mjs";
import { applyOperations, quoteEvidence } from "./store.mjs";
import { renderTimeout } from "./render.mjs";

const execute = promisify(execFile);
const fps = 30;
const sampleRate = 24000;
export const roughTimingRecipe = 1;

const voices = [
  { pitch: 32, speed: 150 }, { pitch: 69, speed: 182 },
  { pitch: 48, speed: 190 }, { pitch: 80, speed: 157 },
  { pitch: 39, speed: 174 }, { pitch: 59, speed: 148 }
];
const defaultVoice = { pitch: 50, speed: 165 };
const stageLabel = /^(?:场景|地点|时间|动作|画面|镜头|场次|内景|外景|音效|字幕|配乐|音乐|转场|道具|人物|角色|注释|第.{1,8}[场幕镜]|SFX|BGM|INT\.?|EXT\.?|SCENE|SHOT)$/iu;
function attributed(line) {
  return /^([^：:\n]{1,20})[：:]\s*(.+)$/u.exec(line.trim());
}

export function scriptRoughShots(script, resolveSpeaker) {
  // Keep an attributed line together even when its dialogue spans several sentences.
  const paragraphs = script.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  requireValue(paragraphs.length && paragraphs.length <= 100, "请提供 1–100 段剧本，或先自行采用分镜");
  return paragraphs.map((line, index) => {
    const speaker = attributed(line);
    const stage = speaker && stageLabel.test(speaker[1].trim());
    const dialogue = speaker && !stage ? speaker[2].trim().replace(/^“([^”]+)”$|^「([^」]+)」$|^"([^"]+)"$/u, (_, a, b, c) => a ?? b ?? c) :
      Array.from(line.matchAll(/“([^”]+)”|「([^」]+)」|"([^"]+)"/gu), m => m[1] ?? m[2] ?? m[3]).join("\n");
    const name = speaker?.[1].trim();
    const role = resolveSpeaker && dialogue.length <= 500 && dialogue.trim() && name && !stage &&
      /^[\p{L}][\p{L}\p{M}\d ·'-]{0,19}$/u.test(name) &&
      !/(?:说|说道|问道|喊道|答道|写道)$/u.test(name) &&
      !/^https?$/iu.test(name)
      ? resolveSpeaker(name, line) : null;
    return { op: "insert", fields: { ...(role && {lines:[{speakerAssetId:role.id,text:dialogue}]}), title: speaker && !stage ? speaker[1].trim() + " · 对白" : "镜头 " + (index + 1),
      action: speaker && !stage ? speaker[1].trim() + "说话。" : line, dialogue, quote: line, durationMs: 5000 } };
  });
}

// Parentheses at the end distinguish a timing instruction from numbers in the scene.
function timedHeading(label) {
  const suffix = /(?:（([^（）]+)）|\(([^()]+)\))$/u.exec(label);
  if (!suffix) return null;
  const seconds = /^([+-]?\d+(?:\.\d+)?)\s*(?:秒|s)$/iu.exec((suffix[1] ?? suffix[2]).trim());
  if (!seconds) return null;
  const durationMs = Math.round(Number(seconds[1]) * 1000);
  requireValue(durationMs >= 500 && durationMs <= 120000 && !/\.\d{4}/u.test(seconds[1]),
    "镜头「" + label + "」时长须为 0.5–120 秒，最多保留三位小数");
  return {title:label.slice(0,suffix.index).trim(), durationMs};
}

// Only an explicit shot heading claims consecutive attributed turns. Preserve the
// original source span including CRLF, indentation and internal blank lines.
function groupScriptShots(script, operations) {
  const result = [];
  let cursor = 0;
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i];
    const source = op.fields.quote;
    const start = script.indexOf(source, cursor);
    cursor = start + source.length;
    const heading = /^(?:镜头|shot)\s*[：:]\s*(.+)$/iu.exec(source);
    if (!heading) { result.push(op); continue; }
    const timing = timedHeading(heading[1]);
    const title = timing ? timing.title || op.fields.title : heading[1];
    const fields = timing ? {...op.fields, durationMs:timing.durationMs,
      title:title.length <= 160 ? title : op.fields.title, action:title} : op.fields;
    const lines = [];
    const actions = [title];
    let end = i + 1;
    let sourceEnd = cursor;
    while (end < operations.length) {
      const fields = operations[end].fields;
      const action = /^(?:动作|画面)\s*[：:]\s*(.+)$/u.exec(fields.quote);
      if (fields.lines?.length) lines.push(...fields.lines);
      else if (action && !fields.dialogue) actions.push(action[1]);
      else break;
      sourceEnd = script.indexOf(fields.quote, sourceEnd) + fields.quote.length;
      end++;
    }
    const action = actions.join("\n");
    if ((!lines.length && !timing) || lines.length > 24 || action.length > 2500 || fields.dialogue) {
      result.push({...op, fields});
      continue;
    }
    i = end - 1;
    cursor = sourceEnd;
    result.push({op:"insert", fields:{...fields, title:title.length <= 160 ? title : fields.title,
      action, lines, dialogue:lines.length === 1 ? lines[0].text : "", quote:script.slice(start,cursor)}});
  }
  return result;
}

// Cast only script-attributed speech. A voice does not imply an on-screen reference.
export function buildScriptBoard(episode) {
  const script = episode.scripts.at(-1);
  const roles = Object.values(episode.assets).filter(asset => asset.category === "character");
  function resolveSpeaker(label, quote) {
    const key = label.normalize("NFC");
    let matches = roles.filter(role => role.name.normalize("NFC") === key);
    if (!matches.length) matches = roles.filter(role => role.aliases?.some(alias => alias.normalize("NFC") === key));
    if (matches.length) return matches.length === 1 ? matches[0] : null;
    const role = {id:randomUUID(), category:"character", name:label, description:"",
      evidence:quoteEvidence(script, quote), selected:null};
    episode.assets[role.id] = role;
    roles.push(role);
    return role;
  }
  const operations = scriptRoughShots(script.text, resolveSpeaker);
  const keys = applyOperations(episode, groupScriptShots(script.text, operations));
  for (const key of keys) {
    const shot = episode.shots[key];
    const line = shot.revisions[0].lines[0];
    if (shot.revisions[0].lines.length === 1) shot.scriptLineId = line.id;
  }
  return keys;
}

export function roughSourceRange(shot, video) {
  if (shot.trim?.videoVersionId === video.id) return shot.trim;
  return { startMs: 0, endMs: Math.min(video.durationMs, shot.revisions.at(-1).durationMs) };
}

const quotePairs = new Map([["“","”"],["‘","’"],["「","」"],["『","』"],['"','"'],["'","'"]]);
const dialogueCut = /^(?<speaker>[^，,。！？“‘「『"'：:]{0,20}?)说完[：:]?(?<open>[“‘「『"'])(?<quote>.+?)(?<close>[”’」』"'])(?:之后|以后|后)[，,]?(?:再)?切(?:到|成)?(?:画面)?(?<side>左侧|左边|右侧|右边|中间|中央)?(?:的)?特写$/u;
const cueKey = text => text.normalize("NFKC").replace(/\s+/gu,"").replace(/[。.!！?？…]+$/u,"");

function planAfterDialogue(match, range, subtitles) {
  const { speaker, quote, side } = match.groups;
  const target = cueKey(quote);
  const cues = [];
  for (const cue of subtitles) {
    // Work on the original media clock. A clipped exit is not the end of a line.
    if (cue.endMs <= range.startMs || cue.endMs > range.endMs) continue;
    const attributedCue = attributed(cue.text);
    const matchesLine = cueKey(cue.text) === target;
    const matchesSpeakerLine = attributedCue && (!speaker || cueKey(attributedCue[1]) === cueKey(speaker)) &&
      cueKey(attributedCue[2]) === target;
    if (!target || !(matchesLine || matchesSpeakerLine)) continue;
    cues.push({ startMs:cue.endMs, endMs:range.endMs, cueStartMs:cue.startMs, text:cue.text,
      available:range.endMs - cue.endMs >= 100 });
  }
  if (!cues.length) return { action:"review", reason:"当前保留区间内没有找到这句已保存字幕的结束时间。请核对字幕文字和时间，或手动选点。" };
  if (!cues.some(cue => cue.available)) return { action:"review", reason:"这句字幕结束后可用画面不足 100 毫秒，请调整裁切区间。" };
  cues.sort((a,b) => a.startMs - b.startMs || a.cueStartMs - b.cueStartMs);
  const position = side ? { x:side.startsWith("左") ? 0 : side.startsWith("右") ? 100 : 50, y:50 } : {};
  if (cues.length > 1) return { action:"choose", candidates:cues, ...position };
  return { action:"crop", anchor:"subtitle", startMs:cues[0].startMs, endMs:range.endMs, ...position };
}

// Only turn explicit, single-window framing instructions into an edit. Names in the
// instruction are context for the creator; this rule does not locate a person in the image.
export function planRoughCloseup(instruction, range, subtitles = []) {
  const text = instruction.trim().replace(/\s+/gu, "").replace(/[。！]$/u, "");
  const pause = /^(?:在)?(第一次|最后一次)(?:明显)?停顿(?:时|处|开始时)?[，,]?(?:再)?切(?:到|成)?(?:画面)?(左侧|右侧|中央|中间)特写$/u.exec(text);
  if (pause) return {action:"analyze-audio",last:pause[1]==="最后一次",x:pause[2]==="左侧"?0:pause[2]==="右侧"?100:50,y:50};
  const dialogue = dialogueCut.exec(text);
  if (dialogue && quotePairs.get(dialogue.groups.open) === dialogue.groups.close) {
    return planAfterDialogue(dialogue, range, subtitles);
  }
  const number = "(\\d+(?:\\.\\d+)?|[一二两三四五六七八九十])";
  const pattern = new RegExp("^(?:保留前" + number + "秒[，,])?(最后|开头)" + number +
    "秒[，,]?给(?:画面)?(左侧|左边|右侧|右边|中间|中央)(?:的[\\p{L}]{1,8}?)?(?:一个特写|做特写|特写)$", "u");
  const match = pattern.exec(text);
  if (!match) return { action: "review", reason: "请标明时段和画面位置，或看片后手动选框。原片中看不见的细节需要另选素材。" };
  const seconds = value => Number.isNaN(Number(value)) ? "零一二三四五六七八九十".indexOf(value.replace("两","二")) : Number(value);
  const length = Math.round(seconds(match[3]) * 1000);
  const startMs = match[2] === "最后" ? range.endMs - length : range.startMs;
  if (length < 100 || length > range.endMs - range.startMs ||
      (match[1] && startMs - range.startMs !== Math.round(seconds(match[1]) * 1000))) {
    return {action:"review", reason:"这段修改与镜头可用时长不一致，请重新指定起止点。"};
  }
  const x = match[4].startsWith("左") ? 0 : match[4].startsWith("右") ? 100 : 50;
  return { action:"crop", startMs, endMs:startMs+length, x, y:50 };
}

export function roughManifest(episode, media, recordingSlotsForShot) {
  const preview = previsualization(episode, media);
  // Seed casting from the source, so cutting or moving a shot does not recast other roles.
  const cast = new Map();
  function assign(name) {
    if (!name) return defaultVoice;
    const key = name.trim().normalize("NFC");
    if (!cast.has(key)) cast.set(key, voices[cast.size % voices.length]);
    return cast.get(key);
  }
  for (const line of (episode.scripts?.at(0)?.text ?? "").split(/\r?\n/)) {
    const speaker = attributed(line)?.[1]?.trim();
    if (speaker && !stageLabel.test(speaker)) assign(speaker);
  }
  for (const asset of Object.values(episode.assets)) {
    if (asset.category === "character") assign(asset.name);
  }
  const shots = preview.shots.map(shot => {
    const record = episode.shots[shot.id];
    const revision = record.revisions.at(-1);
    const videoId = record.selected.video;
    const selected = videoId && media(videoId);
    if (videoId) requireValue(selected?.slot === "video" && selected.episodeId === episode.id && selected.targetId === shot.id,
      "选用的视频不可用，请重新选片");
    const range = selected ? roughSourceRange(record, selected) : {startMs:0,endMs:revision.durationMs};
    const closeup = record.roughCloseup;
    const window = selected && closeup?.videoVersionId === videoId ? clipCues([closeup], range.startMs, range.endMs)[0] : null;
    const video = selected && { id: videoId, startMs: range.startMs, audioMode: revision.audioMode ?? "auto",
      closeup: window ? { startMs: window.startMs, endMs: window.endMs, x: window.x, y: window.y } : null };
    const sourceDuration = selected ? Math.max(range.endMs,Math.min(selected.durationMs,revision.durationMs)) : revision.durationMs;
    const slots = recordingSlotsForShot?.(shot.id,sourceDuration);
    if (video && slots) video.audioMode = "selectedVoice";
    const spoken = slots ? revision.lines.map(line => {
      const {startMs,endMs,recordingId,reusable} = slots.get(line.id);
      return {startMs,endMs,text:line.text,...(!recordingId && {missingLineId:line.id}),recordingId:reusable ? recordingId : null};
    }) : provisionalCaptions({ ...revision, subtitles: [] }).cues;
    const hasMissing = slots && revision.lines.some(line=>slots.get(line.id).weight);
    const pendingVoices = hasMissing && revision.lines.filter(line=>!slots.get(line.id).reusable).map(line=>{
      const {startMs,endMs,recordingId} = slots.get(line.id);
      return {lineId:line.id,text:line.text,startMs,endMs,needsRetake:Boolean(recordingId),visible:startMs<range.endMs && endMs>range.startMs};
    });
    const subtitles = revision.subtitles?.length ? revision.subtitles : slots ? spoken : shot.captions.cues;
    const aligned = spoken.length === subtitles.length && spoken.every((cue,i) => cue.text === subtitles[i].text && (!i || subtitles[i-1].endMs <= subtitles[i].startMs));
    const lines = revision.lines?.filter(line => line.text.trim()) ?? [];
    const titleRole = /^(.+) · 对白$/u.exec(revision.title)?.[1];
    const sourceRole = attributed(revision.evidence?.quote ?? revision.quote ?? "")?.[1]?.trim();
    const role = titleRole ?? (sourceRole && !stageLabel.test(sourceRole) ? sourceRole : null);
    const speech = revision.audioMode === "mute" ? [] : (!slots && aligned ? subtitles : spoken).map((cue, i) => {
      const line = lines[i];
      const speaker = line ? episode.assets[line.speakerAssetId]?.name : role;
      return { ...cue, voice: assign(speaker) };
    });
    // Keep the full source cues so a later trim hears the same performance.
    // Saved caption timings and recorded performances remain editing anchors.
    const sharedSource = [];
    if (slots && !revision.subtitles?.length) {
      for (let first=0;first<speech.length;) {
        if (!speech[first].missingLineId) { first++; continue; }
        let end=first+1;
        while (end<speech.length && speech[end].missingLineId) end++;
        if (end-first>=2 && speech[first].startMs<range.endMs && speech[end-1].endMs>range.startMs) {
          sharedSource.push(...speech.slice(first,end).map(cue=>({...cue,group:first})));
        }
        first=end;
      }
    }
    return { shotId: shot.id, shotRevisionId: shot.revisionId, title: shot.title, action: shot.action,
      ...(pendingVoices?.length ? {pendingVoices,allVoicesMissing:revision.lines.every(line=>slots.get(line.id).weight)} : {}),
      ...(sharedSource.length ? {sharedSource} : {}),
      image: video ? null : shot.image, video: video || null, durationMs:range.endMs - range.startMs,
      subtitles: clipCues(subtitles, range.startMs, range.endMs),
      speech: selected || slots ? clipCues(speech.map(cue => ({ ...cue, slotMs: cue.endMs - cue.startMs,
        offsetMs: Math.max(0, range.startMs - cue.startMs) })), range.startMs, range.endMs) : speech };
  });
  return { format: "mp4", purpose: "rough-cut", voiceRecipe: 10, motionRecipe: 1, timingRecipe: roughTimingRecipe, episodeRevisionId: episode.episodeRevisionId, shots };
}

// FFmpeg reads title cards from files with expansion disabled, so dialogue and
// stage directions are never interpolated into a filter or a command line.
function cardText(text, columns, rows) {
  const chars = [...text.replace(/\s+/gu, " ")];
  const lines = [];
  for (let i = 0; i < chars.length && lines.length < rows; i += columns) lines.push(chars.slice(i, i + columns).join(""));
  return lines.join("\n");
}

// Minimize the higher required playback rate, while keeping any line that
// already fits at natural speed. Preserve both outer edges and the inter-line pause.
export function sharedDialogueDurations(original, natural) {
  const sum = values=>values.reduce((a,b)=>a+b,0);
  const total = sum(original);
  if (natural.every((ms,i)=>ms<=original[i])) return [...original];
  // A feasible peak speed r requires ceil(natural/r) milliseconds for every
  // line, in addition to the per-line floor and protection for lines that fit.
  const floors = natural.map((ms,i)=>ms<=original[i] ? Math.max(34,ms) : 34);
  const allocation = rate=>natural.map((ms,i)=>Math.max(floors[i],Math.ceil(ms/rate)));
  let low=0, high=Math.max(...natural);
  for (let n=0;n<60;n++) {
    const mid=(low+high)/2;
    if (sum(allocation(mid))<=total) high=mid;
    else low=mid;
  }
  const result=allocation(high);
  for (let left=total-sum(result);left>0;left--) {
    let fastest=0;
    for (let i=1;i<result.length;i++) {
      if (natural[i]/result[i]>natural[fastest]/result[fastest]) fastest=i;
    }
    result[fastest]++;
  }
  return result;
}

function shareDialogueTime(shot, natural) {
  const originalMs = shot.sharedSource.map(cue=>cue.endMs-cue.startMs);
  const durations = [];
  for (let first=0;first<originalMs.length;) {
    let end=first+1;
    while (end<originalMs.length && shot.sharedSource[end].group===shot.sharedSource[first].group) end++;
    durations.push(...sharedDialogueDurations(originalMs.slice(first,end),natural.slice(first,end)));
    first=end;
  }
  let shift=0;
  const start = shot.video?.startMs ?? 0, end = start+shot.durationMs;
  const local = [];
  shot.sharedTiming = shot.sharedSource.map((source,index)=>{
    const cue = {...source};
    cue.startMs += shift;
    shift += durations[index]-originalMs[index];
    cue.endMs += shift;
    cue.slotMs = cue.endMs-cue.startMs;
    cue.offsetMs = Math.max(0,start-cue.startMs);
    const visible = cue.startMs<end && cue.endMs>start;
    Object.assign(shot.pendingVoices.find(row=>row.lineId===cue.missingLineId),{startMs:cue.startMs,endMs:cue.endMs,visible});
    local.push(...clipCues([cue],start,end));
    return {group:source.group ?? 0,lineId:cue.missingLineId,text:cue.text,naturalMs:natural[index],beforeMs:originalMs[index],
      slotMs:cue.slotMs,startMs:cue.startMs-start,fullyVisible:cue.startMs>=start && cue.endMs<=end};
  });
  const remaining = cues=>cues.filter(cue=>!shot.sharedSource.some(source=>source.missingLineId===cue.missingLineId));
  const byTime = (a,b)=>a.startMs-b.startMs;
  shot.speech = remaining(shot.speech).concat(local).sort(byTime);
  shot.subtitles = remaining(shot.subtitles).concat(local.map(({startMs,endMs,text,missingLineId})=>
    ({startMs,endMs,text,missingLineId}))).sort(byTime);
}

export function createRoughRenderer(env = process.env, cache) {
  const voice = env.STORYPILOT_ESPEAK || "espeak-ng";
  const ffmpeg = env.STORYPILOT_FFMPEG || "ffmpeg";
  const ffprobe = env.STORYPILOT_FFPROBE || "ffprobe";
  let installed, toolchain;
  async function videoStreams(path,signal) {
    const {stdout}=await execute(ffprobe,["-v","error","-show_entries","stream=codec_type","-of","json",path],
      {signal,windowsHide:true});
    const {streams}=JSON.parse(stdout);
    requireValue(streams.some(stream=>stream.codec_type==="video"),"选用素材缺少视频轨");
    return streams;
  }
  // Bump the format when the local voice, overlay, frame or encoding recipe changes.
  function segmentKey(shot, index, frames) {
    toolchain ??= [ffmpeg, voice].map((binary,i) => {
      const result = spawnSync(binary, [i ? "--version" : "-version"], {encoding:"utf8", timeout:3000, windowsHide:true});
      return [binary,result.stdout?.split("\n")[0] ?? ""];
    });
    const input = shot.video
      ? [shot.sharedSource ? ["rough-motion-shared-3",shot.sharedSource] : "rough-motion-v1", toolchain, shot.video, shot.durationMs,
        ["original", "mute"].includes(shot.video.audioMode) ? [] : shot.speech]
      : [shot.sharedSource ? ["rough-board-shared-1",shot.sharedSource] : "rough-segment-v1",toolchain,index,shot.title,shot.image?.id ?? null,
      shot.image ? null : shot.action,shot.durationMs,shot.speech];
    // Whole-frame segments can reuse the previous format. Fractional ones
    // depend on the allocated picture frames and use unrounded PCM lengths.
    if (frames * 1000 !== shot.durationMs * fps) input.push(roughTimingRecipe, frames);
    return createHash("sha256").update(JSON.stringify(input)).digest("hex");
  }
  async function renderCut(files, manifest, media, captions, episodeId) {
    await mkdir(files.path("."), { recursive: true });
    const dir = await mkdtemp(files.path("rough-"));
    const signal = AbortSignal.timeout(renderTimeout);
    const run = (binary, args, options = {}) => execute(binary, args, { cwd: dir, signal, windowsHide: true, ...options });
    const ff = (args, options) => run(ffmpeg, ["-nostdin","-hide_banner","-loglevel","error","-y", ...args], options);
    const metrics = { renderedShots:0, reusedShots:0, speechCalls:0 };
    const recordingPriority = [];
    async function renderSegment(shot, i, count, samples, clip, timing) {
      const audioTrack = Buffer.alloc(samples * 2);
      const motion = shot.video;
      let source, hasOriginal = false;
      if (motion) {
        source = resolve(files.path(media(motion.id).filename));
        const streams = await videoStreams(source,signal);
        hasOriginal = streams.some(stream => stream.codec_type === "audio") && ["auto","original"].includes(motion.audioMode);
      }
      const sourceArgs = source ? ["-ss", String(motion.startMs / 1000), "-i", source] : [];
      if (hasOriginal) {
        const { stdout } = await ff([...sourceArgs, "-map","0:a:0","-t",String(shot.durationMs / 1000),
          "-ac","1","-ar",String(sampleRate),"-f","s16le","pipe:1"], { encoding:"buffer", maxBuffer:audioTrack.length + 65536 });
        stdout.copy(audioTrack);
      }
      const rehearse = !hasOriginal && !["original","mute"].includes(motion?.audioMode);
      if (rehearse && (shot.sharedSource || shot.speech.some(cue => !cue.recordingId))) {
        installed ??= spawnSync(voice, ["--version"], { timeout:3000, stdio:"ignore" }).status === 0;
        requireValue(installed, "合成临时对白需要本机安装 eSpeak NG");
      }
      async function synthesize(cue,wav) {
        await writeFile(join(dir, "line.txt"), cue.text);
        metrics.speechCalls++;
        const { pitch, speed: rate } = cue.voice ?? defaultVoice;
        await run(voice, ["-b","1","-v",/\p{Script=Han}/u.test(cue.text) ? "cmn" : "en","-p",String(pitch),"-s",String(rate),"-f","line.txt","-w",wav]);
        const { stdout } = await run(ffprobe, ["-v","error","-show_entries","format=duration","-of","csv=p=0",wav]);
        const sourceSeconds = Number(stdout.trim());
        requireValue(Number.isFinite(sourceSeconds) && sourceSeconds > 0, "临时对白没有可读音轨");
        return {wav,sourceSeconds};
      }
      const prepared = new Map();
      if (rehearse && shot.sharedSource) {
        for (const [index,cue] of shot.sharedSource.entries()) {
          prepared.set(cue.missingLineId,await synthesize(cue,"pair-"+index+".wav"));
        }
        shareDialogueTime(shot,[...prepared.values()].map(take=>Math.ceil(take.sourceSeconds*1000)));
        timing.push(...shot.sharedTiming);
      }
      for (const cue of rehearse ? shot.speech : []) {
        if (cue.recordingId) {
          const input = resolve(files.path(media(cue.recordingId).filename));
          const {stdout} = await ff(["-i",input,"-ac","1","-ar",String(sampleRate),"-f","s16le","pipe:1"],
            {encoding:"buffer", maxBuffer:8*1024*1024});
          const first = Math.round((cue.offsetMs ?? 0)*sampleRate/1000);
          const length = Math.round((cue.endMs-cue.startMs)*sampleRate/1000);
          stdout.subarray(first*2,(first+length)*2).copy(audioTrack,Math.round(cue.startMs*sampleRate/1000)*2);
          continue;
        }
        const {wav,sourceSeconds} = prepared.get(cue.missingLineId) ?? await synthesize(cue,"line.wav");
        const slotSeconds = (cue.slotMs ?? (cue.endMs - cue.startMs)) / 1000;
        if (cue.missingLineId && !prepared.has(cue.missingLineId) && cue.endMs-cue.startMs===cue.slotMs) timing.push({
          lineId:cue.missingLineId,text:cue.text,startMs:cue.startMs,slotMs:cue.slotMs,naturalMs:Math.ceil(sourceSeconds*1000)
        });
        if (cue.measurePacing) metrics.naturalMs = Math.ceil(sourceSeconds * 1000);
        const speed = Math.max(1, sourceSeconds / slotSeconds);
        const tempo = [];
        let ratio = speed;
        while (ratio > 2) { tempo.push("atempo=2"); ratio /= 2; }
        tempo.push("atempo=" + ratio.toFixed(6));
        const { stdout: audio } = await ff(["-i",wav,"-af",tempo.join(","),"-t",String(slotSeconds),
          "-ac","1","-ar",String(sampleRate),"-f","s16le","pipe:1"], { encoding: "buffer", maxBuffer: 8*1024*1024 });
        const firstSample = Math.round((cue.offsetMs ?? 0) * sampleRate / 1000);
        const endSample = firstSample + Math.round((cue.endMs - cue.startMs) * sampleRate / 1000);
        audio.subarray(firstSample * 2, endSample * 2).copy(audioTrack, Math.round(cue.startMs * sampleRate / 1000) * 2);
      }
      const picture = shot.image && resolve(files.path(media(shot.image.id).filename));
      const inputs = motion ? sourceArgs : picture ? ["-loop","1","-framerate",String(fps),"-i",picture] :
        ["-f","lavfi","-i","color=c=0x172635:s=360x640:r=" + fps];
      await writeFile(join(dir, "title.txt"), cardText("S" + String(i+1).padStart(2,"0") + "  " + shot.title, 16, 2));
      await writeFile(join(dir, "action.txt"), cardText(shot.action, 16, 8));
      const overlay = (file, size, y) => "drawtext=font='Noto Sans CJK SC':textfile=" + file +
        ":expansion=none:fontsize=" + size + ":fontcolor=white:line_spacing=8:x=18:y=" + y +
        ":box=1:boxcolor=black@0.55:boxborderw=5";
      const canvas = motion ? "720:1280" : "360:640";
      const vf = ["scale=" + canvas + ":force_original_aspect_ratio=decrease:force_divisible_by=2","pad=" + canvas + ":(ow-iw)/2:(oh-ih)/2",
        "setsar=1"];
      if (motion) {
        vf.push("fps=" + fps);
        let zoom = "1", anchorX = 0, anchorY = 0;
        if (motion.closeup) {
          const { startMs, endMs, x, y } = motion.closeup;
          const first = Math.ceil(startMs * fps / 1000), last = Math.ceil(endMs * fps / 1000) - 1;
          zoom = "if(between(on," + first + "," + last + "),2,1)";
          anchorX = x / 100;
          anchorY = y / 100;
        }
        vf.push("zoompan=z='" + zoom + "':x='(iw-iw/zoom)*" + anchorX + "':y='(ih-ih/zoom)*" + anchorY +
          "':d=1:s=360x640:fps=" + fps);
        // Round the last partial output frame. Never fill a long missing interval with a still.
        vf.push("tpad=stop_mode=clone:stop_duration=0.034");
      } else {
        vf.push(overlay("title.txt",19,36));
        if (!picture) vf.push(overlay("action.txt",19,200));
      }
      await ff([...inputs,"-map","0:v:0","-vf",vf.join(","),"-frames:v",String(count),"-an","-threads","1","-c:v","libx264",
        "-preset",motion ? "veryfast" : "ultrafast", ...(motion ? ["-g","1","-qp","26"] : []), "-pix_fmt","yuv420p",clip]);
      if (motion) {
        const { stdout } = await run(ffprobe, ["-v","error","-select_streams","v:0","-show_entries","stream=nb_frames","-of","csv=p=0",clip]);
        requireValue(Number(stdout.trim()) === count, "选用视频的可解码画面不足，请缩短保留区间");
      }
      return audioTrack;
    }
    const clips = [];
    try {
      const pcm = await open(join(dir, "voice.pcm"), "w");
      try {
        let elapsedMs = 0, endFrame = 0;
        for (const [i, shot] of manifest.shots.entries()) {
          elapsedMs += shot.durationMs;
          const startFrame = endFrame;
          endFrame = Math.max(startFrame + 1, Math.round(elapsedMs * fps / 1000));
          const count = endFrame - startFrame;
          const samples = Math.round(shot.durationMs * sampleRate / 1000);
          const clip = "clip-" + i + ".mp4";
          const pictureIndex = shot.boardIndex ?? i;
          const signature = cache && episodeId && !shot.speech.some(cue => cue.measurePacing) ? segmentKey(shot, pictureIndex, count) : null;
          const saved = signature && await cache.get(episodeId, shot.shotId, signature, samples);
          const timing = saved?.timing ?? [];
          if (saved) {
            if (shot.sharedSource) shareDialogueTime(shot,shot.sharedSource.map(source=>timing.find(c=>c.lineId===source.missingLineId).naturalMs));
            await writeFile(join(dir,clip), saved.video);
            await pcm.appendFile(saved.pcm);
            metrics.reusedShots++;
          } else {
            const audioTrack = await renderSegment(shot, pictureIndex, count, samples, clip,timing);
            if (signature) await cache.put(episodeId, shot.shotId, signature, await readFile(join(dir,clip)), audioTrack,timing);
            await pcm.appendFile(audioTrack);
            metrics.renderedShots++;
          }
          for (const cue of timing) {
            if (cue.fullyVisible!==false && cue.naturalMs>cue.slotMs) recordingPriority.push({...cue,shotId:shot.shotId,shotNumber:i+1});
          }
          // The concat demuxer uses microseconds. Round absolute boundaries
          // before subtracting so timestamp error cannot build up per clip.
          const durationUs = Math.round(endFrame * 1e6 / fps) - Math.round(startFrame * 1e6 / fps);
          clips.push("file '" + clip + "'\nduration " + (durationUs / 1e6).toFixed(6));
        }
      } finally { await pcm.close(); }
      await writeFile(join(dir,"clips.txt"),clips.join("\n") + "\n");
      if (typeof captions==="function") captions = captions(manifest);
      const hasCaptions = Boolean(captions.trim());
      if (hasCaptions) await writeFile(join(dir,"captions.srt"),captions);
      await ff(["-f","concat","-safe","1","-i","clips.txt","-f","s16le","-ar",String(sampleRate),"-ac","1","-i","voice.pcm",
        ...(hasCaptions ? ["-i","captions.srt"] : []),"-map","0:v","-map","1:a","-c:v","copy","-c:a","aac",
        ...(hasCaptions ? ["-map","2:s","-c:s","mov_text","-disposition:s:0","default"] : []),"-movflags","+faststart","rough.mp4"]);
      const name = randomUUID() + ".mp4";
      await rename(join(dir,"rough.mp4"),files.path(name));
      return { filename:name, metrics,recordingPriority:recordingPriority.sort((a,b)=>b.naturalMs/b.slotMs-a.naturalMs/a.slotMs) };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  return {
    renderCut,
    async hasAudioTrack(path) {
      try {
        const streams=await videoStreams(path,AbortSignal.timeout(10000));
        return streams.some(stream=>stream.codec_type==="audio");
      } catch {
        requireValue(false,"无法读取所选视频的音轨，请检查素材与本机 FFprobe 后重试");
      }
    },
    async render(files, manifest, media, captions) {
      return (await renderCut(files, manifest, media, captions)).filename;
    }
  };
}
