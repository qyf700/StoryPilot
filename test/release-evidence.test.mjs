import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { verifyReleaseEvidence } from "../scripts/verify-release-evidence.mjs";

const checks = { identity: true, scene: true, action: true, speech: true, captions: true };
const cue = "QA receipt reference";
const checkedAt = "2026-11-25T12:00:00Z";

function fixture() {
  const reports = [];
  const projects = [];
  for (const entry of ["idea", "script", "sequel"]) {
    const projectId = "project-" + entry;
    const episode = projectId + "-episode";
    const shots = Array.from({ length: 6 }, (_, i) => ({ id: projectId + "-shot-" + i, durationMs: 5000 }));
    const firstFilmId = projectId + "-first";
    const finalFilmId = projectId + "-final";
    const records = [];
    for (const [round, filmId] of [["first", firstFilmId], ["final", finalFilmId]]) {
      for (const { id: shotId } of shots) {
        for (const person of ["rater-A", "rater-B"]) {
          records.push({ type: "quality", round, filmId, shotId, person, offsetMs: 100, checks: { ...checks },
            evidence: cue, createdAt: checkedAt });
        }
      }
    }
    reports.push({
      projectId,
      films: [{ id: firstFilmId, episode, version: "v1", shots }, { id: finalFilmId, episode, version: "v2", shots }],
      records,
      ledger: [],
      calls: { calls: [], budgets: [{ currency: "CNY", limitMinor: 2000 }] }
    });
    projects.push({
      projectId, entry, firstFilmId, finalFilmId, entryEvidence: cue, playbackEvidence: cue,
      artifacts: { mp4: cue, srt: cue, zip: cue },
      modelRuns: { text: cue, image: cue, video: cue, speech: cue, vision: cue },
      budget: { currency: "CNY", approvedMinor: 2000, approvedAt: "2026-11-25T11:00:00Z", evidence: cue }
    });
  }
  const addCalls = (report, parentId, kind, count) => {
    for (let i = 0; i < count; i++) {
      const n = report.calls.calls.length;
      report.calls.calls.push({ taskId: report.projectId + "-task-" + n, attempt: 1, kind, parentId,
        at: checkedAt, state: "succeeded", receipt: "provider-id-" + n,
        bill: { actualMinor: 10, currency: "CNY", reference: cue } });
    }
  };
  for (const report of reports) for (const kind of ["referenceImage", "frame", "video", "speech"]) addCalls(report, "make-film", kind, 1);
  const report = reports[0];
  const [first, final] = report.films;
  const ref = { ...first, id: "ref-repaired", version: "v3" };
  const trial = { ...first, id: "trial", version: "v4", shots: first.shots.slice(0, 2) };
  report.films.push(ref, trial);
  for (const [parentId, kind, calls] of [["trial-parent", "video", 2], ["baseline-parent", "video", 6],
    ["full-parent", "video", 5], ["dialogue-parent", "speech", 1], ["reference-parent", "video", 2]]) {
    addCalls(report, parentId, kind, calls);
  }
  for (const person of ["p1", "p2", "p3", "p4", "p5"]) {
    report.records.push({ type: "trial", person, firstSec: 500, repairSec: 100, waitSec: 400,
      firstDone: true, repairDone: person !== "p5", assisted: false, createdAt: checkedAt });
  }
  for (const platform of ["Windows 11 / Chrome 158", "Windows 11 / Edge 158", "macOS 26 / Chrome 158", "macOS 26 / Edge 158"]) {
    for (const viewport of ["1440×900", "1280×720"]) {
      report.records.push({ type: "client", platform, viewport, result: "pass", filmId: final.id, evidence: cue, createdAt: checkedAt });
    }
  }
  for (const platform of ["StoryPilot Model A", "即梦短剧工作室 Model B"]) {
    report.records.push({ type: "benchmark", platform, fixture: "sample", shots: 6, usable: 5, remade: 1,
      activeSec: 300, waitSec: 400, costMinor: 100, currency: "CNY", filmId: final.id, evidence: cue, createdAt: checkedAt });
  }
  const beforeVideoVersions = Object.fromEntries(first.shots.map((shot, i) => [shot.id, "video-" + i]));
  const comparison = (film, parentTaskId, changed) => ({
    projectId: report.projectId, beforeFilmId: first.id, afterFilmId: film.id, parentTaskId, evidence: cue,
    beforeVideoVersions: { ...beforeVideoVersions },
    afterVideoVersions: { ...beforeVideoVersions,
      ...Object.fromEntries(first.shots.slice(0, changed).map((shot, i) => [shot.id, "changed-version-" + i])) }
  });
  const release = {
    version: "qa-only", origin: "https://release.example", projects,
    checks: {
      editor: { evidence: cue, maxCutFrameDelta: 1, maxSyncDeltaMs: 150 },
      trial: { projectId: report.projectId, trialFilmId: trial.id, fullFilmId: final.id,
        trialTaskId: "trial-parent", baselineTaskId: "baseline-parent", fullTaskId: "full-parent",
        adoptedShotIds: [first.shots[0].id], adoptedVideoVersion: "video-0", reusedVideoVersion: "video-0", evidence: cue },
      repairs: {
        dialogue: comparison(final, "dialogue-parent", 0),
        reference: comparison(ref, "reference-parent", 2),
        controls: { discard: cue, adopt: cue, revert: cue, budget: cue, queryTimeout: cue, downloadFailure: cue, renderFailure: cue },
        recoveryNewMediaCalls: 0
      },
      trialFixture: cue,
      operations: { twoAccountIsolation: cue, restore: cue, operatorHandoff: cue, chargedAnomaliesReview: cue,
        unresolvedBillingAnomalies: 0, perfEvidence: cue, editingSamples: 50, saveSamples: 50, p95EditingMs: 150, p95SaveMs: 3000 }
    }
  };
  return { release, reports };
}

function blocked(result) {
  return result.checks.filter(check => !check.passed).map(check => check.id);
}

test("complete acceptance records satisfy all eight release gates at their boundaries", () => {
  const { release, reports } = fixture();
  const result = verifyReleaseEvidence(release, reports);
  assert.equal(result.ready, true, JSON.stringify(result.checks));
  assert.deepEqual(result.metrics, {
    firstShots: 18, usable: 18, participants: 5, independent: 4, firstMedian: 500, repairMedian: 100
  });
});

test("local provider ids, stale reviews, budget overruns, duplicate attempts and excess retakes are detected", () => {
  const { release, reports } = fixture();
  const [first] = reports;
  for (const row of first.calls.calls.filter(row => ["referenceImage", "frame"].includes(row.kind)))
    row.receipt = "local:missing-remote-id";
  first.calls.calls.push({ ...first.calls.calls[1] });
  first.calls.calls.find(row => row.kind === "video").bill.actualMinor = 5000;
  first.calls.calls.find(row => row.parentId === "full-parent").parentId = "dialogue-parent";
  const client = first.records.find(row => row.type === "client");
  first.records.push({ ...client, createdAt: "2026-11-25T12:01:00Z", result: "fail" });
  first.records.push({ ...client, createdAt: "2026-11-25T11:01:00Z", result: "pass" });
  const review = first.records.find(row => row.type === "quality" && row.round === "final");
  first.records.push({ ...review, createdAt: "2026-11-25T12:01:00Z", checks: { ...checks, speech: false } });
  const result = verifyReleaseEvidence(release, reports);
  assert.equal(result.ready, false);
  assert.deepEqual(blocked(result), ["AC-01", "AC-02", "AC-03", "AC-04", "AC-05", "AC-07"]);
});

test("partial data cannot pass from exported summary text, repeated participants or an unmatched comparison", () => {
  const { release, reports } = fixture();
  reports[0].records = reports[0].records.filter(row => row.type !== "trial" || row.person !== "p5");
  reports[0].records.push({ ...reports[0].records.find(row => row.type === "trial" && row.person === "p1"), person: " p1 " });
  reports[0].records.find(row => row.type === "benchmark" && row.platform.includes("即梦")).currency = "USD";
  reports[0].summary = { participants: 5000, independentCompletions: 5000 };
  assert.deepEqual(blocked(verifyReleaseEvidence(release, reports)), ["AC-06", "AC-08"]);
  assert.throws(() => verifyReleaseEvidence(release, [...reports, reports[0]]), /同一项目仅接受一份/);
});

test("release evidence CLI exits with a machine-readable incomplete checklist or a usage error", async t => {
  const dir = await mkdtemp(resolve(tmpdir(), "storypilot-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = resolve(dir, "partial.json");
  await writeFile(manifest, "\uFEFF{\"version\":\"pending\"}");
  const script = new URL("../scripts/verify-release-evidence.mjs", import.meta.url);
  const { fileURLToPath } = await import("node:url");
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(script), ...args], { encoding: "utf8" });
  const partial = cli(manifest);
  assert.equal(partial.status, 1, partial.stderr);
  assert.deepEqual(blocked(JSON.parse(partial.stdout)), ["AC-01", "AC-02", "AC-03", "AC-04", "AC-05", "AC-06", "AC-07", "AC-08"]);
  const invalid = cli();
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /verify-release-evidence\.mjs/);
});
