import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { LANGUAGES } from "../src/config/schema.ts";
import { SeveritySchema } from "../src/types/finding.ts";
import { canonicalJson, compareText } from "./canonical.ts";
import {
  type CategoryMetrics,
  type CleanMetrics,
  type PopulationMetrics,
  type ResolvedConfigSummary,
  SCORE_REPORT_SCHEMA_VERSION,
  SCORER_VERSION,
} from "./score.ts";
import { CASE_ID_PATTERN, EVAL_SUITE_ID, PRIMARY_CATEGORIES, type PrimaryCategory, RUN_ID_PATTERN } from "./types.ts";
import { validateCorpus } from "./validate.ts";

// ADR 0047 D7: baseline schema 1, exact 4/5 accepted-precision floor,
// cross-multiplied comparisons, and a distinct non-pass exit for pending/ineligible.
export const BASELINE_SCHEMA_VERSION = 1 as const;
/** Single source for the floor; the gate cross-multiplies the exact fraction. */
export const BASELINE_PRECISION_FLOOR = { numerator: 4, denominator: 5 } as const;
export const BASELINE_EXIT_CODES = {
  pass: 0,
  fail: 1,
  usage: 2,
  notEvaluated: 3,
} as const;

const BASELINE_FILENAME = "primary-v1.json";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

const NonNegativeInteger = z.number().int().min(0);
const NullableRate = z.number().min(0).max(1).nullable();
const Sha256Schema = z.string().regex(SHA256_PATTERN, "must be 64 lowercase hex characters");
const CommitSchema = z.string().regex(COMMIT_PATTERN, "must be 40 lowercase hex characters").nullable();

export type BaselineVerdict = "pass" | "fail" | "baseline_pending" | "ineligible" | "materially_changed";

export type BaselineGateCode =
  | "coverage_complete"
  | "clean_zero_raw_findings"
  | "accepted_precision_floor"
  | "accepted_precision_no_regression";

export type BaselineReasonCode =
  | "baseline_missing"
  | "baseline_pending"
  | "baseline_read_failed"
  | "baseline_invalid_json"
  | "baseline_invalid_schema"
  | "candidate_empty"
  | "candidate_partial"
  | "candidate_incomplete"
  | "candidate_stale_corpus"
  | "suite_not_ready"
  | "coverage_incomplete"
  | "clean_raw_findings"
  | "precision_floor_unmet"
  | "precision_unknown"
  | "precision_regression"
  | "corpus_hash_mismatch"
  | "case_ids_mismatch"
  | "identity_mismatch"
  | "identity_incomplete"
  | "gold_pending"
  | "metrics_incomplete"
  | "scorer_version_mismatch"
  | "approval_incomplete";

export type BaselineLoadCode =
  | "baseline_missing"
  | "baseline_read_failed"
  | "baseline_invalid_json"
  | "baseline_invalid_schema";

export interface BaselineReason {
  readonly code: BaselineReasonCode;
  readonly message: string;
}

export interface BaselineGate {
  readonly gate: BaselineGateCode;
  readonly passed: boolean;
  readonly reason: BaselineReason | null;
}

export interface BaselineCoverage {
  readonly total: number;
  readonly complete: number;
  readonly scored: number;
  readonly incomplete: readonly { readonly caseId: string; readonly status: string; readonly code: string }[];
  readonly partialCorpus: boolean;
}

export interface BaselineIdentityComparison {
  readonly matches: boolean;
  readonly mismatchedFields: readonly string[];
  readonly incompleteFields: readonly string[];
}

export interface BaselineCorpusComparison {
  readonly matches: boolean;
  readonly baselineHash: string | null;
  readonly candidateHash: string | null;
}

export interface BaselineCaseIdComparison {
  readonly matches: boolean;
  readonly missing: readonly string[];
  readonly extra: readonly string[];
}

export interface BaselineMetricDelta {
  readonly baseline: number | null;
  readonly candidate: number | null;
  readonly delta: number | null;
}

export interface BaselineCategoryDelta {
  readonly category: string;
  readonly acceptedPrecision: BaselineMetricDelta;
  readonly acceptedRecall: BaselineMetricDelta;
}

export interface BaselineDeltas {
  readonly bugRawPrecision: BaselineMetricDelta;
  readonly bugAcceptedPrecision: BaselineMetricDelta;
  readonly bugRawRecall: BaselineMetricDelta;
  readonly bugAcceptedRecall: BaselineMetricDelta;
  readonly bugRawDuplicateRate: BaselineMetricDelta;
  readonly bugAcceptedDuplicateRate: BaselineMetricDelta;
  readonly cleanRawFindings: BaselineMetricDelta;
  readonly tokensTotal: BaselineMetricDelta;
  readonly costUsd: BaselineMetricDelta;
  readonly latencyP50Ms: BaselineMetricDelta;
  readonly latencyP95Ms: BaselineMetricDelta;
  readonly categories: readonly BaselineCategoryDelta[];
}

export interface BaselineEvaluation {
  readonly baselineSchemaVersion: typeof BASELINE_SCHEMA_VERSION;
  readonly baselineStatus: "approved" | "pending" | "missing" | "invalid";
  readonly verdict: BaselineVerdict;
  readonly exitCode: number;
  readonly reasons: readonly BaselineReason[];
  readonly gates: readonly BaselineGate[];
  readonly coverage: BaselineCoverage;
  readonly identity: BaselineIdentityComparison;
  readonly corpus: BaselineCorpusComparison;
  readonly caseIds: BaselineCaseIdComparison;
  readonly deltas: BaselineDeltas | null;
}

export interface BaselineLoadProblem {
  readonly code: BaselineLoadCode;
  readonly message: string;
}

export interface BaselineIssue {
  readonly code: "baseline_invalid_json" | "baseline_invalid_schema";
  readonly path: string;
  readonly message: string;
}

export type BaselineParseResult =
  | { readonly ok: true; readonly value: BaselineFile }
  | { readonly ok: false; readonly issues: readonly BaselineIssue[] };

export type BaselineLoadResult =
  | { readonly ok: true; readonly value: BaselineFile }
  | { readonly ok: false; readonly code: BaselineLoadCode; readonly message: string };

/** Subset of `EvalScoreReport` needed for baseline comparison and updates. */
export interface BaselineCandidateReport {
  readonly reportSchemaVersion: number;
  readonly scorerVersion: number;
  readonly runId: string;
  readonly generatedAt: string;
  readonly codebleachCommit: string | null;
  readonly suiteId: string;
  readonly corpusHash: string | null;
  readonly caseIds: readonly string[];
  readonly partialCorpus: boolean;
  readonly identity: {
    readonly provider: string | null;
    readonly model: string | null;
    readonly promptVersion: string | null;
    readonly promptHash: string | null;
    readonly configHash: string | null;
    readonly rawOutputSchemaVersion: number | null;
    readonly scorerVersion: number;
    readonly resolvedConfig: ResolvedConfigSummary | null;
  };
  readonly caseCounts: {
    readonly total: number;
    readonly complete: number;
    readonly scored: number;
  };
  readonly incompleteCases: readonly {
    readonly caseId: string;
    readonly status: string;
    readonly code: string;
  }[];
  readonly metrics: {
    readonly bugCases: {
      readonly raw: PopulationMetrics;
      readonly accepted: PopulationMetrics;
    };
  };
  readonly categories: {
    readonly raw: readonly CategoryMetrics[];
    readonly accepted: readonly CategoryMetrics[];
  };
  readonly clean: CleanMetrics;
  readonly usage: {
    readonly casesWithUsage: number;
    readonly units: {
      readonly submitted: number | null;
      readonly reviewed: number | null;
      readonly failed: number | null;
    };
    readonly requests: number | null;
    readonly retries: number | null;
    readonly repairRequests: number | null;
    readonly tokens: {
      readonly input: { readonly total: number | null };
      readonly output: { readonly total: number | null };
      readonly reasoning: { readonly total: number | null };
      readonly total: { readonly total: number | null };
    };
    readonly cost: {
      readonly subtotalUsd: number | null;
      readonly totalUsd: number | null;
      readonly complete: boolean;
    };
  };
  readonly latency: {
    readonly wallClock: { readonly cases: number; readonly p50Ms: number | null; readonly p95Ms: number | null };
  };
  readonly cases: readonly {
    readonly caseId: string;
    readonly kind: "historical-bug" | "synthetic-bug" | "clean";
    readonly goldReview: "pending" | "adjudicated";
    readonly status: "complete" | "failed" | "ineligible" | "pending" | "not-run";
    readonly scored: boolean;
  }[];
}

export interface BaselineCompareInput {
  readonly report: BaselineCandidateReport;
  readonly baseline: BaselineFile | null;
  readonly baselineProblem: BaselineLoadProblem | null;
  readonly suiteReady: boolean;
  readonly currentCorpusHash: string | null;
}

export interface BaselineApprovalInput {
  readonly reviewedBy: string;
  readonly reviewedAt: string;
  readonly notes: string;
  readonly suiteReady: boolean;
  readonly currentCorpusHash: string | null;
}

export type BaselineBuildResult =
  | { readonly ok: true; readonly value: ApprovedBaseline }
  | { readonly ok: false; readonly reasons: readonly BaselineReason[] };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ratioOrNull(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function averageF1OrNull(precision: number | null, recall: number | null): number | null {
  if (precision === null || recall === null || precision + recall === 0) return null;
  return (2 * precision * recall) / (precision + recall);
}

function sameRate(actual: number | null, expected: number | null): boolean {
  if (actual === null || expected === null) return actual === expected;
  return Math.abs(actual - expected) <= 1e-9;
}

interface IssueSink {
  push(issue: { code: "custom"; message: string; input: unknown; path?: PropertyKey[] }): void;
}

function pushIssue(issues: IssueSink, message: string, input: unknown, path?: PropertyKey[]): void {
  issues.push(path === undefined ? { code: "custom", message, input } : { code: "custom", message, input, path });
}

const PopulationMetricsSchema = z
  .strictObject({
    caseCount: NonNegativeInteger,
    expected: NonNegativeInteger,
    predicted: NonNegativeInteger,
    truePositives: NonNegativeInteger,
    falsePositives: NonNegativeInteger,
    falseNegatives: NonNegativeInteger,
    duplicates: NonNegativeInteger,
    precision: NullableRate,
    recall: NullableRate,
    f1: NullableRate,
    duplicateRate: NullableRate,
    lineDistance: NonNegativeInteger,
  })
  .check((ctx) => {
    const value = ctx.value;
    if (value.expected !== value.truePositives + value.falseNegatives) {
      pushIssue(ctx.issues, "expected must equal truePositives + falseNegatives", value.expected, ["expected"]);
    }
    if (value.predicted !== value.truePositives + value.falsePositives) {
      pushIssue(ctx.issues, "predicted must equal truePositives + falsePositives", value.predicted, ["predicted"]);
    }
    if (value.duplicates > value.falsePositives) {
      pushIssue(ctx.issues, "duplicates cannot exceed falsePositives", value.duplicates, ["duplicates"]);
    }
    const precision = ratioOrNull(value.truePositives, value.truePositives + value.falsePositives);
    const recall = ratioOrNull(value.truePositives, value.truePositives + value.falseNegatives);
    if (!sameRate(value.precision, precision)) {
      pushIssue(ctx.issues, "precision does not match the confusion counts", value.precision, ["precision"]);
    }
    if (!sameRate(value.recall, recall)) {
      pushIssue(ctx.issues, "recall does not match the confusion counts", value.recall, ["recall"]);
    }
    if (!sameRate(value.f1, averageF1OrNull(precision, recall))) {
      pushIssue(ctx.issues, "f1 does not match precision and recall", value.f1, ["f1"]);
    }
    const duplicateRate = ratioOrNull(value.duplicates, value.truePositives + value.falsePositives);
    if (!sameRate(value.duplicateRate, duplicateRate)) {
      pushIssue(ctx.issues, "duplicateRate does not match duplicates and predictions", value.duplicateRate, [
        "duplicateRate",
      ]);
    }
  });

interface CategoryRateFields {
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly f1: number | null;
}

function checkCategoryRates(value: CategoryRateFields, issues: IssueSink): void {
  const precision = ratioOrNull(value.truePositives, value.truePositives + value.falsePositives);
  const recall = ratioOrNull(value.truePositives, value.truePositives + value.falseNegatives);
  if (!sameRate(value.precision, precision)) {
    pushIssue(issues, "precision does not match the category counts", value.precision, ["precision"]);
  }
  if (!sameRate(value.recall, recall)) {
    pushIssue(issues, "recall does not match the category counts", value.recall, ["recall"]);
  }
  if (!sameRate(value.f1, averageF1OrNull(precision, recall))) {
    pushIssue(issues, "f1 does not match precision and recall", value.f1, ["f1"]);
  }
}

const CategoryMetricsSchema = z
  .strictObject({
    category: z.enum(PRIMARY_CATEGORIES),
    truePositives: NonNegativeInteger,
    falsePositives: NonNegativeInteger,
    falseNegatives: NonNegativeInteger,
    precision: NullableRate,
    recall: NullableRate,
    f1: NullableRate,
  })
  .check((ctx) => checkCategoryRates(ctx.value, ctx.issues));

// Candidate reports are produced by the production scorer, which emits a row
// for every production CategorySchema value (including `convention`). Baseline
// projection drops non-primary rows later; the candidate parse must not fail.
const CandidateCategoryMetricsSchema = z
  .strictObject({
    category: z.string().min(1).max(100),
    truePositives: NonNegativeInteger,
    falsePositives: NonNegativeInteger,
    falseNegatives: NonNegativeInteger,
    precision: NullableRate,
    recall: NullableRate,
    f1: NullableRate,
  })
  .check((ctx) => checkCategoryRates(ctx.value, ctx.issues));

function checkSortedCategories(entries: readonly { readonly category: string }[], issues: IssueSink): void {
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1];
    const current = entries[index];
    if (previous === undefined || current === undefined) continue;
    if (current.category <= previous.category) {
      pushIssue(issues, "category rows must be unique and sorted by category", current.category, [index, "category"]);
    }
  }
}

const CleanMetricsSchema = z
  .strictObject({
    caseCount: NonNegativeInteger,
    adjudicatedCaseCount: NonNegativeInteger,
    casesWithRawFindings: NonNegativeInteger,
    adjudicatedCasesWithRawFindings: NonNegativeInteger,
    rawFindingCasePercent: z.number().min(0).max(100).nullable(),
    adjudicatedRawFindingCasePercent: z.number().min(0).max(100).nullable(),
    totalRawFindings: NonNegativeInteger,
    totalAcceptedFindings: NonNegativeInteger,
  })
  .check((ctx) => {
    const value = ctx.value;
    if (value.adjudicatedCaseCount > value.caseCount) {
      pushIssue(ctx.issues, "adjudicatedCaseCount cannot exceed caseCount", value.adjudicatedCaseCount, [
        "adjudicatedCaseCount",
      ]);
    }
    if (value.casesWithRawFindings > value.caseCount) {
      pushIssue(ctx.issues, "casesWithRawFindings cannot exceed caseCount", value.casesWithRawFindings, [
        "casesWithRawFindings",
      ]);
    }
    if (value.adjudicatedCasesWithRawFindings > value.adjudicatedCaseCount) {
      pushIssue(
        ctx.issues,
        "adjudicatedCasesWithRawFindings cannot exceed adjudicatedCaseCount",
        value.adjudicatedCasesWithRawFindings,
        ["adjudicatedCasesWithRawFindings"],
      );
    }
    if (value.totalRawFindings < value.casesWithRawFindings) {
      pushIssue(ctx.issues, "totalRawFindings cannot be less than casesWithRawFindings", value.totalRawFindings, [
        "totalRawFindings",
      ]);
    }
    if (value.totalAcceptedFindings > value.totalRawFindings) {
      pushIssue(ctx.issues, "totalAcceptedFindings cannot exceed totalRawFindings", value.totalAcceptedFindings, [
        "totalAcceptedFindings",
      ]);
    }
    if (!sameRate(value.rawFindingCasePercent, ratioOrNull(value.casesWithRawFindings * 100, value.caseCount))) {
      pushIssue(ctx.issues, "rawFindingCasePercent does not match the case counts", value.rawFindingCasePercent, [
        "rawFindingCasePercent",
      ]);
    }
    if (
      !sameRate(
        value.adjudicatedRawFindingCasePercent,
        ratioOrNull(value.adjudicatedCasesWithRawFindings * 100, value.adjudicatedCaseCount),
      )
    ) {
      pushIssue(
        ctx.issues,
        "adjudicatedRawFindingCasePercent does not match the adjudicated case counts",
        value.adjudicatedRawFindingCasePercent,
        ["adjudicatedRawFindingCasePercent"],
      );
    }
  });

const CategoriesSchema = z
  .strictObject({
    raw: z.array(CategoryMetricsSchema),
    accepted: z.array(CategoryMetricsSchema),
  })
  .check((ctx) => {
    checkSortedCategories(ctx.value.raw, ctx.issues);
    checkSortedCategories(ctx.value.accepted, ctx.issues);
  });

const UsageSchema = z.strictObject({
  casesWithUsage: NonNegativeInteger,
  units: z.strictObject({
    submitted: NonNegativeInteger.nullable(),
    reviewed: NonNegativeInteger.nullable(),
    failed: NonNegativeInteger.nullable(),
  }),
  requests: NonNegativeInteger.nullable(),
  retries: NonNegativeInteger.nullable(),
  repairRequests: NonNegativeInteger.nullable(),
  tokens: z.strictObject({
    input: NonNegativeInteger.nullable(),
    output: NonNegativeInteger.nullable(),
    reasoning: NonNegativeInteger.nullable(),
    total: NonNegativeInteger.nullable(),
  }),
  cost: z
    .strictObject({
      subtotalUsd: z.number().min(0).nullable(),
      totalUsd: z.number().min(0).nullable(),
      complete: z.boolean(),
    })
    .check((ctx) => {
      if (ctx.value.complete && ctx.value.totalUsd === null) {
        pushIssue(ctx.issues, "a complete cost total requires totalUsd", ctx.value.totalUsd, ["totalUsd"]);
      }
      if (!ctx.value.complete && ctx.value.totalUsd !== null) {
        pushIssue(ctx.issues, "totalUsd requires complete cost coverage", ctx.value.totalUsd, ["totalUsd"]);
      }
    }),
});

const LatencySchema = z
  .strictObject({
    cases: NonNegativeInteger,
    p50Ms: z.number().min(0).nullable(),
    p95Ms: z.number().min(0).nullable(),
  })
  .check((ctx) => {
    const value = ctx.value;
    if (value.cases === 0 && (value.p50Ms !== null || value.p95Ms !== null)) {
      pushIssue(ctx.issues, "empty latency populations must report null percentiles", value.cases, ["cases"]);
    }
    if (value.cases > 0 && (value.p50Ms === null || value.p95Ms === null)) {
      pushIssue(ctx.issues, "non-empty latency populations must report percentiles", value.cases, ["cases"]);
    }
    if (value.p50Ms !== null && value.p95Ms !== null && value.p50Ms > value.p95Ms) {
      pushIssue(ctx.issues, "p50Ms cannot exceed p95Ms", value.p50Ms, ["p50Ms"]);
    }
  });

// ADR 0047 D7 addendum 2026-12-09: allowlisted, non-secret resolved config
// values recorded beside configHash. Rule prose, globs, paths, and credentials
// never enter this shape. Severity and language are pinned to the config enums
// so the summary cannot carry free text.
const ResolvedConfigSummarySchema = z.strictObject({
  reviewEnabled: z.boolean(),
  categories: z.strictObject({
    bugs: z.boolean(),
    security: z.boolean(),
    performance: z.boolean(),
    concurrency: z.boolean(),
  }),
  severityThreshold: SeveritySchema,
  confidenceThreshold: z.number().min(0).max(1),
  maxFindings: z.number().int().positive(),
  maxChangedLinesPerFile: z.number().int().positive(),
  maxFileSizeKb: z.number().int().positive(),
  maxRunTimeMs: z.number().int().positive(),
  maxParseTimeMs: z.number().int().positive(),
  maxTotalParseTimeMs: z.number().int().positive(),
  maxTokensPerUnit: z.number().int().positive(),
  requestTimeoutMs: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  maxRetries: z.number().int().min(0),
  maxConcurrentRequests: z.number().int().positive(),
  maxReviewUnitInputTokens: z.number().int().positive(),
  reviewTimeoutMs: z.number().int().positive(),
  // Mirrors supportedLanguages (src/context/language.ts) through the config enum.
  language: z.enum(LANGUAGES),
  ruleCount: NonNegativeInteger,
  pathOverrideCount: NonNegativeInteger,
  ignorePathCount: NonNegativeInteger,
});

const IdentitySchema = z.strictObject({
  provider: z.string().min(1).max(100),
  model: z.string().min(1).max(200),
  promptVersion: z.string().min(1).max(100),
  promptHash: z.string().min(1).max(200),
  configHash: Sha256Schema,
  rawOutputSchemaVersion: z.number().int().min(1),
  scorerVersion: z.number().int().min(1),
  resolvedConfig: ResolvedConfigSummarySchema,
});

const ApprovalSchema = z.strictObject({
  reviewedBy: z.string().trim().min(1).max(200),
  reviewedAt: z.iso.datetime(),
  notes: z.string().trim().min(1).max(5000),
});

const CaseIdsSchema = z
  .array(z.string().regex(CASE_ID_PATTERN, "must match ^[a-z0-9][a-z0-9-]{2,63}$"))
  .check((ctx) => {
    for (let index = 1; index < ctx.value.length; index += 1) {
      const previous = ctx.value[index - 1];
      const current = ctx.value[index];
      if (previous === undefined || current === undefined) continue;
      if (current === previous) {
        pushIssue(ctx.issues, `duplicate case id ${current}`, current, [index]);
      } else if (current < previous) {
        pushIssue(ctx.issues, `case ids must be lexicographically sorted (${current} after ${previous})`, current, [
          index,
        ]);
      }
    }
  });

const PendingBaselineSchema = z.strictObject({
  schemaVersion: z.literal(BASELINE_SCHEMA_VERSION),
  suiteId: z.literal(EVAL_SUITE_ID),
  status: z.literal("pending"),
  reason: z.string().trim().min(1).max(1000),
});

const ApprovedBaselineSchema = z
  .strictObject({
    schemaVersion: z.literal(BASELINE_SCHEMA_VERSION),
    suiteId: z.literal(EVAL_SUITE_ID),
    status: z.literal("approved"),
    generatedAt: z.iso.datetime(),
    sourceRunId: z.string().regex(RUN_ID_PATTERN, "must be a run id"),
    codebleachCommit: CommitSchema,
    suiteReady: z.literal(true),
    partialCorpus: z.literal(false),
    corpusHash: Sha256Schema,
    caseIds: CaseIdsSchema.min(1),
    identity: IdentitySchema,
    metrics: z.strictObject({
      bugCases: z.strictObject({
        raw: PopulationMetricsSchema,
        accepted: PopulationMetricsSchema,
      }),
    }),
    categories: CategoriesSchema,
    clean: CleanMetricsSchema,
    usage: UsageSchema,
    latency: LatencySchema,
    approval: ApprovalSchema,
  })
  .check((ctx) => {
    const value = ctx.value;
    const bugRaw = value.metrics.bugCases.raw;
    const bugAccepted = value.metrics.bugCases.accepted;
    if (bugRaw.caseCount !== bugAccepted.caseCount) {
      pushIssue(ctx.issues, "raw and accepted bug populations must score the same cases", bugRaw.caseCount, [
        "metrics",
        "bugCases",
      ]);
    }
    if (bugRaw.expected !== bugAccepted.expected) {
      pushIssue(ctx.issues, "raw and accepted bug populations must share the expected defect count", bugRaw.expected, [
        "metrics",
        "bugCases",
      ]);
    }
    if (value.caseIds.length !== bugRaw.caseCount + value.clean.caseCount) {
      pushIssue(ctx.issues, "caseIds length must equal bug-case count plus clean-case count", value.caseIds.length, [
        "caseIds",
      ]);
    }
    for (const population of ["raw", "accepted"] as const) {
      const metrics = value.metrics.bugCases[population];
      let truePositives = 0;
      let falsePositives = 0;
      let falseNegatives = 0;
      for (const row of value.categories[population]) {
        truePositives += row.truePositives;
        falsePositives += row.falsePositives;
        falseNegatives += row.falseNegatives;
      }
      if (truePositives !== metrics.truePositives || falseNegatives !== metrics.falseNegatives) {
        pushIssue(
          ctx.issues,
          "category TP/FN totals must match the headline confusion counts",
          value.categories[population],
          ["categories", population],
        );
      }
      // Non-primary rows (for example `convention`) are projected out because
      // expected categories are primary-only, so they can only remove FPs.
      if (falsePositives > metrics.falsePositives) {
        pushIssue(
          ctx.issues,
          "category falsePositives cannot exceed the headline falsePositives",
          value.categories[population],
          ["categories", population],
        );
      }
    }
    if (value.usage.casesWithUsage > value.caseIds.length) {
      pushIssue(ctx.issues, "usage casesWithUsage cannot exceed the case count", value.usage.casesWithUsage, [
        "usage",
        "casesWithUsage",
      ]);
    }
    if (value.latency.cases > value.caseIds.length) {
      pushIssue(ctx.issues, "latency cases cannot exceed the case count", value.latency.cases, ["latency", "cases"]);
    }
  });

export const BaselineFileSchema = z.discriminatedUnion("status", [PendingBaselineSchema, ApprovedBaselineSchema]);

export type PendingBaseline = z.infer<typeof PendingBaselineSchema>;
export type ApprovedBaseline = z.infer<typeof ApprovedBaselineSchema>;
export type BaselineFile = z.infer<typeof BaselineFileSchema>;

const CandidateReportSchema = z
  .looseObject({
    reportSchemaVersion: z.literal(SCORE_REPORT_SCHEMA_VERSION),
    scorerVersion: z.number().int().min(1),
    runId: z.string().regex(RUN_ID_PATTERN, "must be a run id"),
    generatedAt: z.iso.datetime(),
    codebleachCommit: CommitSchema,
    suiteId: z.literal(EVAL_SUITE_ID),
    corpusHash: Sha256Schema.nullable(),
    caseIds: CaseIdsSchema,
    partialCorpus: z.boolean(),
    identity: z.strictObject({
      provider: z.string().min(1).max(100).nullable(),
      model: z.string().min(1).max(200).nullable(),
      promptVersion: z.string().min(1).max(100).nullable(),
      promptHash: z.string().min(1).max(200).nullable(),
      configHash: Sha256Schema.nullable(),
      rawOutputSchemaVersion: z.number().int().min(1).nullable(),
      scorerVersion: z.number().int().min(1),
      // Older score reports omit this; parsed as null and refused at update time.
      resolvedConfig: ResolvedConfigSummarySchema.nullable().default(null),
    }),
    caseCounts: z.looseObject({
      total: NonNegativeInteger,
      complete: NonNegativeInteger,
      scored: NonNegativeInteger,
    }),
    incompleteCases: z.array(
      z.strictObject({
        caseId: z.string().min(1),
        status: z.string().min(1),
        code: z.string().min(1),
      }),
    ),
    metrics: z.looseObject({
      bugCases: z.strictObject({
        raw: PopulationMetricsSchema,
        accepted: PopulationMetricsSchema,
      }),
    }),
    categories: z.looseObject({
      raw: z.array(CandidateCategoryMetricsSchema).check((ctx) => checkSortedCategories(ctx.value, ctx.issues)),
      accepted: z.array(CandidateCategoryMetricsSchema).check((ctx) => checkSortedCategories(ctx.value, ctx.issues)),
    }),
    clean: CleanMetricsSchema,
    usage: z.looseObject({
      casesWithUsage: NonNegativeInteger,
      units: z.looseObject({
        submitted: NonNegativeInteger.nullable(),
        reviewed: NonNegativeInteger.nullable(),
        failed: NonNegativeInteger.nullable(),
      }),
      requests: NonNegativeInteger.nullable(),
      retries: NonNegativeInteger.nullable(),
      repairRequests: NonNegativeInteger.nullable(),
      tokens: z.looseObject({
        input: z.looseObject({ total: NonNegativeInteger.nullable() }),
        output: z.looseObject({ total: NonNegativeInteger.nullable() }),
        reasoning: z.looseObject({ total: NonNegativeInteger.nullable() }),
        total: z.looseObject({ total: NonNegativeInteger.nullable() }),
      }),
      cost: z
        .looseObject({
          subtotalUsd: z.number().min(0).nullable(),
          totalUsd: z.number().min(0).nullable(),
          complete: z.boolean(),
        })
        .check((ctx) => {
          if (ctx.value.complete && ctx.value.totalUsd === null) {
            pushIssue(ctx.issues, "a complete cost total requires totalUsd", ctx.value.totalUsd, ["totalUsd"]);
          }
          if (!ctx.value.complete && ctx.value.totalUsd !== null) {
            pushIssue(ctx.issues, "totalUsd requires complete cost coverage", ctx.value.totalUsd, ["totalUsd"]);
          }
        }),
    }),
    latency: z.looseObject({
      wallClock: z
        .strictObject({
          cases: NonNegativeInteger,
          p50Ms: z.number().min(0).nullable(),
          p95Ms: z.number().min(0).nullable(),
        })
        .check((ctx) => {
          if (ctx.value.cases === 0 && (ctx.value.p50Ms !== null || ctx.value.p95Ms !== null)) {
            pushIssue(ctx.issues, "empty latency populations must report null percentiles", ctx.value.cases, ["cases"]);
          }
          if (ctx.value.cases > 0 && (ctx.value.p50Ms === null || ctx.value.p95Ms === null)) {
            pushIssue(ctx.issues, "non-empty latency populations must report percentiles", ctx.value.cases, ["cases"]);
          }
          if (ctx.value.p50Ms !== null && ctx.value.p95Ms !== null && ctx.value.p50Ms > ctx.value.p95Ms) {
            pushIssue(ctx.issues, "p50Ms cannot exceed p95Ms", ctx.value.p50Ms, ["p50Ms"]);
          }
        }),
    }),
    cases: z.array(
      z.looseObject({
        caseId: z.string().min(1),
        kind: z.enum(["historical-bug", "synthetic-bug", "clean"]),
        goldReview: z.enum(["pending", "adjudicated"]),
        status: z.enum(["complete", "failed", "ineligible", "pending", "not-run"]),
        scored: z.boolean(),
      }),
    ),
  })
  .check((ctx) => {
    const value = ctx.value;
    const caseIds = new Set(value.caseIds);
    if (value.caseCounts.total !== value.caseIds.length) {
      pushIssue(ctx.issues, "caseCounts.total must equal caseIds length", value.caseCounts.total, [
        "caseCounts",
        "total",
      ]);
    }
    if (value.cases.length !== value.caseIds.length) {
      pushIssue(ctx.issues, "cases array length must equal caseIds length", value.cases.length, ["cases"]);
    }
    if (value.caseCounts.complete > value.caseCounts.total) {
      pushIssue(ctx.issues, "caseCounts.complete cannot exceed total", value.caseCounts.complete, [
        "caseCounts",
        "complete",
      ]);
    }
    if (value.caseCounts.scored > value.caseCounts.complete) {
      pushIssue(ctx.issues, "caseCounts.scored cannot exceed complete", value.caseCounts.scored, [
        "caseCounts",
        "scored",
      ]);
    }
    if (value.incompleteCases.length !== value.caseCounts.total - value.caseCounts.scored) {
      pushIssue(ctx.issues, "incompleteCases must account for every unscored case", value.incompleteCases.length, [
        "incompleteCases",
      ]);
    }
    const seen = new Set<string>();
    const caseEntries = new Map<string, { readonly status: string; readonly scored: boolean }>();
    for (const entry of value.cases) {
      if (seen.has(entry.caseId)) {
        pushIssue(ctx.issues, `duplicate case entry ${entry.caseId}`, entry.caseId, ["cases"]);
      }
      seen.add(entry.caseId);
      caseEntries.set(entry.caseId, entry);
      if (!caseIds.has(entry.caseId)) {
        pushIssue(ctx.issues, `case entry ${entry.caseId} is not listed in caseIds`, entry.caseId, ["cases"]);
      }
    }
    for (const incomplete of value.incompleteCases) {
      if (!caseIds.has(incomplete.caseId)) {
        pushIssue(ctx.issues, `incomplete case ${incomplete.caseId} is not listed in caseIds`, incomplete.caseId, [
          "incompleteCases",
        ]);
      } else if (caseEntries.get(incomplete.caseId)?.scored === true) {
        pushIssue(ctx.issues, `incomplete case ${incomplete.caseId} is marked scored`, incomplete.caseId, [
          "incompleteCases",
        ]);
      }
    }
    const completeCases = value.cases.filter((entry) => entry.status === "complete").length;
    const scoredCases = value.cases.filter((entry) => entry.scored);
    if (value.caseCounts.complete !== completeCases) {
      pushIssue(ctx.issues, "caseCounts.complete must match the cases array", value.caseCounts.complete, [
        "caseCounts",
        "complete",
      ]);
    }
    if (value.caseCounts.scored !== scoredCases.length) {
      pushIssue(ctx.issues, "caseCounts.scored must match the cases array", value.caseCounts.scored, [
        "caseCounts",
        "scored",
      ]);
    }
    const bugCases = scoredCases.filter((entry) => entry.kind !== "clean").length;
    const cleanCases = scoredCases.filter((entry) => entry.kind === "clean").length;
    for (const population of ["raw", "accepted"] as const) {
      if (value.metrics.bugCases[population].caseCount !== bugCases) {
        pushIssue(
          ctx.issues,
          "bug-case metric caseCount must match scored bug cases",
          value.metrics.bugCases[population].caseCount,
          ["metrics", "bugCases", population, "caseCount"],
        );
      }
    }
    if (value.metrics.bugCases.raw.caseCount !== value.metrics.bugCases.accepted.caseCount) {
      pushIssue(ctx.issues, "raw and accepted bug populations must score the same cases", bugCases, [
        "metrics",
        "bugCases",
      ]);
    }
    if (value.metrics.bugCases.raw.expected !== value.metrics.bugCases.accepted.expected) {
      pushIssue(ctx.issues, "raw and accepted bug populations must share the expected defect count", bugCases, [
        "metrics",
        "bugCases",
      ]);
    }
    if (value.clean.caseCount !== cleanCases) {
      pushIssue(ctx.issues, "clean.caseCount must match scored clean cases", value.clean.caseCount, [
        "clean",
        "caseCount",
      ]);
    }
    for (const population of ["raw", "accepted"] as const) {
      const metrics = value.metrics.bugCases[population];
      let truePositives = 0;
      let falsePositives = 0;
      let falseNegatives = 0;
      for (const row of value.categories[population]) {
        truePositives += row.truePositives;
        falsePositives += row.falsePositives;
        falseNegatives += row.falseNegatives;
      }
      if (
        truePositives !== metrics.truePositives ||
        falsePositives !== metrics.falsePositives ||
        falseNegatives !== metrics.falseNegatives
      ) {
        pushIssue(
          ctx.issues,
          "category totals must match the headline confusion counts",
          value.categories[population],
          ["categories", population],
        );
      }
    }
  });

export type CandidateReportParseResult =
  | { readonly ok: true; readonly value: BaselineCandidateReport }
  | { readonly ok: false; readonly issues: readonly { readonly path: string; readonly message: string }[] };

function schemaIssues(error: z.ZodError, sourcePath: string): BaselineIssue[] {
  return error.issues.map((issue) => ({
    code: "baseline_invalid_schema",
    path: issue.path.length === 0 ? sourcePath : `${sourcePath}.${issue.path.map(String).join(".")}`,
    message: issue.message,
  }));
}

export function parseBaselineJson(text: string, sourcePath = "baseline.json"): BaselineParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      issues: [{ code: "baseline_invalid_json", path: sourcePath, message: `invalid JSON: ${errorMessage(error)}` }],
    };
  }
  const parsed = BaselineFileSchema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, issues: schemaIssues(parsed.error, sourcePath) };
}

export function parseCandidateReportJson(text: string, sourcePath = "score.json"): CandidateReportParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, issues: [{ path: sourcePath, message: `invalid JSON: ${errorMessage(error)}` }] };
  }
  const parsed = CandidateReportSchema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.length === 0 ? sourcePath : `${sourcePath}.${issue.path.map(String).join(".")}`,
      message: issue.message,
    })),
  };
}

function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === "string" ? code : undefined;
}

export async function loadBaselineFile(path: string): Promise<BaselineLoadResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (fsErrorCode(error) === "ENOENT") {
      return { ok: false, code: "baseline_missing", message: `baseline file not found: ${path}` };
    }
    return {
      ok: false,
      code: "baseline_read_failed",
      message: `failed to read baseline ${path}: ${errorMessage(error)}`,
    };
  }
  const parsed = parseBaselineJson(text, path);
  if (!parsed.ok) {
    const first = parsed.issues[0];
    return {
      ok: false,
      code: first?.code ?? "baseline_invalid_schema",
      message: parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "),
    };
  }
  return { ok: true, value: parsed.value };
}

function metricDelta(baseline: number | null, candidate: number | null): BaselineMetricDelta {
  return {
    baseline,
    candidate,
    delta: baseline === null || candidate === null ? null : candidate - baseline,
  };
}

function formatRate(value: number | null): string {
  return value === null ? "null" : value.toFixed(4);
}

/**
 * ADR 0047 D7: accepted precision on every gold-bearing bug case must be at
 * least the exact 4/5 fraction. A zero denominator is an undefined precision
 * and fails.
 */
export function meetsAcceptedPrecisionFloor(metrics: PopulationMetrics): boolean {
  const denominator = metrics.truePositives + metrics.falsePositives;
  if (denominator === 0) return false;
  return (
    BASELINE_PRECISION_FLOOR.denominator * metrics.truePositives >= BASELINE_PRECISION_FLOOR.numerator * denominator
  );
}

/** Cross-multiplied exact-fraction comparison; zero denominators never pass. */
export function hasAcceptedPrecisionRegression(candidate: PopulationMetrics, baseline: PopulationMetrics): boolean {
  const candidateDenominator = candidate.truePositives + candidate.falsePositives;
  const baselineDenominator = baseline.truePositives + baseline.falsePositives;
  if (candidateDenominator === 0 || baselineDenominator === 0) return true;
  return candidate.truePositives * baselineDenominator < baseline.truePositives * candidateDenominator;
}

function buildCoverage(report: BaselineCandidateReport): BaselineCoverage {
  return {
    total: report.caseCounts.total,
    complete: report.caseCounts.complete,
    scored: report.caseCounts.scored,
    incomplete: report.incompleteCases,
    partialCorpus: report.partialCorpus,
  };
}

function coverageGate(coverage: BaselineCoverage): BaselineGate {
  const passed =
    coverage.total > 0 &&
    coverage.complete === coverage.total &&
    coverage.scored === coverage.total &&
    coverage.incomplete.length === 0 &&
    !coverage.partialCorpus;
  return {
    gate: "coverage_complete",
    passed,
    reason: passed
      ? null
      : {
          code: "coverage_incomplete",
          message:
            `coverage requires every case complete: ${coverage.complete}/${coverage.total} complete, ` +
            `${coverage.scored}/${coverage.total} scored, ${coverage.incomplete.length} incomplete`,
        },
  };
}

function cleanGate(clean: CleanMetrics): BaselineGate {
  const passed = clean.totalRawFindings === 0 && clean.casesWithRawFindings === 0;
  return {
    gate: "clean_zero_raw_findings",
    passed,
    reason: passed
      ? null
      : {
          code: "clean_raw_findings",
          message:
            `${clean.totalRawFindings} raw finding(s) on ${clean.casesWithRawFindings} clean case(s); ` +
            "the gate requires zero raw findings on every clean case",
        },
  };
}

function precisionFloorGate(accepted: PopulationMetrics): BaselineGate {
  if (accepted.precision === null) {
    return {
      gate: "accepted_precision_floor",
      passed: false,
      reason: {
        code: "precision_unknown",
        message: "accepted bug-case precision is undefined (zero predictions); undefined precision fails",
      },
    };
  }
  const passed = meetsAcceptedPrecisionFloor(accepted);
  return {
    gate: "accepted_precision_floor",
    passed,
    reason: passed
      ? null
      : {
          code: "precision_floor_unmet",
          message: `accepted bug-case precision ${formatRate(accepted.precision)} is below ${formatRate(
            BASELINE_PRECISION_FLOOR.numerator / BASELINE_PRECISION_FLOOR.denominator,
          )}`,
        },
  };
}

function regressionGate(candidate: PopulationMetrics, baseline: PopulationMetrics): BaselineGate {
  if (candidate.precision === null || baseline.precision === null) {
    return {
      gate: "accepted_precision_no_regression",
      passed: false,
      reason: {
        code: "precision_unknown",
        message:
          "accepted bug-case precision is undefined for the candidate or baseline; " +
          "undefined precision never passes the regression gate",
      },
    };
  }
  const passed = !hasAcceptedPrecisionRegression(candidate, baseline);
  return {
    gate: "accepted_precision_no_regression",
    passed,
    reason: passed
      ? null
      : {
          code: "precision_regression",
          message:
            `accepted bug-case precision ${formatRate(candidate.precision)} regressed below ` +
            `baseline ${formatRate(baseline.precision)}`,
        },
  };
}

function compareIdentity(baseline: ApprovedBaseline, report: BaselineCandidateReport): BaselineIdentityComparison {
  const mismatchedFields: string[] = [];
  const fields = ["provider", "model", "promptVersion", "promptHash", "configHash", "rawOutputSchemaVersion"] as const;
  for (const field of fields) {
    if (baseline.identity[field] !== report.identity[field]) mismatchedFields.push(field);
  }
  if (baseline.identity.scorerVersion !== report.identity.scorerVersion) mismatchedFields.push("scorerVersion");
  if (report.identity.scorerVersion !== report.scorerVersion) mismatchedFields.push("report.scorerVersion");
  const incompleteFields = fields.filter((field) => report.identity[field] === null);
  return {
    matches: mismatchedFields.length === 0 && incompleteFields.length === 0,
    mismatchedFields,
    incompleteFields,
  };
}

function compareCaseIds(baseline: readonly string[], candidate: readonly string[]): BaselineCaseIdComparison {
  const baselineSet = new Set(baseline);
  const candidateSet = new Set(candidate);
  const missing = baseline.filter((id) => !candidateSet.has(id));
  const extra = candidate.filter((id) => !baselineSet.has(id));
  const matches = missing.length === 0 && extra.length === 0 && baseline.length === candidate.length;
  return { matches, missing, extra };
}

function buildDeltas(report: BaselineCandidateReport, baseline: ApprovedBaseline): BaselineDeltas {
  const candidateMetrics = report.metrics.bugCases;
  const baselineMetrics = baseline.metrics.bugCases;
  const baselineCategories = new Map<string, CategoryMetrics>(
    baseline.categories.accepted.map((entry) => [entry.category, entry]),
  );
  const candidateCategories = new Map<string, CategoryMetrics>(
    report.categories.accepted.map((entry) => [entry.category, entry]),
  );
  const categories = [...new Set([...baselineCategories.keys(), ...candidateCategories.keys()])].sort(compareText);
  return {
    bugRawPrecision: metricDelta(baselineMetrics.raw.precision, candidateMetrics.raw.precision),
    bugAcceptedPrecision: metricDelta(baselineMetrics.accepted.precision, candidateMetrics.accepted.precision),
    bugRawRecall: metricDelta(baselineMetrics.raw.recall, candidateMetrics.raw.recall),
    bugAcceptedRecall: metricDelta(baselineMetrics.accepted.recall, candidateMetrics.accepted.recall),
    bugRawDuplicateRate: metricDelta(baselineMetrics.raw.duplicateRate, candidateMetrics.raw.duplicateRate),
    bugAcceptedDuplicateRate: metricDelta(
      baselineMetrics.accepted.duplicateRate,
      candidateMetrics.accepted.duplicateRate,
    ),
    cleanRawFindings: metricDelta(baseline.clean.totalRawFindings, report.clean.totalRawFindings),
    tokensTotal: metricDelta(baseline.usage.tokens.total, report.usage.tokens.total.total),
    costUsd: metricDelta(baseline.usage.cost.totalUsd, report.usage.cost.totalUsd),
    latencyP50Ms: metricDelta(baseline.latency.p50Ms, report.latency.wallClock.p50Ms),
    latencyP95Ms: metricDelta(baseline.latency.p95Ms, report.latency.wallClock.p95Ms),
    categories: categories.map((category) => {
      const baselineCategory = baselineCategories.get(category);
      const candidateCategory = candidateCategories.get(category);
      return {
        category,
        acceptedPrecision: metricDelta(baselineCategory?.precision ?? null, candidateCategory?.precision ?? null),
        acceptedRecall: metricDelta(baselineCategory?.recall ?? null, candidateCategory?.recall ?? null),
      };
    }),
  };
}

function pendingEvaluation(
  status: "pending" | "missing",
  code: "baseline_missing" | "baseline_pending",
  message: string,
  coverage: BaselineCoverage,
  report: BaselineCandidateReport,
): BaselineEvaluation {
  return {
    baselineSchemaVersion: BASELINE_SCHEMA_VERSION,
    baselineStatus: status,
    verdict: "baseline_pending",
    exitCode: BASELINE_EXIT_CODES.notEvaluated,
    reasons: [{ code, message }],
    gates: [],
    coverage,
    identity: { matches: false, mismatchedFields: [], incompleteFields: [] },
    corpus: { matches: false, baselineHash: null, candidateHash: report.corpusHash },
    caseIds: { matches: false, missing: [], extra: [] },
    deltas: null,
  };
}

/**
 * ADR 0047 D7 comparison and gates. Partial or incomplete candidates and
 * missing/pending baselines are non-passing verdicts, never `fail`; corpus or
 * identity drift is `materially_changed`, never an apples-to-apples pass.
 */
export function evaluateBaselineGates(input: BaselineCompareInput): BaselineEvaluation {
  const report = input.report;
  const coverage = buildCoverage(report);

  if (input.baselineProblem !== null) {
    const problem = input.baselineProblem;
    if (problem.code === "baseline_missing") {
      return pendingEvaluation("missing", "baseline_missing", problem.message, coverage, report);
    }
    return {
      baselineSchemaVersion: BASELINE_SCHEMA_VERSION,
      baselineStatus: "invalid",
      verdict: "ineligible",
      exitCode: BASELINE_EXIT_CODES.notEvaluated,
      reasons: [{ code: problem.code, message: problem.message }],
      gates: [],
      coverage,
      identity: { matches: false, mismatchedFields: [], incompleteFields: [] },
      corpus: { matches: false, baselineHash: null, candidateHash: report.corpusHash },
      caseIds: { matches: false, missing: [], extra: [] },
      deltas: null,
    };
  }

  if (input.baseline === null) {
    return pendingEvaluation(
      "missing",
      "baseline_missing",
      "no approved baseline exists; a full live evaluation and owner review are required",
      coverage,
      report,
    );
  }

  if (input.baseline.status === "pending") {
    return pendingEvaluation("pending", "baseline_pending", input.baseline.reason, coverage, report);
  }

  const baseline = input.baseline;
  const coverageResult = coverageGate(coverage);
  const eligibilityReasons: BaselineReason[] = [];
  if (input.suiteReady !== true) {
    eligibilityReasons.push({
      code: "suite_not_ready",
      message: "current corpus is not suiteReady; baseline comparison is blocked",
    });
  }
  if (input.currentCorpusHash === null || input.currentCorpusHash !== report.corpusHash) {
    eligibilityReasons.push({
      code: "candidate_stale_corpus",
      message: "candidate report corpus hash does not match the current validated corpus",
    });
  }
  if (report.partialCorpus) {
    eligibilityReasons.push({
      code: "candidate_partial",
      message: "candidate run is a partial corpus; subsets are never baseline-eligible",
    });
  }
  if (report.caseIds.length === 0) {
    eligibilityReasons.push({
      code: "candidate_empty",
      message: "candidate report contains no cases",
    });
  }
  if (!coverageResult.passed && report.caseIds.length > 0) {
    eligibilityReasons.push(
      coverageResult.reason ?? {
        code: "candidate_incomplete",
        message: "candidate run has incomplete cases",
      },
    );
  }
  if (eligibilityReasons.length > 0) {
    return {
      baselineSchemaVersion: BASELINE_SCHEMA_VERSION,
      baselineStatus: "approved",
      verdict: "ineligible",
      exitCode: BASELINE_EXIT_CODES.notEvaluated,
      reasons: eligibilityReasons,
      gates: coverageResult.passed ? [] : [coverageResult],
      coverage,
      identity: { matches: false, mismatchedFields: [], incompleteFields: [] },
      corpus: { matches: false, baselineHash: baseline.corpusHash, candidateHash: report.corpusHash },
      caseIds: { matches: false, missing: [], extra: [] },
      deltas: null,
    };
  }

  const identity = compareIdentity(baseline, report);
  const corpus: BaselineCorpusComparison = {
    matches: baseline.corpusHash === report.corpusHash,
    baselineHash: baseline.corpusHash,
    candidateHash: report.corpusHash,
  };
  const caseIds = compareCaseIds(baseline.caseIds, report.caseIds);
  const driftReasons: BaselineReason[] = [];
  if (!corpus.matches) {
    driftReasons.push({
      code: "corpus_hash_mismatch",
      message: `baseline corpus hash ${baseline.corpusHash} does not match candidate ${report.corpusHash ?? "null"}`,
    });
  }
  if (!caseIds.matches) {
    driftReasons.push({
      code: "case_ids_mismatch",
      message:
        `baseline case id set differs from candidate (missing: ${caseIds.missing.join(", ") || "none"}; ` +
        `extra: ${caseIds.extra.join(", ") || "none"})`,
    });
  }
  if (!identity.matches) {
    const details = [...identity.mismatchedFields, ...identity.incompleteFields.map((field) => `${field}=null`)];
    driftReasons.push({
      code: "identity_mismatch",
      message: `baseline identity differs from candidate on: ${details.join(", ")}`,
    });
  }
  if (driftReasons.length > 0) {
    return {
      baselineSchemaVersion: BASELINE_SCHEMA_VERSION,
      baselineStatus: "approved",
      verdict: "materially_changed",
      exitCode: BASELINE_EXIT_CODES.notEvaluated,
      reasons: driftReasons,
      gates: [],
      coverage,
      identity,
      corpus,
      caseIds,
      deltas: null,
    };
  }

  const gates = [
    coverageResult,
    cleanGate(report.clean),
    precisionFloorGate(report.metrics.bugCases.accepted),
    regressionGate(report.metrics.bugCases.accepted, baseline.metrics.bugCases.accepted),
  ];
  const reasons = gates.flatMap((gate) => (gate.reason === null ? [] : [gate.reason]));
  const verdict: BaselineVerdict = reasons.length === 0 ? "pass" : "fail";
  return {
    baselineSchemaVersion: BASELINE_SCHEMA_VERSION,
    baselineStatus: "approved",
    verdict,
    exitCode: verdict === "pass" ? BASELINE_EXIT_CODES.pass : BASELINE_EXIT_CODES.fail,
    reasons,
    gates,
    coverage,
    identity,
    corpus,
    caseIds,
    deltas: buildDeltas(report, baseline),
  };
}

const PRIMARY_CATEGORY_SET: ReadonlySet<string> = new Set(PRIMARY_CATEGORIES);

function isPrimaryCategory(value: string): value is PrimaryCategory {
  return PRIMARY_CATEGORY_SET.has(value);
}

function projectCategories(entries: readonly CategoryMetrics[]): ApprovedBaseline["categories"]["raw"] {
  const projected: ApprovedBaseline["categories"]["raw"][number][] = [];
  for (const entry of entries) {
    // Candidate reports may carry every production category (for example
    // `convention`). Expected categories are primary-only, so a non-primary row
    // can only have contributed FPs that remain in the headline metrics.
    if (!isPrimaryCategory(entry.category)) continue;
    projected.push({
      category: entry.category,
      truePositives: entry.truePositives,
      falsePositives: entry.falsePositives,
      falseNegatives: entry.falseNegatives,
      precision: entry.precision,
      recall: entry.recall,
      f1: entry.f1,
    });
  }
  return projected;
}

function projectUsage(report: BaselineCandidateReport): ApprovedBaseline["usage"] {
  return {
    casesWithUsage: report.usage.casesWithUsage,
    units: {
      submitted: report.usage.units.submitted,
      reviewed: report.usage.units.reviewed,
      failed: report.usage.units.failed,
    },
    requests: report.usage.requests,
    retries: report.usage.retries,
    repairRequests: report.usage.repairRequests,
    tokens: {
      input: report.usage.tokens.input.total,
      output: report.usage.tokens.output.total,
      reasoning: report.usage.tokens.reasoning.total,
      total: report.usage.tokens.total.total,
    },
    cost: {
      subtotalUsd: report.usage.cost.subtotalUsd,
      totalUsd: report.usage.cost.totalUsd,
      complete: report.usage.cost.complete,
    },
  };
}

/**
 * ADR 0047 D7 baseline update: explicit, local, and never committed. Refuses
 * subsets, incomplete coverage, pending gold review, stale corpora, incomplete
 * identity (including the non-secret resolved config summary), and missing
 * headline metrics.
 *
 * Snapshot semantics: update records the measured state for delta tracking even
 * when accepted precision is below 0.80. It never implies a pass; `compare`
 * against the same snapshot still fails gate 3 with `precision_floor_unmet`.
 */
export function buildApprovedBaseline(
  report: BaselineCandidateReport,
  approval: BaselineApprovalInput,
): BaselineBuildResult {
  const reasons: BaselineReason[] = [];
  const resolvedConfig = report.identity.resolvedConfig;
  if (approval.suiteReady !== true) {
    reasons.push({
      code: "suite_not_ready",
      message: "current corpus is not suiteReady; an approved baseline cannot be recorded",
    });
  }
  if (report.partialCorpus) {
    reasons.push({
      code: "candidate_partial",
      message: "partial corpus runs are never baseline-eligible",
    });
  }
  if (report.caseIds.length === 0) {
    reasons.push({ code: "candidate_empty", message: "candidate report contains no cases" });
  }
  if (report.corpusHash === null) {
    reasons.push({ code: "candidate_stale_corpus", message: "candidate report has no corpus hash" });
  } else if (approval.currentCorpusHash !== report.corpusHash) {
    reasons.push({
      code: "candidate_stale_corpus",
      message: "candidate report corpus hash does not match the current validated corpus",
    });
  }
  if (
    report.caseCounts.total !== report.caseIds.length ||
    report.caseCounts.complete !== report.caseCounts.total ||
    report.caseCounts.scored !== report.caseCounts.total ||
    report.incompleteCases.length > 0 ||
    report.cases.some((entry) => entry.status !== "complete" || !entry.scored)
  ) {
    reasons.push({
      code: "candidate_incomplete",
      message: "baseline update requires every selected case to be complete and scored",
    });
  }
  const pendingGold = report.cases.filter((entry) => entry.goldReview !== "adjudicated");
  if (pendingGold.length > 0) {
    reasons.push({
      code: "gold_pending",
      message: `${pendingGold.length} case(s) still have pending gold review`,
    });
  }
  const identityFields = [
    "provider",
    "model",
    "promptVersion",
    "promptHash",
    "configHash",
    "rawOutputSchemaVersion",
  ] as const;
  const incompleteIdentity: string[] = identityFields.filter((field) => report.identity[field] === null);
  if (resolvedConfig === null) incompleteIdentity.push("resolvedConfig");
  if (incompleteIdentity.length > 0) {
    reasons.push({
      code: "identity_incomplete",
      message: `candidate identity is incomplete for: ${incompleteIdentity.join(", ")}`,
    });
  }
  if (report.scorerVersion !== SCORER_VERSION || report.identity.scorerVersion !== SCORER_VERSION) {
    reasons.push({
      code: "scorer_version_mismatch",
      message: `candidate scorer version does not match the current scorer ${SCORER_VERSION}`,
    });
  }
  const accepted = report.metrics.bugCases.accepted;
  const raw = report.metrics.bugCases.raw;
  if (
    accepted.expected === 0 ||
    accepted.precision === null ||
    accepted.recall === null ||
    raw.precision === null ||
    raw.recall === null
  ) {
    reasons.push({
      code: "metrics_incomplete",
      message: "candidate lacks usable headline precision/recall metrics",
    });
  }
  if (
    approval.reviewedBy.trim().length === 0 ||
    approval.reviewedBy.length > 200 ||
    approval.notes.trim().length === 0 ||
    approval.notes.length > 5000 ||
    !z.iso.datetime().safeParse(approval.reviewedAt).success
  ) {
    reasons.push({
      code: "approval_incomplete",
      message: "baseline approval requires a non-blank reviewer, notes, and ISO-8601 reviewedAt",
    });
  }
  if (reasons.length > 0 || resolvedConfig === null) {
    // A null summary always records identity_incomplete above; the second
    // clause only narrows the type without a non-null assertion.
    return { ok: false, reasons };
  }

  const baseline: ApprovedBaseline = {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    suiteId: EVAL_SUITE_ID,
    status: "approved",
    generatedAt: report.generatedAt,
    sourceRunId: report.runId,
    codebleachCommit: report.codebleachCommit,
    suiteReady: true,
    partialCorpus: false,
    corpusHash: report.corpusHash ?? "",
    caseIds: [...report.caseIds],
    identity: {
      provider: report.identity.provider ?? "",
      model: report.identity.model ?? "",
      promptVersion: report.identity.promptVersion ?? "",
      promptHash: report.identity.promptHash ?? "",
      configHash: report.identity.configHash ?? "",
      rawOutputSchemaVersion: report.identity.rawOutputSchemaVersion ?? 0,
      scorerVersion: report.identity.scorerVersion,
      resolvedConfig,
    },
    metrics: {
      bugCases: {
        raw: { ...raw },
        accepted: { ...accepted },
      },
    },
    categories: {
      raw: projectCategories(report.categories.raw),
      accepted: projectCategories(report.categories.accepted),
    },
    clean: { ...report.clean },
    usage: projectUsage(report),
    latency: {
      cases: report.latency.wallClock.cases,
      p50Ms: report.latency.wallClock.p50Ms,
      p95Ms: report.latency.wallClock.p95Ms,
    },
    approval: {
      reviewedBy: approval.reviewedBy,
      reviewedAt: approval.reviewedAt,
      notes: approval.notes,
    },
  };
  const parsed = ApprovedBaselineSchema.safeParse(baseline);
  if (!parsed.success) {
    return {
      ok: false,
      reasons: parsed.error.issues.map(
        (issue): BaselineReason => ({
          code: "baseline_invalid_schema",
          message: `${issue.path.map(String).join(".") || "baseline"}: ${issue.message}`,
        }),
      ),
    };
  }
  return { ok: true, value: parsed.data };
}

/** Canonical, atomic local write. Never commits, pushes, or opens a PR. */
export async function writeBaselineFile(path: string, baseline: BaselineFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp.${process.pid}`;
  const serialized = `${canonicalJson(BaselineFileSchema.parse(baseline))}\n`;
  try {
    await writeFile(temp, serialized, "utf8");
    await rename(temp, path);
  } catch (error) {
    // Best-effort: a stale temp file must not leak metric values into a commit.
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

const USAGE = `codebleach baseline gates

usage:
  bun evals/baseline.ts compare --report <score.json> [--baseline <baseline.json>] [--root <evals-dir>]
  bun evals/baseline.ts update --report <score.json> --reviewed-by <name> --notes <text> [--out <baseline.json>] [--root <evals-dir>]

compare exits 0 only for pass, 1 for a failed gate, 3 for baseline-pending,
ineligible, or materially changed inputs, and 2 for usage/IO errors.
update is an explicit local write; it never commits, pushes, or opens a PR, and
refuses to run when CI is set.`;

const COMPARE_USAGE =
  "usage: bun evals/baseline.ts compare --report <score.json> [--baseline <baseline.json>] [--root <evals-dir>]";
const UPDATE_USAGE =
  "usage: bun evals/baseline.ts update --report <score.json> --reviewed-by <name> --notes <text> [--out <baseline.json>] [--root <evals-dir>]";

async function readCandidateReport(
  path: string,
): Promise<
  { readonly ok: true; readonly value: BaselineCandidateReport } | { readonly ok: false; readonly message: string }
> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return { ok: false, message: `failed to read report ${path}: ${errorMessage(error)}` };
  }
  const parsed = parseCandidateReportJson(text, path);
  if (!parsed.ok) {
    return {
      ok: false,
      message: parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "),
    };
  }
  return { ok: true, value: parsed.value };
}

async function runCompareCli(args: readonly string[]): Promise<number> {
  let reportPath: string | undefined;
  let baselineOption: string | undefined;
  let rootOption: string | undefined;
  let helpRequested = false;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        report: { type: "string" },
        baseline: { type: "string" },
        root: { type: "string" },
        help: { type: "boolean", default: false },
      },
    });
    reportPath = parsed.values.report;
    baselineOption = parsed.values.baseline;
    rootOption = parsed.values.root;
    helpRequested = parsed.values.help === true;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`evals baseline compare: ${errorMessage(error)}`);
    console.error(COMPARE_USAGE);
    return BASELINE_EXIT_CODES.usage;
  }
  if (helpRequested) {
    console.log(COMPARE_USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    console.error(`evals baseline compare: unexpected argument ${positionals.join(" ")}`);
    console.error(COMPARE_USAGE);
    return BASELINE_EXIT_CODES.usage;
  }
  if (reportPath === undefined) {
    console.error("evals baseline compare: --report is required");
    console.error(COMPARE_USAGE);
    return BASELINE_EXIT_CODES.usage;
  }

  const reportRead = await readCandidateReport(resolve(reportPath));
  if (!reportRead.ok) {
    console.error(`evals baseline compare: ${reportRead.message}`);
    return BASELINE_EXIT_CODES.usage;
  }
  const root = resolve(rootOption ?? import.meta.dir);
  const baselinePath = resolve(baselineOption ?? join(root, "baselines", BASELINE_FILENAME));
  const validation = await validateCorpus(root);
  const loaded = await loadBaselineFile(baselinePath);
  const evaluation = evaluateBaselineGates({
    report: reportRead.value,
    baseline: loaded.ok ? loaded.value : null,
    baselineProblem: loaded.ok ? null : { code: loaded.code, message: loaded.message },
    suiteReady: validation.suiteReady,
    currentCorpusHash: validation.corpusHash,
  });
  console.log(JSON.stringify(evaluation, null, 2));
  const reasonCodes = evaluation.reasons.map((reason) => reason.code).join(", ");
  console.error(
    `evals baseline compare: ${evaluation.verdict}` +
      `${reasonCodes.length === 0 ? "" : ` (${reasonCodes})`} at ${baselinePath}`,
  );
  return evaluation.exitCode;
}

// Refusal mapping: ineligible evidence (suite_not_ready, candidate_partial,
// candidate_empty, candidate_incomplete, candidate_stale_corpus, gold_pending)
// exits notEvaluated (3); a defective candidate report or approval
// (identity_incomplete, metrics_incomplete, scorer_version_mismatch,
// approval_incomplete, baseline_invalid_schema) exits fail (1). Mixed reasons
// exit notEvaluated because the run cannot be evaluated at all.
export function refusalExitCode(reasons: readonly BaselineReason[]): number {
  const notEligible: ReadonlySet<BaselineReasonCode> = new Set([
    "suite_not_ready",
    "candidate_partial",
    "candidate_empty",
    "candidate_incomplete",
    "candidate_stale_corpus",
    "gold_pending",
  ]);
  return reasons.some((reason) => notEligible.has(reason.code))
    ? BASELINE_EXIT_CODES.notEvaluated
    : BASELINE_EXIT_CODES.fail;
}

function isCiEnvironment(env: Readonly<Record<string, string | undefined>>): boolean {
  // CI=0/false (any case) and an empty value are local overrides, not CI.
  const value = env.CI;
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

async function runUpdateCli(args: readonly string[]): Promise<number> {
  let reportPath: string | undefined;
  let outOption: string | undefined;
  let rootOption: string | undefined;
  let reviewedBy: string | undefined;
  let notes: string | undefined;
  let helpRequested = false;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        report: { type: "string" },
        out: { type: "string" },
        root: { type: "string" },
        "reviewed-by": { type: "string" },
        notes: { type: "string" },
        help: { type: "boolean", default: false },
      },
    });
    reportPath = parsed.values.report;
    outOption = parsed.values.out;
    rootOption = parsed.values.root;
    reviewedBy = parsed.values["reviewed-by"];
    notes = parsed.values.notes;
    helpRequested = parsed.values.help === true;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`evals baseline update: ${errorMessage(error)}`);
    console.error(UPDATE_USAGE);
    return BASELINE_EXIT_CODES.usage;
  }
  if (helpRequested) {
    console.log(UPDATE_USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    console.error(`evals baseline update: unexpected argument ${positionals.join(" ")}`);
    console.error(UPDATE_USAGE);
    return BASELINE_EXIT_CODES.usage;
  }
  if (reportPath === undefined || reviewedBy === undefined || notes === undefined) {
    console.error("evals baseline update: --report, --reviewed-by, and --notes are required");
    console.error(UPDATE_USAGE);
    return BASELINE_EXIT_CODES.usage;
  }
  if (isCiEnvironment(process.env)) {
    console.error("evals baseline update: refusing to run in CI; baseline updates are local and owner-reviewed");
    return BASELINE_EXIT_CODES.usage;
  }

  const reportRead = await readCandidateReport(resolve(reportPath));
  if (!reportRead.ok) {
    console.error(`evals baseline update: ${reportRead.message}`);
    return BASELINE_EXIT_CODES.usage;
  }
  const root = resolve(rootOption ?? import.meta.dir);
  const outPath = resolve(outOption ?? join(root, "baselines", BASELINE_FILENAME));
  const validation = await validateCorpus(root);
  const result = buildApprovedBaseline(reportRead.value, {
    reviewedBy,
    reviewedAt: new Date().toISOString(),
    notes,
    suiteReady: validation.suiteReady,
    currentCorpusHash: validation.corpusHash,
  });
  if (!result.ok) {
    console.log(JSON.stringify({ status: "refused", reasons: result.reasons }, null, 2));
    console.error(`evals baseline update: refused (${result.reasons.map((reason) => reason.code).join(", ")})`);
    return refusalExitCode(result.reasons);
  }

  try {
    await writeBaselineFile(outPath, result.value);
  } catch (error) {
    console.error(`evals baseline update: failed to write ${outPath}: ${errorMessage(error)}`);
    return BASELINE_EXIT_CODES.usage;
  }
  console.log(
    JSON.stringify(
      {
        status: "written",
        out: outPath,
        corpusHash: result.value.corpusHash,
        caseCount: result.value.caseIds.length,
        reviewedBy: result.value.approval.reviewedBy,
      },
      null,
      2,
    ),
  );
  console.error(`evals baseline update: wrote ${outPath}; review and commit it in a human-reviewed PR`);
  return BASELINE_EXIT_CODES.pass;
}

export async function runBaselineCli(args: readonly string[]): Promise<number> {
  const [mode, ...rest] = args;
  if (mode === undefined || mode === "--help" || mode === "-h") {
    console.log(USAGE);
    return mode === undefined ? BASELINE_EXIT_CODES.usage : 0;
  }
  if (mode === "compare") return runCompareCli(rest);
  if (mode === "update") return runUpdateCli(rest);
  console.error(`evals baseline: unknown mode ${mode}`);
  console.error(USAGE);
  return BASELINE_EXIT_CODES.usage;
}

if (import.meta.main) {
  process.exit(await runBaselineCli(process.argv.slice(2)));
}
