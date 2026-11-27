import {createSeedanceProvider} from "./seedance.mjs";
import {repairUsage} from "./repair-usage.mjs";
import {seriesDirector} from "./series.mjs";
import {ltxRetake} from "./retake.mjs";
import {spliceTake} from "./studio-media.mjs";
import {studio as createStudio} from "./studio.mjs";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID as id } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { transaction } from "../db.mjs";
import { identifier, integer, items, missing, object, Problem, requireValue, shortText } from "../validation.mjs";
import { applyOperations, characterViews, conflict, createProductionStore, locateLine, matchesReferenceMedia, maxShotSubtitles, now, reviewEpisode, scriptDrifts, shotInput, speechInput } from "./store.mjs";
import { createFiles, makeProvider, readUpload, writeZip } from "./media.mjs";
import { callLedger } from "./call-ledger.mjs";
import { directSpeech } from "./speech.mjs";
import { createSourceTranscriber } from "./source-transcript.mjs";
import { createComfyProvider } from "./comfy.mjs";
import {observeDirectorTurn,directorTrace,directorMetrics} from "./director-trace.mjs";
import { REVISION_AGENT_TURNS } from "./revision-agent.mjs";
import { inspectStoryboard, findingMessage, applyStoryboardCorrections } from "./storyboard-brief.mjs";
import { createDevelopment } from "./development.mjs";
import { createRenderer, renderTimeout } from "./render.mjs";
import { editableTimeline, repairVideoRangeBlockers, repairVideoSourceEnd, repairedComposition } from "./timeline-repair.mjs";
import { createTimelineRenderer } from "./timeline-render.mjs";
import { FPS } from "./timeline-composition.mjs";
import { createTimelineExports, timelineExportKind } from "./timeline-exports.mjs";
import { inspectTimeline, simulateTimelineEdit, verifyTimelineEdit } from "./timeline-agent.mjs";
import { applyAssetDraft, extractAssetDraft } from "./asset-drafts.mjs";
import { referenceBindings, referenceCoverage, referenceName } from "./references.mjs";
import { createRoughCache } from "./rough-cache.mjs";
import { createRoughRenderer, planRoughCloseup, roughManifest, roughSourceRange, roughTimingRecipe, buildScriptBoard } from "./rough-cut.mjs";
import { previsualization } from "./previsualization.mjs";
import { episodePlaybackMilestones, moveTiming, productionMetrics, startTiming } from "./metrics.mjs";
import { inspectReviewImages } from "./visual-review.mjs";
import { clipCues, clipRange, usesLineSpeech } from "./clip-ranges.mjs";

const genKinds = ["referenceImage", "frame", "video", "speech"];
const mediaQuota = kind => kind === "video" ? "video" : kind === "speech" ? "text" : "image";
const mediaKinds = { frame: "storyboardImage", referenceImage: "referenceImage", video: "video", speech: "speech" };
const active = new Set(["queued", "submitting", "providerRunning", "downloading", "rendering"]);
const episodeMediaConcurrency = 2;
const noRepairMedia = "本次修改无需重新生成素材，可直接应用草案";
const stepFailed = step => step.taskId && step.state !== "succeeded" && !active.has(step.state);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const continuityFields = ["characterAppearance", "actionContinuity"];
function trialFeedbackSummary(job) {
  const feedback = job.trialFeedback;
  return feedback && { ...feedback, usableShotCount: feedback.usableShotIds.length, trialShotCount: job.input.trialShotIds.length };
}

const find = (entries, key, label) => {
  if (!Object.hasOwn(entries, key)) throw missing(label);
  return entries[key];
};

function localStoryboard(text) {
  const segments = text.match(/[^。！？\n]+[。！？]?/g)?.map(value => value.trim()).filter(Boolean) ?? [];
  return segments.slice(0, 24).map((quote, index) => ({
    op: "insert", fields: { title: "镜头 " + (index + 1), action: quote, quote,
      framing: index ? "中近景" : "中景", durationMs: 5000 }
  }));
}

function validateDraft(episode, result, type) {
  object(result, "模型草案");
  const operations = items(result.operations ?? [], 100, "草案操作").map(operation => {
    if (!Array.isArray(operation?.fields?.lines)) return operation;
    return { ...operation, fields: { ...operation.fields, lines: operation.fields.lines.map(line =>
      ({ ...object(line, "对白"), id: line.id ?? id() })) } };
  });
  if (type === "storyboard") requireValue(operations.length && operations.every(op => op.op === "insert"), "分镜草案须包含新增镜头");
  applyOperations(structuredClone(episode), operations);
  const script = episode.scripts.at(-1);
  const storyWarnings = items(result.storyWarnings ?? [], 30, "剧情提示").map(warning => {
    object(warning);
    find(episode.shots, warning.shotId, "关联镜头");
    const reason = shortText(warning.reason, "说明", 1500, true);
    const quote = typeof warning.quote === "string" ? warning.quote : "";
    const startOffset = quote ? script.text.indexOf(quote) : -1;
    const evidence = startOffset >= 0 && script.text.indexOf(quote, startOffset + 1) < 0
      ? { scriptRevisionId: script.id, startOffset, endOffset: startOffset + quote.length, quote } : null;
    return { shotId: warning.shotId, reason, evidence };
  });
  return { operations, storyWarnings };
}

function stagedShots(episode, operations) {
  const proposed = structuredClone(episode);
  const changed = new Set(applyOperations(proposed, operations));
  return { order: proposed.order, shots: Object.fromEntries([...changed].map(key => [key, proposed.shots[key]])) };
}

function applyStagedShots(episode, stage) {
  if (!stage) return;
  episode.order = stage.order;
  for (const [key, shot] of Object.entries(stage.shots)) {
    if (shot) episode.shots[key] = structuredClone(shot);
    else delete episode.shots[key];
  }
}

function applyTrialRevisions(episode, revisions = {}, selected = Object.keys(revisions)) {
  for (const shotId of selected) {
    if (revisions[shotId]) episode.shots[shotId].revisions.push(revisions[shotId]);
  }
}

// A still storyboard can hold longer. A selected performance, source clip or
// authored subtitle would need a separate edit to its timing.
function dialogueExtensions(episode, manifest) {
  if (episode.episodeRevisionId !== manifest.episodeRevisionId) return [];
  const risks = manifest.recordingPriority ?? [];
  return manifest.shots.flatMap((shot,index) => {
    const record = episode.shots[shot.shotId];
    const revision = record?.revisions.at(-1);
    if (!shot.allVoicesMissing || !revision || record.selected.video || record.selected.audio ||
        revision.subtitles?.length || Object.values(record.selectedSpeech ?? {}).some(Boolean)) return [];
    const over = risks.filter(row => row.shotId === shot.shotId);
    if (!over.length) return [];
    const measured = new Map((shot.sharedTiming ?? over).map(row => [row.lineId, row.naturalMs]));
    let durationMs = 0;
    for (const line of revision.lines) {
      const naturalMs = measured.get(line.id);
      if (!Number.isSafeInteger(naturalMs) || naturalMs <= 0) return [];
      durationMs += line.gapMs + Math.max(34,naturalMs);
    }
    const extraMs = durationMs - revision.durationMs;
    return extraMs > 0 && durationMs <= 120000 ? [{shotId:shot.shotId,shotNumber:index+1,durationMs,extraMs}] : [];
  });
}

function shotTimeline(manifest) {
  let endMs = 0;
  let frames = 0;
  return manifest.shots.map(shot => {
    const startMs = endMs;
    if (manifest.format === "mp4" && manifest.timingRecipe !== roughTimingRecipe) {
      frames += Math.ceil(shot.durationMs * 30 / 1000);
      endMs = Math.round(frames * 1000 / 30);
    } else endMs += shot.durationMs;
    return { ...shot, startMs, endMs };
  });
}

function exportSrt(manifest, vtt = false) {
  const toTime = ms => [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
    .map(n => String(n).padStart(2, "0")).join(":") + (vtt ? "." : ",") + String(ms % 1000).padStart(3, "0");
  const cueText = text => {
    const lines = text.split(/\r?\n/).filter(line => line.trim()).join("\n");
    return vtt ? lines.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") : lines;
  };
  let index = 0;
  return (vtt ? "WEBVTT\n\n" : "") + shotTimeline(manifest).flatMap(shot => {
    const base = shot.startMs;
    return [...shot.subtitles].sort((a, b) => a.startMs - b.startMs).map(subtitle => [
      ++index, toTime(base + subtitle.startMs) + " --> " + toTime(base + subtitle.endMs), cueText(subtitle.text), ""
    ].join("\n"));
  }).join("\n");
}

export function createProduction({ requireDeclaration = false, db, story, model, directory, prices = readPrices(), provider = process.env.STORYPILOT_COMFY_URL
  ? createComfyProvider(process.env) : makeProvider(), renderer = createRenderer(),
  voicePresets = readVoices(), speechProvider = process.env.STORYPILOT_SPEECH_URL ?
    makeProvider({ STORYPILOT_MEDIA_URL: process.env.STORYPILOT_SPEECH_URL, STORYPILOT_MEDIA_KEY: process.env.STORYPILOT_SPEECH_KEY }) : provider,
  videoProvider, sourceTranscriber = createSourceTranscriber() }) {
  const nativeSpeech = process.env.STORYPILOT_TTS_API_KEY ? directSpeech(db,process.env) : null;
  const currentSpeechProviderId=nativeSpeech?.id ?? "speech-gateway";
  const store = createProductionStore(db, story);
  const ledger = callLedger(db);
  const currentVideoProviderId = videoProvider?.id ?? null;
  const retakeService=ltxRetake();
  const draftVideo=process.env.STORYPILOT_DRAFT_SEEDANCE_MODEL && process.env.STORYPILOT_SEEDANCE_API_KEY?
    createSeedanceProvider({...process.env,STORYPILOT_SEEDANCE_MODEL:process.env.STORYPILOT_DRAFT_SEEDANCE_MODEL}):null;
  function providerFor(kind, providerId) {
    if(kind==="video" && providerId===retakeService.id){requireValue(retakeService.ready,"请配置 LTX 密钥");return retakeService;}
    if(kind==="video"&&draftVideo&&providerId===draftVideo.id)return draftVideo;
    if (kind === "speech") {
      if (!providerId || providerId === "speech-gateway") return speechProvider;
      if (!nativeSpeech || providerId !== nativeSpeech.id) throw conflict("请恢复任务使用的配音配置");
      return nativeSpeech;
    }
    if (kind !== "video" || !providerId) return provider;
    if (providerId !== currentVideoProviderId) throw conflict("视频供应商配置已变更，请恢复原配置或重新预检");
    return videoProvider;
  }
  const alternativeVideo = draftVideo && draftVideo.id !== currentVideoProviderId ? draftVideo : null;
  const videoChoices = [{ key: "default", label: currentVideoProviderId ? "默认 · " + currentVideoProviderId : "默认视频工作流" },
    ...(alternativeVideo ? [{ key: "draft", label: "备用 · " + alternativeVideo.id }] : [])];
  const videoRate = process.env.STORYPILOT_DRAFT_VIDEO_SECOND_PRICE?.trim();
  const alternativePrices = { ...prices, video: videoRate ? Number(videoRate) : undefined };
  if (alternativeVideo && videoRate && (!Number.isFinite(alternativePrices.video) || alternativePrices.video < 0 || alternativePrices.video > 10000)) {
    throw new Error("STORYPILOT_DRAFT_VIDEO_SECOND_PRICE 价格无效");
  }
  function supports(kind, videoProviderId = currentVideoProviderId) {
    const service = providerFor(kind, kind === "video" ? videoProviderId : kind === "speech" ? currentSpeechProviderId : null);
    return Boolean(service.ready && service.supports?.(kind) !== false &&
      (kind !== "speech" || (voicePresets.length && renderer.ready)));
  }
  const development = createDevelopment({ db, model, createEpisode: store.createEpisode });
  const files = createFiles(directory);
  const roughCache = createRoughCache(db);
  const roughRenderer = createRoughRenderer(process.env, roughCache);
  const pendingProbes = new Map();
  async function inspectAutomaticSources(episode,shotIds) {
    for (const shotId of shotIds) {
      const shot=episode.shots[shotId];
      const revision=shot?.revisions.at(-1);
      if (!shot?.selected.video || !usesLineSpeech(shot) || revision.audioMode ||
          revision.lines.some(line=>shot.selectedSpeech?.[line.id])) continue;
      const videoId=shot.selected.video;
      if (roughCache.audioTrack(videoId)!==undefined) continue;
      if (!pendingProbes.has(videoId)) {
        const media=store.media(videoId);
        requireValue(media?.episodeId===episode.id && media.targetId===shotId && media.slot==="video","选用的视频不可用");
        const probe=roughRenderer.hasAudioTrack(files.path(media.filename))
          .then(present=>roughCache.rememberAudioTrack(videoId,present))
          .finally(()=>pendingProbes.delete(videoId));
        pendingProbes.set(videoId,probe);
      }
      await pendingProbes.get(videoId);
    }
  }
  const timelineRenderer = createTimelineRenderer();
  const taskRow = key => db.prepare("SELECT * FROM production_tasks WHERE id=?").get(key);
  const task = key => {
    const row = taskRow(key);
    if (!row) throw missing("任务");
    return JSON.parse(row.doc);
  };
  function matchesFilm(head, episode, film) {
    return head.timelineRevisionId === film.input.manifest.timelineRevisionId ||
      (film.id === episode.timelineFilmId && isDeepStrictEqual(head.timeline, editableTimeline(film.input.manifest)));
  }
  function addTask(episode, kind, input) {
    if (kind === "repair") {
      input = { ...input, steps: input.steps.map(step => {
        const shot = episode.shots[step.shotId ?? step.targetId];
        const beforeVersionId = step.kind === "speech" ? shot?.selectedSpeech?.[step.targetId] : shot?.selected[step.kind];
        return { ...step, beforeVersionId: beforeVersionId ?? null };
      }) };
    }
    const job = { id: id(), episodeId: episode.id, kind, state: "queued", input, createdAt: now(), updatedAt: now() };
    if (["repair", "render", "rough-cut", "dialogue-audition", timelineExportKind].includes(kind) || genKinds.includes(kind)) job.timing = startTiming(Date.now());
    db.prepare("INSERT INTO production_tasks (id,episode_id,kind,state,next_at,doc) VALUES (?,?,?,?,?,?)")
      .run(job.id, episode.id, kind, job.state, Date.now(), JSON.stringify(job));
    return job;
  }
  function tasks(episode) {
    return db.prepare("SELECT doc FROM production_tasks WHERE episode_id=? AND kind<>? ORDER BY rowid DESC")
      .all(episode.id, timelineExportKind)
      .map(row => JSON.parse(row.doc));
  }
  function trialComparison(projectId, job, peer) {
    const ordered = job.input.trialReferenceMode === "primary" ? [job, peer] : [peer, job];
    const [primary, multiAngle] = ordered;
    if (primary.input.trialReferenceMode !== "primary" || multiAngle.input.trialReferenceMode !== "multi-angle" ||
        primary.episodeId !== multiAngle.episodeId || primary.input.base !== multiAngle.input.base ||
        !same(primary.input.trialShotIds, multiAngle.input.trialShotIds) ||
        (primary.input.videoProviderId ?? null) !== (multiAngle.input.videoProviderId ?? null)) {
      throw missing("对照试拍");
    }
    const calls = ledger.forParents(projectId, ordered.map(run => run.id));
    const groups = ordered.map(run => {
      if (run.state !== "succeeded" || !run.renderId) throw conflict("两组试拍完成后可导出验收证据");
      const render = task(run.renderId);
      if (render.state !== "succeeded" || !render.filename) throw conflict("两组试拍完成后可导出验收证据");
      const { manifest } = render.input;
      const ownCalls = calls.filter(call => call.parentId === run.id);
      const metrics = publicTask(run).metrics;
      return {
        mode: run.input.trialReferenceMode, taskId: run.id, renderId: render.id, adopted: Boolean(run.adopted),
        shots: manifest.shots.map(({ shotId, frameVersionId, videoVersionId, referenceVersions }) =>
          ({ shotId, frameVersionId, videoVersionId, referenceVersions })),
        videoEvidence: manifest.trialVideoEvidence ?? null, feedback: trialFeedbackSummary(run) ?? null,
        playableMs: metrics?.playableMs ?? null, providerSubmissions: metrics?.providerSubmissions ?? ownCalls.length,
        calls: ownCalls, pendingBills: ownCalls.filter(call => !call.bill).length
      };
    });
    return { schemaVersion: 1, projectId, episodeId: job.episodeId, baseEpisodeRevisionId: job.input.base,
      shotIds: job.input.trialShotIds, groups };
  }
  function observeRepairSteps(job, collect) {
    return (job.steps ?? job.input.steps).map(step => {
      if (!step.taskId) return step;
      const child = task(step.taskId);
      collect?.(child, step.priorTaskIds ?? []);
      if (child.repairIssue) return { ...step, state: "failed", resultVersionId: child.resultVersionId,
        issue: child.repairIssue, allowedActions: ["resubmit"] };
      return { ...step, state: child.state, resultVersionId: child.resultVersionId, allowedActions: taskActions(child) };
    });
  }
  function queueRepairStep(job, steps, step, child, fields = {}) {
    step.state = child.state;
    step.allowedActions = [];
    updateTask(job, "queued", { steps, recoveryTaskId: child.id, error: null, ...fields });
  }
  function reopenProviderRead(child, mode) {
    if (mode === "query") updateTask(child, "providerRunning", { queryFailures: 0, error: null });
    else updateTask(child, "downloading", { error: null });
  }
  function failedCandidateRender(job) {
    if (!job.renderId || !renderer.ready) return null;
    const render = task(job.renderId);
    return render.state === "failed" && render.input.candidate ? render : null;
  }
  function reopenCandidateRender(job, render, fields = {}) {
    updateTask(render, "queued", { error: null });
    updateTask(job, "queued", { error: null, recoveryTaskId: null, ...fields });
  }
  function retrySeriesStep(episode, job) {
    if (job.state !== "failed" || job.input.base !== episode.episodeRevisionId) return null;
    const render = failedCandidateRender(job);
    if (render) {
      reopenCandidateRender(job, render);
      return "render";
    }
    const steps = observeRepairSteps(job);
    const download = steps.find(item => item.state === "downloadFailed" && task(item.taskId).providerJobId);
    const step = download ?? steps.find(item => item.allowedActions?.includes("query"));
    if (!step) return null;
    const mode = download ? "download" : "query";
    const child = task(step.taskId);
    reopenProviderRead(child, mode);
    queueRepairStep(job, steps, step, task(child.id));
    return mode;
  }
  function needsSubmissionConfirmation(job) {
    return job?.state === "failed" && observeRepairSteps(job).some(step =>
      step.state === "submissionUnknown" && step.allowedActions?.includes("resubmit"));
  }
  function taskActions(job) {
    const allowedActions = {
      submissionUnknown: job.providerJobId ? ["query"] : ["resubmit"],
      downloadFailed: ["download"], failed: []
    }[job.state] ?? [];
    if (job.state === "failed" && genKinds.includes(job.kind)) allowedActions.push("resubmit");
    if (job.state === "failed" && job.kind === "render" && !job.input.candidate && renderer.ready) allowedActions.push("render");
    return allowedActions;
  }
  function publicTask(job, episodeRevisionId) {
    const { id: taskId, kind, state, updatedAt, resultVersionId, error, filename } = job;
    const children = [];
    const steps = kind === "repair" ? observeRepairSteps(job, (child, priorIds) => {
      if (job.timing) children.push(child, ...priorIds.map(task));
    }) : undefined;
    const candidateRender = kind === "repair" && job.renderId ? task(job.renderId) : null;
    const renders = job.timing && kind === "repair"
      ? (candidateRender ? [candidateRender] : (job.measurementRenderIds ?? []).map(task)) : [];
    return { id: taskId, taskId, kind, state, updatedAt, resultVersionId, error, allowedActions: taskActions(job),
      metrics: productionMetrics(job, Date.now(), children, renders),
      targetId: job.input.targetId, draftId: job.input.draftId, parentId: job.input.repairId, available: Boolean(filename),
      episodeRevisionId: ["render", "rough-cut"].includes(kind) ? job.input.manifest.episodeRevisionId : undefined,
      roughMetrics: kind === "rough-cut" ? job.roughMetrics : undefined,
      pacing: job.pacing, sharedTiming:job.sharedTiming, captionSplitAvailable: job.input.timingWindow?.autoCaptions, clueCaption: job.input.clueCaption, shortText: job.kind === "short-dialogue" ? job.shortText : undefined,
      candidate: kind === "render" ? Boolean(job.input.candidate) : undefined,
      trial: kind === "render" ? Boolean(job.input.manifest.trial) : undefined,
      directorTurn: job.input.director ? job.agent?.observations.length ?? 0 : undefined,
      repair: kind === "repair" ? { steps, adopted: Boolean(job.adopted),
        episodeProduction: Boolean(job.input.episodeProduction), trialShotIds: job.input.trialShotIds, renderId: job.renderId,
        trialReferenceMode: job.input.trialReferenceMode, videoProviderId: job.input.videoProviderId, videoProfile: job.input.videoProfile,
        trialBaseRevisionId: job.input.trialReferenceMode ? job.input.base : undefined,
        trialPrevisualization: job.input.trialPrevisualization,
        stale: Boolean(episodeRevisionId && job.input.base !== episodeRevisionId && !job.adopted),
        trialFeedback: trialFeedbackSummary(job), trialAdoptedShotIds: job.trialAdoptedShotIds,
        staged: Boolean(job.input.stage), previewFilm: Boolean(job.input.previewFilm), undone: Boolean(job.undone),
        budgetMinor:job.input.budgetMinor, currency:job.input.currency, sourceRenderId: job.input.sourceRenderId, timelineExportId: job.input.timelineExportId,
        canUndo: Boolean(job.undo && !job.undone && job.adoptedEpisodeRevisionId === episodeRevisionId),
        timelineVerification: state === "succeeded" ? job.input.timelineVerification : undefined,
        renderState: candidateRender?.state, canRetryRender: state === "failed" && renderer.ready &&
          episodeRevisionId === job.input.base && candidateRender?.state === "failed" } : undefined };
  }
  const asMedia = (value, episode) => {
    const { id, targetId, slot, mime, durationMs, origin, createdAt, shotRevisionId, input } = value;
    const shot = episode?.shots[targetId];
    const freshness = shot ? (same(input, shotInput(episode, shot, slot)) ? "current" : "stale") : undefined;
    return { id, targetId, slot, mime, durationMs, origin, createdAt, shotRevisionId, input, freshness, declaration:value.declaration };
  };
  const owned = (project, episodeId) => {
    const episode = store.episode(episodeId);
    if (episode.projectId !== project) throw missing("剧集");
    return episode;
  };
  function base(episode, expected) {
    if (episode.episodeRevisionId !== expected) {
      throw conflict("剧集已更新，请重新核对", { episodeRevisionId: episode.episodeRevisionId });
    }
  }
  function overview(e) {
    const state = store.overview(e);
    const publicShots = Object.fromEntries(state.order.map(key => {
      const { id, selected, revisions } = state.shots[key];
      const trim = state.shots[key].trim;
      return [key, { id, selected, selectedSpeech: state.shots[key].selectedSpeech ?? {}, revision: revisions.at(-1),
        references: referenceCoverage(e, e.shots[key], store.media),
        roughCloseup: state.shots[key].roughCloseup?.videoVersionId === selected.video ? state.shots[key].roughCloseup : undefined,
        trim: trim?.videoVersionId === selected.video ? trim : undefined }];
    }));
    const { scripts, drafts, ...rest } = state;
    const openDrafts = drafts.filter(item => !["applied", "discarded", "staged", "continued"].includes(item.state));
    const jobs = tasks(e);
    return { ...rest, shots: publicShots, scriptHistory: scripts, drafts: openDrafts.filter(item => item.type !== "assets"),
      assetDrafts: openDrafts.filter(item => item.type === "assets"), voicePresets,
      playbackMilestones: episodePlaybackMilestones(e, jobs),
      tasks: jobs.map(job => publicTask(job, e.episodeRevisionId)), capabilities: { media: provider.ready || Boolean(videoProvider),
        model: model.info.ready, render: renderer.ready, referenceImage: supports("referenceImage"), sourceTranscript: sourceTranscriber.ready, uploadMaxBytes: 33554432 } };
  }
  function updateTask(job, state, fields = {}, delay = 0, token = null) {
    const updated = { ...job, ...fields, state, updatedAt: now() };
    if (job.timing) {
      const phase = !active.has(state) ? null : job.kind === "repair" ? "orchestration" :
        state === "providerRunning" ? "generation" : "queue";
      updated.timing = moveTiming(job.timing, phase, Date.now());
    }
    const sql = "UPDATE production_tasks SET doc=?, state=?, next_at=?, lease=NULL, lease_until=NULL WHERE id=?";
    const args = [JSON.stringify(updated), state, Date.now() + delay, job.id];
    return Boolean((token ? db.prepare(sql + " AND lease=?").run(...args, token) : db.prepare(sql).run(...args)).changes);
  }
  function claim(renderOnly) {
    return transaction(db, () => {
      const time = Date.now();
      const row = db.prepare("SELECT * FROM production_tasks WHERE (kind IN ('render','timeline-export','rough-cut','dialogue-audition','source-transcript') OR (kind='short-dialogue' AND json_extract(doc,'$.shortText') IS NOT NULL))=? AND state IN ('queued','submitting','providerRunning','downloading','rendering') AND next_at<=? AND (lease IS NULL OR lease_until<=?) ORDER BY next_at,rowid LIMIT 1").get(Number(renderOnly), time, time);
      if (!row) return null;
      const job = JSON.parse(row.doc);
      if (job.state === "submitting") {
        const receipt = job.kind === "speech" && nativeSpeech?.receipt(job.id);
        if (receipt) updateTask(job, "downloading", {providerJobId:receipt});
        else updateTask(job, "submissionUnknown", { error: "上次提交中断，请核对供应商任务" });
        return null;
      }
      if (row.lease && job.kind === "short-dialogue" && !job.shortText) {
        updateTask(job,"failed",{error:"文本请求中断，结果未确认。请重新发起短稿请求。"});
        return null;
      }
      if (row.lease && job.kind === "draft" && !job.input.director && job.input.snapshot.voiceOnly?.length) {
        const error = "分镜调用中断，模型结果未确认，请核对后重新发起";
        const draft = store.draft(job.input.draftId);
        if (draft.state === "generating") store.saveDraft({ ...draft, state: "failed", error });
        updateTask(job, "failed", {error});
        return null;
      }
      const token = id();
      if (genKinds.includes(job.kind) && job.state === "queued") job.state = "submitting";
      if (renderOnly) job.state = "rendering";
      const phase = { rendering: "render", downloading: "download", providerRunning: "generation" }[job.state]
        ?? (job.kind === "repair" ? "orchestration" : "queue");
      if (job.timing) job.timing = moveTiming(job.timing, phase, time);
      db.prepare("UPDATE production_tasks SET state=?,doc=?,lease=?,lease_until=? WHERE id=?")
        .run(job.state, JSON.stringify(job), token, time + (renderOnly ? renderTimeout * (job.kind === "dialogue-audition" ? 3 : 1) + 30000 : 120000), job.id);
      return { job, token };
    });
  }
  function targetSpec(e, kind, targetId, { frameVersionId, framePending = false, videoProviderId = currentVideoProviderId } = {}) {
    if (kind === "speech") {
      const target = locateLine(e, targetId);
      if (!target) throw missing("对白");
      const input = speechInput(e, target.line);
      requireValue(input.voiceBinding && voicePresets.some(preset => preset.id === input.voiceBinding.presetId),
        "请为对白角色选择可用音色");
      return { targetId, kind, input, refs: [], providerId:currentSpeechProviderId, shotRevisionId: target.shot.revisions.at(-1).id };
    }
    if (kind === "referenceImage") {
      const asset = find(e.assets, targetId, "素材");
      return { targetId, kind, input: { name: asset.name, category: asset.category, description: asset.description }, refs: [] };
    }
    const shot = find(e.shots, targetId, "镜头");
    const input = shotInput(e, shot, kind);
    const bindings = referenceBindings(e, shot, store.media);
    const missingImages = bindings.filter(ref => !ref.versionId);
    if (missingImages.length) throw new Problem(422, "reference_required",
      "请为以下素材选用参考图：" + missingImages.map(ref => ref.name).join("、"),
      { targetId, assetIds: missingImages.map(ref => ref.assetId) });
    const refs = bindings.map(ref => ref.versionId);
    const binding = kind === "video" ? videoProviderId : null;
    const service = providerFor(kind, binding);
    if(kind==="video" && input.motionReferenceId){
      requireValue(service.motionReference===true,"当前视频工作流没有启用动态参考。请换支持的网关或从导演台解除绑定。");
      refs.push(input.motionReferenceId);
    }
    const referenceIssue = service.referenceIssue?.(kind, refs.length, kind === "video");
    if (referenceIssue) throw new Problem(422, "reference_workflow_mismatch", referenceIssue, { targetId });
    const inputIssue = service.inputIssue?.(input);
    if (inputIssue) throw new Problem(422, "provider_input_invalid", inputIssue, { targetId });
    if (kind === "video" && !framePending) {
      const frame = store.media(frameVersionId ?? shot.selected.frame);
      if (!frame || frame.episodeId !== e.id || frame.targetId !== shot.id || frame.slot !== "frame" || !same(frame.input, input.image)) {
        throw new Problem(422, "frame_required", "请先选用与当前分镜匹配的首帧", { targetId });
      }
      input.frameVersionId = frame.id;
      refs.push(frame.id);
    }
    return { targetId, kind, input, refs: [...new Set(refs)], shotRevisionId: shot.revisions.at(-1).id, providerId: binding };
  }
  // Applied audition records also cover choices saved by earlier releases.
  const borrowedTakes = db.prepare(`SELECT t.doc AS take, json_array_length(d.doc,'$.operations') AS edits
    FROM production_drafts d JOIN production_tasks t ON t.id=json_extract(d.doc,'$.audition.taskId')
    WHERE d.episode_id=? AND d.episode_id=t.episode_id AND json_extract(d.doc,'$.state')='applied'
      AND json_extract(d.doc,'$.audition.borrowed')=1
      AND t.kind='dialogue-audition' AND t.state='succeeded'
      AND json_extract(t.doc,'$.input.timingWindow.shotId')=? ORDER BY d.rowid DESC`);
  function borrowedDurations(episode, shot) {
    const durations = new Map();
    for (const row of borrowedTakes.all(episode.id,shot.id)) {
      const {input,pacing} = JSON.parse(row.take);
      const before = input.before.shots[0], after = input.after.shots[0];
      if (before.video?.id !== shot.selected.video) continue;
      const cueIndex = after.speech.findIndex(cue=>cue.measurePacing);
      const source = before.speech[cueIndex], cue = after.speech[cueIndex];
      if (!source?.recordingId || !pacing?.borrowMs) continue;
      const baseIndex = shot.revisions.findIndex(rev=>rev.id===before.shotRevisionId);
      if (baseIndex<0) continue;
      const revisions = shot.revisions.slice(baseIndex+row.edits);
      const {lineId,nextLineId,originalGapMs} = input.timingWindow;
      const lines = revisions[0]?.lines ?? [];
      const nextIndex = lines.findIndex(line=>line.id===nextLineId);
      const line = lines[nextIndex-1];
      if (!line || (lineId && line.id!==lineId) || line.text!==cue.text ||
          durations.has(line.id) || shot.selectedSpeech?.[line.id]!==source.recordingId) continue;
      // A later edit to this pair invalidates its timing, even if the text is subsequently restored.
      const matches = revisions.every(rev=>{
        const i = rev.lines?.findIndex(item=>item.id===line.id);
        const following = rev.lines?.[i+1];
        return i>=0 && same(rev.lines[i],line) && following?.id===nextLineId &&
          following.gapMs===originalGapMs-pacing.borrowMs;
      });
      if (matches) durations.set(line.id,source.slotMs+pacing.borrowMs);
    }
    return durations;
  }
  function selectedRecordingSlots(episode, shotId, mixDurationMs) {
    const shot = episode.shots[shotId];
    if (!usesLineSpeech(shot)) return null;
    const slots = new Map();
    const lines = shot.revisions.at(-1).lines;
    let borrowed, missingWeight = 0, fixedMs = 0, missingCount = 0;
    for (const line of lines) {
      fixedMs += line.gapMs;
      const recordingId = shot.selectedSpeech?.[line.id];
      if (!recordingId) {
        if (!mixDurationMs) return null;
        const weight = Math.max(1,[...line.text.trim()].length);
        slots.set(line.id,{weight,reusable:false});
        missingWeight += weight;
        missingCount++;
        continue;
      }
      const audio = store.media(recordingId);
      requireValue(audio?.durationMs && audio.slot==="speech" && audio.episodeId===episode.id && audio.targetId===line.id,
        "选中的对白录音不可用，请重新选录音");
      const reusable = same(audio.input,speechInput(episode,line));
      if (!reusable) borrowed ??= borrowedDurations(episode,shot);
      const durationMs = reusable ? audio.durationMs : borrowed.get(line.id) ?? audio.durationMs;
      fixedMs += durationMs;
      slots.set(line.id,{durationMs,recordingId,reusable});
    }
    // A selected source in automatic mode may carry an original performance.
    // With no takes, authored captions also retain their existing speech alignment.
    const revision = shot.revisions.at(-1);
    const independentCaption = lines.length === 1 && lines[0].id === shot.scriptLineId &&
      (revision.subtitles?.length !== 1 || revision.subtitles[0].text !== lines[0].text);
    if (missingCount===lines.length && ((revision.subtitles?.length && !independentCaption) ||
        (shot.selected.video && revision.audioMode!=="selectedVoice" && roughCache.audioTrack(shot.selected.video)!==false))) return null;
    // Reserve the chosen performances and pauses first. Give each missing line
    // a frame, then divide the remaining whole milliseconds by text length.
    const frameMs = 34;
    const spare = missingCount ? mixDurationMs - fixedMs - missingCount*frameMs : 0;
    if (missingCount) requireValue(spare>=0,`「${shot.revisions.at(-1).title}」的录音和停顿已占用 ${fixedMs} ms，剩余时长不足以放入 ${missingCount} 句临时对白。请缩短停顿或延长镜头。`);
    let endMs = 0, weightUsed = 0;
    for (const line of lines) {
      const slot = slots.get(line.id);
      slot.startMs = endMs + line.gapMs;
      if (slot.weight) {
        const previous = Math.floor(spare*weightUsed/missingWeight);
        weightUsed += slot.weight;
        slot.durationMs = frameMs + Math.floor(spare*weightUsed/missingWeight) - previous;
      }
      slot.endMs = slot.startMs + slot.durationMs;
      endMs = slot.endMs;
    }
    return slots;
  }
  function anchoredDialogueChange(current, proposed, shotId, original, candidate) {
    if (!original || !candidate) return null;
    const lines = current.shots[shotId].revisions.at(-1).lines;
    const updated = proposed.shots[shotId].revisions.at(-1).lines;
    if (lines.length!==updated.length) return null;
    let changed;
    for (const [i,line] of lines.entries()) {
      if (line.id!==updated[i].id || line.gapMs!==updated[i].gapMs) return null;
      if (same(speechInput(current,line),speechInput(proposed,updated[i]))) continue;
      const slot = original.get(line.id), replacement = candidate.get(line.id);
      const soleMissing = slot.weight && [...candidate.values()].filter(item=>item.weight).length===1;
      if (changed || (!slot.reusable && !soleMissing) || slot.startMs!==replacement.startMs || slot.endMs!==replacement.endMs) return null;
      changed = {lineId:line.id,slot,next:updated[i+1]};
    }
    return changed;
  }
  function repairPreview(e, draft, usage) {
    const proposed = structuredClone(e);
    applyOperations(proposed, draft.operations);
    const steps = [], blockers = [], manual = [];
    for (const targetId of e.order) {
      const before = e.shots[targetId], after = proposed.shots[targetId];
      const changed = kind => !same(shotInput(e, before, kind), shotInput(proposed, after, kind));
      if (before.selected.audio && changed("audio")) manual.push(targetId);
      const revised = after.revisions.at(-1);
      if (usesLineSpeech(after)) {
        for (const line of revised.lines ?? []) {
          const prior = before.revisions.at(-1).lines?.find(row => row.id === line.id);
          if (!prior || !same(speechInput(e, prior), speechInput(proposed, line))) {
            steps.push({ targetId: line.id, shotId: targetId, kind: "speech" });
          }
        }
      }
      if (before.selected.video && changed("video")) {
        const expectedFrame = shotInput(proposed, after, "frame");
        if (!same(store.media(before.selected.frame)?.input, expectedFrame)) steps.push({ targetId, kind: "frame" });
        steps.push({ targetId, kind: "video" });
      } else if (before.selected.frame && changed("frame")) steps.push({ targetId, kind: "frame" });
    }
    return plannedMedia(proposed, steps, blockers, manual, usage);
  }
  function plannedMedia(proposed, steps, blockers, manual, usage, episodeProduction = false, videoProviderId = currentVideoProviderId) {
    const costs = [];
    for (const kind of ["frame", "video", "speech"]) {
      const group = steps.filter(step => step.kind === kind);
      if (!group.length) continue;
      if (!supports(kind, videoProviderId)) {
        blockers.push({ reason: ({ frame: "分镜图工作流尚未配置", video: "视频工作流尚未配置", speech: "请配置语音供应商、音色和 FFprobe" })[kind] });
      }
      const quota = usage?.().limits[mediaQuota(kind)];
      if (quota && group.length > quota.remaining) blockers.push({ reason: "该生成类型今日剩余 " + quota.remaining + " 项" });
      const usesAlternative = kind === "video" && alternativeVideo && videoProviderId === alternativeVideo.id;
      const rates = usesAlternative ? alternativePrices : prices;
      const specs = group.map(step => ({ input: kind === "speech" ? {} : shotInput(proposed, proposed.shots[step.targetId], kind) }));
      costs.push({ kind, count: group.length, quote: estimate(rates, kind, specs) });
      if (usesAlternative) group.forEach((step, index) => { step.frozenQuote = estimate(rates, kind, [specs[index]]); });
    }
    const plannedFrames = new Set(steps.filter(step => step.kind === "frame").map(step => step.targetId));
    for (const { kind, targetId, shotId } of steps) {
      try { targetSpec(proposed, kind, targetId, { framePending: plannedFrames.has(targetId), videoProviderId }); }
      catch (error) {
        if (!(error instanceof Problem)) throw error;
        const blockedShotId = shotId ?? targetId;
        if (!blockers.some(item => item.targetId === blockedShotId && item.reason === error.message)) {
          blockers.push({ targetId: blockedShotId, reason: error.message, assetIds: error.details?.assetIds });
        }
      }
    }
    if (!steps.length && !episodeProduction) blockers.push({ reason: noRepairMedia });
    if (new Set(steps.map(step => step.shotId ?? step.targetId)).size > 25) blockers.push({ reason: "单次制作最多补做 25 个镜头" });
    const estimatedCost = { status: costs.every(item => item.quote.status === "estimated") ? "estimated" : "unknown" };
    const visualTargets = [...new Set(steps.filter(step => step.kind !== "speech").map(step => step.targetId))];
    const references = visualTargets.map(key => referenceCoverage(proposed, proposed.shots[key], store.media));
    return { steps, blockers, manual, costs, estimatedCost, references, videoProviderId };
  }
  function episodeProductionPreview(e, usage, freshVisuals = false, videoProviderId = currentVideoProviderId) {
    const steps = [], reused = [], blockers = [];
    let durationMs = 0;
    for (const targetId of e.order) {
      const shot = e.shots[targetId];
      const revision = shot.revisions.at(-1);
      const clip = store.media(shot.selected.video);
      const reusable = !freshVisuals && clip && same(clip.input, shotInput(e, shot, "video"));
      const duration = reusable ? clip.durationMs : revision.durationMs;
      const clipDuration = reusable ? clipRange(shot, clip) : null;
      durationMs += clipDuration ? clipDuration.endMs - clipDuration.startMs : duration;
      if (revision.subtitles.some(row => row.endMs > duration)) blockers.push({ targetId, reason: "字幕超出镜头片长，请先调整" });
      if (usesLineSpeech(shot)) {
        for (const line of revision.lines ?? []) {
          const audio = store.media(shot.selectedSpeech?.[line.id]);
          if (audio && same(audio.input, speechInput(e, line))) reused.push({ targetId, kind: "speech" });
          else steps.push({ targetId: line.id, shotId: targetId, kind: "speech" });
        }
      }
      if (reusable) {
        reused.push({ targetId, kind: "video" });
        continue;
      }
      const frame = store.media(shot.selected.frame);
      if (!freshVisuals && frame && same(frame.input, shotInput(e, shot, "frame"))) reused.push({ targetId, kind: "frame" });
      else steps.push({ targetId, kind: "frame" });
      steps.push({ targetId, kind: "video" });
    }
    if (!e.order.length) blockers.push({ reason: "请先采用一份分镜" });
    if (!renderer.ready) blockers.push({ reason: "服务端尚未配置 FFmpeg 和 FFprobe" });
    if (e.order.length > 60 || durationMs > 600000) blockers.push({ reason: "成片最多 60 个镜头且总时长不超过 10 分钟" });
    const rerunVideos = new Set(steps.filter(step => step.kind === "video").map(step => step.targetId));
    const review = reviewEpisode(e, store.media).filter(item => !rerunVideos.has(item.shotId) || !["frame", "video"].includes(item.slot));
    return { ...plannedMedia(e, steps, blockers, [], usage, true, videoProviderId), reused, review,
      videoImpact: { total: e.order.length, regenerate: rerunVideos.size, reused: e.order.length - rerunVideos.size } };
  }
  function selectStep(episode, step) {
    if (step.kind === "speech") {
      const target = locateLine(episode, step.targetId);
      if (!target) throw missing("对白");
      (target.shot.selectedSpeech ??= {})[step.targetId] = step.resultVersionId;
    } else episode.shots[step.targetId].selected[step.kind] = step.resultVersionId;
  }
  function checkProductionSlot(e, saved, exceptId) {
    const blocked = tasks(e).some(job => {
      if (job.id === exceptId || job.supersededBySeries || job.kind !== "repair" || !job.input.episodeProduction) return false;
      if (active.has(job.state)) return true;
      if (job.state !== "succeeded" || job.adopted || job.input.base !== saved.base) return false;
      return !(saved.trialReferenceMode && job.input.trialReferenceMode &&
        saved.trialReferenceMode !== job.input.trialReferenceMode && same(saved.trialShotIds, job.input.trialShotIds) &&
        saved.videoProviderId === job.input.videoProviderId);
    });
    if (blocked) throw conflict("本剧集已有制作任务或待采用样片");
  }
  function submitPlan(e, plan, key, body, reserve) {
    requireValue(typeof key === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(key), "请求缺少有效幂等标识");
    return transaction(db, () => {
      const saved = store.plan(plan.id);
      if (saved.submitted) {
        if (saved.key !== key || !same(saved.confirmation, body)) throw conflict("此计划已经提交，请刷新任务");
        return saved.submitted;
      }
      base(store.episode(e.id), saved.base);
      if (saved.expiresAt <= now()) throw conflict("预检已过期，请重新检查");
      let result;
      if (saved.kind === "export") {
        const acknowledgments = items(body.acknowledgedIssueIds ?? [], 400, "待复核项");
        requireValue(!saved.blockers.length && saved.review.every(issue => acknowledgments.includes(issue.id)), "请先补齐并确认待复核素材");
        const render = saved.manifest.format === "mp4";
        if (render && db.prepare("SELECT 1 FROM production_tasks WHERE episode_id=? AND kind='render' AND state IN ('queued','rendering')").get(e.id)) {
          throw conflict("本剧集已有正在合成的成片");
        }
        const output = addTask(e, render ? "render" : "export", { manifest: saved.manifest });
        if (render) {
          const repair = tasks(e).find(job => job.kind === "repair" && job.timing && job.adoptedEpisodeRevisionId === saved.base);
          if (repair) {
            const renderIds = repair.measurementRenderIds ?? [];
            if (!renderIds.some(id => task(id).state === "succeeded")) {
              updateTask(repair, repair.state, { measurementRenderIds: [...renderIds, output.id] });
            }
          }
        }
        result = { exportId: output.id };
      } else {
        requireValue(!saved.blockers.length, "请修复生成输入");
        if (saved.videoProviderId && saved.steps.some(step => step.kind === "video")) providerFor("video", saved.videoProviderId);
        if (saved.kind === "video") providerFor("video", saved.specs[0]?.providerId);
        if (saved.estimatedCost?.status === "estimated") {
          requireValue(body.acknowledgeEstimate === true, "请确认预计费用");
        } else requireValue(body.acknowledgeUnknownCost === true, "请确认供应商费用未知");
        if (saved.kind === "episode-production") {
          const acknowledgments = items(body.acknowledgedIssueIds ?? [], 400, "待复核项");
          requireValue(saved.review.every(issue => acknowledgments.includes(issue.id)), "请确认待复核项");
          checkProductionSlot(e, saved);
          for (const { kind, count } of saved.costs) reserve(mediaQuota(kind), count);
          const job = addTask(e, "repair", { episodeProduction: true, base: saved.base, steps: saved.steps,
            budgetMinor: saved.budgetMinor, currency: prices.currency, costs: saved.costs, videoProviderId: saved.videoProviderId, trialShotIds: saved.trialShotIds,
            trialReferenceMode: saved.trialReferenceMode, videoProfile: saved.videoProfile, trialRevisions: saved.trialRevisions,
            trialPrevisualization: saved.trialPrevisualization, concurrency: episodeMediaConcurrency });
          result = { tasks: [publicTask(job)] };
        } else if (saved.kind === "repair") {
          const draft = store.draft(saved.draftId);
          if (draft.state !== "open" || draft.draftRevisionId !== saved.draftRevisionId) throw conflict("修改草案已变化");
          const current = store.episode(e.id);
          const stage = stagedShots(current, draft.operations);
          if (saved.timelineExportId) {
            const source = task(saved.timelineExportId).input.manifest;
            const blocker = repairVideoRangeBlockers(source, current, stage, saved.steps)[0];
            if (blocker) throw new Problem(422, blocker.code, blocker.reason, blocker);
          }
          for (const { kind, count } of saved.costs) reserve(mediaQuota(kind), count);
          const baselineRender = tasks(current).find(job => job.kind === "render" && job.state === "succeeded" &&
            !job.input.candidate && (job.input.manifest.episodeRevisionId === saved.base ||
              (current.restoredFilm?.revisionId === saved.base && job.id === current.restoredFilm.id)));
          const job = addTask(current, "repair", { draftId: draft.id, base: saved.base, stage, steps: saved.steps,
            currency: saved.currency ?? prices.currency, timelineExportId: saved.timelineExportId, budgetMinor: saved.budgetMinor, costs: saved.costs,
            previewFilm: saved.previewFilm, sourceRenderId: draft.reviewContext?.exportId,
            baselineRenderId: baselineRender?.id, videoProviderId: saved.videoProviderId });
          store.saveDraft({ ...draft, state: "staged", repairTaskId: job.id });
          result = { tasks: [publicTask(job)] };
        } else {
          reserve(mediaQuota(saved.kind), saved.specs.length);
          result = { tasks: saved.specs.map(spec => publicTask(addTask(e, spec.kind, spec))) };
        }
      }
      store.savePlan({ ...saved, key, confirmation: body, submitted: result });
      return result;
    });
  }
  function makePlan(e, kind, values) {
    const plan = { id: id(), kind, episodeId: e.id, base: e.episodeRevisionId,
      expiresAt: new Date(Date.now() + 10 * 60000).toISOString(), ...values };
    store.addPlan(plan);
    return plan;
  }
  function validateScriptRepair(e, operations, focus) {
    if (!focus) return;
    requireValue(operations.length === 1 && operations[0].op === "update" && operations[0].shotId === focus.shotId,
      "剧本变更草案只能修改指定镜头");
    const proposed = structuredClone(e);
    applyOperations(proposed, operations);
    requireValue(proposed.shots[focus.shotId].revisions.at(-1).evidence,
      "请引用当前剧本中可以唯一定位的原文");
  }
  function readLocks(episode, raw = []) {
    const ids = items(raw, 100, "锁定镜头");
    requireValue(ids.every(key => episode.order.includes(key)), "锁定镜头必须属于当前剧集");
    return [...new Set(ids)].sort();
  }
  function readDirectorLocks(episode, input, prior = {}) {
    const requested = readLocks(episode, input.lockedShotIds);
    const pictures = readLocks(episode, input.pictureOnlyShotIds);
    requireValue(pictures.every(key => requested.includes(key)), "仅锁画面的镜头必须在锁定列表内");
    const lockedShotIds = [...new Set([...(prior.lockedShotIds ?? []), ...requested])].sort();
    const whole = new Set([
      ...(prior.lockedShotIds ?? []).filter(key => !prior.pictureOnlyShotIds?.includes(key)),
      ...requested.filter(key => !pictures.includes(key))
    ]);
    return {lockedShotIds, pictureOnlyShotIds:lockedShotIds.filter(key => !whole.has(key))};
  }
  function lockConflict(e, constraints, operations, steps = [], staged) {
    const {lockedShotIds:locks, pictureOnlyShotIds:pictures = []} = constraints;
    if (!locks?.length) return null;
    if (operations.some(op => op.op !== "update")) return "锁镜任务只允许更新未锁定的现有镜头或编辑独立轨道";
    const targets = new Set([...operations.map(op => op.shotId), ...steps.map(step => step.shotId ?? step.targetId)]);
    const hits = locks.filter(key => !pictures.includes(key) && targets.has(key)).map(key => e.order.indexOf(key)+1);
    if (hits.length) return "第 "+hits.join("、")+" 镜已锁定，需保留分镜与素材";
    if (!pictures.length) return null;
    if (!staged) {
      staged = structuredClone(e);
      applyOperations(staged, operations);
    }
    const visualSteps = new Set(steps.filter(step => ["video","frame"].includes(step.kind)).map(step => step.targetId));
    const changed = pictures.filter(key => visualSteps.has(key) ||
      !isDeepStrictEqual(shotInput(e,e.shots[key],"video"), shotInput(staged,staged.shots[key],"video")));
    return changed.length ? "第 "+changed.map(key => e.order.indexOf(key)+1).join("、")+" 镜画面已锁定，请保留画面并调整字幕或独立对白" : null;
  }
  function enforceLocks(episode, draft, operations, steps) {
    const reason = lockConflict(episode, draft, operations, steps);
    if (reason) throw new Problem(400, "shot_locked", reason);
  }
  function startDraft(e, input, reserve, reviewContext) {
    requireValue(["storyboard", "revision"].includes(input.type), "未知草案类型");
    const request = shortText(input.request ?? "", "调整说明", 4000, input.type === "revision");
    return transaction(db, () => {
      e = store.episode(e.id);
      base(e, input.baseEpisodeRevisionId);
      const linkedId=input.studioNoteId;
      let studioNote;
      if(linkedId){
        const row=db.prepare("SELECT doc FROM studio_notes WHERE id=? AND episode=? AND film=? AND kind IN ('issue','missed','comment')").get(identifier(linkedId),e.id,reviewContext?.exportId??"");
        requireValue(row,"请从对应成片的导演室记录发起");
        studioNote=JSON.parse(row.doc);
        requireValue(studioNote.shotId===reviewContext.shotId && studioNote.description===request && studioNote.ms===reviewContext.timeMs,"反馈与审看位置不一致");
        if(studioNote.evidence)reviewContext.studioEvidence=studioNote.evidence;
        if(studioNote.director && !["failed","discarded"].includes(store.draft(studioNote.director.draftId).state))return studioNote.director;
      }
      const director = input.type === "revision" && model.info.ready;
      const {lockedShotIds, pictureOnlyShotIds} = readDirectorLocks(e,input);
      requireValue(!lockedShotIds.length || (director && !reviewContext), "请在导演分析中锁定镜头");
      const maxVideoRegenerations = input.maxVideoRegenerations;
      if (maxVideoRegenerations !== undefined) {
        requireValue(director, "比较返工方案需要导演文本模型");
        integer(maxVideoRegenerations, 0, 100, "视频重生成上限");
      }
      let scriptFocus;
      if (input.scriptDriftShotId !== undefined) {
        requireValue(director && !reviewContext, "请配置文本模型并从剧本变更列表启动");
        scriptFocus = scriptDrifts(e).find(issue => issue.shotId === input.scriptDriftShotId);
        if (!scriptFocus) throw conflict("该镜头已无待复核的剧本变更");
      }
      if (model.info.ready) reserve("text", director ? REVISION_AGENT_TURNS + Number(Boolean(reviewContext?.visual)) : (e.voiceOnly?.length ? 2 : 1));
      const draft = { id: id(), episodeId: e.id, baseEpisodeRevisionId: e.episodeRevisionId,
        draftRevisionId: id(), type: input.type, state: "generating", request, reviewContext, scriptFocus, maxVideoRegenerations, lockedShotIds, pictureOnlyShotIds };
      if(studioNote)draft.studioNoteId=linkedId;
      if(reviewContext)draft.planRepair=repairCalls.origin(linkedId);
      const job = addTask(e, "draft", { draftId: draft.id, snapshot: e, director });
      draft.taskId = job.id;
      if (director) draft.traceVersion = 1;
      store.addDraft(draft);
      const handle={draftId:draft.id,taskId:job.id};
      if(studioNote)db.prepare("UPDATE studio_notes SET doc=? WHERE id=? AND episode=?").run(JSON.stringify({...studioNote,director:handle}),linkedId,e.id);
      return handle;
    });
  }
  function resumeComparison(e, draft, input, reserve) {
    const answer = shortText(input.answer, "补充说明", 1500, true);
    const limit = integer(input.maxVideoRegenerations, 0, 100, "视频重生成上限");
    return transaction(db, () => {
      const parent = store.draft(draft.id);
      requireValue(parent.episodeId === e.id && parent.decision === "clarify" && parent.comparison &&
        !parent.reviewContext && !parent.scriptFocus, "此草案无法续接比较");
      const constraints = readDirectorLocks(e,input,parent);
      const {lockedShotIds, pictureOnlyShotIds} = constraints;
      if (parent.continuation) {
        const next = store.draft(parent.continuation.draftId);
        if (next.answer === answer && next.maxVideoRegenerations === limit && same(next.lockedShotIds ?? [],lockedShotIds) && same(next.pictureOnlyShotIds ?? [],pictureOnlyShotIds)) return parent.continuation;
        throw conflict("该问题已有答复，请打开最新草案");
      }
      if (parent.state !== "open" || parent.draftRevisionId !== input.draftRevisionId) throw conflict("澄清草案已关闭或更新");
      const current = store.episode(e.id);
      const prior = task(parent.taskId);
      requireValue(prior.state === "succeeded" && model.info.ready, "请在导演分析结束并配置文本模型后续接");
      const inherited = prior.input.continuation;
      const previousTurns = parent.previousTurns ?? (parent.continuedFrom ? store.draft(parent.continuedFrom).trace.length : 0);
      const committed = previousTurns + parent.trace.length;
      const chainLimit = 2 * REVISION_AGENT_TURNS;
      const turnLimit = Math.min(REVISION_AGENT_TURNS, chainLimit - committed);
      if (turnLimit <= 0) throw conflict("本次比较已达到累计轮次上限，请新建分析");
      const replies = inherited ? [...(inherited.previousReplies ?? []),
        {question:inherited.question,answer:inherited.answer,maxVideoRegenerations:parent.maxVideoRegenerations}] : [];
      const newReads = prior.agent?.observations ?? [];
      let receipts = [...(inherited?.receipts ?? []), ...newReads].filter(row => row.result.ok &&
        ["read_script","inspect_shots","check_patch"].includes(row.tool));
      let changedShots;
      const reread = new Set(newReads.flatMap(row => row.result.shots?.map(shot => shot.number) ?? []));
      const refreshShots = new Set((inherited?.refreshShots ?? []).filter(number => !reread.has(number)));
      const droppedOptions = [];
      if (current.episodeRevisionId !== parent.baseEpisodeRevisionId) {
        const { shots:before, episodeRevisionId:oldVersion, ...oldContext } = prior.input.snapshot;
        const { shots:after, episodeRevisionId:newVersion, ...newContext } = current;
        if (!isDeepStrictEqual(oldContext, newContext)) throw conflict("剧集版本已变化，剧本、镜序或共享制作条件需要重新分析");
        const changed = current.order.filter(key => !isDeepStrictEqual(before[key], after[key]));
        const retained = [];
        for (const row of receipts) {
          const {tool,result} = row;
          if (tool === "inspect_shots") {
            const shots = result.shots.filter(shot => !changed.includes(shot.shotId));
            for (const shot of result.shots) if (changed.includes(shot.shotId)) refreshShots.add(shot.number);
            if (shots.length) retained.push({...row,result:{...result,shots}});
            continue;
          }
          if (tool === "check_patch") {
            const dependencies = [
              ...result.operations.map(op => op.shotId),
              ...result.dependencyImpacts.map(issue => issue.shotId),
              ...result.steps.map(step => step.shotId ?? step.targetId),
              ...result.manual
            ];
            const touched = dependencies.filter(key => changed.includes(key));
            let obsolete = touched.length > 0;
            if (!obsolete) {
              const preview = repairPreview(current, {operations:result.operations});
              obsolete = ["steps","blockers","manual","costs"].some(field => !isDeepStrictEqual(preview[field],result[field])) ||
                !isDeepStrictEqual(dependencyImpacts(current,result.operations),result.dependencyImpacts);
            }
            if (obsolete) {
              droppedOptions.push(result.candidate.label);
              for (const key of touched) refreshShots.add(current.order.indexOf(key)+1);
              continue;
            }
          }
          retained.push(row);
        }
        if (droppedOptions.length && !retained.some(row => row.tool === "check_patch"))
          throw conflict("剧集版本已变化，所有候选都需要重新分析");
        receipts = retained;
        changedShots = changed.map(key => current.order.indexOf(key)+1);
      }
      for (const {result} of receipts) {
        if (!result.candidate) continue;
        const reason = lockConflict(current, constraints, result.operations, result.steps);
        if (reason) result.candidate.lockConflict = reason;
      }
      reserve("text", turnLimit);
      const next = {id:id(), episodeId:e.id, baseEpisodeRevisionId:current.episodeRevisionId, draftRevisionId:id(),
        type:"revision", state:"generating", request:parent.request, maxVideoRegenerations:limit, lockedShotIds, pictureOnlyShotIds,
        answer, changedShots, droppedOptions, previousTurns:committed, chainLimit, chainRoot:parent.chainRoot ?? parent.continuedFrom ?? parent.id, continuedFrom:parent.id, reusedReceipts:receipts.length, traceVersion:1};
      const job = addTask(current,"draft",{draftId:next.id,snapshot:current,director:true,
        continuation:{question:parent.message,answer,receipts,turnLimit,previousReplies:replies,changedShots,refreshShots:[...refreshShots],droppedOptions}});
      next.taskId = job.id;
      store.addDraft(next);
      const handle = {draftId:next.id,taskId:job.id};
      store.saveDraft({...parent, state:"continued", continuation:handle});
      return handle;
    });
  }
  function confirmScript(e, input, reserve) {
    requireValue(model.info.ready, "请先配置文本模型");
    return transaction(db, () => {
      const current = store.episode(e.id);
      requireValue(current.scripts.at(-1).id === input.scriptRevisionId, "请选择当前剧本版本");
      const prior = store.drafts(current).find(item => item.type === "assets" &&
        item.baseEpisodeRevisionId === current.episodeRevisionId && item.scriptRevisionId === input.scriptRevisionId &&
        ["generating", "open"].includes(item.state));
      if (prior && [prior.requestBase, prior.baseEpisodeRevisionId].includes(input.baseEpisodeRevisionId)) {
        return { taskId: prior.taskId, assetDraftId: prior.id, episodeRevisionId: current.episodeRevisionId };
      }
      base(current, input.baseEpisodeRevisionId);
      reserve("text", 1);
      const updated = current.confirmedScriptRevisionId === input.scriptRevisionId ? current :
        store.update(e.id, input.baseEpisodeRevisionId, record => { record.confirmedScriptRevisionId = input.scriptRevisionId; });
      const draft = { id: id(), type: "assets", state: "generating", episodeId: e.id, draftRevisionId: id(),
        baseEpisodeRevisionId: updated.episodeRevisionId, requestBase: input.baseEpisodeRevisionId, scriptRevisionId: input.scriptRevisionId };
      const job = addTask(updated, "asset-extraction", { draftId: draft.id, snapshot: updated });
      store.addDraft({ ...draft, taskId: job.id });
      return { taskId: job.id, assetDraftId: draft.id, episodeRevisionId: updated.episodeRevisionId };
    });
  }
  function validateReviewScope(operations, context) {
    if (!context?.scope) return;
    requireValue(operations.every(op => op.op === "update" && context.scope.includes(op.shotId)),
      "审看返工只能修改本次标记的镜头");
  }
  function dependencyImpacts(episode, operations) {
    const proposed = structuredClone(episode);
    applyOperations(proposed, operations);
    const before = new Set(reviewEpisode(episode, store.media).map(issue => issue.id));
    return reviewEpisode(proposed, store.media).filter(issue => !before.has(issue.id));
  }
  async function advanceDirector(job, token, finish) {
    const episode = job.input.snapshot;
    const draft = store.draft(job.input.draftId);
    if (draft.state !== "generating") {
      finish("failed", { error: "分析已放弃" });
      return;
    }
    base(store.episode(episode.id), episode.episodeRevisionId);
    const directorModel=repairCalls.modelFor(draft);
    if (draft.reviewContext?.visual && !draft.visualReview) {
      const fourTrack = Boolean(draft.reviewContext.timelineExportId);
      const source = task(draft.reviewContext.timelineExportId ?? draft.reviewContext.exportId);
      const timeline = fourTrack ? source.input.manifest.clips.map((clip, index) => ({
        number: index + 1, startMs: Math.floor(clip.startFrame * 1000 / 30), endMs: Math.ceil(clip.endFrame * 1000 / 30),
        referenceVersions: clip.referenceVersions ?? store.media(clip.videoVersionId)?.input.image?.assets ?? [] })) : shotTimeline(source.input.manifest);
      const target = timeline[draft.reviewContext.renderedShotNumber - 1];
      const references = (target.referenceVersions ?? []).filter(ref => episode.assets[ref.assetId]?.category === "character")
        .map(ref => ({ ...ref, label: referenceName(episode.assets[ref.assetId].name, ref.view) + "参考图" }));
      let visualReview;
      try {
        visualReview = await inspectReviewImages({ film: fourTrack ? source.artifacts.mp4 : source.filename, target, timeline,
          timeMs: draft.reviewContext.timeMs, includeAdjacent: draft.reviewContext.includeAdjacent,
          adjacentNumber: draft.reviewContext.adjacentRenderedShotNumber, references, episode,
          media: store.media, frame: (file, time) => renderer.reviewFrame(files.path(file), time), model:directorModel, request: draft.request });
      } catch {
        visualReview = { state: "unavailable", findings: [] };
      }
      transaction(db, () => {
        if (taskRow(job.id).lease !== token) return;
        const current = store.draft(draft.id);
        if (current.state !== "generating") return finish("failed", { error: "分析已放弃" });
        base(store.episode(episode.id), episode.episodeRevisionId);
        store.saveDraft({ ...current, visualReview });
        finish("queued");
      });
      return;
    }
    const agent = job.agent ?? { observations: [], patch: null };
    const reviewContext = draft.reviewContext;
    const source = reviewContext?.timelineExportId && renderer.ready ? task(reviewContext.timelineExportId) : null;
    const timeline = source && {
      inspect: () => inspectTimeline(source.input.manifest, reviewContext.clipId, reviewContext.frame),
      simulate: edit => simulateTimelineEdit(source.input.manifest, reviewContext.clipId, edit)
    };
    const measured = await observeDirectorTurn({
      episode, continuation:job.input.continuation, jobId:job.id, request: draft.request, lockedShotIds:draft.lockedShotIds, pictureOnlyShotIds:draft.pictureOnlyShotIds, maxVideoRegenerations: draft.maxVideoRegenerations, agent, model:directorModel, media: store.media, reviewContext: draft.reviewContext,
      visualReview: draft.visualReview, scriptFocus: draft.scriptFocus, timeline,
      review: reviewEpisode(episode, store.media),
      validate: value => validateDraft(episode, value, draft.type),
      checkPatch(operations) {
        validateReviewScope(operations, draft.reviewContext);
        validateScriptRepair(episode, operations, draft.scriptFocus);
        const proposed = structuredClone(episode);
        applyOperations(proposed, operations);
        const changed = operations.some(({ shotId }) => {
          const { id: beforeId, ...before } = episode.shots[shotId].revisions.at(-1);
          const { id: afterId, ...after } = proposed.shots[shotId].revisions.at(-1);
          return !same(before, after);
        });
        const { steps, blockers, manual, costs } = repairPreview(episode, { operations });
        const lock = lockConflict(episode,draft,operations,steps,proposed);
        if (lock && draft.maxVideoRegenerations === undefined) throw new Problem(400,"shot_locked",lock);
        let simulation;
        if (draft.maxVideoRegenerations !== undefined) {
          // Identify the simulated result, independent of model-supplied labels and argument ordering.
          const outcomes = [];
          for (const key of episode.order) {
            const prior = episode.shots[key].revisions.at(-1);
            const after = proposed.shots[key].revisions.at(-1);
            const diff = {};
            for (const field of ["action","dialogue","framing","framePrompt","videoPrompt","durationMs","subtitles","lines","assetIds","audioMode","useCharacterAngles"]) {
              const value = revision => field === "lines" ? (revision.lines ?? []).map(({id,...line}) => line) : revision[field];
              if (!same(value(prior), value(after))) diff[field] = value(after);
            }
            if (Object.keys(diff).length) outcomes.push([key,diff]);
          }
          requireValue(outcomes.length, "请提出会改变画面、声音或字幕的方案");
          simulation = { id: createHash("sha256").update(JSON.stringify(outcomes)).digest("hex").slice(0, 16),
            ...(lock && {lockConflict:lock}), shotNumbers: outcomes.map(([key]) => episode.order.indexOf(key) + 1),
            video: steps.filter(step => step.kind === "video").length, media: steps.length,
            manual: manual.length, blockers: blockers.filter(item => item.reason !== noRepairMedia).map(item => item.reason) };
        }
        return { changed, steps, blockers, manual, costs, simulation, dependencyImpacts: dependencyImpacts(episode, operations) };
      }
    });
    transaction(db, () => {
      if (taskRow(job.id).lease !== token) return;
      const current = store.draft(draft.id);
      if (current.state !== "generating") {
        finish("failed", { error: "分析已放弃" });
        return;
      }
      const {span,answer:result} = measured;
      let failure = measured.error, reason = span.outcome;
      try { base(store.episode(episode.id), episode.episodeRevisionId); }
      catch (error) { failure = error; reason = "episode_changed"; }
      if (failure) {
        const error = String(failure.message ?? failure).slice(0,400);
        const trace = [...(current.trace ?? []), {...span, endReason:reason, summary:"导演执行中止"}];
        store.saveDraft({ ...current, state:"failed", error, trace });
        finish("failed", {error});
        return;
      }
      if (result.done) {
        const { done, ...outcome } = result;
        const trace = [...(current.trace ?? []), {...span,endReason:result.decision,summary:"结束分析"}];
        const preview = outcome.timelineEdit && queueTimelineCandidate(episode, current, source, outcome.timelineEdit);
        store.saveDraft({ ...current, ...outcome, state: preview ? "staged" : "open", trace,
          ...(preview && { repairTaskId: preview.id }),
          dependencyImpacts: dependencyImpacts(episode, outcome.operations) });
        finish("succeeded");
        return;
      }
      const { tool, result: observation, summary, patch } = result;
      const observations = [...agent.observations, { tool, result: observation }];
      const trace = [...(current.trace ?? []), { ...span, summary }];
      if (observations.length >= (job.input.continuation?.turnLimit ?? REVISION_AGENT_TURNS)) {
        trace.at(-1).endReason = "turn_limit";
        const error = "分析达到轮次上限，请缩小目标后重试";
        store.saveDraft({ ...current, state: "failed", trace, error });
        finish("failed", { error });
        return;
      }
      store.saveDraft({ ...current, trace });
      finish("queued", { agent: { observations, patch: tool === "check_patch" ? patch ?? null : agent.patch } });
    });
  }
  function queueTimelineCandidate(episode, draft, source, edit) {
    const original = source.input.manifest;
    const clipId = draft.reviewContext.clipId;
    const { manifest } = simulateTimelineEdit(original, clipId, edit);
    manifest.parentTimelineRevisionId = original.timelineRevisionId;
    manifest.timelineRevisionId = id();
    manifest.timelineHash = createHash("sha256").update(JSON.stringify(editableTimeline(manifest))).digest("hex");
    const timelineVerification = verifyTimelineEdit(original, manifest, clipId, edit);
    return addTask(episode, "repair", { base: episode.episodeRevisionId, draftId: draft.id,
      stage: stagedShots(episode, []), timelineExportId: source.id, timelineManifest: manifest,
      timelineVerification, steps: [], costs: [], currency: prices.currency });
  }
  async function draftResult(job) {
    const e = job.input.snapshot;
    const draft = store.draft(job.input.draftId);
    const script = e.scripts.at(-1).text;
    if (job.storyboardCheck) {
      const { candidate, findings } = job.storyboardCheck;
      requireValue(model.info.ready, "请配置文本模型以修订分镜");
      const targets = [...new Set(findings.map(item => item.shot))];
      const answer = await model.generate("你是分镜导演。根据检查证据，只修改被退回镜头的视觉字段，画面只写可见内容，保留戏剧意图。返回 {corrections:[{shot,fields}]}，shot 为所给镜号。可改 action,framing,framePrompt,videoPrompt,assetIds；画外对白已单独保留。", {
        type: "storyboard_correction", script, voiceOnly: e.voiceOnly, creativeNotes: e.creativeNotes,
        findings, targets: targets.map(shot => ({ shot, fields: candidate.operations[shot - 1].fields })), assets: Object.values(e.assets)
      }, 5500);
      return validateDraft(e, applyStoryboardCorrections(candidate, findings, answer), draft.type);
    }
    if (!model.info.ready) {
      if (draft.type === "revision") throw new Error("请配置文本模型以分析剧情修改，或直接编辑镜头");
      return validateDraft(e, { operations: localStoryboard(script) }, draft.type);
    }
    const instructions = "你是短剧分镜助手。只输出 JSON {operations,storyWarnings}。operations 使用 insert {op,afterShotId?,fields}、update {op,shotId,fields} 或 reorder {op,order}。fields 可含 title,action,dialogue,framing,durationMs,framePrompt,videoPrompt,assetIds,quote,subtitles[{text,startMs,endMs}],lines[{speakerAssetId,text,gapMs}]。结构化对白的角色必须来自已有角色资产；无法确认时保持普通 dialogue。quote 取原文唯一精确片段。storyWarnings 每项为 {shotId,reason,quote}。审查跨镜头道具、动作和角色连续性，只提交必要变更，从现有 ID 中选择。根据 productionReview 和 selectedSlots 了解现有素材状态，保留可复用镜头与素材，动作或首帧已有合理设置时避免重复改写。分镜模式返回 6 到 8 个新增镜头，只用 insert。";
    const shots = e.order.map(key => {
      const { id: revisionId, ...fields } = e.shots[key].revisions.at(-1);
      return { ...fields, id: key, revisionId, selectedSlots: Object.keys(e.shots[key].selected) };
    });
    return validateDraft(e, await model.generate(instructions + (e.voiceOnly?.length ? "voiceOnly 角色只可写在对白、字幕或引用中，所有视觉字段及画面参考资产均须排除这些角色。" : ""),
      { script, shots, voiceOnly: e.voiceOnly, creativeNotes: e.creativeNotes, productionReview: reviewEpisode(e, store.media), assets: Object.values(e.assets), type: draft.type, request: draft.request }, 5500), draft.type);
  }
  function advanceRepair(job, token, finish) {
    transaction(db, () => {
      if (taskRow(job.id).lease !== token) return;
      const episode = store.episode(job.episodeId);
      const observed = observeRepairSteps(job);
      if (episode.episodeRevisionId !== job.input.base) {
        finish("failed", { steps: observed, error: "剧集已更新，已停止启动后续返工步骤" });
        return;
      }
      const recovery = job.recoveryTaskId && observed.find(step => step.taskId === job.recoveryTaskId);
      if (recovery && active.has(recovery.state)) {
        finish("queued", { steps: observed }, 650);
        return;
      }
      if (observed.some(stepFailed)) {
        const issue = observed.find(step => step.issue)?.issue;
        const error = issue ? "候选视频实际可用 " + issue.actualFrames + " 帧，原剪辑需要 " + issue.requiredFrames +
          " 帧。可确认费用后重新提交该视频。" : "供应商步骤中断，请查看任务和已生成候选";
        finish("failed", { steps: observed, recoveryTaskId: null, error });
        return;
      }
      applyStagedShots(episode, job.input.stage);
      applyTrialRevisions(episode, job.input.trialRevisions);
      if (observed.every(step => step.state === "succeeded")) {
        if (!job.input.episodeProduction && !job.input.previewFilm && !job.input.timelineExportId) finish("succeeded", { steps: observed });
        else if (job.renderId) {
          const render = task(job.renderId);
          if (render.state === "succeeded") finish("succeeded", { steps: observed });
          else if (render.state === "failed") finish("failed", { steps: observed, error: render.error });
          else finish("queued", { steps: observed }, 650);
        } else {
          const candidate = structuredClone(episode);
          for (const step of observed) selectStep(candidate, step);
          if (job.input.trialShotIds) {
            candidate.order = job.input.trialShotIds;
            delete candidate.mix;
          }
          if (job.input.timelineExportId) {
            const source = task(job.input.timelineExportId);
            const manifest = job.input.timelineManifest ?? repairedComposition(source.input.manifest, store.episode(episode.id), candidate,
              job.input.stage, observed, store.media);
            const render = addTask(episode, timelineExportKind, { manifest, candidate: true, repairId: job.id });
            finish("queued", { steps: observed, renderId: render.id }, 650);
            return;
          }
          const { manifest, blockers } = buildExport(candidate, "mp4");
          if (job.input.trialShotIds) {
            manifest.trial = true;
            if (job.input.trialReferenceMode) manifest.trialReferenceMode = job.input.trialReferenceMode;
            if (job.input.trialPrevisualization) manifest.trialPrevisualization = job.input.trialPrevisualization;
            for (const [index, row] of manifest.shots.entries()) row.episodeShotNumber = episode.order.indexOf(candidate.order[index]) + 1;
          }
          if (blockers.length) {
            finish("failed", { steps: observed, error: "样片合成前检查失败 · " + blockers[0].reason });
            return;
          }
          const render = addTask(episode, "render", { manifest, candidate: true, repairId: job.id });
          finish("queued", { steps: observed, renderId: render.id, recoveryTaskId: null }, 650);
        }
        return;
      }
      const frames = new Map(observed.filter(step => step.kind === "frame").map(step => [step.targetId, step]));
      const capacity = Math.max(0, (job.input.concurrency ?? 1) - observed.filter(step => active.has(step.state)).length);
      const ready = observed.filter(step => !step.taskId &&
        (step.kind !== "video" || !frames.has(step.targetId) || frames.get(step.targetId).state === "succeeded"));
      for (const next of ready.slice(0, capacity)) {
        const frame = next.kind === "video" ? frames.get(next.targetId) : null;
        const spec = targetSpec(episode, next.kind, next.targetId, { frameVersionId: frame?.resultVersionId,
          videoProviderId: job.input.videoProviderId ?? null });
        const child = addTask(episode, next.kind, { ...spec, ...(next.frozenQuote && { frozenQuote: next.frozenQuote }), repairId: job.id, repairBase: job.input.base });
        Object.assign(next, { taskId: child.id, state: child.state });
      }
      finish("queued", { steps: observed, recoveryTaskId: null }, 650);
    });
  }
  async function checkDownloadedRepairVideo(job, file) {
    if (job.kind !== "video" || !job.input.repairId) return;
    const repair = task(job.input.repairId);
    if (!repair.input.timelineExportId || repair.state === "discarded") return;
    const episode = store.episode(job.episodeId);
    if (episode.episodeRevisionId !== repair.input.base) return;
    const manifest = task(repair.input.timelineExportId).input.manifest;
    const requiredFrames = repairVideoSourceEnd(manifest, episode.shots[job.input.targetId]);
    if (!requiredFrames) return;
    const actualFrames = await timelineRenderer.countUsableFrames(files.path(file.filename), requiredFrames);
    if (actualFrames < requiredFrames) return { code: "repair_video_too_short", requiredFrames, actualFrames };
  }

  async function measureTrialVideo(shots) {
    return Promise.all(shots.map(async ({ shotId, videoVersionId, sourceEndMs, durationMs }) => {
      const requiredFrames = Math.ceil((sourceEndMs ?? durationMs) * FPS / 1000);
      const path = files.path(store.media(videoVersionId).filename);
      const decodedFrames = await timelineRenderer.countUsableFrames(path, requiredFrames).catch(() => null);
      return { shotId, videoVersionId, requiredFrames, decodedFrames,
        status: decodedFrames === null ? "unavailable" : decodedFrames < requiredFrames ? "short" : "covered" };
    }));
  }

  async function runOne(renderOnly = false) {
    const claimResult = claim(renderOnly);
    if (!claimResult) return false;
    const { job, token } = claimResult;
    const finish = (state, fields = {}, delay = 0) => updateTask(job, state, fields, delay, token);
    let persistedFile;
    try {
      if (job.kind === "repair") {
        advanceRepair(job, token, finish);
      } else if (job.kind === "draft" && job.input.director) {
        await advanceDirector(job, token, finish);
      } else if (job.kind === "asset-extraction") {
        const candidates = await extractAssetDraft(model, job.input.snapshot);
        transaction(db, () => {
          if (taskRow(job.id).lease !== token) return;
          const draft = store.draft(job.input.draftId);
          store.saveDraft({ ...draft, candidates, state: "open" });
          finish("succeeded");
        });
      } else if (job.kind === "draft") {
        const episode = job.input.snapshot;
        const guarded = Boolean(episode.voiceOnly?.length);
        if (guarded) {
          base(store.episode(episode.id), episode.episodeRevisionId);
          requireValue(store.draft(job.input.draftId).state === "generating", "草案已放弃");
        }
        const result = await draftResult(job);
        transaction(db, () => {
          if (taskRow(job.id).lease !== token) return;
          const draft = store.draft(job.input.draftId);
          if (guarded && draft.state !== "generating") return finish("failed", { error: "草案已放弃" });
          if (guarded) {
            base(store.episode(episode.id), episode.episodeRevisionId);
            const findings = inspectStoryboard(episode, result.operations);
            const checks = [...(draft.storyboardChecks ?? []), { stage: job.storyboardCheck ? "recheck" : "check", findings }];
            draft.storyboardChecks = checks;
            if (findings.length) {
              if (model.info.ready && !job.storyboardCheck) {
                store.saveDraft(draft);
                return finish("queued", { storyboardCheck: { candidate: result, findings } });
              }
              const error = findingMessage(findings[0]);
              store.saveDraft({ ...draft, state: "failed", error });
              return finish("failed", { error });
            }
          }
          if (draft.state === "generating") store.saveDraft({ ...draft, ...result,
            dependencyImpacts: dependencyImpacts(job.input.snapshot, result.operations),
            state: "open", local: !model.info.ready });
          finish("succeeded");
        });
      } else if (job.kind === "short-dialogue") {
        const draft = store.draft(job.input.draftId);
        if (draft.state!=="open" || draft.audition?.shortTaskId!==job.id ||
          draft.audition.revision!==draft.draftRevisionId || store.episode(job.episodeId).episodeRevisionId!==draft.baseEpisodeRevisionId) {
          finish("failed",{error:"短稿依据已变化，请重新试听当前草案"});
          return true;
        }
        const source = task(job.input.auditionId);
        const manifest = structuredClone(source.input.after);
        const shot = manifest.shots[0], cue = shot.speech.find(c=>c.measurePacing);
        if (!job.shortText) {
          const response = await model.generate(job.input.clueCaption ? "原句将完整显示为字幕。给角色写一个符合上下文、自然说完能落在目标时长内的极短反应。允许字幕单独承担线索。使用原语言，只返回 JSON 对象 {text:短台词}。" : "你是短剧导演。将指定的一句对白缩短，让观众仍能理解相同的剧情线索、数量和否定关系。使用原语言，保持说话人，只返回 JSON 对象 {text:短台词}。必留词须原样出现。", {
            type:job.input.clueCaption ? "speak_with_caption" : "shorten_dialogue", text:cue.text, keep:job.input.keep, goal:job.input.goal,
            context:shot.speech.map(c=>c.text), naturalMs:source.pacing.naturalMs, targetMs:cue.slotMs
          },300,[],job.id);
          const short = shortText(response?.text,"短台词",500,true);
          if (job.input.clueCaption) requireValue(/[\p{L}\p{N}]/u.test(short) && !/[\r\n]/.test(short),"短对白须为一句可朗读文本");
          requireValue([...short].length < [...cue.text].length,"模型未给出更短的台词");
          requireValue(job.input.clueCaption || short.includes(job.input.keep),"短稿遗漏了必留词");
          finish("queued",{shortText:short});
        } else {
          const caption = source.input.timingWindow.autoCaptions && shot.subtitles.find(c=>c.startMs===cue.startMs && c.endMs===cue.endMs);
          if (caption) caption.text = job.input.clueCaption || job.shortText;
          cue.text = job.shortText;
          const rendered = await roughRenderer.renderCut(files,manifest,store.media,exportSrt,job.episodeId);
          const pacing = {naturalMs:rendered.metrics.naturalMs,slotMs:cue.slotMs};
          if (!finish("succeeded",{filename:rendered.filename,pacing})) await files.remove(rendered.filename);
        }
      } else if (job.kind === "dialogue-audition") {
        const takes = {};
        let committed = false;
        try {
          let pacing;
          const sharedTiming = {};
          for (const side of ["before","after"]) {
            const manifest = structuredClone(job.input[side]);
            const rendered = await roughRenderer.renderCut(files, manifest, store.media, exportSrt, job.episodeId);
            takes[side] = rendered.filename;
            if (manifest.shots[0].sharedTiming) sharedTiming[side] = manifest.shots[0].sharedTiming;
            const window = job.input.timingWindow;
            if (side === "after" && window) {
              const alternative = structuredClone(manifest);
              const shot = alternative.shots[0], cue = shot.speech.find(c=>c.measurePacing);
              const naturalMs = rendered.metrics.naturalMs, slotMs = cue.slotMs;
              const borrowMs = Math.min(window.roomMs,Math.max(0,naturalMs-slotMs));
              if (borrowMs>0) {
                const caption = window.autoCaptions && shot.subtitles.find(c=>c.startMs===cue.startMs && c.endMs===cue.endMs);
                if (caption) caption.endMs += borrowMs;
                cue.endMs += borrowMs;
                cue.slotMs += borrowMs;
                delete cue.measurePacing;
                const take = await roughRenderer.renderCut(files,alternative,store.media,exportSrt,job.episodeId);
                takes.borrow = take.filename;
              }
              pacing = {naturalMs,slotMs,borrowMs};
            }
          }
          committed = finish("succeeded", {takes,pacing,sharedTiming});
        } finally {
          if (!committed) {
            await Promise.all(Object.values(takes).map(filename => files.remove(filename)));
          }
        }
      } else if (job.kind === "source-transcript") {
        const { targetId, baseEpisodeRevisionId, videoVersionId } = job.input;
        const current = store.episode(job.episodeId);
        base(current, baseEpisodeRevisionId);
        const video = transcriptVideo(current, targetId);
        if (video.id !== videoVersionId) throw conflict("镜头已换片，请重新转写");
        const subtitles = await sourceTranscriber.transcribe(files.path(video.filename), video.durationMs);
        transaction(db, () => {
          base(store.episode(job.episodeId), baseEpisodeRevisionId);
          finish("succeeded", { subtitles, error: null });
        });
      } else if (job.kind === "rough-cut") {
        const manifest = structuredClone(job.input.manifest);
        manifest.timingRecipe = roughTimingRecipe;
        const { filename, metrics, recordingPriority } = await roughRenderer.renderCut(files, manifest, store.media, exportSrt, job.episodeId);
        if (!finish("succeeded", { filename, roughMetrics:metrics,input:{...job.input,manifest:{...manifest,recordingPriority}} })) await files.remove(filename);
      } else if (job.kind === timelineExportKind) {
        const artifacts = await timelineRenderer.render(files, job.input.manifest, store.media, job.input.video ??
          (await timelineRenderer.preflight(files, job.input.manifest, store.media)).video);
        if (!finish("succeeded", { artifacts })) await Promise.all(Object.values(artifacts).map(files.remove));
      } else if (job.kind === "render") {
        if (job.input.repairId && task(job.input.repairId).state === "discarded") {
          finish("failed", { error: "返工已放弃" });
          return true;
        }
        let { manifest } = job.input;
        if (manifest.trial) manifest = { ...manifest, trialVideoEvidence: await measureTrialVideo(manifest.shots) };
        const filename = await renderer.render(files, manifest, store.media, exportSrt(manifest));
        if (!finish("succeeded", { filename, input: { ...job.input, manifest } })) await files.remove(filename);
      } else if (job.kind === "export") {
        const { manifest } = job.input;
        const entries = manifest.shots.flatMap(shot => [
          { filename: store.media(shot.videoVersionId).filename, name: shot.clip },
          ...(shot.audioVersionId ? [{ filename: store.media(shot.audioVersionId).filename, name: shot.audio }] : []),
          ...(shot.speechLines ?? []).map(line => ({ filename: store.media(line.mediaVersionId).filename, name: line.file }))
        ]);
        if (manifest.mix?.musicVersionId) {
          entries.push({ filename: store.media(manifest.mix.musicVersionId).filename, name: manifest.mix.file });
        }
        entries.push({ name: "subtitles.srt", text: exportSrt(manifest) },
          { name: "manifest.json", text: JSON.stringify(manifest, null, 2) });
        finish("succeeded", { filename: await writeZip(files, job.id, entries) });
      } else if (job.state === "submitting") {
        if (job.input.repairBase && store.episode(job.episodeId).episodeRevisionId !== job.input.repairBase) {
          finish("failed", { error: "剧集已更新，生成已停止" });
          return true;
        }
        if (job.input.repairId) {
          const parent = task(job.input.repairId);
          if (parent.state === "discarded") {
            finish("failed", { error: "返工已放弃" });
            return true;
          }
          const blocked = parent.recoveryTaskId ? parent.recoveryTaskId !== job.id : observeRepairSteps(parent).some(stepFailed);
          if (parent.state === "failed" || blocked) {
            finish("queued", {}, 1000);
            return true;
          }
        }
        const refs = job.input.refs.map(key => {
          const media = store.media(key);
          return { versionId: key, path: files.path(media.filename), mime: media.mime };
        });
        const service = providerFor(job.kind, job.input.providerId);
        const onSubmit = () => transaction(db,() => {
          if (!job.timing) job.timing=startTiming(Date.now());
          const quote=job.input.frozenQuote??estimate(prices,job.kind,[job.input]);
          ledger.authorize(store.episode(job.episodeId).projectId,prices.currency,quote);
          const timing = moveTiming(job.timing, "generation", Date.now());
          job.timing = { ...timing, providerSubmissions: timing.providerSubmissions + 1 };
          job.submissions = [...(job.submissions ?? []), {attempt:job.timing.providerSubmissions, at:now(), quote, provider:service.id ?? (job.kind === "speech" ? "语音网关" : "媒体服务")}];
          if (!db.prepare("UPDATE production_tasks SET doc=? WHERE id=? AND lease=?")
            .run(JSON.stringify(job), job.id, token).changes) throw new Error("生成任务租约已失效");
        });
        if (!service.reportsSubmission) onSubmit();
        const providerJobId = await service.submit({ id: job.id, kind: job.kind, input: job.input.input, retake:job.input.retake, draftProfile:job.input.draftProfile }, refs, onSubmit);
        if (job.submissions?.length) job.submissions.at(-1).receipt = providerJobId;
        finish("providerRunning", { providerJobId, error: null });
      } else if (job.state === "providerRunning") {
        const service = providerFor(job.kind, job.input.providerId);
        const status = await service.status(job.providerJobId);
        if (status.status === "failed") finish("failed", { error: status.error ?? "供应商生成失败" });
        else finish(status.status === "succeeded" ? "downloading" : "providerRunning", { error: null, queryFailures: 0 },
          status.status === "succeeded" ? 0 : service.pollIntervalMs ?? 1000);
      } else {
        persistedFile = await files.save(await providerFor(job.kind, job.input.providerId).download(job.providerJobId, job.kind), job.kind,
          job.kind === "speech" ? renderer.probeSpeech : undefined);
        if(job.input.retake){
          const remote=persistedFile;persistedFile=null;
          try{
            const region=job.input.retake;
            const bytes=await spliceTake({...region,source:files.path(store.media(region.sourceId).filename),patch:files.path(remote.filename),patchStartMs:region.startMs});
            persistedFile=await files.save(bytes,"video");
          }finally{await files.remove(remote.filename);}
        }
        const repairIssue = await checkDownloadedRepairVideo(job, persistedFile);
        const stored = transaction(db, () => {
          if (taskRow(job.id).lease !== token) return false;
          const durationMs = repairIssue ? Math.floor(repairIssue.actualFrames * 1000 / FPS) : persistedFile.durationMs;
          const media = store.addMedia({ ...persistedFile, durationMs, id: id(), episodeId: job.episodeId,
            targetId: job.input.targetId, slot: job.kind, input: job.input.input,
            origin: "generated", shotRevisionId: job.input.shotRevisionId, jobId: job.id });
          if (job.kind === "speech") nativeSpeech?.release(job.id);
          finish("succeeded", { resultVersionId: media.id, repairIssue, error: null });
          return media.filename === persistedFile.filename;
        });
        if (!stored) await files.remove(persistedFile.filename);
      }
    } catch (error) {
      if (persistedFile) await files.remove(persistedFile.filename);
      const failure = { error: String(error.message ?? error).slice(0, 400) };
      if (["draft", "asset-extraction"].includes(job.kind)) {
        transaction(db, () => {
          if (taskRow(job.id).lease !== token) return;
          const draft = store.draft(job.input.draftId);
          if (draft.state === "generating") store.saveDraft({ ...draft, state: "failed", ...failure });
          finish("failed", failure);
        });
      } else if (job.state === "submitting" && !error.definitive) finish("submissionUnknown", failure);
      else if (job.state === "providerRunning" && !error.definitive && (job.queryFailures ?? 0) < 2) {
        finish("providerRunning", { ...failure, queryFailures: (job.queryFailures ?? 0) + 1 }, 3500);
      } else if (job.state === "providerRunning" && !error.definitive) finish("submissionUnknown", failure);
      else finish(job.state === "downloading" ? "downloadFailed" : "failed", failure);
    }
    return true;
  }

  function buildExport(e, format) {
    const state = store.overview(e);
    const review = state.review;
    const blockers = [];
    if (!e.order.length) blockers.push({ reason: "尚无镜头" });
    const shots = [];
    for (const [index, key] of e.order.entries()) {
      const shot = e.shots[key];
      const video = shot.selected.video && store.media(shot.selected.video);
      const revision = shot.revisions.at(-1);
      const audio = !usesLineSpeech(shot) && !["original", "mute"].includes(revision.audioMode) &&
        shot.selected.audio && store.media(shot.selected.audio);
      if (!video) {
        blockers.push({ shotId: key, reason: "缺少选用视频" });
        continue;
      }
      const prefix = String(index + 1).padStart(3, "0");
      const speechLines = [];
      let position = 0;
      if (usesLineSpeech(shot)) {
        for (const line of revision.lines ?? []) {
          const voice = store.media(shot.selectedSpeech?.[line.id]);
          if (!voice?.durationMs || !same(voice.input, speechInput(e, line))) {
            blockers.push({ shotId: key, reason: "请补做或选用当前对白配音" });
            continue;
          }
          const startMs = position + line.gapMs;
          position = startMs + voice.durationMs;
          speechLines.push({ lineId: line.id, mediaVersionId: voice.id, startMs, endMs: position, text: line.text,
            file: "audio/" + prefix + "-" + speechLines.length + "." + voice.filename.split(".").at(-1) });
        }
      }
      if (revision.audioMode === "selectedVoice" && !audio && !revision.lines?.length) {
        blockers.push({ shotId: key, reason: "已选择使用配音，请添加对白配音或上传镜头配音" });
      }
      if (position > video.durationMs) blockers.push({ shotId: key, reason: "配音超出实际片长，请调整对白或镜头" });
      const subtitles = revision.subtitles.length ? revision.subtitles : speechLines.map(({ text, startMs, endMs }) => ({ text, startMs, endMs }));
      if (subtitles.some(item => item.endMs > video.durationMs)) blockers.push({ shotId: key, reason: "字幕超出实际片长" });
      const range = clipRange(shot, video);
      shots.push({ shotId: key, number: index + 1, title: revision.title, shotRevisionId: revision.id, videoVersionId: video.id,
        videoOrigin: video.origin, frameVersionId: video.input.frameVersionId ?? null,
        referenceVersions: video.input.image?.assets ?? [],
        audioVersionId: audio?.id ?? null, clip: "clips/" + prefix + ".mp4",
        audio: audio ? "audio/" + prefix + "." + audio.filename.split(".").at(-1) : null,
        durationMs: range.endMs - range.startMs, sourceStartMs: range.startMs, sourceEndMs: range.endMs,
        subtitles: clipCues(subtitles, range.startMs, range.endMs), speechLines, audioMode: revision.audioMode });
    }
    if (format === "mp4") {
      if (!renderer.ready) blockers.push({ reason: "服务端尚未配置 FFmpeg 和 FFprobe" });
      if (shots.length > 60 || shots.reduce((sum, shot) => sum + shot.durationMs, 0) > 600000) {
        blockers.push({ reason: "成片最多 60 个镜头且总时长不超过 10 分钟" });
      }
    }
    const music = store.media(e.mix?.musicVersionId);
    const mix = e.mix && { ...e.mix, file: music ? "audio/music." + music.filename.split(".").at(-1) : undefined };
    const selectedVersions = new Set([mix?.musicVersionId,...shots.flatMap(s=>[s.videoVersionId,s.frameVersionId,s.audioVersionId,
      ...s.speechLines.map(line=>line.mediaVersionId),...s.referenceVersions.map(ref=>ref.versionId)])].filter(Boolean));
    const declarations = [...selectedVersions].map(id=>store.media(id)).filter(m=>m?.origin==="uploaded")
      .map(m=>({versionId:m.id,slot:m.slot,declaration:m.declaration}));
    const manifest = { declarations, episodeId: e.id, episodeRevisionId: e.episodeRevisionId, title: e.title, createdAt: now(), shots, review, format,
      ...(mix ? { mix } : {}) };
    return { manifest, blockers, review };
  }

  async function exportPlan(e, format) {
    const { manifest, blockers, review } = buildExport(e, format);
    for (const shot of manifest.shots) {
      for (const version of [shot.videoVersionId, shot.audioVersionId, ...shot.speechLines.map(line => line.mediaVersionId)].filter(Boolean)) {
        try { await stat(files.path(store.media(version).filename)); }
        catch { blockers.push({ shotId: shot.shotId, reason: "选用素材文件缺失" }); }
      }
    }
    if (manifest.mix?.musicVersionId) {
      try { await stat(files.path(store.media(manifest.mix.musicVersionId).filename)); }
      catch { blockers.push({ reason: "选用配乐文件缺失" }); }
    }
    const plan = makePlan(e, "export", { blockers, review, manifest });
    return { planId: plan.id, expiresAt: plan.expiresAt, blockers, review, manifest };
  }

  function transcriptVideo(episode, shotId) {
    const shot = find(episode.shots, shotId, "镜头");
    const video = store.media(shot.selected.video);
    if (!(video?.durationMs && video.episodeId === episode.id && video.targetId === shotId && video.slot === "video")) {
      throw new Problem(422, "missing_video", "请先选用要识别对白的镜头视频");
    }
    return video;
  }

  async function route({ req, res, send, requestBody, projectId, path, method, reserve = () => {}, usage, readTimelineHead }) {
    const [section, key, action] = path;
    if (path.length > (section === "episodes" && action === "asset-drafts" ? 5 : 3)) throw missing("制作接口");
    const post = method === "POST";
    const reply = (status, body) => send(res, status, body);
    const body = () => requestBody(req);
    if (section === "call-ledger" && !action) {
      if (!key && method === "GET") return reply(200,ledger.report(projectId));
      if (post && key === "bill") return reply(200,ledger.save(projectId,await body()));
      if (post && key === "import") return reply(200,ledger.importBills(projectId,await body()));
      if (post && key === "budget") return reply(200,ledger.budget(projectId,await body()));
    }
    if (section === "voice-presets" && !key && !post) return reply(200, voicePresets);
    if (section === "development") {
      if (!key && !action) return post ? reply(202, development.start(projectId, await body(), reserve))
        : reply(200, { ready: development.ready, runs: development.list(projectId) });
      if (key && !action && !post) return reply(200, development.owned(projectId, key));
      if (key && post && action === "choose") return reply(202, development.choose(projectId, key, await body(), reserve));
      if (key && post && action === "refine") return reply(202, development.refine(projectId, key, await body(), reserve));
      if (key && post && action === "adopt") return reply(201, development.adopt(projectId, key, await body()));
    }
    if (section === "repair-ledger" && !key && !post) {
      const rows = db.prepare("SELECT t.doc,e.doc AS episode FROM production_tasks t JOIN production_episodes e ON e.id=t.episode_id WHERE e.project_id=? AND t.kind='repair' ORDER BY t.rowid DESC").all(projectId);
      return reply(200, rows.map(row => {
        const job = JSON.parse(row.doc);
        if (!job.input.costs) return null;
        const estimate = !job.unknownRetryCost && job.input.costs.every(item => item.quote.status === "estimated") ?
          job.input.costs.reduce((sum,item) => sum + Math.round(item.quote.amount * 100),job.retryCostMinor ?? 0) : null;
        const providerJobs = (job.steps ?? job.input.steps).flatMap(step => [...(step.priorTaskIds ?? []),step.taskId].filter(Boolean))
          .map(id => task(id).providerJobId).filter(Boolean);
        return { id:job.id, state:job.state, providerJobs, episode:JSON.parse(row.episode).title, currency:job.input.currency ?? job.input.costs.find(item=>item.quote.currency)?.quote.currency ?? prices.currency,
          actualCurrency:job.bill?.currency ?? job.trialFeedback?.currency,
          estimatedMinor:estimate, actualMinor:job.bill?.actualMinor ?? job.trialFeedback?.costMinor ?? null,
          reference:job.bill?.reference, submissions:publicTask(job).metrics.providerSubmissions };
      }).filter(Boolean));
    }
    if (section === "episodes" && !key && !action) {
      if (post) return reply(201, overview(store.createEpisode(projectId, await body())));
      return reply(200, store.list(projectId).map(e => ({ id: e.id, title: e.title, sourceEpisodeId: e.sourceEpisodeId,
        episodeRevisionId: e.episodeRevisionId,
        reusableAssets: Object.values(e.assets).map(({ id, name, category, selected, voiceBinding }) =>
          ({ id, name, category, hasImage: Boolean(selected), hasVoice: Boolean(voiceBinding) })),
        shotCount: e.order.length, selectedCount: e.order.filter(key => e.shots[key].selected.video).length,
        reviewCount: store.overview(e).review.length, latestExport: tasks(e).find(job => job.kind === "export" && job.state === "succeeded")?.id })));
    }
    if (section === "episodes" && key) {
      let e = owned(projectId, key);
      if (!action && !post) return reply(200, overview(e));
      if (action === "director-metrics" && method === "GET") {
        const drafts=db.prepare(`SELECT doc FROM production_drafts WHERE episode_id=? AND json_extract(doc,'$.type')='revision'
          ORDER BY rowid DESC LIMIT 100`).all(e.id).map(row=>JSON.parse(row.doc));
        return reply(200,directorMetrics(drafts,projectId));
      }
      if (action === "rough-cuts" && post && path.length === 3) {
        const input = await body();
        e=owned(projectId,key);
        if (e.episodeRevisionId===input.baseEpisodeRevisionId) await inspectAutomaticSources(e,e.order);
        const job = transaction(db, () => {
          const current = owned(projectId, key);
          const revision = identifier(input.baseEpisodeRevisionId, "剧集版本");
          const prior = db.prepare("SELECT doc FROM production_tasks WHERE episode_id=? AND kind='rough-cut' AND " +
            "json_extract(doc,'$.input.manifest.voiceRecipe')=10 AND json_extract(doc,'$.input.manifest.motionRecipe')=1 AND (json_extract(doc,'$.input.manifest.episodeRevisionId')=? OR json_extract(doc,'$.input.sourceBase')=?) ORDER BY rowid DESC LIMIT 1")
            .get(key,revision,revision);
          const saved = prior && JSON.parse(prior.doc);
          const replace = saved?.state === "succeeded" && saved.input.manifest.timingRecipe !== roughTimingRecipe &&
            saved.input.manifest.episodeRevisionId === current.episodeRevisionId;
          if (saved && !replace && saved.state !== "failed") return saved;
          base(current, saved?.input.manifest.episodeRevisionId ?? revision);
          requireValue(renderer.ready, "粗剪需要在本机安装 FFmpeg 和 FFprobe");
          if (saved && !replace) {
            updateTask(saved, "queued", {error:null});
            return task(saved.id);
          }
          const board = current.order.length ? current : store.update(key, revision, buildScriptBoard);
          const manifest=roughManifest(board,store.media,(shotId,durationMs)=>selectedRecordingSlots(board,shotId,durationMs));
          for (const shot of manifest.shots) {
            const record=board.shots[shot.shotId];
            if (shot.video?.audioMode==="auto" && usesLineSpeech(record) && shot.speech.length &&
                roughCache.audioTrack(shot.video.id)===true) shot.sourceVoiceChoice=true;
          }
          return addTask(board,"rough-cut",{sourceBase:saved?.input.sourceBase ?? revision,manifest});
        });
        return reply(202,publicTask(job));
      }
      if (action === "previsualization" && !post && path.length === 3) return reply(200, previsualization(e, store.media));
      if (action === "tasks" && !post) return reply(200, tasks(e).map(job => publicTask(job, e.episodeRevisionId)));
      if (action === "exports" && !post) return reply(200, tasks(e).filter(job => ["export", "render"].includes(job.kind)).map(publicTask));
      if (action === "script-versions" && post) {
        const input = await body();
        let script = shortText(input.text ?? "", "剧本", 40000, !input.importSource);
        let sourceRevisionId = null, sourceSceneRevisionIds = [];
        if (input.importSource) {
          const source = story.productionPackage(projectId).episodes.find(row => row.id === e.sourceEpisodeId);
          requireValue(source, "当前没有可导入的定稿场次");
          sourceRevisionId = source.revision.id;
          sourceSceneRevisionIds = source.scenes.map(scene => scene.revision.id);
          script = shortText(source.scenes.map(scene => scene.revision.body).filter(Boolean).join("\n\n"), "剧本", 40000, true);
        }
        return reply(201, overview(store.update(key, input.baseEpisodeRevisionId, value =>
          value.scripts.push({ id: id(), text: script, sourceRevisionId, sourceSceneRevisionIds, createdAt: now() }))));
      }
      if (action === "drafts" && post) return reply(202, startDraft(e, await body(), reserve));
      if (action === "script-confirmations" && post) return reply(202, confirmScript(e, await body(), reserve));
      if (action === "episode-production" && post) {
        const input = await body();
        e = store.episode(key);
        base(e, input.baseEpisodeRevisionId);
        let trialShotIds;
        if (input.trialShotIds !== undefined) {
          const selected = new Set(items(input.trialShotIds, 2, "试拍镜头"));
          trialShotIds = e.order.filter(shotId => selected.has(shotId));
          requireValue(trialShotIds.length > 0 && trialShotIds.length === selected.size &&
            input.trialShotIds.length === selected.size, "请选择本剧集的 1–2 个不同试拍镜头");
        }
        const trialReferenceMode = input.trialReferenceMode;
        let trialRevisions;
        let proposed = trialShotIds ? { ...e, order: trialShotIds } : e;
        if (trialReferenceMode !== undefined) {
          requireValue(trialShotIds?.length === 2 && ["primary", "multi-angle"].includes(trialReferenceMode), "参考图对照需要两个试拍镜头和有效分组");
          const useCharacterAngles = trialReferenceMode === "multi-angle";
          proposed = structuredClone(proposed);
          trialRevisions = Object.fromEntries(trialShotIds.flatMap(shotId => {
            const revision = proposed.shots[shotId].revisions.at(-1);
            if (Boolean(revision.useCharacterAngles) === useCharacterAngles) return [];
            return [[shotId, { ...revision, id: id(), useCharacterAngles,
              useCharacterNotes: revision.useCharacterNotes ?? Boolean(revision.useCharacterAngles) }]];
          }));
          applyTrialRevisions(proposed, trialRevisions);
        }
        if (input.freshTrial === true) requireValue(trialShotIds?.length, "重新试拍须选择镜头");
        const videoProfile = input.videoProfile ?? "default";
        requireValue(videoChoices.some(option => option.key === videoProfile), "请选择已配置的视频工作流");
        const videoProviderId = videoProfile === "draft" ? alternativeVideo.id : currentVideoProviderId;
        const value = episodeProductionPreview(proposed, usage, Boolean(trialReferenceMode) || input.freshTrial === true, videoProviderId);
        if (trialReferenceMode) {
          for (const shotId of trialShotIds) {
            const shot = proposed.shots[shotId];
            const multiAngle = { ...shot, revisions: [{ ...shot.revisions.at(-1), useCharacterAngles: true }] };
            if (!referenceBindings(proposed, multiAngle, store.media).some(ref => ref.view && ref.versionId)) {
              value.blockers.push({ targetId: shotId, reason: "参考图对照需要本镜头已绑定角色的至少一张有效角度图" });
            }
          }
          value.trialReferenceMode = trialReferenceMode;
        }
        if (trialShotIds) {
          const rehearsal = previsualization(e, store.media);
          value.trialShotIds = trialShotIds;
          value.trialPrevisualization = { ...rehearsal, shots: rehearsal.shots.filter(shot => trialShotIds.includes(shot.id)) };
        }
        if (input.budgetMinor !== undefined) {
          const budget = integer(input.budgetMinor, 0, 100000000, "单集预算");
          requireValue(prices.currency === input.currency && ["CNY", "USD", "SGD", "EUR"].includes(input.currency), "预算须使用已配置的计价币种");
          const known = value.costs.reduce((sum, item) => sum + (item.quote.amount ?? 0), 0);
          if (value.estimatedCost.status !== "estimated") value.blockers.push({ reason: "部分步骤缺少计价配置，无法核对本次预算" });
          if (Math.ceil(known * 100 - 0.000001) > budget) value.blockers.push({ reason: "已知生成费用超过本次预算" });
          value.budgetMinor = budget;
        }
        const plan = makePlan(e, "episode-production", { ...value, videoProfile, trialRevisions });
        return reply(200, { ...value, planId: plan.id, currency: prices.currency, videoProfile, videoChoices });
      }
      if (action === "shot-edits" && post) {
        const input = await body();
        return reply(200, overview(store.update(key, input.baseEpisodeRevisionId, value => applyOperations(value, input.operations))));
      }
      if (action === "reference-selections" && post) {
        const input = await body();
        const versions = [...new Set(items(input.versionIds, 25, "参考素材"))];
        requireValue(versions.length, "至少选择一张参考图");
        return reply(200, overview(store.update(key, input.baseEpisodeRevisionId, record => {
          const selected = new Set();
          for (const versionId of versions) {
            const version = store.media(versionId);
            const asset = version && Object.hasOwn(record.assets, version.targetId) && record.assets[version.targetId];
            requireValue(version?.episodeId === key && version.slot === "referenceImage" && asset &&
              !selected.has(asset.id) && same(version.input, { name: asset.name, category: asset.category, description: asset.description }),
              "请选用当前资产的参考图");
            asset.selected = version.id;
            selected.add(asset.id);
          }
        })));
      }
      if (action === "reference-bindings" && post) {
        const input = await body();
        const next = store.update(key, input.baseEpisodeRevisionId, record => {
          const shot = find(record.shots, input.shotId, "镜头");
          const revision = shot.revisions.at(-1);
          const { suggestions } = referenceCoverage(record, shot, store.media);
          requireValue(suggestions.some(ref => ref.assetId === input.assetId), "该角色已绑定或找不到对应画面描述");
          requireValue(revision.assetIds.length < 30, "单镜头最多引用 30 个资产");
          shot.revisions.push({ ...revision, id: id(), assetIds: [...revision.assetIds, input.assetId] });
        });
        return reply(200, overview(next));
      }
      if (action === "assets" && post) {
        const input = await body();
        requireValue(["character", "scene", "prop"].includes(input.category), "未知素材类型");
        const asset = { id: id(), name: shortText(input.name, "素材名", 180, true), category: input.category,
          description: shortText(input.description ?? "", "素材描述", 2000), selected: null };
        const current = store.update(key, input.baseEpisodeRevisionId, value => { value.assets[asset.id] = asset; });
        return reply(201, { asset, episodeRevisionId: current.episodeRevisionId });
      }
      if (action === "mix" && post) {
        const input = await body();
        const dialoguePercent = integer(input.dialoguePercent, 0, 150, "对白与原声音量");
        const musicPercent = integer(input.musicPercent, 0, 100, "配乐音量");
        return reply(200, overview(store.update(key, input.baseEpisodeRevisionId, record => {
          record.mix = { ...record.mix, dialoguePercent, musicPercent };
          if (input.removeMusic === true) delete record.mix.musicVersionId;
        })));
      }
      if (action === "music" && post) {
        const input = await readUpload(req, requireDeclaration);
        base(store.episode(key), input.baseEpisodeRevisionId);
        requireValue(renderer.ready, "请配置 FFprobe 分析配乐");
        let file;
        try { file = await files.save(input.bytes, "music", path => renderer.probeSpeech(path, 1200000)); }
        catch (error) {
          if (error instanceof Problem) throw error;
          throw new Problem(422, "invalid_music", "请使用 20 分钟以内的有效 WAV 或 MP3 配乐");
        }
        try {
          const updated = transaction(db, () => {
            const media = store.addMedia({ id: id(), episodeId: key, targetId: key,
              slot: "music", origin: "uploaded", declaration:input.declaration, input: {}, ...file });
            return store.update(key, input.baseEpisodeRevisionId, record => {
              record.mix = { ...record.mix, musicVersionId: media.id };
            });
          });
          return reply(201, overview(updated));
        } catch (error) {
          await files.remove(file.filename);
          throw error;
        }
      }
      if (action === "uploads" && post) {
        const input = await readUpload(req, requireDeclaration);
        base(store.episode(key), input.baseEpisodeRevisionId);
        requireValue([...genKinds, "audio"].includes(input.slot), "未知媒体类型");
        const asset = input.slot === "referenceImage";
        const speech = input.slot === "speech" ? locateLine(e, input.targetId) : null;
        if (input.slot === "speech" && !speech) throw missing("对白");
        if (speech) requireValue(renderer.ready, "请配置 FFprobe 分析配音时长");
        const target = speech?.shot ?? find(asset ? e.assets : e.shots, input.targetId, "上传目标");
        const spec = speech ? speechInput(e, speech.line) : asset ? { name: target.name, category: target.category, description: target.description } : shotInput(e, target, input.slot);
        const file = await files.save(input.bytes, input.slot, speech ? renderer.probeSpeech : undefined);
        let media;
        try {
          base(store.episode(key), input.baseEpisodeRevisionId);
          media = transaction(db, () => store.addMedia({ declaration:input.declaration, ...file, id: id(), episodeId: key, targetId: speech?.line.id ?? target.id, slot: input.slot,
            input: spec, origin: "uploaded", shotRevisionId: target.revisions?.at(-1)?.id }));
        } catch (err) { await files.remove(file.filename); throw err; }
        return reply(201, asMedia(media));
      }
      if (action === "generation-plans" && post) {
        const input = await body();
        e = store.episode(key);
        base(e, input.baseEpisodeRevisionId);
        requireValue(genKinds.includes(input.kind), "未知生成类型");
        const targetIds = [...new Set(items(input.targets, 25, "生成目标"))];
        requireValue(targetIds.length, "至少选择一个生成目标");
        const specs = [], blockers = [];
        if (!supports(input.kind)) blockers.push({ reason: "尚未配置该生成类型的工作流，可上传现有素材" });
        for (const targetId of targetIds) {
          try { specs.push(targetSpec(e, input.kind, targetId)); }
          catch (error) {
            if (!(error instanceof Problem)) throw error;
            blockers.push({ targetId, reason: error.message, assetIds: error.details?.assetIds });
          }
        }
        const quota = usage?.().limits[mediaQuota(input.kind)];
        const estimatedCost = estimate(prices, input.kind, specs);
        if (quota && specs.length > quota.remaining) blockers.push({ reason: "今日额度不足，剩余 " + quota.remaining + " 项" });
        const plan = makePlan(e, input.kind, { specs, blockers, estimatedCost });
        const references = ["frame", "video"].includes(input.kind) ? targetIds.filter(targetId => Object.hasOwn(e.shots, targetId))
          .map(targetId => referenceCoverage(e, e.shots[targetId], store.media)) : [];
        return reply(200, { planId: plan.id, expiresAt: plan.expiresAt, kind: input.kind, targets: targetIds,
          estimatedCost, quota, blockers, references });
      }
      if (action === "export-plans" && post) {
        const input = await body();
        e = store.episode(key);
        base(e, input.baseEpisodeRevisionId);
        const format = input.format ?? "zip";
        requireValue(["zip", "mp4"].includes(format), "未知导出格式");
        return reply(200, await exportPlan(e, format));
      }
    }
    if (section === "episodes" && path[2] === "asset-drafts" && path[3]) {
      const e = owned(projectId, key), draft = store.draft(path[3]);
      if (draft.type !== "assets" || draft.episodeId !== e.id) throw missing("资产草案");
      if (!post && !path[4]) return reply(200, draft);
      if (post && path[4] === "apply") {
        const input = await body();
        const updated = transaction(db, () => {
          const fresh = store.draft(draft.id);
          if (fresh.state === "applied" && fresh.draftRevisionId === input.draftRevisionId && same(fresh.mappings, input.mappings)) {
            return store.episode(e.id);
          }
          if (fresh.state !== "open" || fresh.draftRevisionId !== input.draftRevisionId) throw conflict("资产草案已更新");
          base(store.episode(e.id), input.baseEpisodeRevisionId);
          const result = store.update(e.id, fresh.baseEpisodeRevisionId, record => applyAssetDraft(record, fresh, input.mappings));
          store.saveDraft({ ...fresh, state: "applied", mappings: input.mappings });
          return result;
        });
        return reply(200, overview(updated));
      }
    }
    if (section === "drafts" && key) {
      let draft = store.draft(key);
      if (draft.type === "assets") throw missing("镜头草案");
      const e = owned(projectId, draft.episodeId);
      if (action === "agent-trace" && method === "GET") {
        if (draft.type !== "revision") throw missing("导演执行记录");
        return send(res,200,directorTrace(draft,projectId),undefined,
          {"Content-Disposition": 'attachment; filename="director-' + draft.id + '.json"'});
      }
      if (!action && !post) {
        const scope = new URL(req.url,"http://localhost").searchParams.get("episodeId");
        if (scope === null) return reply(200,draft);
        if (scope !== e.id) throw missing("本集草案");
        const film = draft.reviewContext?.timelineExportId ?? draft.reviewContext?.exportId;
        // Earlier drafts retain their link on the studio note, or in the review provenance.
        const noteId = draft.studioNoteId ?? draft.planRepair?.issue ?? draft.reviewContext?.noteId;
        const sourceNote = film && db.prepare(`SELECT id,film,kind FROM studio_notes
          WHERE episode=? AND film=? AND kind IN ('issue','missed','comment')
          AND (id=? OR json_extract(doc,'$.director.draftId')=?) LIMIT 1`).get(e.id,film,noteId??null,draft.id);
        return reply(200,{...draft,sourceNote:sourceNote??null});
      }
      if (!post) throw missing("制作接口");
      const input = await body();
      draft = store.draft(key);
      if (action === "resume") return reply(202, resumeComparison(e,draft,input,reserve));
      if (draft.timelineEdit && ["apply", "edit", "repair-plan"].includes(action)) {
        throw conflict("请从四轨审看预览和采用此候选");
      }
      if (action === "discard" && ["open", "failed", "generating"].includes(draft.state)) {
        store.saveDraft({ ...draft, state: "discarded" });
        return reply(200, { state: "discarded" });
      }
      if (draft.state !== "open") throw conflict("草案已处理或未生成完成");
      if (draft.decision && draft.decision !== "propose") throw conflict("本次分析没有待应用的修改方案");
      base(store.episode(e.id), input.baseEpisodeRevisionId);
      base(e, draft.baseEpisodeRevisionId);
      if (!["borrow-pause","use-short-dialogue"].includes(action) && input.draftRevisionId !== draft.draftRevisionId) throw conflict("草案已更新");
      if (action === "audition") {
        const target = draft.operations[0]?.shotId;
        const staged = structuredClone(e);
        applyOperations(staged,draft.operations);
        await inspectAutomaticSources(e,[target]);
        await inspectAutomaticSources(staged,[target]);
        const audition = transaction(db, () => {
          const current = store.episode(e.id);
          draft=store.draft(key);
          if (draft.state!=="open" || draft.draftRevisionId!==input.draftRevisionId) throw conflict("草案已更新");
          base(current, draft.baseEpisodeRevisionId);
          requireValue(draft.type === "revision" && draft.decision === "propose" && !draft.timelineEdit, "请选择对白修改草案");
          const old = draft.audition;
          const refresh = input.refreshMix===true && old && !old.voiceMix && !old.recorded && !old.shortTaskId && !old.borrowed;
          if (old?.revision === draft.draftRevisionId && !refresh) {
            const saved = task(draft.audition.taskId);
            if (saved.state === "failed") updateTask(saved,"queued",{error:null});
            return draft.audition;
          }
          const shotId = draft.operations[0]?.shotId;
          const shotRecord = current.shots[shotId];
          requireValue(shotRecord && (shotRecord.selected.video || usesLineSpeech(shotRecord)) && draft.operations.every(op => op.op === "update" && op.shotId === shotId),
            "试听需要同一镜头的对白修改和可用分镜");
          const proposed = structuredClone(current);
          applyOperations(proposed, draft.operations);
          requireValue(isDeepStrictEqual(shotInput(current,current.shots[shotId],"video"),shotInput(proposed,proposed.shots[shotId],"video")),
            "试听前后须使用同一画面与时长");
          const sourceComparison=Boolean(draft.sourceVoiceExport && !shotRecord.revisions.at(-1).audioMode &&
            proposed.shots[shotId].revisions.at(-1).audioMode==="selectedVoice");
          const take = episode => {
            let slots, sourceDurationMs;
            const manifest = roughManifest({...episode,order:[shotId]},store.media,(id,durationMs)=>{
              sourceDurationMs = durationMs;
              slots = selectedRecordingSlots(episode,id,durationMs);
              return slots;
            });
            if (manifest.shots[0].video) manifest.shots[0].video.audioMode = sourceComparison && episode===current ? "original" : "selectedVoice";
            else manifest.shots[0].boardIndex = episode.order.indexOf(shotId);
            return {manifest,slots,sourceDurationMs};
          };
          const original = take(current), candidate = take(proposed);
          const before = original.manifest, after = candidate.manifest;
          if (!shotRecord.selected.video) {
            const picture = manifest => {
              const shot = manifest.shots[0];
              return [shot.image,shot.title,shot.action,shot.durationMs];
            };
            requireValue(isDeepStrictEqual(picture(before),picture(after)),"请保留试听分镜的画面、标题和时长");
          }
          const speech = manifest => manifest.shots[0].speech.map(cue => [cue.text,cue.voice,cue.recordingId]);
          requireValue(sourceComparison || !isDeepStrictEqual(speech(before),speech(after)), "保留区间没有可试听的对白变化");
          requireValue(renderer.ready, "本地试听需要 FFmpeg 和 FFprobe");
          let timingWindow;
          const changed = anchoredDialogueChange(current,proposed,shotId,original.slots,candidate.slots);
          if (changed) {
            const {lineId,slot,next} = changed;
            const shot = after.shots[0], sourceOffset = shot.video?.startMs ?? 0;
            const cue = shot.speech.find(item=>!item.recordingId && item.startMs===slot.startMs-sourceOffset &&
              item.endMs===slot.endMs-sourceOffset);
            if (cue) {
              const roomMs = Math.min(next?.gapMs ?? 0,shot.durationMs-cue.endMs);
              cue.measurePacing = true;
              timingWindow = {shotId,lineId,nextLineId:next?.id,originalGapMs:next?.gapMs,roomMs,sourceDurationMs:candidate.sourceDurationMs,
                autoCaptions:!proposed.shots[shotId].revisions.at(-1).subtitles.length};
            }
          }
          const job = addTask(current,"dialogue-audition",{before,after,timingWindow,draftId:draft.id});
          const counts = manifest => {
            const cues = manifest.shots[0].speech;
            const recorded = cues.filter(cue=>cue.recordingId).length;
            return {recorded,temporary:cues.length-recorded};
          };
          const handle = {taskId:job.id,revision:draft.draftRevisionId,sourceComparison,recorded:Boolean(original.slots && [...original.slots.values()].every(slot=>slot.reusable)),
            voiceMix:{before:counts(before),after:counts(after)}};

          store.saveDraft({...draft,audition:handle});
          return handle;
        });
        return reply(202,audition);
      }
      if (["short-dialogue","use-short-dialogue"].includes(action)) {
        const creating = action === "short-dialogue";
        const result = transaction(db, () => {
          draft = store.draft(key);
          const current = store.episode(e.id);
          base(current,draft.baseEpisodeRevisionId);
          if (!creating && draft.state==="open" && draft.shortSelection?.revision===draft.draftRevisionId &&
            draft.shortSelection.from===input.draftRevisionId && draft.shortSelection.job===input.shortTaskId &&
            draft.shortSelection.audition===input.taskId) return draft;
          if (draft.state !== "open" || draft.draftRevisionId !== input.draftRevisionId) throw conflict("草案已更新");
          const handle = draft.audition;
          if (handle?.revision !== draft.draftRevisionId || handle.taskId !== input.taskId || handle.borrowed)
            throw conflict("请先试听当前草案并保留原停顿");
          const source = task(handle.taskId);
          const {shotId,lineId, nextLineId} = source.input.timingWindow ?? {};
          requireValue(source.state === "succeeded" && source.pacing && source.pacing.naturalMs > source.pacing.slotMs+source.pacing.borrowMs,
            "该句没有借用停顿后仍超时的实测记录");
          const operations = structuredClone(draft.operations);
          const lines = operations.findLast(op=>op.shotId===shotId && op.fields?.lines)?.fields.lines;
          // v83 stored the following line ID in its measured window.
          const line = lines?.find(item=>item.id===lineId) ?? lines?.[lines.findIndex(item=>item.id===nextLineId)-1];
          const cue = source.input.after.shots[0].speech.find(c=>c.measurePacing);
          requireValue(line && line.text===cue?.text,"目标对白已改变，请重新试听");
          if (creating) {
            const keep = shortText(input.keep ?? "","必留词",100);
            requireValue(line.text.includes(keep),"必留词须来自当前台词");
            const clueCaption = input.captionSplit === true ? line.text : null;
            requireValue(!clueCaption || source.input.timingWindow.autoCaptions,"请保留当前自定义字幕");
            if (handle.shortTaskId) {
              const prior = task(handle.shortTaskId);
              if (prior.input.keep===keep && (prior.input.clueCaption ?? null)===clueCaption && (prior.state!=="failed" || prior.shortText)) {
                if (prior.state==="failed") updateTask(prior,"queued",{error:null});
                return {taskId:prior.id};
              }
              requireValue(["succeeded","failed"].includes(prior.state),"已有短稿正在生成");
            }
            requireValue(model.info.ready,"请配置导演文本模型");
            reserve("text",1);
            const job = addTask(current,"short-dialogue",{auditionId:source.id,draftId:draft.id,goal:draft.request,keep,clueCaption});
            store.saveDraft({...draft,audition:{...handle,shortTaskId:job.id}});
            return {taskId:job.id};
          }
          requireValue(handle.shortTaskId && handle.shortTaskId===input.shortTaskId,"请选择当前短稿");
          const short = task(handle.shortTaskId);
          requireValue(short.state==="succeeded" && short.pacing.naturalMs<source.pacing.naturalMs,"短稿尚未验证为更快的读法");
          if (short.input.clueCaption) {
            requireValue(short.pacing.naturalMs<=short.pacing.slotMs,"短句自然朗读仍超时");
            const snapshot = structuredClone(current);
            applyOperations(snapshot,operations);
            const slots = selectedRecordingSlots(snapshot,shotId,source.input.timingWindow.sourceDurationMs);
            requireValue(slots,"原对白时段已变化");
            const subtitles = snapshot.shots[shotId].revisions.at(-1).lines.map(row => {
              const {startMs,endMs} = slots.get(row.id);
              return {startMs,endMs,text:row.text};
            });
            operations.at(-1).fields.subtitles = subtitles;
          }
          line.text = short.shortText;
          const checked = validateDraft(current,{operations},draft.type);
          enforceLocks(current,draft,checked.operations,repairPreview(current,checked).steps);
          validateReviewScope(checked.operations,draft.reviewContext);
          validateScriptRepair(current,checked.operations,draft.scriptFocus);
          const revision = id();
          const next = {...draft,operations:checked.operations,audition:null,draftRevisionId:revision,
            shortSelection:{revision,from:draft.draftRevisionId,job:short.id,audition:source.id},
            dependencyImpacts:dependencyImpacts(current,checked.operations)};
          store.saveDraft(next);
          return next;
        });
        return reply(creating ? 202 : 200,result);
      }
      if (action === "borrow-pause") {
        const next = transaction(db, () => {
          draft = store.draft(key);
          if (draft.state !== "open") throw conflict("草案已处理");
          const current = store.episode(e.id);
          base(current,draft.baseEpisodeRevisionId);
          const handle = draft.audition;
          if (!handle || handle.taskId !== input.taskId || handle.revision !== draft.draftRevisionId)
            throw conflict("请先试听当前版本的草案");
          const borrow = input.keepOriginal !== true;
          const replay = input.draftRevisionId === handle.previousRevision && handle.borrowed === borrow;
          if (input.draftRevisionId !== draft.draftRevisionId && !replay) throw conflict("草案已更新");
          const job = task(handle.taskId);
          requireValue(job.state === "succeeded" && job.takes?.borrow && job.pacing?.borrowMs>0,"当前试听没有可借用的停顿");
          if (Boolean(handle.borrowed) === borrow) return draft;
          const {shotId,nextLineId,originalGapMs} = job.input.timingWindow;
          const operations = structuredClone(draft.operations);
          const op = operations.findLast(op=>op.shotId===shotId && op.fields?.lines);
          const line = op?.fields.lines.find(line=>line.id===nextLineId);
          const priorGap = originalGapMs - (handle.borrowed ? job.pacing.borrowMs : 0);
          requireValue(line?.gapMs === priorGap,"草案中的停顿已变化");
          line.gapMs = originalGapMs - (borrow ? job.pacing.borrowMs : 0);
          const checked = validateDraft(current,{operations},draft.type);
          enforceLocks(current,draft,checked.operations,repairPreview(current,checked).steps);
          const revision = id();
          const saved = {...draft,operations:checked.operations,draftRevisionId:revision,
            audition:{...handle,revision,previousRevision:draft.draftRevisionId,borrowed:borrow},dependencyImpacts:dependencyImpacts(current,checked.operations)};
          store.saveDraft(saved);
          return saved;
        });
        return reply(200,next);
      }
      if (action === "repair-plan") {
        requireValue(draft.type === "revision", "请选择修改草案");
        const value = repairPreview(e, draft, usage);
        enforceLocks(e, draft, draft.operations, value.steps);
        const affected = new Set(draft.operations.map(op => op.shotId));
        const videoSteps = new Set(value.steps.filter(step => step.kind === "video").map(step => step.targetId));
        value.impact = { changed: e.order.filter(key => affected.has(key)),
          reusedVideo: e.order.filter(key => e.shots[key].selected.video && !videoSteps.has(key)),
          regenerateVideo: e.order.filter(key => videoSteps.has(key)) };
        const previewFilm = input.previewFilm === true;
        if (previewFilm) {
          requireValue(draft.reviewContext?.exportId && draft.operations.every(op => op.op === "update"), "请从成片审看发起候选合成");
          if (!renderer.ready) value.blockers.push({ reason: "请配置 FFmpeg 和 FFprobe" });
          for (const shotId of e.order) {
            if (!e.shots[shotId].selected.video) value.blockers.push({ targetId: shotId, reason: "请先选用该镜头的视频" });
          }
          if (!value.steps.length) value.blockers = value.blockers.filter(item =>
            item.reason !== noRepairMedia);
        }
        const timelineExportId = input.timelineFilm === true && draft.reviewContext?.timelineExportId;
        if (input.timelineFilm === true) {
          requireValue(timelineExportId && renderer.ready, "请从四轨成片发起返工，并配置合成服务");
          value.blockers = value.blockers.filter(item => item.reason !== noRepairMedia);
          value.currency = prices.currency;
          const manifest = task(timelineExportId).input.manifest;
          value.blockers.push(...repairVideoRangeBlockers(manifest, e, stagedShots(e, draft.operations), value.steps));
          value.reviewShots = [...new Set([...value.manual, ...draft.dependencyImpacts.map(row => row.shotId)])]
            .filter(id => e.shots[id]).map(id => e.shots[id].revisions.at(-1).title);
          value.shotTitles = Object.fromEntries(e.order.map(id => [id,e.shots[id].revisions.at(-1).title]));
          for (const step of value.steps.filter(step => step.kind === "speech")) {
            if (!manifest.dialogue.some(line => line.lineId === step.targetId && line.audioVersionId === e.shots[step.shotId]?.selectedSpeech?.[step.targetId])) {
              value.blockers.push({reason:"目标对白没有对应的剪辑区间，请先在制作工作台调整"});
            }
          }
          if (input.budgetMinor !== undefined) {
            value.budgetMinor = integer(input.budgetMinor, 0, 100000000, "本次返工预算");
            const total = Math.ceil(value.costs.reduce((sum, item) => sum + (item.quote.amount ?? 0), 0) * 100 - 0.000001);
            if (value.estimatedCost.status !== "estimated") value.blockers.push({ reason: "存在未知价格，请先补齐单价" });
            else if (total > value.budgetMinor) value.blockers.push({ reason: "预计费用超过本次返工预算" });
            else value.remainingMinor = value.budgetMinor - total;
          }
        }
        value.changes = draft.operations.map(op => ({ shotId: op.shotId, title: e.shots[op.shotId]?.revisions.at(-1).title,
          fields: Object.entries(op.fields ?? {}).filter(([field, after]) => !same(e.shots[op.shotId]?.revisions.at(-1)[field], after)).map(([field, after]) => ({ field, before: e.shots[op.shotId]?.revisions.at(-1)[field], after })) }));
        const plan = makePlan(e, "repair", { ...value, timelineExportId, previewFilm, draftId: draft.id, draftRevisionId: draft.draftRevisionId });
        return reply(200, { ...value, planId: plan.id, kind: plan.kind, expiresAt: plan.expiresAt });
      }
      if (action === "edit") {
        const checked = validateDraft(e, { operations: input.operations }, draft.type);
        if (draft.type === "storyboard" && e.voiceOnly?.length) {
          const [finding] = inspectStoryboard(e, checked.operations);
          if (finding) throw new Problem(400, "voice_only", findingMessage(finding));
        }
        if (draft.lockedShotIds?.length) enforceLocks(e, draft, checked.operations);
        if (draft.lockedShotIds?.length || draft.comparison?.selectedId) {
          const {steps, blockers} = repairPreview(e, checked);
          enforceLocks(e, draft, checked.operations, steps);
          if (draft.comparison?.selectedId) {
            requireValue(steps.filter(step => step.kind === "video").length <= draft.maxVideoRegenerations, "修改超出本次视频重生成上限");
            requireValue(blockers.every(item => item.reason === noRepairMedia), "编辑后的方案存在制作阻断，请重新分析");
          }
        }
        validateReviewScope(checked.operations, draft.reviewContext);
        validateScriptRepair(e, checked.operations, draft.scriptFocus);
        const next = { ...draft, operations: checked.operations, draftRevisionId: id(),
          dependencyImpacts: dependencyImpacts(e, checked.operations) };
        store.saveDraft(next);
        return reply(200, next);
      }
      if (action === "apply") {
        const updated = transaction(db, () => {
          const current = store.update(e.id, draft.baseEpisodeRevisionId, record => {
            if (draft.lockedShotIds?.length) enforceLocks(record, draft, draft.operations, repairPreview(record, draft).steps);
            applyOperations(record, draft.operations);
          });
          store.saveDraft({ ...draft, state: "applied" });
          return current;
        });
        return reply(200, overview(updated));
      }
    }
    if (["shots", "assets"].includes(section) && key) {
      const isShot = section === "shots";
      if (isShot && action === "source-transcript") {
        const input = post ? await body() : {};
        const query = new URL(req.url, "http://localhost").searchParams;
        const episodeId = post ? input.episodeId : query.get("episodeId");
        const e = owned(projectId, episodeId);
        const expected = post ? input.baseEpisodeRevisionId : query.get("baseEpisodeRevisionId");
        if (post || expected) base(e, expected);
        const video = transcriptVideo(e, key);
        if (post && input.videoVersionId !== video.id) throw conflict("镜头已换片，请重新打开字幕");
        if (post && !sourceTranscriber.ready) throw new Problem(503, "transcript_unavailable", "本机尚未配置 Whisper 转写");
        function latest() {
          const row = db.prepare("SELECT doc FROM production_tasks WHERE episode_id=? AND kind='source-transcript' " +
            "AND json_extract(doc,'$.input.targetId')=? AND json_extract(doc,'$.input.baseEpisodeRevisionId')=? " +
            "AND json_extract(doc,'$.input.videoVersionId')=? ORDER BY rowid DESC LIMIT 1").get(e.id, key, e.episodeRevisionId, video.id);
          return row ? JSON.parse(row.doc) : null;
        }
        const job = post ? transaction(db, () => {
          const current = owned(projectId, episodeId);
          base(current, expected);
          const saved = latest();
          if (!saved) return addTask(current, "source-transcript", { targetId: key, videoVersionId: video.id, baseEpisodeRevisionId: expected });
          if (saved.state !== "failed") return saved;
          updateTask(saved, "queued", { error: null });
          return task(saved.id);
        }) : latest();
        return reply(post ? 202 : 200, { ready: sourceTranscriber.ready, job: job ? {
          id: job.id, state: job.state, error: job.error, subtitles: job.subtitles
        } : null });
      }
      if (isShot && action === "subtitles") {
        const input = post ? await body() : {};
        const episodeId = post ? input.episodeId : new URL(req.url, "http://localhost").searchParams.get("episodeId");
        const e = owned(projectId, episodeId);
        const shot = find(e.shots, key, "镜头");
        const revision = shot.revisions.at(-1);
        const video = store.media(shot.selected.video);
        requireValue(video?.durationMs, "请先选用镜头视频");
        if (!post) {
          const untrimmed = { ...shot, trim: undefined };
          const { manifest } = buildExport({ ...e, order: [key], shots: { [key]: untrimmed } }, "zip");
          return reply(200, { durationMs: video.durationMs, subtitles: manifest.shots[0].subtitles,
            episodeRevisionId: e.episodeRevisionId, maxCues: maxShotSubtitles,
            automatic: revision.subtitles.length === 0, ...clipRange(shot, video) });
        }
        if (input.videoVersionId !== undefined && input.videoVersionId !== video.id) throw conflict("镜头已换片，请重新打开字幕");
        const subtitles = items(input.subtitles, maxShotSubtitles, "字幕").map(row => {
          object(row, "字幕");
          const startMs = integer(row.startMs, 0, video.durationMs - 1, "字幕起点");
          return { startMs, endMs: integer(row.endMs, startMs + 1, video.durationMs, "字幕终点"),
            text: shortText(row.text, "字幕内容", 500, true) };
        }).sort((a, b) => a.startMs - b.startMs);
        return reply(200, overview(store.update(episodeId, input.baseEpisodeRevisionId, record => {
          record.shots[key].revisions.push({ ...revision, id: id(), subtitles });
        })));
      }
      if (isShot && ["rough-closeup","rough-closeup-preview"].includes(action) && post) {
        const input = await body();
        const episode = owned(projectId, input.episodeId);
        if (action === "rough-closeup-preview") {
          base(episode, input.baseEpisodeRevisionId);
          const shot = find(episode.shots, key, "镜头"), video = store.media(shot.selected.video);
          if (!video || video.id !== input.videoVersionId) throw conflict("镜头已换片，请重新打开粗剪特写");
          const instruction = shortText(input.instruction, "修改要求", 300, true);
          const range = roughSourceRange(shot, video);
          const plan = planRoughCloseup(instruction, range, shot.revisions.at(-1).subtitles);
          if (plan.action !== "analyze-audio") return reply(200,plan);
          let pauses;
          try { pauses=await renderer.audioPauses(files.path(video.filename),range); }
          catch { return reply(200,{action:"review",reason:"无法分析原片音轨。请检查音轨，或手动选择切点。"}); }
          base(owned(projectId,input.episodeId),input.baseEpisodeRevisionId);
          if (!pauses.length) return reply(200,{action:"review",reason:"保留区间内未检出声音之后持续至少 180 毫秒的明显停顿，请试听后手动选点。"});
          return reply(200,{action:"crop",anchor:"audio-pause",startMs:plan.last?pauses.at(-1):pauses[0],
            endMs:range.endMs,x:plan.x,y:plan.y,pauseCount:pauses.length});
        }
        const next = store.update(episode.id, input.baseEpisodeRevisionId, record => {
          const shot = find(record.shots, key, "镜头");
          const video = store.media(shot.selected.video);
          if (!video || input.videoVersionId !== video.id) throw conflict("镜头已换片，请重新打开粗剪特写");
          if (input.reset === true) { delete shot.roughCloseup; return; }
          const range = roughSourceRange(shot, video);
          const startMs = integer(input.startMs, range.startMs, range.endMs - 100, "特写起点");
          const endMs = integer(input.endMs, startMs + 100, range.endMs, "特写终点");
          shot.roughCloseup = { videoVersionId: video.id, startMs, endMs,
            x: integer(input.x, 0, 100, "水平位置"), y: integer(input.y, 0, 100, "垂直位置") };
        });
        return reply(200, overview(next));
      }
      if (isShot && action === "trim") {
        const input = post ? await body() : {};
        const episodeId = post ? input.episodeId : new URL(req.url, "http://localhost").searchParams.get("episodeId");
        const e = owned(projectId, episodeId);
        const shot = find(e.shots, key, "镜头");
        const video = store.media(shot.selected.video);
        if (!video?.durationMs) throw new Problem(422, "missing_video", "请先选用要裁切的视频");
        if (!post) return reply(200, { ...clipRange(shot, video), durationMs: video.durationMs });
        const next = store.update(e.id, input.baseEpisodeRevisionId, record => {
          const target = find(record.shots, key, "镜头");
          if (target.selected.video !== input.videoVersionId) throw conflict("镜头已换片，请重新打开裁切");
          if (input.reset === true) delete target.trim;
          else {
            const startMs = integer(input.startMs, 0, video.durationMs - 100, "裁切起点");
            const endMs = integer(input.endMs, startMs + 100, video.durationMs, "裁切终点");
            target.trim = { videoVersionId: video.id, startMs, endMs };
          }
        });
        return reply(200, overview(next));
      }
      if (!isShot && action === "description" && post) {
        const input=await body(), e=owned(projectId,input.episodeId);
        const description=shortText(input.description??"","素材说明",1000);
        return reply(200,overview(store.update(e.id,input.baseEpisodeRevisionId,record=>{
          find(record.assets,key,"素材").description=description;
        })));
      }
      if (!isShot && action === "look" && post) {
        const input = await body(), e = owned(projectId, input.episodeId);
        const target = find(e.assets, key, "角色");
        requireValue(target.category === "character", "只有角色可以设置外观");
        const selection = object(input.views ?? {}, "角色参考图");
        const views = {};
        for (const angle of characterViews) {
          if (!selection[angle]) continue;
          const chosen = store.media(selection[angle]);
          if (!matchesReferenceMedia(e, key, chosen)) {
            throw missing("角色参考图");
          }
          views[angle] = chosen.id;
        }
        const look = { views, outfit: shortText(input.outfit ?? "", "固定服装", 500),
          prop: shortText(input.prop ?? "", "标志道具", 500) };
        return reply(200, overview(store.update(e.id, input.baseEpisodeRevisionId, record => {
          record.assets[key].look = look;
        })));
      }
      if (!isShot && action === "voice" && post) {
        const input = await body(), e = owned(projectId, input.episodeId);
        const preset = voicePresets.find(value => value.id === input.voicePresetId);
        requireValue(preset, "音色不存在");
        const next = store.update(e.id, input.baseEpisodeRevisionId, record => {
          const asset = find(record.assets, key, "角色");
          requireValue(asset.category === "character", "只能为角色绑定音色");
          if (asset.voiceBinding?.presetId !== preset.id) asset.voiceBinding = { presetId: preset.id, revisionId: id() };
        });
        return reply(200, overview(next));
      }
      if (action === "versions" && !post) {
        const query = new URL(req.url, "http://localhost").searchParams;
        const e = owned(projectId, query.get("episodeId"));
        find(isShot ? e.shots : e.assets, key, "目标");
        if (isShot && query.get("slot") === "speech") {
          const target = locateLine(e, query.get("lineId"));
          if (target?.shot.id !== key) throw missing("对白");
          return reply(200, store.versions(e, target.line.id).filter(value => value.slot === "speech").map(value =>
            ({ ...asMedia(value), freshness: same(value.input, speechInput(e, target.line)) ? "current" : "stale" })));
        }
        const versions = isShot ? store.versions(e, key) : store.referenceVersions(e, key);
        return reply(200, versions.map(value => asMedia(value, e)));
      }
      if (!isShot && action === "usage" && !post) {
        const e = owned(projectId, new URL(req.url, "http://localhost").searchParams.get("episodeId"));
        find(e.assets, key, "素材");
        return reply(200, store.list(projectId).filter(other => other.id !== e.id && Object.hasOwn(other.assets, key))
          .map(other => ({ id: other.id, title: other.title, shotCount: other.order.filter(shotId => {
            const revision = other.shots[shotId].revisions.at(-1);
            return revision.assetIds.includes(key) || revision.lines?.some(line => line.speakerAssetId === key);
          }).length })));
      }
      if (action === "selection" && post) {
        const input = await body();
        if (!isShot && input.episodeId !== undefined) requireValue(typeof input.episodeId === "string", "剧集格式无效");
        const media = store.media(isShot ? input.mediaVersionId : input.assetVersionId);
        if (isShot && input.slot === "speech") {
          if (!media || media.slot !== "speech" || media.targetId !== input.lineId) throw missing("配音版本");
          const e = owned(projectId, media.episodeId);
          if (locateLine(e, input.lineId)?.shot.id !== key) throw missing("对白");
          return reply(200, overview(store.update(e.id, input.baseEpisodeRevisionId, record =>
            selectStep(record, { kind: "speech", targetId: input.lineId, resultVersionId: media.id }))));
        }
        if (!media || media.targetId !== key) throw missing("素材版本");
        const e = owned(projectId, isShot ? media.episodeId : input.episodeId ?? media.episodeId);
        const slot = isShot ? input.slot : "referenceImage";
        requireValue(slot === media.slot && (isShot ? ["frame", "video", "audio"].includes(slot) : true), "素材类型不匹配");
        if (!isShot && !matchesReferenceMedia(e, key, media)) throw missing("参考图版本");
        const next = store.update(e.id, input.baseEpisodeRevisionId, record => {
          const target = find(isShot ? record.shots : record.assets, key, "目标");
          if (isShot) target.selected[slot] = media.id;
          else target.selected = media.id;
        });
        return reply(200, overview(next));
      }
    }
    if (["generation-plans", "export-plans"].includes(section) && key && action === "submit" && post) {
      const plan = store.plan(key), e = owned(projectId, plan.episodeId);
      requireValue((plan.kind === "export") === (section === "export-plans"), "计划类型不符");
      const confirmation = await body();
      if (plan.timelineExportId && !plan.submitted) {
        requireValue(readTimelineHead, "请连接四轨服务并重新预检");
        const current = await readTimelineHead(e.id);
        if (!matchesFilm(current,e,task(plan.timelineExportId))) throw conflict("时间线已变化，请基于当前成片重新预检");
      }
      return reply(202, submitPlan(e, plan, req.headers["idempotency-key"], confirmation, reserve));
    }
    if (["tasks", "exports"].includes(section) && key) {
      const job = task(key), e = owned(projectId, job.episodeId);
      if (job.kind === "short-dialogue" && section === "exports" && method === "GET" && ["play","subtitles"].includes(action) && job.state === "succeeded") {
        if (action === "subtitles") {
          requireValue(job.input.clueCaption,"此短稿没有独立线索字幕");
          return send(res,200,exportSrt(task(job.input.auditionId).input.after,true),"text/vtt; charset=utf-8");
        }
        return files.deliver(req,res,job.filename,"video/mp4");
      }
      if (job.kind === "dialogue-audition" && section === "exports" && !post && action === "play") {
        const side = new URL(req.url,"http://localhost").searchParams.get("take");
        requireValue(side === "before" || side === "after" || (side === "borrow" && job.takes?.borrow),"请选择已生成的试听版本");
        if (job.state !== "succeeded") throw conflict("对白试听尚未就绪");
        return files.deliver(req,res,job.takes[side],"video/mp4");
      }
      if (job.kind==="rough-cut" && section==="exports" && action==="extend-dialogue" && post) {
        const input = await body();
        const shotId = identifier(input.shotId);
        const updated = store.update(e.id,input.baseEpisodeRevisionId,current => {
          const manifest = job.input.manifest;
          base(current,manifest.episodeRevisionId);
          const plan = dialogueExtensions(current,manifest).find(row=>row.shotId===shotId);
          requireValue(job.state==="succeeded" && plan,"当前粗剪没有可延长的对白分镜");
          applyOperations(current,[{op:"update",shotId,fields:{durationMs:plan.durationMs}}]);
        });
        return reply(200,overview(updated));
      }
      if (job.kind==="rough-cut" && section==="exports" && action==="source-voice" && post) {
        const input=await body();
        const draft=transaction(db,()=>{
          const current=store.episode(e.id);
          base(current,input.baseEpisodeRevisionId);
          base(current,job.input.manifest.episodeRevisionId);
          const shotId=identifier(input.shotId);
          const shot=job.input.manifest.shots.find(s=>s.shotId===shotId);
          requireValue(job.state==="succeeded" && shot?.sourceVoiceChoice,"请从已保留原声的粗剪镜头发起对听");
          const operations=[{op:"update",shotId,fields:{audioMode:"selectedVoice"}}];
          const existing=store.drafts(current).find(d=>d.state==="open" && d.sourceVoiceExport===key && same(d.operations,operations));
          if (existing) return existing;
          const value={id:id(),draftRevisionId:id(),episodeId:e.id,baseEpisodeRevisionId:current.episodeRevisionId,
            type:"revision",state:"open",decision:"propose",sourceVoiceExport:key,request:"对听原片与逐句配音",
            message:"候选使用逐句配音，应用后用于本镜粗剪。",lockedShotIds:[shotId],pictureOnlyShotIds:[shotId],
            ...validateDraft(current,{operations},"revision"),dependencyImpacts:[]};
          store.addDraft(value);
          return value;
        });
        return reply(200,draft);
      }
      if (job.kind === "rough-cut" && section === "exports" && !post && job.state === "succeeded") {
        if (action === "play" || action === "download") return files.deliver(req,res,job.filename,"video/mp4",
          action === "download" ? "storypilot-rough-" + job.id + ".mp4" : undefined);
        if (action === "subtitles") return send(res,200,exportSrt(job.input.manifest,true),"text/vtt; charset=utf-8");
        if (action === "manifest") return reply(200,{...job.input.manifest,dialogueExtensions:dialogueExtensions(e,job.input.manifest)});
      }
      if (job.kind === timelineExportKind) throw missing("制作任务");
      if (section === "exports" && !["export", "render"].includes(job.kind)) throw missing("导出");
      if (section === "tasks" && action === "trial-comparison" && method === "GET") {
        const peer = new URL(req.url, "http://localhost").searchParams.get("peer");
        if (!peer || !job.input.trialReferenceMode) throw missing("对照试拍");
        return send(res, 200, trialComparison(projectId, job, task(peer)), undefined,
          { "Content-Disposition": 'attachment; filename="storypilot-trial-comparison.json"' });
      }
      if (!action && !post) return reply(200, { ...publicTask(job, e.episodeRevisionId),
        providerJobId: genKinds.includes(job.kind) ? job.providerJobId : undefined,
        providerId: genKinds.includes(job.kind) ? job.input.providerId ?? undefined : undefined });
      if (section === "tasks" && action === "budget" && post && job.input.timelineExportId) {
        const input = await body();
        const current = task(key);
        base(store.episode(e.id), current.input.base);
        requireValue(current.state === "failed" && current.input.budgetMinor !== undefined, "请选择已设置预算且待续跑的返工");
        const limit = integer(input.budgetMinor, current.input.budgetMinor + 1, 100000000, "新预算上限");
        requireValue(input.confirm === true && input.previousMinor === current.input.budgetMinor, "预算已变化，请重新确认");
        updateTask(current,current.state,{input:{...current.input,budgetMinor:limit},authorizations:[...(current.authorizations ?? []),
          {previousMinor:current.input.budgetMinor,budgetMinor:limit,at:now()}]});
        return reply(200,{budgetMinor:limit});
      }
      if (section === "tasks" && action === "bill" && post && job.kind === "repair" && job.input.costs) {
        const input = await body();
        const actualMinor = integer(input.actualMinor,0,100000000,"实际费用");
        const reference = shortText(input.reference,"账单依据",180,true);
        const fresh = task(key);
        requireValue(["succeeded","failed","discarded"].includes(fresh.state),"任务结束后可核账");
        const bill = {actualMinor,reference,currency:fresh.input.currency ?? fresh.input.costs.find(item=>item.quote.currency)?.quote.currency ?? prices.currency};
        updateTask(fresh,fresh.state,{bill});
        return reply(200,bill);
      }
      if (section === "tasks" && action === "comparison" && !post && job.kind === "repair") {
        if (job.state !== "succeeded") throw conflict("返工完成后可对比素材");
        const steps = job.steps.map(step => {
          const shotId = step.shotId ?? step.targetId;
          const media = versionId => {
            const value = store.media(versionId);
            if (!value || value.episodeId !== e.id || value.targetId !== step.targetId || value.slot !== step.kind) return null;
            return { id: value.id, durationMs: value.durationMs, text: step.kind === "speech" ? value.input.text : undefined };
          };
          return { shotId, targetId: step.targetId, kind: step.kind,
            hasBaseline: Object.hasOwn(step, "beforeVersionId"),
            before: media(step.beforeVersionId), after: media(step.resultVersionId) };
        });
        return reply(200, { steps, adopted: Boolean(job.adopted), undone: Boolean(job.undone), episodeRevisionId: e.episodeRevisionId,
          canAdopt: !job.adopted && e.episodeRevisionId === job.input.base });
      }
      if (section === "tasks" && action === "adopt-repair" && post && job.kind === "repair") {
        const input = await body();
        let fromHead;
        if (job.input.timelineExportId && !job.adopted) {
          requireValue(readTimelineHead, "四轨服务不可用");
          const head = await readTimelineHead(e.id);
          if (!matchesFilm(head,e,task(job.input.timelineExportId))) throw conflict("四轨剪辑已变化，请基于当前成片重新审看");
          fromHead = head.timelineRevisionId;
        }
        const updated = transaction(db, () => {
          const fresh = task(key);
          if (fresh.adopted) return store.episode(e.id);
          requireValue(!fresh.supersededBySeries,"整剧导演已安排新试拍，请核对新候选");
          if (fresh.state !== "succeeded") throw conflict("返工尚未全部完成");
          base(store.episode(e.id), input.baseEpisodeRevisionId);
          const current = store.episode(e.id);
          base(current, fresh.input.base);
          if (fresh.input.trialReferenceMode) checkProductionSlot(current, fresh.input, fresh.id);
          const stage = fresh.input.stage;
          const trialAdoptedShotIds = fresh.input.trialShotIds ? fresh.trialFeedback?.usableShotIds ?? fresh.input.trialShotIds : undefined;
          requireValue(!trialAdoptedShotIds || trialAdoptedShotIds.length, "请至少勾选一个可用的试拍镜头");
          const selected = trialAdoptedShotIds ? fresh.steps.filter(step => trialAdoptedShotIds.includes(step.shotId ?? step.targetId)) : fresh.steps;
          const touched = new Set([...Object.keys(stage?.shots ?? {}), ...selected.map(step => step.shotId ?? step.targetId)]);
          const undo = stage && { order: current.order,
            shots: Object.fromEntries([...touched].map(shotId => [shotId, current.shots[shotId] ?? null])) };
          const next = (stage || selected.length) ? store.update(e.id, fresh.input.base, record => {
            applyStagedShots(record, stage);
            if (trialAdoptedShotIds) applyTrialRevisions(record, fresh.input.trialRevisions, trialAdoptedShotIds);
            for (const step of selected) selectStep(record, step);
            if (fresh.input.timelineExportId) { record.timelineFilmId = fresh.renderId; record.timelineSync = { fromHead }; }
          }) : current;
          if (stage) {
            const draft = store.draft(fresh.input.draftId);
            store.saveDraft({ ...draft, state: "applied" });
          }
          if (fresh.renderId && !fresh.input.trialShotIds && !fresh.input.timelineExportId) {
            const render = task(fresh.renderId);
            requireValue(render.state === "succeeded", "样片尚未完成");
            updateTask(render, render.state, { input: { ...render.input, candidate: false,
              manifest: { ...render.input.manifest, episodeRevisionId: next.episodeRevisionId } } });
          }
          updateTask(fresh, fresh.state, { adopted: true, undo, trialAdoptedShotIds,
            adoptedEpisodeRevisionId: fresh.input.episodeProduction ? undefined : next.episodeRevisionId });
          return next;
        });
        return reply(200, overview(updated));
      }
      if (section === "tasks" && action === "undo-repair" && post && job.input.stage) {
        const input = await body();
        let fromHead;
        if (job.input.timelineExportId && !job.undone) {
          requireValue(readTimelineHead, "四轨服务不可用");
          const head = await readTimelineHead(e.id);
          if (head.timelineRevisionId !== task(job.input.timelineExportId).input.manifest.timelineRevisionId &&
              !isDeepStrictEqual(head.timeline, editableTimeline(task(job.renderId).input.manifest))) throw conflict("采用后四轨剪辑已变化，请先核对当前剪辑");
          fromHead = head.timelineRevisionId;
        }
        return reply(200, transaction(db, () => {
          const fresh = task(key);
          const current = store.episode(e.id);
          if (fresh.undone && fresh.undoRevisionId === current.episodeRevisionId) {
            return { episodeRevisionId: current.episodeRevisionId, renderId: fresh.input.baselineRenderId };
          }
          if (fresh.undone || !fresh.undo || !fresh.adopted) throw conflict("这次返工无法撤回");
          base(current, input.baseEpisodeRevisionId);
          base(current, fresh.adoptedEpisodeRevisionId);
          const next = store.update(e.id, current.episodeRevisionId, record => {
            applyStagedShots(record, fresh.undo);
            if (fresh.input.timelineExportId) { record.timelineFilmId = fresh.input.timelineExportId; record.timelineSync = { fromHead }; }
            record.restoredFilm = fresh.input.baselineRenderId ? { id: fresh.input.baselineRenderId } : undefined;
          }, { restoreFilm: true });
          updateTask(fresh, fresh.state, { undone: true, undoRevisionId: next.episodeRevisionId });
          return { episodeRevisionId: next.episodeRevisionId, renderId: fresh.input.baselineRenderId };
        }));
      }
      if (section === "tasks" && action === "discard-repair" && post && job.input.stage) {
        return reply(200, transaction(db, () => {
          const fresh = task(key);
          if (fresh.adopted) throw conflict("已采用的返工请使用撤回");
          if (fresh.state !== "discarded") {
            updateTask(fresh, "discarded", { error: null });
            const draft = store.draft(fresh.input.draftId);
            store.saveDraft({ ...draft, state: "discarded" });
          }
          return { discarded: true };
        }));
      }
      if (section === "tasks" && action === "trial-feedback" && post && job.input.trialShotIds) {
        const input = await body();
        const usableShotIds = [...new Set(items(input.usableShotIds, 2, "可用镜头"))];
        requireValue(usableShotIds.every(id => job.input.trialShotIds.includes(id)), "请选择本次试拍镜头");
        const note = shortText(input.note ?? "", "试拍备注", 1000);
        const costMinor = input.costMinor === undefined ? undefined : integer(input.costMinor, 0, 100000000, "实际支出");
        const currency = input.currency;
        requireValue(costMinor === undefined || ["CNY", "USD", "SGD", "EUR"].includes(currency), "请选择账单币种");
        const continuity = input.continuity;
        if (continuity !== undefined) {
          const verdicts = Object.entries(object(continuity, "两镜一致性"));
          requireValue(verdicts.every(([field, verdict]) => continuityFields.includes(field) && ["pass", "issue"].includes(verdict)),
            "请选择有效的两镜一致性结论");
        }
        return reply(200, transaction(db, () => {
          const fresh = task(key);
          requireValue(fresh.state === "succeeded", "试拍完成后可记录验收");
          const verdicts = continuity ?? fresh.trialFeedback?.continuity;
          const trialFeedback = { usableShotIds, note, ...(verdicts === undefined ? {} : { continuity: verdicts }),
            ...(costMinor === undefined ? {} : { costMinor, currency }) };
          updateTask(fresh, fresh.state, { trialFeedback });
          return trialFeedbackSummary({ ...fresh, trialFeedback });
        }));
      }
      if (section === "tasks" && action === "discard-production" && post && job.kind === "repair" && job.input.episodeProduction) {
        return reply(200, transaction(db, () => {
          const fresh = task(key);
          if (fresh.state !== "succeeded" || fresh.adopted) throw conflict("样片无法放弃");
          updateTask(fresh, "discarded");
          return { discarded: true };
        }));
      }
      if (section === "tasks" && action === "resume" && post && job.kind === "repair") {
        const input = await body();
        const key = req.headers["idempotency-key"];
        requireValue(typeof key === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(key), "请求缺少有效幂等标识");
        const result = transaction(db, () => {
          const fresh = task(job.id);
          const receipts = fresh.resumeReceipts ?? [];
          const receipt = receipts.find(record => record.key === key);
          if (receipt) {
            if (!same(input, receipt.input)) throw conflict("该幂等标识已用于其他操作");
            return receipt.result;
          }
          if (fresh.state !== "failed") throw conflict("该任务当前无法续跑");
          const current = store.episode(e.id);
          base(current, input.baseEpisodeRevisionId);
          base(current, fresh.input.base);
          if (fresh.input.trialReferenceMode) checkProductionSlot(current, fresh.input, fresh.id);
          if (input.mode === "render") {
            if (!fresh.renderId || fresh.renderId !== input.stepId || !renderer.ready) {
              throw conflict("当前任务无法重新合成样片");
            }
            const render = failedCandidateRender(fresh);
            if (!render) throw conflict("当前样片无法重新合成");
            const result = { taskId: fresh.id, resumedTaskId: render.id };
            reopenCandidateRender(fresh, render, { resumeReceipts: [...receipts, { key, input, result }] });
            return result;
          }
          const steps = observeRepairSteps(fresh);
          const step = steps.find(item => item.taskId === input.stepId);
          if (!step || !stepFailed(step)) throw conflict("请选择本次制作中失败的步骤");
          let child = task(step.taskId);
          if (!step.allowedActions.includes(input.mode)) throw conflict("当前步骤无法执行此操作");
          if (["download", "query"].includes(input.mode)) reopenProviderRead(child, input.mode);
          else {
            requireValue(input.acknowledgeCost === true, "请确认再次提交可能产生费用");
            const cap = fresh.input.budgetMinor;
            const amount = (child.input.frozenQuote ?? estimate(prices, child.kind, [child.input])).amount;
            if (cap !== undefined) {
              const known = fresh.input.costs.reduce((sum, item) => sum + (item.quote.amount ?? 0), 0);
              const spent = fresh.retryCostMinor ?? 0;
              if (amount === undefined || Math.ceil((known + amount) * 100 - 0.000001) + spent > cap) {
                throw conflict("续跑费用未知或超出已确认预算，请重新预检");
              }
            }
            if (amount !== undefined) fresh.retryCostMinor = (fresh.retryCostMinor ?? 0) + Math.ceil(amount * 100 - 0.000001);
            else fresh.unknownRetryCost = true;
            reserve(mediaQuota(child.kind), 1);
            const previous = child;
            child = addTask(current, previous.kind, previous.input);
            step.priorTaskIds = [...(step.priorTaskIds ?? []), previous.id];
            step.taskId = child.id;
            delete step.issue;
          }
          const result = { taskId: fresh.id, resumedTaskId: child.id };
          queueRepairStep(fresh, steps, step, task(child.id), {
            resumeReceipts: [...receipts, { key, input, result }] });
          return result;
        });
        return reply(202, result);
      }
      if (action === "download" && !post && section === "exports" && job.state === "succeeded") {
        const render = job.kind === "render";
        return files.deliver(req, res, job.filename, render ? "video/mp4" : "application/zip",
          "storypilot-" + job.id + (render ? ".mp4" : ".zip"));
      }
      if (section === "exports" && job.kind === "render" && !post && job.state === "succeeded") {
        if (action === "play") return files.deliver(req, res, job.filename, "video/mp4");
        if (action === "manifest") return reply(200, job.input.manifest);
        if (action === "subtitles") return send(res, 200, exportSrt(job.input.manifest, true), "text/vtt; charset=utf-8");
        if (action === "timeline") return reply(200, {
          shots: shotTimeline(job.input.manifest).map(({ shotId, number, episodeShotNumber, title, startMs, endMs, speechLines, sourceStartMs, sourceEndMs }) =>
            ({ shotId, number, episodeShotNumber, title, startMs, endMs, lines: clipCues(speechLines ?? [], sourceStartMs ?? 0, sourceEndMs ?? endMs - startMs).map(line =>
              ({ lineId: line.lineId, text: line.text, startMs: startMs + line.startMs, endMs: startMs + line.endMs })) })),
          modelReady: model.info.ready && !job.input.candidate,
          visualReady: Boolean(model.info.vision && renderer.reviewFrame && !job.input.candidate),
          candidate: Boolean(job.input.candidate), trial: Boolean(job.input.manifest.trial),
          trialVideoEvidence: job.input.manifest.trialVideoEvidence
        });
      }
      if (section === "exports" && job.kind === "render" && post && action === "review" && job.state === "succeeded") {
        if (job.input.candidate) throw conflict("请先采用整集样片，再提交审看反馈");
        const input = await body();
        const timeline = shotTimeline(job.input.manifest);
        const timeMs = integer(input.timeMs, 0, timeline.at(-1).endMs - 1, "审看片段时间");
        const target = timeline.find(shot => timeMs >= shot.startMs && timeMs < shot.endMs);
        requireValue(target.shotId === input.shotId, "审看时间与镜头不匹配");
        requireValue(model.info.ready, "请先配置文本模型");
        const fresh = store.episode(e.id);
        base(fresh, input.baseEpisodeRevisionId);
        const adjacent = input.adjacentShotId === undefined ? null : timeline.find(shot => shot.shotId === input.adjacentShotId);
        const currentNumber = shotId => fresh.order.indexOf(shotId) + 1;
        if (input.adjacentShotId !== undefined) {
          requireValue(adjacent && Math.abs(adjacent.number - target.number) === 1,
            "请选择标记镜头的上一镜或下一镜");
          if (currentNumber(adjacent.shotId) - currentNumber(target.shotId) !== adjacent.number - target.number) {
            throw conflict("镜头顺序已变更，请合成最新版成片后再审看");
          }
        }
        const scope = adjacent ? [target, adjacent] : [target];
        for (const clip of scope) {
          const shot = fresh.shots[clip.shotId];
          const audioMode = shot?.revisions.at(-1).audioMode;
          const audioVersion = shot && (usesLineSpeech(shot) || ["original", "mute"].includes(audioMode)) ? null : shot?.selected.audio ?? null;
          const currentVideo = store.media(shot?.selected.video);
          const currentRange = currentVideo ? clipRange(shot, currentVideo) : null;
          if (!shot || shot.revisions.at(-1).id !== clip.shotRevisionId || shot.selected.video !== clip.videoVersionId ||
              currentRange?.startMs !== (clip.sourceStartMs ?? 0) || currentRange?.endMs !== (clip.sourceEndMs ?? clip.durationMs) ||
              audioVersion !== clip.audioVersionId || (clip.speechLines ?? []).some(line =>
                shot.selectedSpeech?.[line.lineId] !== line.mediaVersionId)) {
            throw conflict("该镜头的内容或选用素材已变更，请合成最新版成片后再审看");
          }
        }
        const visual = input.inspectImages === true;
        requireValue(!visual || (model.info.vision && renderer.reviewFrame), "当前模型未启用画面审查");
        const reviewContext = { exportId: job.id, shotId: target.shotId, shotNumber: currentNumber(target.shotId),
          renderedShotNumber: target.number, timeMs, shotTimeMs: timeMs - target.startMs + (target.sourceStartMs ?? 0),
          videoVersionId: target.videoVersionId, scope: scope.map(item => item.shotId),
          adjacentShotNumber: adjacent ? currentNumber(adjacent.shotId) : undefined,
          adjacentRenderedShotNumber: adjacent?.number, visual, includeAdjacent: visual && input.includeAdjacent === true };
        if (input.lineId !== undefined) {
          const line = target.speechLines?.find(row => row.lineId === input.lineId &&
            reviewContext.shotTimeMs >= row.startMs && reviewContext.shotTimeMs < row.endMs);
          requireValue(line, "审看时间与对白不匹配");
          reviewContext.lineId = line.lineId;
        }
        return reply(202, startDraft(fresh, { ...input, type: "revision" }, reserve, reviewContext));
      }
      if (action === "retry" && post && section === "tasks") {
        const input = await body();
        const fresh = task(key);
        if (active.has(fresh.state)) throw conflict("任务正在执行");
        if (input.mode === "download" && fresh.state === "downloadFailed") updateTask(fresh, "downloading", { error: null });
        else if (input.mode === "query" && fresh.state === "submissionUnknown" && fresh.providerJobId) {
          updateTask(fresh, "providerRunning", { queryFailures: 0, error: null });
        } else if (input.mode === "render" && taskActions(fresh).includes("render")) {
          updateTask(fresh, "queued", { error: null });
        } else if (input.mode === "resubmit" && taskActions(fresh).includes("resubmit")) {
          if (fresh.input.repairId) throw conflict("请从整集制作或返工任务确认续跑");
          requireValue(input.acknowledgeCost === true, "请确认再次提交可能产生费用");
          const replacement = transaction(db, () => {
            if (fresh.replacementId) return task(fresh.replacementId);
            reserve(mediaQuota(fresh.kind), 1);
            const next = addTask(e, fresh.kind, fresh.input);
            updateTask(fresh, fresh.state, { replacementId: next.id });
            return next;
          });
          return reply(202, publicTask(replacement));
        } else throw conflict("当前状态无法执行此操作");
        return reply(202, publicTask(task(key)));
      }
    }
    if (section === "media" && key && action === "content" && !post) {
      const media = store.media(key);
      if (!media) throw missing("素材");
      owned(projectId, media.episodeId);
      return files.deliver(req, res, media.filename, media.mime);
    }
    throw missing("制作接口");
  }
  const readiness = Object.fromEntries(Object.entries(mediaKinds).map(([kind, key]) => [key, supports(kind)]));
  readiness.render = renderer.ready;
  const timelineExports = createTimelineExports({ db, files, available: renderer.ready, renderer: timelineRenderer,
    media: store.media, episode: owned, addTask, task, updateTask, readDraft: store.draft,
    startDirector(e, note, context, reserve) {
      requireValue(model.info.ready, "请先配置导演文本模型");
      context.visualRequested = context.visual;
      context.visual = Boolean(context.visual && model.info.vision);
      return startDraft(e, { type: "revision", request: note.text, baseEpisodeRevisionId: e.episodeRevisionId }, reserve, context);
    } });
  function quoteShots(e,b,isRetake){
    const shot=e.shots[identifier(b.shotId)];requireValue(shot,"镜头不存在");
    let specs;
    if(isRetake){
      requireValue(retakeService.ready,"请配置 LTX 密钥或导入替代片段");
      const source=store.media(shot.selected.video);requireValue(source && source.id===b.source,"当前视频已变");
      const startMs=integer(b.startMs,0,source.durationMs-2000,"起点"),endMs=integer(b.endMs,startMs+2000,source.durationMs,"终点");
      requireValue(["audio","video","both"].includes(b.mode),"无效重拍范围");
      const edit={sourceId:source.id,startMs,endMs,mode:b.mode,prompt:shortText(b.prompt,"修改说明",2000,true)};
      const rate=process.env.STORYPILOT_LTX_SECOND_PRICE;
      requireValue(typeof rate==="string"&&rate.trim()&&Number.isFinite(Number(rate))&&Number(rate)>=0,"请配置 LTX 按原片秒数计价的费率");
      const quote=estimate({...prices,video:Number(rate)},"video",[{input:{durationMs:source.durationMs}}]);
      specs=[{kind:"video",targetId:shot.id,providerId:retakeService.id,refs:[source.id],input:shotInput(e,shot,"video"),shotRevisionId:shot.revisions.at(-1).id,retake:edit,frozenQuote:quote}];
    }else{
      const n=integer(b.count,1,4,"候选数量"),spec=targetSpec(e,"video",shot.id,{videoProviderId:draftVideo?.id??currentVideoProviderId});
      const rate=process.env.STORYPILOT_DRAFT_VIDEO_SECOND_PRICE;
      const draftPrices=rate?.trim()?{...prices,video:Number(rate)}:prices;
      requireValue(draftPrices.video===undefined||Number.isFinite(draftPrices.video)&&draftPrices.video>=0,"无效的试拍单价");
      const unit=estimate(draftPrices,"video",[spec]);
      specs=Array.from({length:n},()=>({...spec,draftProfile:"draft",frozenQuote:unit}));
    }
    const unit=specs[0].frozenQuote;
    const estimatedCost=unit.status==="estimated"?{...unit,quantity:unit.quantity*specs.length,amount:Number((unit.amount*specs.length).toFixed(6))}:unit;
    const plan=makePlan(e,"video",{specs,blockers:[],estimatedCost});
    return {id:plan.id,estimatedCost,count:specs.length};
  }
  const studio=createStudio({db,store,files,task,renderer,model,shotTimeline,quoteShots});
  const repairCalls=repairUsage(db,model);
  const series=seriesDirector({db,store,model,task,ledger,studio,repairCalls,retryStep:retrySeriesStep,needsSubmissionConfirmation,
    currency:prices.currency,preview:e=>episodeProductionPreview(e),
    voices:voicePresets,
    adoptedRepair(e,sourceRenderId){
      return tasks(e).find(job=>{
        if(job.kind!=="repair"||job.state!=="succeeded"||!job.adopted||job.undone||!job.renderId||
          job.input.sourceRenderId!==sourceRenderId||job.adoptedEpisodeRevisionId!==e.episodeRevisionId)return false;
        const render=task(job.renderId);
        return render.state==="succeeded"&&!render.input.candidate&&
          render.input.manifest.episodeRevisionId===e.episodeRevisionId;
      });
    },
    prepareReference(e,assetId){
      requireValue(supports("referenceImage"),"请配置角色参考图生成或手动选用参考图");
      const spec=targetSpec(e,"referenceImage",assetId);return {spec,cost:estimate(prices,"referenceImage",[spec])};
    },
    retryReferenceRead(job){
      if(job.kind!=="referenceImage"||!job.providerJobId)return null;
      const mode={downloadFailed:"download",submissionUnknown:"query"}[job.state];
      if(!mode)return null;
      reopenProviderRead(job,mode);
      return mode;
    },
    launchReference(e,ref,reserve){
      const plan=makePlan(e,"referenceImage",{specs:[ref.spec],blockers:[],estimatedCost:ref.cost});
      return submitPlan(e,plan,id(),{acknowledgeEstimate:true},reserve).tasks[0].id;
    },
    adoptTrial(e,j){
      if(j.adopted)return;
      base(e,j.input.base);requireValue(j.input.episodeProduction && j.input.trialShotIds && j.state==="succeeded","试拍尚未完成");
      if(j.steps.length||j.input.trialRevisions)store.update(e.id,j.input.base,r=>{applyTrialRevisions(r,j.input.trialRevisions);for(const step of j.steps)selectStep(r,step);});
      updateTask(j,j.state,{adopted:true,trialAdoptedShotIds:j.input.trialShotIds});
    },
    repairPilot(e,old,issues,remaining,reserve){
      return transaction(db,()=>{
        base(e,old.input.base);
        const bad=old.input.trialShotIds.filter(id=>issues.some(n=>n.shotId===id));
        requireValue(bad.length,"审片问题未能定位到试拍镜头");
        // Keep usable takes without adopting the rejected output for other shots.
        const clean=old.steps.filter(s=>!bad.includes(s.shotId??s.targetId));
        const current=clean.length?store.update(e.id,e.episodeRevisionId,r=>{for(const step of clean)selectStep(r,step);}):e;
        const proposed=structuredClone(current);proposed.order=bad;
        const revisions=Object.fromEntries(bad.map(shotId=>{
          const prior=proposed.shots[shotId].revisions.at(-1),guide=issues.filter(n=>n.shotId===shotId).map(n=>n.description).join("。").slice(0,700);
          return [shotId,{...prior,id:id(),framePrompt:prior.framePrompt+"\n返工需纠正："+guide,videoPrompt:prior.videoPrompt+"\n返工需纠正："+guide}];
        }));
        applyTrialRevisions(proposed,revisions);const q=episodeProductionPreview(proposed);
        requireValue(!q.blockers.length,q.blockers[0]?.reason??"返工输入未齐");
        requireValue(q.costs.every(x=>x.quote.status==="estimated"),"返工成本未知");
        const cost=q.costs.reduce((sum,x)=>sum+Math.ceil(100*x.quote.amount-1e-8),0);
        requireValue(cost<=remaining,"试拍返工超过剩余预算");
        updateTask(old,old.state,{supersededBySeries:true});
        const plan=makePlan(current,"episode-production",{...q,trialShotIds:bad,trialRevisions:revisions,budgetMinor:cost});
        const handle=submitPlan(current,plan,id(),{acknowledgeEstimate:true},reserve);
        return {job:handle.tasks[0].id,cost,shots:bad};
      });
    },
    launch(e,quote,trialShotIds,reserve,budgetMinor){
      const plan=makePlan(e,"episode-production",{...quote,trialShotIds:trialShotIds??undefined,budgetMinor});
      return submitPlan(e,plan,id(),{acknowledgeEstimate:true},reserve).tasks[0].id;
    }});
  async function importVideo(req, owner, requestKey, claimProject) {
    return importVideoInput(await readUpload(req, requireDeclaration), owner, requestKey, claimProject);
  }
  async function importVideoInput(input, owner, requestKey, claimProject) {
    const filename = (input.originalName || "").split(/[\\/]/).pop();
    const title = filename.replace(/\.mp4$/i, "").trim().slice(0, 80) || "我的片段";
    const hash = createHash("sha256").update("video-intake-v1").update(JSON.stringify([title,input.declaration]));
    if (input.path) for await (const chunk of createReadStream(input.path)) hash.update(chunk);
    else hash.update(input.bytes);
    const fingerprint = hash.digest("hex");
    function priorResult() {
      const prior = db.prepare("SELECT fingerprint, doc FROM production_intakes WHERE owner=? AND request_key=?").get(owner, requestKey);
      if (!prior) return null;
      if (prior.fingerprint !== fingerprint) throw conflict("这次导入已用于其他素材，请重新选择文件");
      return JSON.parse(prior.doc);
    }
    const known = priorResult();
    if (known) return known;
    requireValue(renderer.ready, "本机需要安装 FFmpeg 和 FFprobe 才能编辑原片");
    const file = input.path ? await files.saveVideoAtPath(input.path, async path => {
      let duration;
      try { duration = await renderer.probeVideo(path); }
      catch { throw new Problem(422, "unsupported_media", "未能读取 MP4 片段"); }
      if (!Number.isSafeInteger(duration) || duration < 500 || duration > 120000) {
        throw new Problem(422, "unsupported_media", "请选用 0.5–120 秒的 MP4 片段");
      }
      return duration;
    }) : await files.save(input.bytes, "video");
    let imported = false;
    try {
      requireValue(file.durationMs >= 500, "请选用至少半秒的 MP4 片段");
      try { await renderer.reviewFrame(files.path(file.filename), 0); }
      catch { throw new Problem(422,"unreadable_video","未能读取视频画面，请选择有画面的 MP4 片段"); }
      const result = transaction(db, () => {
        const duplicate = priorResult();
        if (duplicate) return duplicate;
        const project = story.createProject({title, format:"comic"});
        claimProject(project.id);
        const episode = store.createEpisode(project.id, {title, scriptText:"导入原片：" + title});
        const next = store.update(episode.id, episode.episodeRevisionId, record => {
          const [shotId] = applyOperations(record, [{op:"insert",fields:{title,action:"原片",audioMode:"original",durationMs:file.durationMs}}]);
          const shot = record.shots[shotId];
          const media = store.addMedia({...file,id:id(),episodeId:record.id,targetId:shotId,slot:"video",origin:"uploaded",
            declaration:input.declaration,input:shotInput(record,shot,"video"),shotRevisionId:shot.revisions.at(-1).id});
          shot.selected.video = media.id;
        });
        const receipt = {projectId:project.id, episodeId:next.id, shotId:next.order[0]};
        db.prepare("INSERT INTO production_intakes VALUES (?,?,?,?)").run(owner,requestKey,fingerprint,JSON.stringify(receipt));
        return {receipt};
      });
      imported = Boolean(result.receipt);
      return result.receipt ?? result;
    } finally {
      if (!imported) await files.remove(file.filename);
    }
  }
  return {importVideo,importVideoInput,studio,series,owned, route, runOne, readiness, development, timelineExports, createEpisode: store.createEpisode };
}

function readPrices(env = process.env) {
  const currency = env.STORYPILOT_PRICE_CURRENCY || "CNY";
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("STORYPILOT_PRICE_CURRENCY 须为 3 位大写币种代码");
  const values = { currency };
  for (const [kind, key] of [["image", "STORYPILOT_IMAGE_PRICE"], ["video", "STORYPILOT_VIDEO_SECOND_PRICE"], ["speech", "STORYPILOT_SPEECH_LINE_PRICE"]]) {
    if (env[key] === "" || env[key] === undefined) continue;
    const rate = Number(env[key]);
    if (!Number.isFinite(rate) || rate < 0 || rate > 10000) throw new Error(key + " 价格无效");
    values[kind] = rate;
  }
  return values;
}

function estimate(prices, kind, specs) {
  const type = kind === "speech" ? "speech" : mediaQuota(kind);
  const unitPrice = prices[type];
  if (unitPrice === undefined || !specs.length) return { status: "unknown" };
  const video = type === "video";
  const quantity = video ? specs.reduce((sum, item) => sum + item.input.durationMs, 0) / 1000 : specs.length;
  return { status: "estimated", currency: prices.currency, unitPrice, quantity, unit: video ? "second" : type === "speech" ? "line" : "image",
    amount: Number((unitPrice * quantity).toFixed(6)), source: "configured_rate" };
}

function readVoices(env = process.env) {
  if (!env.STORYPILOT_VOICE_PRESETS) return [];
  const rows = items(JSON.parse(env.STORYPILOT_VOICE_PRESETS), 50, "预设音色").map(row => {
    object(row, "预设音色");
    return { id: shortText(row.id, "音色 ID", 120, true), label: shortText(row.label, "音色名称", 100, true) };
  });
  requireValue(new Set(rows.map(row => row.id)).size === rows.length, "预设音色 ID 重复");
  return rows;
}
