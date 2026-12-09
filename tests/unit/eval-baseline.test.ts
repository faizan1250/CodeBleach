import { describe, expect, spyOn, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ConfigFileSchema } from "../../src/config/schema.ts";
import {
  BASELINE_EXIT_CODES,
  BASELINE_SCHEMA_VERSION,
  type ApprovedBaseline,
  buildApprovedBaseline,
  evaluateBaselineGates,
  type BaselineCandidateReport,
  type BaselineCompareInput,
  type BaselineEvaluation,
  type BaselineFile,
  loadBaselineFile,
  parseBaselineJson,
  parseCandidateReportJson,
  refusalExitCode,
  runBaselineCli,
  writeBaselineFile,
} from "../../evals/baseline.ts";
import { canonicalJson } from "../../evals/canonical.ts";
import {
  buildScoreReport,
  type EvalScoreReport,
  type ScoreCaseInput,
  type ScoreReportInput,
  renderScoreReportJson,
  summarizeResolvedConfig,
} from "../../evals/score.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const CORPUS_HASH = "a".repeat(64);
const CONFIG_HASH = "c".repeat(64);
const COMMIT = "d".repeat(40);

const IDENTITY = {
  provider: "opencode",
  model: "muse-spark",
  promptVersion: "1",
  promptHash: "prompt-hash",
  configHash: CONFIG_HASH,
  rawOutputSchemaVersion: 1,
  resolvedConfig: summarizeResolvedConfig(ConfigFileSchema.parse({})),
} as const;

function acceptedValidated(file: string, line: number): Record<string, unknown> {
  return {
    finding: { file, line, category: "bug" },
    status: "accepted",
    checks: [],
    derivedTarget: { file, line, side: "RIGHT", kind: "added" },
    derivedAttribution: {
      introducedByPr: true,
      basis: { kind: "added-lines", evidenceIndex: 0, file, lines: [line] },
    },
  };
}

function artifact(findings: readonly unknown[], validated: readonly unknown[]): Record<string, unknown> {
  return {
    schemaVersion: 2,
    findings,
    validated,
    reviewUsage: null,
    reviewUnitsSubmitted: null,
    reviewUnitsReviewed: null,
    reviewUnitsFailed: null,
    stages: [],
  };
}

function bugCase(caseId: string, truePositives: number, falsePositives: number, falseNegatives = 0): ScoreCaseInput {
  const expected = [];
  const findings = [];
  const validated = [];
  for (let index = 0; index < truePositives; index += 1) {
    const file = `src/hit-${index}.ts`;
    expected.push({ file, line: 10, lineTolerance: 0, category: "bug" as const });
    findings.push({ file, line: 10, category: "bug" });
    validated.push(acceptedValidated(file, 10));
  }
  for (let index = 0; index < falsePositives; index += 1) {
    const file = `src/miss-${index}.ts`;
    findings.push({ file, line: 20, category: "bug" });
    validated.push(acceptedValidated(file, 20));
  }
  for (let index = 0; index < falseNegatives; index += 1) {
    const file = `src/missing-${index}.ts`;
    expected.push({ file, line: 30, lineTolerance: 0, category: "bug" as const });
  }
  return {
    caseId,
    kind: "synthetic-bug",
    goldReview: "adjudicated",
    status: "complete",
    code: "complete",
    durationMs: 100,
    expected,
    artifact: artifact(findings, validated),
  };
}

function bugCaseWithConventionFinding(caseId: string): ScoreCaseInput {
  return {
    caseId,
    kind: "synthetic-bug",
    goldReview: "adjudicated",
    status: "complete",
    code: "complete",
    durationMs: 100,
    expected: [{ file: "src/hit.ts", line: 10, lineTolerance: 0, category: "bug" }],
    artifact: artifact(
      [
        { file: "src/hit.ts", line: 10, category: "bug" },
        { file: "src/style.ts", line: 5, category: "convention" },
      ],
      [acceptedValidated("src/hit.ts", 10)],
    ),
  };
}

function cleanCase(caseId: string, rawFindings = 0): ScoreCaseInput {
  const findings = [];
  for (let index = 0; index < rawFindings; index += 1) {
    findings.push({ file: `src/clean-${index}.ts`, line: 5, category: "bug" });
  }
  return {
    caseId,
    kind: "clean",
    goldReview: "adjudicated",
    status: "complete",
    code: "complete",
    durationMs: 50,
    expected: [],
    artifact: artifact(findings, []),
  };
}

function reportFor(cases: readonly ScoreCaseInput[], overrides: Partial<ScoreReportInput> = {}): EvalScoreReport {
  return buildScoreReport({
    runId: "run-baseline-test",
    generatedAt: "2026-01-01T00:00:00.000Z",
    codebleachCommit: COMMIT,
    suiteId: "primary-v1",
    corpusHash: CORPUS_HASH,
    partialCorpus: false,
    identity: { ...IDENTITY },
    cases,
    ...overrides,
  });
}

function counts(tp: number, fp: number, fn = 0): ScoreCaseInput[] {
  return [bugCase("case-bug", tp, fp, fn), cleanCase("case-clean")];
}

function approvedBaseline(
  report: BaselineCandidateReport,
  overrides: {
    suiteReady?: boolean;
    currentCorpusHash?: string | null;
    reviewedBy?: string;
    reviewedAt?: string;
    notes?: string;
  } = {},
): ApprovedBaseline {
  const result = buildApprovedBaseline(report, {
    reviewedBy: overrides.reviewedBy ?? "owner",
    reviewedAt: overrides.reviewedAt ?? "2026-02-01T00:00:00.000Z",
    notes: overrides.notes ?? "Full live run reviewed.",
    suiteReady: overrides.suiteReady ?? true,
    currentCorpusHash: overrides.currentCorpusHash === undefined ? report.corpusHash : overrides.currentCorpusHash,
  });
  if (!result.ok) throw new Error(`baseline build refused: ${result.reasons.map((reason) => reason.code).join(",")}`);
  return result.value;
}

function compare(
  report: BaselineCandidateReport,
  baseline: BaselineFile | null,
  options: {
    baselineProblem?: BaselineCompareInput["baselineProblem"];
    suiteReady?: boolean;
    currentCorpusHash?: string | null;
  } = {},
): BaselineEvaluation {
  return evaluateBaselineGates({
    report,
    baseline,
    baselineProblem: options.baselineProblem ?? null,
    suiteReady: options.suiteReady ?? true,
    currentCorpusHash: options.currentCorpusHash === undefined ? report.corpusHash : options.currentCorpusHash,
  });
}

describe("baseline schema", () => {
  test("parses a pending stub", () => {
    const parsed = parseBaselineJson(
      JSON.stringify({
        schemaVersion: BASELINE_SCHEMA_VERSION,
        suiteId: "primary-v1",
        status: "pending",
        reason: "Pending a full live run and owner review.",
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.status).toBe("pending");
  });

  test("rejects a pending stub carrying metric values", () => {
    const parsed = parseBaselineJson(
      JSON.stringify({
        schemaVersion: BASELINE_SCHEMA_VERSION,
        suiteId: "primary-v1",
        status: "pending",
        reason: "pending",
        metrics: { bugCases: {} },
      }),
    );
    expect(parsed.ok).toBe(false);
  });

  test("keeps the committed pending template valid and metric-free", async () => {
    const text = await readFile(join(REPO_ROOT, "evals", "baselines", "baseline.pending.json"), "utf8");
    const parsed = parseBaselineJson(text, "baseline.pending.json");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.status).toBe("pending");
    expect(parsed.value).not.toHaveProperty("metrics");
  });

  test("rejects malformed JSON", () => {
    const parsed = parseBaselineJson("{not-json");
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues[0]?.code).toBe("baseline_invalid_json");
  });

  test("rejects an unsupported baseline schema version", () => {
    const parsed = parseBaselineJson(
      JSON.stringify({ schemaVersion: 2, suiteId: "primary-v1", status: "pending", reason: "pending" }),
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues[0]?.code).toBe("baseline_invalid_schema");
  });

  test("rejects approved metrics that disagree with their confusion counts", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      metrics: { bugCases: { accepted: { precision: number | null } } };
    };
    tampered.metrics.bugCases.accepted.precision = 0.1;
    const parsed = parseBaselineJson(JSON.stringify(tampered));
    expect(parsed.ok).toBe(false);
  });

  test("rejects a tampered recall", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      metrics: { bugCases: { accepted: { recall: number | null } } };
    };
    tampered.metrics.bugCases.accepted.recall = 0.1;
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects a tampered duplicate rate", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      metrics: { bugCases: { raw: { duplicateRate: number | null } } };
    };
    tampered.metrics.bugCases.raw.duplicateRate = 0.5;
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects tampered clean case counts", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as { clean: { rawFindingCasePercent: number | null } };
    tampered.clean.rawFindingCasePercent = 50;
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects a tampered per-category rate", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      categories: { accepted: { precision: number | null }[] };
    };
    const row = tampered.categories.accepted[0];
    if (row !== undefined) row.precision = 0.5;
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects a tampered category TP total", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      categories: { accepted: { truePositives: number; recall: number | null; f1: number | null }[] };
    };
    const row = tampered.categories.accepted[0];
    if (row === undefined) throw new Error("expected an accepted category row");
    row.truePositives = 2;
    row.recall = 1;
    row.f1 = 1;
    const parsed = parseBaselineJson(JSON.stringify(tampered));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.map((issue) => issue.message)).toContain(
      "category TP/FN totals must match the headline confusion counts",
    );
  });

  test("rejects a tampered category FP total above the headline bound", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      categories: {
        accepted: {
          truePositives: number;
          falsePositives: number;
          precision: number | null;
          recall: number | null;
          f1: number | null;
        }[];
      };
    };
    const row = tampered.categories.accepted[0];
    if (row === undefined) throw new Error("expected an accepted category row");
    if (row.recall === null) throw new Error("expected a category recall");
    row.falsePositives = 1;
    const precision = row.truePositives / (row.truePositives + row.falsePositives);
    row.precision = precision;
    row.f1 = (2 * precision * row.recall) / (precision + row.recall);
    const parsed = parseBaselineJson(JSON.stringify(tampered));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.map((issue) => issue.message)).toContain(
      "category falsePositives cannot exceed the headline falsePositives",
    );
  });

  test("rejects a free-text severity threshold in the resolved config", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      identity: { resolvedConfig: { severityThreshold: string } };
    };
    tampered.identity.resolvedConfig.severityThreshold = "urgent";
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects an unsupported language in the resolved config", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      identity: { resolvedConfig: { language: string } };
    };
    tampered.identity.resolvedConfig.language = "rust";
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects latency percentiles out of order", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as { latency: { p50Ms: number | null; p95Ms: number | null } };
    tampered.latency.p50Ms = 200;
    tampered.latency.p95Ms = 100;
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects a complete cost total without a total", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as {
      usage: { cost: { totalUsd: number | null; complete: boolean } };
    };
    tampered.usage.cost.complete = true;
    tampered.usage.cost.totalUsd = null;
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects caseIds that disagree with the recorded case counts", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const tampered = JSON.parse(canonicalJson(baseline)) as { caseIds: string[] };
    tampered.caseIds = ["case-bug"];
    expect(parseBaselineJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("loads an approved baseline file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-load-"));
    try {
      const path = join(dir, "primary-v1.json");
      const baseline = approvedBaseline(reportFor(counts(1, 0)));
      await writeFile(path, canonicalJson(baseline), "utf8");
      const loaded = await loadBaselineFile(path);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(loaded.value.status).toBe("approved");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports a missing baseline file without pretending it is invalid", async () => {
    const loaded = await loadBaselineFile(join(tmpdir(), `missing-baseline-${process.pid}.json`));
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.code).toBe("baseline_missing");
  });

  test("writes an approved baseline atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-write-"));
    try {
      const path = join(dir, "baselines", "primary-v1.json");
      const baseline = approvedBaseline(reportFor(counts(1, 0)));
      await writeBaselineFile(path, baseline);
      const text = await readFile(path, "utf8");
      expect(text.endsWith("\n")).toBe(true);
      const parsed = parseBaselineJson(text, path);
      expect(parsed.ok).toBe(true);
      const leftovers = (await readdir(dirname(path))).filter((name) => name.includes(".tmp."));
      expect(leftovers).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("removes the temp file when the final rename fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-write-fail-"));
    try {
      const path = join(dir, "baselines", "primary-v1.json");
      await mkdir(path, { recursive: true });
      const baseline = approvedBaseline(reportFor(counts(1, 0)));
      await expect(writeBaselineFile(path, baseline)).rejects.toThrow();
      const leftovers = (await readdir(dirname(path))).filter((name) => name.includes(".tmp."));
      expect(leftovers).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("pins the public exit codes", () => {
    expect(BASELINE_EXIT_CODES).toEqual({ pass: 0, fail: 1, usage: 2, notEvaluated: 3 });
  });
});

describe("baseline candidate reports", () => {
  test("parses and gates a report with a convention raw category", () => {
    const report = reportFor([bugCaseWithConventionFinding("case-bug"), cleanCase("case-clean")]);
    expect(report.categories.raw.map((entry) => entry.category)).toContain("convention");
    const parsed = parseCandidateReportJson(renderScoreReportJson(report));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const baseline = approvedBaseline(parsed.value);
    expect(baseline.categories.raw.map((entry) => entry.category)).toEqual(["bug"]);
    expect(compare(parsed.value, baseline).verdict).toBe("pass");
  });

  test("rejects case counts that disagree with the case list", () => {
    const report = reportFor(counts(1, 0));
    const tampered = JSON.parse(renderScoreReportJson(report)) as { caseCounts: { total: number } };
    tampered.caseCounts.total = 3;
    expect(parseCandidateReportJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects case ids that disagree with the cases array", () => {
    const report = reportFor(counts(1, 0));
    const tampered = JSON.parse(renderScoreReportJson(report)) as { caseIds: string[] };
    tampered.caseIds = ["case-bug", "case-other"];
    expect(parseCandidateReportJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("rejects category totals that disagree with the headline counts", () => {
    const report = reportFor(counts(1, 0));
    const tampered = JSON.parse(renderScoreReportJson(report)) as { categories: { raw: unknown[] } };
    tampered.categories.raw = [];
    expect(parseCandidateReportJson(JSON.stringify(tampered)).ok).toBe(false);
  });

  test("records a redacted resolved config summary in the baseline", () => {
    const summary = summarizeResolvedConfig(
      ConfigFileSchema.parse({
        ignore: { paths: ["**/private/**"] },
        rules: [{ id: "rule-1", kind: "architecture", text: "internal rule text" }],
      }),
    );
    const report = reportFor(counts(1, 0), { identity: { ...IDENTITY, resolvedConfig: summary } });
    const baseline = approvedBaseline(report);
    expect(baseline.identity.resolvedConfig.ruleCount).toBe(1);
    expect(baseline.identity.resolvedConfig.ignorePathCount).toBeGreaterThan(1);
    const serialized = canonicalJson(baseline);
    expect(serialized).not.toContain("internal rule text");
    expect(serialized).not.toContain("private");
  });

  test("refuses a report without the resolved config summary", () => {
    const report = reportFor(counts(1, 0), { identity: { ...IDENTITY, resolvedConfig: null } });
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("identity_incomplete");
  });
});

describe("baseline gates", () => {
  test("passes at the 0.80 floor with equal baseline", () => {
    const report = reportFor(counts(8, 2));
    const baseline = approvedBaseline(report);
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("pass");
    expect(evaluation.exitCode).toBe(0);
    expect(evaluation.reasons).toEqual([]);
    expect(evaluation.gates.map((gate) => [gate.gate, gate.passed])).toEqual([
      ["coverage_complete", true],
      ["clean_zero_raw_findings", true],
      ["accepted_precision_floor", true],
      ["accepted_precision_no_regression", true],
    ]);
    expect(evaluation.deltas?.bugAcceptedPrecision).toEqual({ baseline: 0.8, candidate: 0.8, delta: 0 });
    const bugCategory = evaluation.deltas?.categories.find((entry) => entry.category === "bug");
    expect(bugCategory?.acceptedPrecision).toEqual({ baseline: 0.8, candidate: 0.8, delta: 0 });
  });

  test("records a below-floor snapshot that still fails the gate", () => {
    const report = reportFor(counts(7, 3));
    // Update records the measured snapshot for delta tracking; it never implies a pass.
    const baseline = approvedBaseline(report);
    expect(baseline.metrics.bugCases.accepted.precision).toBe(0.7);
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("fail");
    expect(evaluation.exitCode).toBe(1);
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["precision_floor_unmet"]);
  });

  test("fails on a raw finding in a clean case", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const report = reportFor([bugCase("case-bug", 1, 0), cleanCase("case-clean", 1)]);
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("fail");
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["clean_raw_findings"]);
  });

  test("fails accepted precision regression against the baseline", () => {
    const baseline = approvedBaseline(reportFor(counts(9, 1)));
    const report = reportFor(counts(17, 3));
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("fail");
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["precision_regression"]);
    const floor = evaluation.gates.find((gate) => gate.gate === "accepted_precision_floor");
    expect(floor?.passed).toBe(true);
    expect(evaluation.deltas?.bugAcceptedPrecision.baseline).toBe(0.9);
    expect(evaluation.deltas?.bugAcceptedPrecision.candidate).toBe(0.85);
    expect(evaluation.deltas?.bugAcceptedPrecision.delta).toBeCloseTo(-0.05, 10);
  });

  test("treats an undefined precision as a failure", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const report = reportFor([bugCase("case-bug", 0, 0, 1), cleanCase("case-clean")]);
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("fail");
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["precision_unknown", "precision_unknown"]);
  });

  test("is ineligible when coverage is incomplete", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const incomplete: ScoreCaseInput = {
      ...bugCase("case-bug", 1, 0),
      status: "failed",
      code: "case_timeout",
      artifact: null,
    };
    const report = reportFor([incomplete, cleanCase("case-clean")]);
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("ineligible");
    expect(evaluation.exitCode).toBe(3);
    expect(evaluation.reasons.map((reason) => reason.code)).toContain("coverage_incomplete");
  });

  test("is ineligible for a partial corpus", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const report = reportFor(counts(1, 0), { partialCorpus: true });
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("ineligible");
    expect(evaluation.reasons.map((reason) => reason.code)).toContain("candidate_partial");
  });

  test("is ineligible when the current corpus is not suiteReady", () => {
    const report = reportFor(counts(1, 0));
    const baseline = approvedBaseline(report);
    const evaluation = compare(report, baseline, { suiteReady: false });
    expect(evaluation.verdict).toBe("ineligible");
    expect(evaluation.reasons.map((reason) => reason.code)).toContain("suite_not_ready");
  });

  test("is ineligible when the candidate is stale against the current corpus", () => {
    const report = reportFor(counts(1, 0));
    const baseline = approvedBaseline(report);
    const evaluation = compare(report, baseline, { currentCorpusHash: "b".repeat(64) });
    expect(evaluation.verdict).toBe("ineligible");
    expect(evaluation.reasons.map((reason) => reason.code)).toContain("candidate_stale_corpus");
  });
});

describe("baseline pending and drift", () => {
  test("is baseline-pending when the baseline is missing", () => {
    const report = reportFor(counts(1, 0));
    const evaluation = compare(report, null, {
      baselineProblem: { code: "baseline_missing", message: "missing" },
    });
    expect(evaluation.verdict).toBe("baseline_pending");
    expect(evaluation.baselineStatus).toBe("missing");
    expect(evaluation.exitCode).toBe(3);
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["baseline_missing"]);
    expect(evaluation.deltas).toBeNull();
  });

  test("is baseline-pending for a pending stub", () => {
    const report = reportFor(counts(1, 0));
    const baseline: BaselineFile = {
      schemaVersion: BASELINE_SCHEMA_VERSION,
      suiteId: "primary-v1",
      status: "pending",
      reason: "Awaiting owner review.",
    };
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("baseline_pending");
    expect(evaluation.baselineStatus).toBe("pending");
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["baseline_pending"]);
  });

  test("rejects an invalid baseline as ineligible, never as a pass", () => {
    const report = reportFor(counts(1, 0));
    const evaluation = compare(report, null, {
      baselineProblem: { code: "baseline_invalid_schema", message: "bad baseline" },
    });
    expect(evaluation.verdict).toBe("ineligible");
    expect(evaluation.baselineStatus).toBe("invalid");
    expect(evaluation.exitCode).toBe(3);
  });

  test("marks corpus hash drift as materially changed", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const report = reportFor(counts(1, 0), { corpusHash: "b".repeat(64) });
    const evaluation = compare(report, baseline, { currentCorpusHash: report.corpusHash });
    expect(evaluation.verdict).toBe("materially_changed");
    expect(evaluation.exitCode).toBe(3);
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["corpus_hash_mismatch"]);
    expect(evaluation.deltas).toBeNull();
  });

  test("marks case id drift as materially changed", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const report = reportFor([bugCase("case-other", 1, 0), cleanCase("case-clean")]);
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("materially_changed");
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["case_ids_mismatch"]);
    expect(evaluation.caseIds.missing).toEqual(["case-bug"]);
    expect(evaluation.caseIds.extra).toEqual(["case-other"]);
  });

  test("marks model identity drift as materially changed", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const report = reportFor(counts(1, 0), { identity: { ...IDENTITY, model: "other-model" } });
    const evaluation = compare(report, baseline);
    expect(evaluation.verdict).toBe("materially_changed");
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["identity_mismatch"]);
    expect(evaluation.identity.mismatchedFields).toEqual(["model"]);
  });

  test("marks scorer version drift as materially changed", () => {
    const baseline = approvedBaseline(reportFor(counts(1, 0)));
    const report = reportFor(counts(1, 0));
    const drifted: BaselineCandidateReport = {
      ...report,
      scorerVersion: 2,
      identity: { ...report.identity, scorerVersion: 2 },
    };
    const evaluation = compare(drifted, baseline);
    expect(evaluation.verdict).toBe("materially_changed");
    expect(evaluation.reasons.map((reason) => reason.code)).toEqual(["identity_mismatch"]);
  });
});

describe("baseline updates", () => {
  test("refuses a subset run", () => {
    const report = reportFor(counts(1, 0), { partialCorpus: true });
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("candidate_partial");
  });

  test("refuses incomplete coverage", () => {
    const report = reportFor([
      { ...bugCase("case-bug", 1, 0), status: "failed", code: "case_timeout", artifact: null },
      cleanCase("case-clean"),
    ]);
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("candidate_incomplete");
  });

  test("refuses pending gold review", () => {
    const report = reportFor([{ ...bugCase("case-bug", 1, 0), goldReview: "pending" }, cleanCase("case-clean")]);
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("gold_pending");
  });

  test("refuses missing headline metrics", () => {
    const report = reportFor([bugCase("case-bug", 0, 0, 1), cleanCase("case-clean")]);
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("metrics_incomplete");
  });

  test("refuses incomplete identity metrics", () => {
    const report = reportFor(counts(1, 0), { identity: { ...IDENTITY, model: null } });
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("identity_incomplete");
  });

  test("refuses a stale candidate corpus", () => {
    const report = reportFor(counts(1, 0));
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: "b".repeat(64),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("candidate_stale_corpus");
  });

  test("refuses a scorer version mismatch", () => {
    const report = reportFor(counts(1, 0));
    const drifted: BaselineCandidateReport = {
      ...report,
      scorerVersion: 2,
      identity: { ...report.identity, scorerVersion: 2 },
    };
    const result = buildApprovedBaseline(drifted, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: drifted.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("scorer_version_mismatch");
  });

  test("refuses blank approval metadata", () => {
    const report = reportFor(counts(1, 0));
    const result = buildApprovedBaseline(report, {
      reviewedBy: "   ",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.map((reason) => reason.code)).toContain("approval_incomplete");
  });

  test("writes an approved baseline from a complete adjudicated run", () => {
    const report = reportFor(counts(1, 0));
    const baseline = approvedBaseline(report, { reviewedBy: "reviewer" });
    expect(baseline.status).toBe("approved");
    expect(baseline.suiteReady).toBe(true);
    expect(baseline.partialCorpus).toBe(false);
    expect(baseline.corpusHash).toBe(CORPUS_HASH);
    expect(baseline.caseIds).toEqual(["case-bug", "case-clean"]);
    expect(baseline.approval.reviewedBy).toBe("reviewer");
    expect(baseline.metrics.bugCases.accepted.precision).toBe(1);
  });

  test("aggregates every refusal reason instead of stopping at the first", () => {
    const report = reportFor(counts(1, 0), {
      partialCorpus: true,
      identity: { ...IDENTITY, resolvedConfig: null },
    });
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: false,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const codes = result.reasons.map((reason) => reason.code);
    expect(codes).toEqual(expect.arrayContaining(["suite_not_ready", "candidate_partial", "identity_incomplete"]));
    expect(result.reasons.some((reason) => reason.message.includes("resolvedConfig"))).toBe(true);
  });

  test("refuses a candidate that fails the approved baseline schema", () => {
    const report: BaselineCandidateReport = { ...reportFor(counts(1, 0)), caseIds: ["BAD", "IDS"] };
    const result = buildApprovedBaseline(report, {
      reviewedBy: "owner",
      reviewedAt: "2026-02-01T00:00:00.000Z",
      notes: "review",
      suiteReady: true,
      currentCorpusHash: report.corpusHash,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.every((reason) => reason.code === "baseline_invalid_schema")).toBe(true);
    expect(result.reasons.some((reason) => reason.message.includes("caseIds"))).toBe(true);
  });
});

describe("baseline update refusal exit codes", () => {
  test("maps ineligible evidence to notEvaluated", () => {
    expect(refusalExitCode([{ code: "suite_not_ready", message: "" }])).toBe(3);
    expect(refusalExitCode([{ code: "candidate_partial", message: "" }])).toBe(3);
    expect(refusalExitCode([{ code: "gold_pending", message: "" }])).toBe(3);
  });

  test("maps a defective report or approval to fail", () => {
    expect(refusalExitCode([{ code: "identity_incomplete", message: "" }])).toBe(1);
    expect(refusalExitCode([{ code: "approval_incomplete", message: "" }])).toBe(1);
    expect(refusalExitCode([{ code: "baseline_invalid_schema", message: "" }])).toBe(1);
  });

  test("prefers notEvaluated when reasons mix both classes", () => {
    expect(
      refusalExitCode([
        { code: "candidate_partial", message: "" },
        { code: "approval_incomplete", message: "" },
      ]),
    ).toBe(3);
  });
});

async function silently(run: () => Promise<number>): Promise<number> {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    return await run();
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

/** Pins `CI` for the duration; local-path tests must not inherit the runner's `CI=true`. */
async function withCi<T>(value: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.CI;
  process.env.CI = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
}

describe("baseline CLI", () => {
  test("returns the usage exit code without a report", async () => {
    const exitCode = await silently(() => runBaselineCli(["compare"]));
    expect(exitCode).toBe(2);
  });

  test("reports baseline-pending with exit 3 when no baseline file exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-cli-"));
    try {
      const reportPath = join(dir, "score.json");
      await writeFile(reportPath, renderScoreReportJson(reportFor(counts(1, 0))), "utf8");
      const missingBaseline = join(dir, "primary-v1.json");
      const exitCode = await silently(() =>
        runBaselineCli(["compare", "--report", reportPath, "--baseline", missingBaseline]),
      );
      expect(exitCode).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses an update against a suite that is not ready", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-update-"));
    try {
      const reportPath = join(dir, "score.json");
      const outPath = join(dir, "primary-v1.json");
      await writeFile(reportPath, renderScoreReportJson(reportFor(counts(1, 0))), "utf8");
      const exitCode = await withCi("0", () =>
        silently(() =>
          runBaselineCli([
            "update",
            "--report",
            reportPath,
            "--out",
            outPath,
            "--reviewed-by",
            "owner",
            "--notes",
            "review",
          ]),
        ),
      );
      expect(exitCode).toBe(3);
      let wrote = true;
      try {
        await access(outPath);
      } catch {
        wrote = false;
      }
      expect(wrote).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses blank approval metadata without writing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-update-blank-"));
    try {
      const reportPath = join(dir, "score.json");
      const outPath = join(dir, "primary-v1.json");
      await writeFile(reportPath, renderScoreReportJson(reportFor(counts(1, 0))), "utf8");
      const errors: string[] = [];
      const log = spyOn(console, "log").mockImplementation(() => {});
      const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      });
      let exitCode = -1;
      try {
        exitCode = await withCi("0", () =>
          runBaselineCli([
            "update",
            "--report",
            reportPath,
            "--out",
            outPath,
            "--root",
            dir,
            "--reviewed-by",
            "   ",
            "--notes",
            "review",
          ]),
        );
      } finally {
        log.mockRestore();
        error.mockRestore();
      }
      expect(exitCode).toBe(3);
      expect(errors.join("\n")).toContain("approval_incomplete");
      let wrote = true;
      try {
        await access(outPath);
      } catch {
        wrote = false;
      }
      expect(wrote).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses update mode in CI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-update-ci-"));
    try {
      const reportPath = join(dir, "score.json");
      const outPath = join(dir, "primary-v1.json");
      await writeFile(reportPath, renderScoreReportJson(reportFor(counts(1, 0))), "utf8");
      const exitCode = await withCi("true", () =>
        silently(() =>
          runBaselineCli([
            "update",
            "--report",
            reportPath,
            "--out",
            outPath,
            "--reviewed-by",
            "owner",
            "--notes",
            "review",
          ]),
        ),
      );
      expect(exitCode).toBe(2);
      let wrote = true;
      try {
        await access(outPath);
      } catch {
        wrote = false;
      }
      expect(wrote).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const value of ["0", "false", ""]) {
    test(`treats CI=${JSON.stringify(value)} as a local override`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "codebleach-baseline-update-local-"));
      try {
        const reportPath = join(dir, "score.json");
        const outPath = join(dir, "primary-v1.json");
        await writeFile(reportPath, renderScoreReportJson(reportFor(counts(1, 0))), "utf8");
        const exitCode = await withCi(value, () =>
          silently(() =>
            runBaselineCli([
              "update",
              "--report",
              reportPath,
              "--out",
              outPath,
              "--root",
              dir,
              "--reviewed-by",
              "owner",
              "--notes",
              "review",
            ]),
          ),
        );
        // The empty root has no manifest, so the local run reaches the corpus
        // gate (exit 3) instead of the CI refusal (exit 2).
        expect(exitCode).toBe(3);
        let wrote = true;
        try {
          await access(outPath);
        } catch {
          wrote = false;
        }
        expect(wrote).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
