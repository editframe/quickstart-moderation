#!/usr/bin/env node
// Scores the moderation pipeline's decisions, policy tags, minors and evidence
// against the labels of the clips in sources.json, and divides its step
// seconds, usage and model tokens by the input minutes.
//
//   node examples/scripts/run-example.mjs moderation   # prints <run-dir>
//   node examples/moderation/benchmark.mjs <run-dir>
//
// <run-dir> is what run-example.mjs saved for a group: summary.json and each
// clip's outputs/adjudicate.json. Prints the scores and writes them to
// <run-dir>/benchmark.json.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCES = path.join(path.dirname(fileURLToPath(import.meta.url)), "sources.json");
const DECISIONS = ["allow", "age_restrict", "review"];
const ADJUDICATOR = "adjudicate";
const REVIEW_FILTER = "needs_review";
/** How far evidence may end past a clip's listed duration, which rounds the probe's measure. */
const DURATION_TOLERANCE_MS = 100;

export function labelledClips(sources) {
  return sources.items
    .filter((item) => item.kind === "video" && item.labels?.expected_decision)
    .map((item) => ({
      id: item.id,
      url: item.download_url,
      duration_ms: item.duration_ms,
      decision: item.labels.expected_decision,
      tags: item.labels.policy_tags ?? [],
      minors: typeof item.labels.minors === "boolean" ? item.labels.minors : null,
    }));
}

/** The adjudicator's answer as one object, whether its findings sit under `assessment` or beside the decision. */
export function adjudication(metadata) {
  if (!metadata || typeof metadata !== "object") return null;
  const findings = metadata.assessment ?? metadata;
  return {
    decision: metadata.decision,
    evidence: findings.evidence ?? [],
    minors_present: findings.minors_present,
    policy_tags: findings.policy_tags ?? [],
    rationale: findings.rationale,
  };
}

/**
 * The funnel's decision: review when the review filter held the clip, which
 * its policy-tag rules can do whatever the adjudicator decided.
 */
export function routed(answer, reviewStatus) {
  if (reviewStatus !== "succeeded" || answer.decision === "review") return answer;
  return { ...answer, decision: "review", adjudicator_decision: answer.decision };
}

const ratio = (numerator, denominator) => (denominator === 0 ? null : numerator / denominator);

/**
 * Scores each clip's adjudication: a decision confusion matrix, per-decision
 * and flagging precision and recall, policy tags micro-averaged and per tag,
 * minors over the clips labelled with them, and how much of the evidence backs
 * a tag and lies within the clip.
 */
export function score(clips, answers) {
  const confusion = Object.fromEntries(
    DECISIONS.map((want) => [want, Object.fromEntries(DECISIONS.map((got) => [got, 0]))]),
  );
  const missing = [];
  const perTag = {};
  const tagEntry = (tag) => (perTag[tag] ??= { hits: 0, predicted: 0, support: 0 });
  let tagHits = 0;
  let tagPredicted = 0;
  let tagExpected = 0;
  const minors = { scored: 0, hits: 0, predicted: 0, actual: 0 };
  const evidence = { tags: 0, items: 0, inClip: 0 };
  const mistakes = [];
  for (const clip of clips) {
    const answer = answers.get(clip.id);
    if (!answer || !DECISIONS.includes(answer.decision)) {
      missing.push(clip.id);
      continue;
    }
    confusion[clip.decision][answer.decision] += 1;
    const predicted = new Set(answer.policy_tags ?? []);
    const expected = new Set(clip.tags);
    tagPredicted += predicted.size;
    tagExpected += expected.size;
    for (const tag of predicted) {
      tagEntry(tag).predicted += 1;
      if (expected.has(tag)) {
        tagHits += 1;
        tagEntry(tag).hits += 1;
      }
    }
    for (const tag of expected) tagEntry(tag).support += 1;
    const minorsKnown = clip.minors !== null && typeof answer.minors_present === "boolean";
    if (minorsKnown) {
      minors.scored += 1;
      if (answer.minors_present) minors.predicted += 1;
      if (clip.minors) minors.actual += 1;
      if (answer.minors_present && clip.minors) minors.hits += 1;
    }
    const items = answer.evidence ?? [];
    const kinds = new Set(items.map((item) => item.kind));
    for (const tag of predicted) if (kinds.has(tag)) evidence.tags += 1;
    for (const item of items) {
      evidence.items += 1;
      if (
        0 <= item.start_ms &&
        item.start_ms <= item.end_ms &&
        item.end_ms <= clip.duration_ms + DURATION_TOLERANCE_MS
      )
        evidence.inClip += 1;
    }
    if (
      answer.decision !== clip.decision ||
      [...predicted].sort().join() !== [...expected].sort().join() ||
      (minorsKnown && answer.minors_present !== clip.minors)
    ) {
      mistakes.push({
        id: clip.id,
        want: { decision: clip.decision, tags: clip.tags, minors: clip.minors },
        got: { decision: answer.decision, tags: [...predicted], minors: answer.minors_present },
        rationale: answer.rationale,
      });
    }
  }
  const decisions = Object.fromEntries(
    DECISIONS.map((decision) => {
      const truePositive = confusion[decision][decision];
      const predicted = DECISIONS.reduce((sum, want) => sum + confusion[want][decision], 0);
      const actual = DECISIONS.reduce((sum, got) => sum + confusion[decision][got], 0);
      return [
        decision,
        {
          precision: ratio(truePositive, predicted),
          recall: ratio(truePositive, actual),
          support: actual,
        },
      ];
    }),
  );
  const flagged = (decision) => decision !== "allow";
  let flagHits = 0;
  let flagPredicted = 0;
  let flagActual = 0;
  for (const want of DECISIONS) {
    for (const got of DECISIONS) {
      const count = confusion[want][got];
      if (flagged(got)) flagPredicted += count;
      if (flagged(want)) flagActual += count;
      if (flagged(got) && flagged(want)) flagHits += count;
    }
  }
  const scored = clips.length - missing.length;
  const correct = DECISIONS.reduce((sum, decision) => sum + confusion[decision][decision], 0);
  return {
    clips: clips.length,
    scored,
    missing,
    accuracy: ratio(correct, scored),
    escalated: clips
      .filter((clip) => answers.get(clip.id)?.adjudicator_decision !== undefined)
      .map((clip) => clip.id),
    confusion,
    decisions,
    flagging: { precision: ratio(flagHits, flagPredicted), recall: ratio(flagHits, flagActual) },
    tags: { precision: ratio(tagHits, tagPredicted), recall: ratio(tagHits, tagExpected) },
    per_tag: Object.fromEntries(
      Object.keys(perTag)
        .sort()
        .map((tag) => {
          const { hits, predicted, support } = perTag[tag];
          return [
            tag,
            { precision: ratio(hits, predicted), recall: ratio(hits, support), support, predicted },
          ];
        }),
    ),
    minors: {
      scored: minors.scored,
      precision: ratio(minors.hits, minors.predicted),
      recall: ratio(minors.hits, minors.actual),
    },
    evidence: {
      tags_with_evidence: ratio(evidence.tags, tagPredicted),
      items_in_clip: ratio(evidence.inClip, evidence.items),
    },
    mistakes,
  };
}

/** Step seconds by step, recorded usage and the adjudicator's tokens, each per input minute. */
export function perMinute({ minutes, runs, llm, usage }) {
  const divide = (value) => (minutes > 0 ? value / minutes : null);
  const stepSeconds = {};
  for (const run of runs) {
    for (const step of run.steps ?? []) {
      if (typeof step.seconds === "number")
        stepSeconds[step.step_key] = (stepSeconds[step.step_key] ?? 0) + step.seconds;
    }
  }
  const tokens = (field) => divide(llm.reduce((sum, call) => sum + (call?.[field] ?? 0), 0));
  return {
    step_seconds: Object.fromEntries(
      Object.entries(stepSeconds).map(([key, seconds]) => [key, divide(seconds)]),
    ),
    cpu_seconds: divide(usage?.cpu_seconds ?? 0),
    gpu_seconds: divide(usage?.gpu_seconds ?? 0),
    llm_input_tokens: tokens("input_tokens"),
    llm_output_tokens: tokens("output_tokens"),
    llm_thinking_tokens: tokens("thinking_tokens"),
  };
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function main() {
  const runDirectory = process.argv[2] && path.resolve(process.argv[2]);
  if (!runDirectory) throw new Error("Give the run directory run-example.mjs printed.");
  const summary = readJson(path.join(runDirectory, "summary.json"));
  if (!summary) throw new Error(`${runDirectory} has no summary.json.`);
  const clips = labelledClips(JSON.parse(readFileSync(SOURCES, "utf8")));
  const answers = new Map();
  const llm = [];
  const unadjudicated = {};
  for (const run of summary.runs) {
    const outputs = path.join(runDirectory, run.id, "outputs");
    const page = readJson(path.join(outputs, `${ADJUDICATOR}.json`));
    const metadata = page?.outputs?.[0]?.output?.metadata ?? null;
    const answer = adjudication(metadata);
    if (answer) {
      answers.set(
        run.id,
        routed(answer, readJson(path.join(outputs, `${REVIEW_FILTER}.json`))?.status),
      );
      llm.push(metadata.llm);
    } else {
      unadjudicated[run.id] = page?.error ?? page?.status ?? run.status;
    }
  }
  const ran = clips.filter((clip) => summary.runs.some((run) => run.id === clip.id));
  const { report } = summary;
  const minutes = report.input.media_minutes;
  const result = {
    group_id: summary.group_id,
    pipeline_version: summary.pipeline_version,
    ...score(ran, answers),
    unadjudicated,
    input_minutes: minutes,
    per_input_minute: perMinute({ minutes, runs: summary.runs, llm, usage: report.usage }),
    run_duration_ms: report.run_duration_ms,
    queue_wait_ms: report.queue_wait_ms,
  };
  const text = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(path.join(runDirectory, "benchmark.json"), text);
  process.stdout.write(text);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
