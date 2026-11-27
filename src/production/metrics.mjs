const phases = { queue: "queueMs", generation: "generationMs", download: "downloadMs", render: "renderMs" };

export function startTiming(at) {
  return { createdAt: at, since: at, phase: "queue", queueMs: 0, generationMs: 0,
    downloadMs: 0, renderMs: 0, providerSubmissions: 0 };
}

function durations(timing, at) {
  const { queueMs, generationMs, downloadMs, renderMs, providerSubmissions } = timing;
  const totals = { queueMs, generationMs, downloadMs, renderMs, providerSubmissions };
  const field = phases[timing.phase];
  if (field) totals[field] += Math.max(0, at - timing.since);
  return totals;
}

export function moveTiming(timing, phase, at) {
  if (!timing || timing.phase === phase) return timing;
  return { ...timing, ...durations(timing, at), phase, since: at };
}

export function episodePlaybackMilestones(episode, jobs) {
  return playbackMilestonesSince(episode.createdAt, jobs);
}

export function playbackMilestonesSince(start, jobs) {
  const startedAt = Date.parse(start);
  const firstReady = {};
  const unmeasured = new Set();
  for (const job of jobs) {
    if (job.kind !== "render" || job.state !== "succeeded" || !job.filename) continue;
    const key = job.input.manifest.trial ? "firstTrial" : "firstFull";
    const readyAt = job.timing?.since;
    if (job.timing?.phase !== null || !Number.isFinite(readyAt) || readyAt < startedAt) {
      unmeasured.add(key);
      continue;
    }
    if (!firstReady[key] || readyAt < firstReady[key].readyAt) firstReady[key] = { renderId: job.id, readyAt };
  }
  const milestone = key => {
    const first = firstReady[key];
    if (!Number.isFinite(startedAt) || !first || unmeasured.has(key)) return null;
    return { renderId: first.renderId, readyAt: new Date(first.readyAt).toISOString(), elapsedMs: first.readyAt - startedAt };
  };
  return { firstTrial: milestone("firstTrial"), firstFull: milestone("firstFull") };
}

export function productionMetrics(job, at, children = [], renders = []) {
  if (!job.timing) return undefined;
  const attempts = [job, ...children, ...renders];
  const totals = durations(job.timing, at);
  for (const { timing } of attempts.slice(1)) {
    if (!timing) continue;
    const measured = durations(timing, at);
    for (const key of Object.keys(totals)) totals[key] += measured[key];
  }
  const playable = attempts.find(item => item.kind === "render" && item.state === "succeeded" && item.timing);
  const playableMs = playable ? Math.max(0, playable.timing.since - job.timing.createdAt) : null;
  const endedAt = job.timing.phase === null ? job.timing.since : at;
  return { ...totals, complete: attempts.every(item => Boolean(item.timing)),
    elapsedMs: job.kind === "repair" && (job.input.episodeProduction || job.input.previewFilm) && playableMs !== null
      ? playableMs : Math.max(0, endedAt - job.timing.createdAt), playableMs };
}
