import { isAcceptedFinding } from "../src/core/contracts.ts";
import { RUN_ARTIFACT_SCHEMA_VERSION } from "../src/core/run-artifact.ts";
import type { ResolvedConfig } from "../src/config/schema.ts";
import type { Language } from "../src/types/diff.ts";
import { CategorySchema, type Category, type Severity } from "../src/types/finding.ts";
import type { ReviewUsage } from "../src/types/review.ts";
import type { ValidatedFinding } from "../src/types/validation.ts";
import { canonicalJson, compareText } from "./canonical.ts";
import type { EvalCaseCode, EvalCaseStatus } from "./run.ts";
import { CASE_ID_PATTERN, type CaseKind, type EvalCase, type GoldReviewStatus } from "./types.ts";

// ADR 0047 D4/D6. A formula, matching-rule, denominator, or percentile change
// increments the scorer version and requires a reviewed baseline decision.
export const SCORER_VERSION = 1 as const;
export const SCORE_REPORT_SCHEMA_VERSION = 1 as const;
export const MEDIAN_PERCENTILE = 0.5 as const;
export const P95_PERCENTILE = 0.95 as const;

const UNMATCHED_BUCKET = "unmatched";
const KNOWN_CATEGORIES: ReadonlySet<string> = new Set(CategorySchema.options);
// Allowlist projection: artifact stage names are production constants, never
// free text, so report rows cannot carry unbounded or path-like content.
const KNOWN_STAGE_NAMES: ReadonlySet<string> = new Set([
  "config",
  "diff",
  "context",
  "review",
  "validation",
  "publish",
]);

export class EvalScoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalScoreError";
  }
}

export type ScoreExpectedDefect = EvalCase["expected"][number];
export type ScoreCaseCode = EvalCaseCode | "artifact_missing" | "artifact_invalid";

export interface ScorePrediction {
  readonly file: string;
  readonly line: number;
  readonly category: Category;
}

export interface MatchedPair {
  readonly expectedIndex: number;
  readonly predictionIndex: number;
  readonly lineDistance: number;
}

export interface MatchingResult {
  readonly pairs: readonly MatchedPair[];
  readonly cardinality: number;
  readonly totalDistance: number;
}

export interface PopulationCounts {
  readonly expected: number;
  readonly predicted: number;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly duplicates: number;
  readonly lineDistance: number;
}

export interface PopulationMetrics extends PopulationCounts {
  readonly caseCount: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly f1: number | null;
  readonly duplicateRate: number | null;
}

export interface CategoryMetrics {
  readonly category: string;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly f1: number | null;
}

export interface CategoryConfusion {
  readonly predictedCategories: readonly string[];
  readonly expectedCategories: readonly string[];
  /** Rows align with predictedCategories, columns with expectedCategories. */
  readonly counts: readonly (readonly number[])[];
}

export interface CleanMetrics {
  readonly caseCount: number;
  readonly adjudicatedCaseCount: number;
  /** Counts malformed/unparseable `findings` entries; unparseable does not mean absent. */
  readonly casesWithRawFindings: number;
  readonly adjudicatedCasesWithRawFindings: number;
  /** Percentage (0..100) of clean cases with at least one raw finding. */
  readonly rawFindingCasePercent: number | null;
  /** Percentage (0..100) of adjudicated clean cases with at least one raw finding. */
  readonly adjudicatedRawFindingCasePercent: number | null;
  /** Parsed plus malformed/unparseable raw findings. */
  readonly totalRawFindings: number;
  readonly totalAcceptedFindings: number;
}

export interface TokenMetric {
  readonly total: number | null;
  readonly knownCases: number;
  /** knownCases / casesWithUsage; null when no case reported usage. */
  readonly coverage: number | null;
}

export interface TokenMetrics {
  readonly input: TokenMetric;
  readonly output: TokenMetric;
  readonly reasoning: TokenMetric;
  readonly total: TokenMetric;
}

export interface UsageUnits {
  readonly submitted: number | null;
  readonly reviewed: number | null;
  readonly failed: number | null;
  readonly casesReported: number;
}

export interface UsageCost {
  readonly subtotalUsd: number | null;
  /** Null unless every case with at least one provider request reports a known cost. */
  readonly totalUsd: number | null;
  readonly knownCases: number;
  readonly requestCases: number;
  readonly complete: boolean;
}

/** Aggregates cover scored cases only (complete + readable artifact). */
export interface UsageMetrics {
  readonly casesWithUsage: number;
  readonly units: UsageUnits;
  readonly requests: number | null;
  readonly retries: number | null;
  readonly repairRequests: number | null;
  readonly incompleteRetries: number | null;
  readonly tokens: TokenMetrics;
  readonly cost: UsageCost;
}

export interface LatencyMetric {
  readonly cases: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
}

export interface StageLatencyMetric extends LatencyMetric {
  readonly stage: string;
}

/** Aggregates cover scored cases only (complete + readable artifact). */
export interface LatencyMetrics {
  /** Wall-clock case duration; never replaced by stage sums. */
  readonly wallClock: LatencyMetric;
  readonly stages: readonly StageLatencyMetric[];
}

/** Aggregates cover scored cases only (complete + readable artifact). */
export interface CacheMetrics {
  readonly cases: number;
  readonly logicalUnits: number | null;
  readonly hits: number | null;
  readonly misses: number | null;
  readonly providerRequests: number | null;
  readonly providerRequestsSaved: number | null;
  readonly entries: number | null;
  readonly bytes: number | null;
  readonly evictions: number | null;
}

export interface CaseCounts {
  readonly total: number;
  readonly complete: number;
  readonly failed: number;
  readonly ineligible: number;
  readonly pending: number;
  readonly notRun: number;
  /** Complete cases with a readable artifact; only these enter metrics. */
  readonly scored: number;
}

export interface IncompleteCase {
  readonly caseId: string;
  readonly status: EvalCaseStatus;
  readonly code: ScoreCaseCode;
}

export interface CaseScore {
  readonly caseId: string;
  readonly kind: CaseKind;
  readonly goldReview: GoldReviewStatus;
  readonly status: EvalCaseStatus;
  readonly code: ScoreCaseCode;
  readonly scored: boolean;
  readonly durationMs: number | null;
  readonly expectedDefects: number;
  readonly raw: PopulationCounts;
  readonly accepted: PopulationCounts;
  readonly malformedRawFindings: number;
  readonly acceptedContractViolations: number;
}

export interface ScoreReportIdentity {
  readonly provider: string | null;
  readonly model: string | null;
  readonly promptVersion: string | null;
  readonly promptHash: string | null;
  readonly configHash: string | null;
  readonly rawOutputSchemaVersion: number | null;
  readonly scorerVersion: typeof SCORER_VERSION;
  readonly resolvedConfig: ResolvedConfigSummary | null;
}

/**
 * ADR 0047 D7 allowlist projection of `ResolvedConfig`: thresholds, caps, category
 * flags, language, and rule/path counts only. Rule prose, ignore/path globs,
 * filesystem paths, and secrets are never copied into a report or baseline.
 */
export interface ResolvedConfigSummary {
  readonly reviewEnabled: boolean;
  readonly categories: {
    readonly bugs: boolean;
    readonly security: boolean;
    readonly performance: boolean;
    readonly concurrency: boolean;
  };
  readonly severityThreshold: Severity;
  readonly confidenceThreshold: number;
  readonly maxFindings: number;
  readonly maxChangedLinesPerFile: number;
  readonly maxFileSizeKb: number;
  readonly maxRunTimeMs: number;
  readonly maxParseTimeMs: number;
  readonly maxTotalParseTimeMs: number;
  readonly maxTokensPerUnit: number;
  readonly requestTimeoutMs: number;
  readonly maxOutputTokens: number;
  readonly maxRetries: number;
  readonly maxConcurrentRequests: number;
  readonly maxReviewUnitInputTokens: number;
  readonly reviewTimeoutMs: number;
  readonly language: Language;
  readonly ruleCount: number;
  readonly pathOverrideCount: number;
  readonly ignorePathCount: number;
}

export function summarizeResolvedConfig(config: ResolvedConfig): ResolvedConfigSummary {
  return {
    reviewEnabled: config.review.enabled,
    categories: {
      bugs: config.review.categories.bugs,
      security: config.review.categories.security,
      performance: config.review.categories.performance,
      concurrency: config.review.categories.concurrency,
    },
    severityThreshold: config.review.severity_threshold,
    confidenceThreshold: config.review.confidence_threshold,
    maxFindings: config.review.max_findings,
    maxChangedLinesPerFile: config.review.max_changed_lines_per_file,
    maxFileSizeKb: config.review.max_file_size_kb,
    maxRunTimeMs: config.context.max_run_time_ms,
    maxParseTimeMs: config.context.max_parse_time_ms,
    maxTotalParseTimeMs: config.context.max_total_parse_time_ms,
    maxTokensPerUnit: config.context.max_tokens_per_unit,
    requestTimeoutMs: config.llm.request_timeout_ms,
    maxOutputTokens: config.llm.max_output_tokens,
    maxRetries: config.llm.max_retries,
    maxConcurrentRequests: config.llm.max_concurrent_requests,
    maxReviewUnitInputTokens: config.llm.max_review_unit_input_tokens,
    reviewTimeoutMs: config.llm.review_timeout_ms,
    language: config.repository.language,
    ruleCount: config.rules.length,
    pathOverrideCount: config.path_overrides.length,
    ignorePathCount: config.ignore.paths.length,
  };
}

export interface PopulationPair {
  readonly raw: PopulationMetrics;
  readonly accepted: PopulationMetrics;
}

export interface EvalScoreReport {
  readonly reportSchemaVersion: typeof SCORE_REPORT_SCHEMA_VERSION;
  readonly scorerVersion: typeof SCORER_VERSION;
  readonly runId: string;
  readonly generatedAt: string;
  readonly codebleachCommit: string | null;
  readonly suiteId: string;
  readonly corpusHash: string | null;
  readonly caseIds: readonly string[];
  readonly partialCorpus: boolean;
  readonly identity: ScoreReportIdentity;
  readonly caseCounts: CaseCounts;
  readonly incompleteCases: readonly IncompleteCase[];
  readonly metrics: {
    /** Headline figures; clean controls never enter this population. */
    readonly bugCases: PopulationPair;
    /** Reported separately; never replaces the bug-case figures. */
    readonly allCases: PopulationPair;
  };
  /** Per-category figures and confusion matrix cover bug-kind cases only. */
  readonly categories: {
    readonly raw: readonly CategoryMetrics[];
    readonly accepted: readonly CategoryMetrics[];
    readonly confusion: {
      readonly raw: CategoryConfusion;
      readonly accepted: CategoryConfusion;
    };
  };
  readonly clean: CleanMetrics;
  readonly usage: UsageMetrics;
  readonly latency: LatencyMetrics;
  readonly cache: CacheMetrics | null;
  /** Sorted by caseId. */
  readonly cases: readonly CaseScore[];
}

export interface ScoreCaseInput {
  readonly caseId: string;
  readonly kind: CaseKind;
  readonly goldReview: GoldReviewStatus;
  readonly status: EvalCaseStatus;
  readonly code: EvalCaseCode;
  readonly durationMs: number | null;
  readonly expected: readonly ScoreExpectedDefect[];
  /** Parsed `run.json`; null when the runner produced no artifact. */
  readonly artifact: unknown;
}

export interface ScoreReportInput {
  readonly runId: string;
  readonly generatedAt: string;
  readonly codebleachCommit: string | null;
  readonly suiteId: string;
  readonly corpusHash: string | null;
  readonly partialCorpus: boolean;
  readonly identity: Omit<ScoreReportIdentity, "scorerVersion" | "resolvedConfig"> & {
    readonly resolvedConfig?: ResolvedConfigSummary | null;
  };
  readonly cases: readonly ScoreCaseInput[];
}

export interface CategoryTally {
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
}

export interface ConfusionEntry {
  readonly predictedCategory: string;
  readonly expectedCategory: string;
}

export interface ClassifiedPopulation {
  readonly counts: PopulationCounts;
  readonly categoryTallies: ReadonlyMap<string, CategoryTally>;
  readonly confusion: readonly ConfusionEntry[];
}

interface ClassifiedCase {
  readonly raw: ClassifiedPopulation;
  readonly accepted: ClassifiedPopulation;
}

interface ScoreStageDuration {
  readonly name: string;
  readonly ms: number;
}

interface CacheCounters {
  readonly logicalUnits: number | null;
  readonly hits: number | null;
  readonly misses: number | null;
  readonly providerRequests: number | null;
  readonly providerRequestsSaved: number | null;
  readonly entries: number | null;
  readonly bytes: number | null;
  readonly evictions: number | null;
}

interface ExtractedArtifact {
  readonly raw: readonly ScorePrediction[];
  readonly accepted: readonly ScorePrediction[];
  readonly malformedRawFindings: number;
  readonly acceptedContractViolations: number;
  readonly usage: ReviewUsage | null;
  readonly units: {
    readonly submitted: number | null;
    readonly reviewed: number | null;
    readonly failed: number | null;
  };
  readonly stages: readonly ScoreStageDuration[];
  readonly cache: CacheCounters | null;
}

type ArtifactExtraction =
  | { readonly ok: true; readonly value: ExtractedArtifact }
  | { readonly ok: false; readonly code: "artifact_missing" | "artifact_invalid" };

interface ScoredCase {
  readonly entry: CaseScore;
  readonly classification: ClassifiedCase | null;
  readonly usage: ReviewUsage | null;
  readonly units: ExtractedArtifact["units"];
  readonly stages: readonly ScoreStageDuration[];
  readonly cache: CacheCounters | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  const number = nonNegativeNumber(value);
  return number !== null && Number.isSafeInteger(number) ? number : null;
}

function isKnownCategory(value: unknown): value is Category {
  return typeof value === "string" && KNOWN_CATEGORIES.has(value);
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function averageF1(precision: number | null, recall: number | null): number | null {
  if (precision === null || recall === null) return null;
  if (precision + recall === 0) return null;
  return (2 * precision * recall) / (precision + recall);
}

/**
 * ADR 0047 D6 nearest-rank percentile: sorted ascending, rank
 * `ceil(percentile * n)` (1-based), null on an empty population. Intentionally
 * not the Phase 6 helper's zero-on-empty floor semantics.
 */
export function nearestRankPercentile(values: readonly number[], percentile: number): number | null {
  if (!(percentile > 0 && percentile <= 1)) {
    throw new EvalScoreError(`percentile must be in (0, 1], received ${String(percentile)}`);
  }
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  for (const value of sorted) {
    if (!Number.isFinite(value)) throw new EvalScoreError("percentile inputs must be finite numbers");
  }
  const rank = Math.ceil(percentile * sorted.length);
  const index = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[index] ?? null;
}

function edgeDistance(expected: ScoreExpectedDefect, prediction: ScorePrediction): number | null {
  if (expected.file !== prediction.file) return null;
  if (expected.category !== prediction.category) return null;
  const distance = Math.abs(expected.line - prediction.line);
  return distance <= expected.lineTolerance ? distance : null;
}

interface FlowEdge {
  readonly to: number;
  readonly reverseIndex: number;
  capacity: number;
  readonly cost: number;
}

function createFlowGraph(nodeCount: number): FlowEdge[][] {
  const graph: FlowEdge[][] = [];
  for (let index = 0; index < nodeCount; index += 1) graph.push([]);
  return graph;
}

function addFlowEdge(graph: FlowEdge[][], from: number, to: number, cost: number): void {
  const fromEdges = graph[from];
  const toEdges = graph[to];
  if (fromEdges === undefined || toEdges === undefined) {
    throw new EvalScoreError(`flow edge ${from}->${to} is outside the graph`);
  }
  const forward: FlowEdge = { to, reverseIndex: toEdges.length, capacity: 1, cost };
  const backward: FlowEdge = { to: from, reverseIndex: fromEdges.length, capacity: 0, cost: -cost };
  fromEdges.push(forward);
  toEdges.push(backward);
}

interface FlowResult {
  readonly flow: number;
  readonly cost: number;
}

function minCostMaxFlow(graph: FlowEdge[][], source: number, sink: number): FlowResult {
  const nodeCount = graph.length;
  let flow = 0;
  let cost = 0;

  for (;;) {
    const distance = new Float64Array(nodeCount).fill(Number.POSITIVE_INFINITY);
    const previousNode = new Int32Array(nodeCount).fill(-1);
    const previousEdge = new Int32Array(nodeCount).fill(-1);
    const inQueue = new Uint8Array(nodeCount);
    const queue: number[] = [source];
    let head = 0;

    distance[source] = 0;
    inQueue[source] = 1;
    while (head < queue.length) {
      const from = queue[head];
      head += 1;
      if (from === undefined) continue;
      inQueue[from] = 0;
      const fromDistance = distance[from];
      const edges = graph[from];
      if (fromDistance === undefined || edges === undefined) continue;
      for (let edgeIndex = 0; edgeIndex < edges.length; edgeIndex += 1) {
        const edge = edges[edgeIndex];
        if (edge === undefined || edge.capacity <= 0) continue;
        const candidate = fromDistance + edge.cost;
        const current = distance[edge.to];
        if (current === undefined || candidate >= current) continue;
        distance[edge.to] = candidate;
        previousNode[edge.to] = from;
        previousEdge[edge.to] = edgeIndex;
        if (inQueue[edge.to] === 0) {
          inQueue[edge.to] = 1;
          queue.push(edge.to);
        }
      }
    }

    const pathCost = distance[sink];
    if (pathCost === undefined || !Number.isFinite(pathCost)) break;

    let node = sink;
    while (node !== source) {
      const from = previousNode[node];
      const edgeIndex = previousEdge[node];
      if (from === undefined || from < 0 || edgeIndex === undefined || edgeIndex < 0) {
        throw new EvalScoreError("min-cost flow predecessor chain is incomplete");
      }
      const edges = graph[from];
      const edge = edges?.[edgeIndex];
      const reverse = edge === undefined ? undefined : graph[edge.to]?.[edge.reverseIndex];
      if (edge === undefined || reverse === undefined) {
        throw new EvalScoreError("min-cost flow residual edge is missing");
      }
      edge.capacity -= 1;
      reverse.capacity += 1;
      node = from;
    }

    flow += 1;
    cost += pathCost;
  }

  return { flow, cost };
}

function solveMatching(
  expected: readonly ScoreExpectedDefect[],
  predictions: readonly ScorePrediction[],
  expectedIndices: readonly number[],
  predictionIndices: readonly number[],
): FlowResult {
  const expectedCount = expectedIndices.length;
  const predictionCount = predictionIndices.length;
  const source = 0;
  const expectedBase = 1;
  const predictionBase = expectedBase + expectedCount;
  const sink = predictionBase + predictionCount;
  const graph = createFlowGraph(sink + 1);

  for (let row = 0; row < expectedCount; row += 1) {
    addFlowEdge(graph, source, expectedBase + row, 0);
  }
  for (let column = 0; column < predictionCount; column += 1) {
    addFlowEdge(graph, predictionBase + column, sink, 0);
  }
  for (let row = 0; row < expectedCount; row += 1) {
    const expectedIndex = expectedIndices[row];
    const defect = expectedIndex === undefined ? undefined : expected[expectedIndex];
    if (defect === undefined) continue;
    for (let column = 0; column < predictionCount; column += 1) {
      const predictionIndex = predictionIndices[column];
      const prediction = predictionIndex === undefined ? undefined : predictions[predictionIndex];
      if (prediction === undefined) continue;
      const distance = edgeDistance(defect, prediction);
      if (distance === null) continue;
      addFlowEdge(graph, expectedBase + row, predictionBase + column, distance);
    }
  }

  return minCostMaxFlow(graph, source, sink);
}

function allIndices(count: number, excluded: ReadonlySet<number>): number[] {
  const indices: number[] = [];
  for (let index = 0; index < count; index += 1) {
    if (!excluded.has(index)) indices.push(index);
  }
  return indices;
}

function rangeIndices(start: number, end: number): number[] {
  const indices: number[] = [];
  for (let index = start; index < end; index += 1) indices.push(index);
  return indices;
}

interface SequenceState {
  readonly lastExpectedIndex: number;
  readonly distance: number;
  readonly parent: SequenceState | null;
  readonly pair: MatchedPair | null;
}

/**
 * ADR 0047 D6 matching: maximum cardinality, then minimum total absolute line
 * distance, then the lexicographically smallest sequence of matched prediction
 * indices in expected-defect order. The sequence is built position by position;
 * at each position the smallest prediction index that still admits an optimal
 * completion wins. Expected defects skipped before a chosen pair stay
 * unmatched, which is why an earlier defect can be left out when that yields a
 * smaller sequence element.
 */
export function matchExpectedToPredicted(
  expected: readonly ScoreExpectedDefect[],
  predictions: readonly ScorePrediction[],
): MatchingResult {
  const initial = solveMatching(
    expected,
    predictions,
    rangeIndices(0, expected.length),
    rangeIndices(0, predictions.length),
  );
  if (initial.flow === 0) return { pairs: [], cardinality: 0, totalDistance: 0 };

  const cardinality = initial.flow;
  const targetDistance = initial.cost;
  let states: SequenceState[] = [{ lastExpectedIndex: -1, distance: 0, parent: null, pair: null }];
  const usedPredictions = new Set<number>();

  for (let position = 0; position < cardinality; position += 1) {
    const pairsLeft = cardinality - position;
    let nextStates: SequenceState[] | null = null;

    for (let predictionIndex = 0; predictionIndex < predictions.length; predictionIndex += 1) {
      if (usedPredictions.has(predictionIndex)) continue;
      const prediction = predictions[predictionIndex];
      if (prediction === undefined) continue;

      const candidates: SequenceState[] = [];
      const seen = new Set<string>();
      for (const state of states) {
        for (let expectedIndex = state.lastExpectedIndex + 1; expectedIndex < expected.length; expectedIndex += 1) {
          const defect = expected[expectedIndex];
          if (defect === undefined) continue;
          const distance = edgeDistance(defect, prediction);
          if (distance === null) continue;
          const nextDistance = state.distance + distance;
          if (nextDistance > targetDistance) continue;

          const nextUsed = new Set(usedPredictions);
          nextUsed.add(predictionIndex);
          const completion = solveMatching(
            expected,
            predictions,
            rangeIndices(expectedIndex + 1, expected.length),
            allIndices(predictions.length, nextUsed),
          );
          if (completion.flow !== pairsLeft - 1) continue;
          if (completion.cost !== targetDistance - nextDistance) continue;

          const key = `${expectedIndex}:${nextDistance}`;
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push({
            lastExpectedIndex: expectedIndex,
            distance: nextDistance,
            parent: state,
            pair: { expectedIndex, predictionIndex, lineDistance: distance },
          });
        }
      }

      if (candidates.length > 0) {
        nextStates = candidates;
        usedPredictions.add(predictionIndex);
        break;
      }
    }

    if (nextStates === null) {
      throw new EvalScoreError("optimal matching reconstruction failed");
    }
    states = nextStates;
  }

  const pairs: MatchedPair[] = [];
  let cursor: SequenceState | null = states[0] ?? null;
  while (cursor !== null && cursor.pair !== null) {
    pairs.push(cursor.pair);
    cursor = cursor.parent;
  }
  pairs.reverse();

  return { pairs, cardinality, totalDistance: targetDistance };
}

function addTally(tallies: Map<string, CategoryTally>, category: string): CategoryTally {
  const existing = tallies.get(category);
  if (existing !== undefined) return existing;
  const created: CategoryTally = { truePositives: 0, falsePositives: 0, falseNegatives: 0 };
  tallies.set(category, created);
  return created;
}

/**
 * ADR 0047 D6 classification: matched = TP, unmatched prediction inside a
 * matched expected defect's file/category/tolerance window = duplicate FP,
 * any other unmatched prediction = FP, unmatched expected = FN.
 */
export function classifyExpectedToPredicted(
  expected: readonly ScoreExpectedDefect[],
  predictions: readonly ScorePrediction[],
): ClassifiedPopulation {
  const matching = matchExpectedToPredicted(expected, predictions);
  const matchedExpected = new Set(matching.pairs.map((pair) => pair.expectedIndex));
  const matchedPredictions = new Set(matching.pairs.map((pair) => pair.predictionIndex));
  const tallies = new Map<string, CategoryTally>();
  const confusion: ConfusionEntry[] = [];
  let duplicates = 0;

  for (const pair of matching.pairs) {
    const defect = expected[pair.expectedIndex];
    const prediction = predictions[pair.predictionIndex];
    if (defect === undefined || prediction === undefined) continue;
    addTally(tallies, defect.category).truePositives += 1;
    confusion.push({ predictedCategory: prediction.category, expectedCategory: defect.category });
  }

  for (let predictionIndex = 0; predictionIndex < predictions.length; predictionIndex += 1) {
    if (matchedPredictions.has(predictionIndex)) continue;
    const prediction = predictions[predictionIndex];
    if (prediction === undefined) continue;
    const duplicated = matching.pairs.some((pair) => {
      if (!matchedExpected.has(pair.expectedIndex)) return false;
      const defect = expected[pair.expectedIndex];
      return defect !== undefined && edgeDistance(defect, prediction) !== null;
    });
    if (duplicated) duplicates += 1;
    addTally(tallies, prediction.category).falsePositives += 1;
    confusion.push({ predictedCategory: prediction.category, expectedCategory: UNMATCHED_BUCKET });
  }

  for (let expectedIndex = 0; expectedIndex < expected.length; expectedIndex += 1) {
    if (matchedExpected.has(expectedIndex)) continue;
    const defect = expected[expectedIndex];
    if (defect === undefined) continue;
    addTally(tallies, defect.category).falseNegatives += 1;
    confusion.push({ predictedCategory: UNMATCHED_BUCKET, expectedCategory: defect.category });
  }

  return {
    counts: {
      expected: expected.length,
      predicted: predictions.length,
      truePositives: matching.cardinality,
      falsePositives: predictions.length - matching.cardinality,
      falseNegatives: expected.length - matching.cardinality,
      duplicates,
      lineDistance: matching.totalDistance,
    },
    categoryTallies: tallies,
    confusion,
  };
}

function buildPopulationMetrics(cases: readonly ClassifiedCase[], population: "raw" | "accepted"): PopulationMetrics {
  let expected = 0;
  let predicted = 0;
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let duplicates = 0;
  let lineDistance = 0;
  for (const entry of cases) {
    const counts = entry[population].counts;
    expected += counts.expected;
    predicted += counts.predicted;
    truePositives += counts.truePositives;
    falsePositives += counts.falsePositives;
    falseNegatives += counts.falseNegatives;
    duplicates += counts.duplicates;
    lineDistance += counts.lineDistance;
  }
  const precision = ratio(truePositives, truePositives + falsePositives);
  const recall = ratio(truePositives, truePositives + falseNegatives);
  return {
    caseCount: cases.length,
    expected,
    predicted,
    truePositives,
    falsePositives,
    falseNegatives,
    duplicates,
    precision,
    recall,
    f1: averageF1(precision, recall),
    duplicateRate: ratio(duplicates, truePositives + falsePositives),
    lineDistance,
  };
}

function buildCategoryMetrics(cases: readonly ClassifiedCase[], population: "raw" | "accepted"): CategoryMetrics[] {
  const merged = new Map<string, CategoryTally>();
  for (const entry of cases) {
    for (const [category, tally] of entry[population].categoryTallies) {
      const target = addTally(merged, category);
      target.truePositives += tally.truePositives;
      target.falsePositives += tally.falsePositives;
      target.falseNegatives += tally.falseNegatives;
    }
  }
  return [...merged.keys()].sort(compareText).map((category) => {
    const tally = merged.get(category);
    const truePositives = tally?.truePositives ?? 0;
    const falsePositives = tally?.falsePositives ?? 0;
    const falseNegatives = tally?.falseNegatives ?? 0;
    const precision = ratio(truePositives, truePositives + falsePositives);
    const recall = ratio(truePositives, truePositives + falseNegatives);
    return {
      category,
      truePositives,
      falsePositives,
      falseNegatives,
      precision,
      recall,
      f1: averageF1(precision, recall),
    };
  });
}

function sortedAxis(values: ReadonlySet<string>): string[] {
  return [...values]
    .filter((value) => value !== UNMATCHED_BUCKET)
    .sort(compareText)
    .concat(UNMATCHED_BUCKET);
}

function buildConfusion(cases: readonly ClassifiedCase[], population: "raw" | "accepted"): CategoryConfusion {
  const predicted = new Set<string>();
  const expected = new Set<string>();
  const entries: ConfusionEntry[] = [];
  for (const entry of cases) {
    for (const pair of entry[population].confusion) {
      predicted.add(pair.predictedCategory);
      expected.add(pair.expectedCategory);
      entries.push(pair);
    }
  }
  const predictedCategories = sortedAxis(predicted);
  const expectedCategories = sortedAxis(expected);
  const predictedIndex = new Map(predictedCategories.map((value, index) => [value, index]));
  const expectedIndex = new Map(expectedCategories.map((value, index) => [value, index]));
  const counts: number[][] = predictedCategories.map(() => expectedCategories.map(() => 0));
  for (const pair of entries) {
    const row = predictedIndex.get(pair.predictedCategory);
    const column = expectedIndex.get(pair.expectedCategory);
    const rowCounts = row === undefined ? undefined : counts[row];
    if (rowCounts === undefined || column === undefined) continue;
    rowCounts[column] = (rowCounts[column] ?? 0) + 1;
  }
  return { predictedCategories, expectedCategories, counts };
}

function readPrediction(value: unknown): ScorePrediction | null {
  if (!isRecord(value)) return null;
  const file = value.file;
  const line = value.line;
  const category = value.category;
  if (typeof file !== "string" || file.length === 0) return null;
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1) return null;
  if (!isKnownCategory(category)) return null;
  return { file, line, category };
}

function isAcceptedCandidate(value: unknown): value is ValidatedFinding {
  if (!isRecord(value)) return false;
  if (typeof value.status !== "string") return false;
  if (!Array.isArray(value.checks)) return false;
  const finding = value.finding;
  if (!isRecord(finding)) return false;
  return isKnownCategory(finding.category);
}

function copyUsage(value: unknown): ReviewUsage | null {
  if (!isRecord(value)) return null;
  const requests = nonNegativeInteger(value.requests);
  const retries = nonNegativeInteger(value.retries);
  const repairRequests = nonNegativeInteger(value.repairRequests);
  const incompleteRetries = nonNegativeInteger(value.incompleteRetries);
  if (requests === null || retries === null || repairRequests === null || incompleteRetries === null) return null;
  if (typeof value.costKnown !== "boolean") return null;
  const usage: ReviewUsage = {
    requests,
    retries,
    repairRequests,
    incompleteRetries,
    costKnown: value.costKnown,
  };
  const inputTokens = nonNegativeInteger(value.inputTokens);
  const outputTokens = nonNegativeInteger(value.outputTokens);
  const reasoningTokens = nonNegativeInteger(value.reasoningTokens);
  const totalTokens = nonNegativeInteger(value.totalTokens);
  const costUsd = nonNegativeNumber(value.costUsd);
  if (inputTokens !== null) usage.inputTokens = inputTokens;
  if (outputTokens !== null) usage.outputTokens = outputTokens;
  if (reasoningTokens !== null) usage.reasoningTokens = reasoningTokens;
  if (totalTokens !== null) usage.totalTokens = totalTokens;
  if (costUsd !== null) usage.costUsd = costUsd;
  return usage;
}

function copyStages(value: unknown): ScoreStageDuration[] {
  if (!Array.isArray(value)) return [];
  const stages: ScoreStageDuration[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const name = typeof entry.name === "string" && KNOWN_STAGE_NAMES.has(entry.name) ? entry.name : null;
    const ms = nonNegativeNumber(entry.ms);
    if (name === null || ms === null) continue;
    stages.push({ name, ms });
  }
  return stages;
}

function copyCache(value: unknown): CacheCounters | null {
  if (!isRecord(value)) return null;
  const counters: CacheCounters = {
    logicalUnits: nonNegativeInteger(value.logicalUnits),
    hits: nonNegativeInteger(value.hits),
    misses: nonNegativeInteger(value.misses),
    providerRequests: nonNegativeInteger(value.providerRequests),
    providerRequestsSaved: nonNegativeInteger(value.providerRequestsSaved),
    entries: nonNegativeInteger(value.entries),
    bytes: nonNegativeInteger(value.bytes),
    evictions: nonNegativeInteger(value.evictions),
  };
  return Object.values(counters).some((entry) => entry !== null) ? counters : null;
}

function extractArtifact(value: unknown): ArtifactExtraction {
  if (value === null || value === undefined) return { ok: false, code: "artifact_missing" };
  if (!isRecord(value)) return { ok: false, code: "artifact_invalid" };
  if (value.schemaVersion !== RUN_ARTIFACT_SCHEMA_VERSION) return { ok: false, code: "artifact_invalid" };
  const findings = value.findings;
  const validated = value.validated;
  if (!Array.isArray(findings) || !Array.isArray(validated)) return { ok: false, code: "artifact_invalid" };

  const raw: ScorePrediction[] = [];
  let malformedRawFindings = 0;
  for (const entry of findings) {
    const prediction = readPrediction(entry);
    if (prediction === null) malformedRawFindings += 1;
    else raw.push(prediction);
  }

  const accepted: ScorePrediction[] = [];
  let acceptedContractViolations = 0;
  for (const entry of validated) {
    if (!isRecord(entry) || entry.status !== "accepted") continue;
    if (!isAcceptedCandidate(entry) || !isAcceptedFinding(entry)) {
      acceptedContractViolations += 1;
      continue;
    }
    const category = entry.finding.category;
    accepted.push({
      file: entry.derivedTarget.file,
      line: entry.derivedTarget.line,
      category,
    });
  }

  return {
    ok: true,
    value: {
      raw,
      accepted,
      malformedRawFindings,
      acceptedContractViolations,
      usage: copyUsage(value.reviewUsage),
      units: {
        submitted: nonNegativeInteger(value.reviewUnitsSubmitted),
        reviewed: nonNegativeInteger(value.reviewUnitsReviewed),
        failed: nonNegativeInteger(value.reviewUnitsFailed),
      },
      stages: copyStages(value.stages),
      cache: copyCache(value.cache),
    },
  };
}

function emptyCounts(expected: number): PopulationCounts {
  return {
    expected,
    predicted: 0,
    truePositives: 0,
    falsePositives: 0,
    falseNegatives: 0,
    duplicates: 0,
    lineDistance: 0,
  };
}

function scoreCase(input: ScoreCaseInput): ScoredCase {
  const durationMs = nonNegativeNumber(input.durationMs);
  const base = {
    caseId: input.caseId,
    kind: input.kind,
    goldReview: input.goldReview,
    status: input.status,
    durationMs,
    expectedDefects: input.expected.length,
  };

  if (input.status !== "complete") {
    return {
      entry: {
        ...base,
        code: input.code,
        scored: false,
        raw: emptyCounts(input.expected.length),
        accepted: emptyCounts(input.expected.length),
        malformedRawFindings: 0,
        acceptedContractViolations: 0,
      },
      classification: null,
      usage: null,
      units: { submitted: null, reviewed: null, failed: null },
      stages: [],
      cache: null,
    };
  }

  const extraction = extractArtifact(input.artifact);
  if (!extraction.ok) {
    return {
      entry: {
        ...base,
        code: extraction.code,
        scored: false,
        raw: emptyCounts(input.expected.length),
        accepted: emptyCounts(input.expected.length),
        malformedRawFindings: 0,
        acceptedContractViolations: 0,
      },
      classification: null,
      usage: null,
      units: { submitted: null, reviewed: null, failed: null },
      stages: [],
      cache: null,
    };
  }

  const raw = classifyExpectedToPredicted(input.expected, extraction.value.raw);
  const accepted = classifyExpectedToPredicted(input.expected, extraction.value.accepted);
  return {
    entry: {
      ...base,
      code: input.code,
      scored: true,
      raw: raw.counts,
      accepted: accepted.counts,
      malformedRawFindings: extraction.value.malformedRawFindings,
      acceptedContractViolations: extraction.value.acceptedContractViolations,
    },
    classification: { raw, accepted },
    usage: extraction.value.usage,
    units: extraction.value.units,
    stages: extraction.value.stages,
    cache: extraction.value.cache,
  };
}

function buildCleanMetrics(cases: readonly ScoredCase[]): CleanMetrics {
  const clean = cases.filter((entry) => entry.entry.scored && entry.entry.kind === "clean");
  const adjudicated = clean.filter((entry) => entry.entry.goldReview === "adjudicated");
  // Malformed findings are still emitted findings: counting only parsed ones
  // would let an all-unparseable clean artifact pass the zero-raw-findings gate.
  const rawFindings = (entry: ScoredCase): number => entry.entry.raw.predicted + entry.entry.malformedRawFindings;
  const casesWithRaw = clean.filter((entry) => rawFindings(entry) > 0).length;
  const adjudicatedWithRaw = adjudicated.filter((entry) => rawFindings(entry) > 0).length;
  return {
    caseCount: clean.length,
    adjudicatedCaseCount: adjudicated.length,
    casesWithRawFindings: casesWithRaw,
    adjudicatedCasesWithRawFindings: adjudicatedWithRaw,
    rawFindingCasePercent: ratio(casesWithRaw * 100, clean.length),
    adjudicatedRawFindingCasePercent: ratio(adjudicatedWithRaw * 100, adjudicated.length),
    totalRawFindings: clean.reduce((sum, entry) => sum + rawFindings(entry), 0),
    totalAcceptedFindings: clean.reduce((sum, entry) => sum + entry.entry.accepted.predicted, 0),
  };
}

function sumOptional(values: readonly (number | null)[]): number | null {
  let total = 0;
  let known = 0;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    known += 1;
  }
  return known === 0 ? null : total;
}

function knownCostTotal(cases: readonly ReviewUsage[]): number {
  let total = 0;
  for (const usage of cases) {
    if (!usage.costKnown || usage.costUsd === undefined) {
      throw new EvalScoreError("cost total requires every requesting case to report a known cost");
    }
    total += usage.costUsd;
  }
  return total;
}

function tokenMetric(cases: readonly ReviewUsage[], read: (usage: ReviewUsage) => number | undefined): TokenMetric {
  const known = cases.filter((usage) => read(usage) !== undefined);
  const total = sumOptional(known.map((usage) => read(usage) ?? null));
  return {
    total,
    knownCases: known.length,
    coverage: ratio(known.length, cases.length),
  };
}

function buildUsageMetrics(cases: readonly ScoredCase[]): UsageMetrics {
  const usages = cases.flatMap((entry) => (entry.usage === null ? [] : [entry.usage]));
  const requestCases = usages.filter((usage) => usage.requests > 0);
  const knownCosts = requestCases.filter((usage) => usage.costKnown && usage.costUsd !== undefined);
  const costComplete = requestCases.length > 0 && knownCosts.length === requestCases.length;
  const units = cases.filter(
    (entry) => entry.units.submitted !== null || entry.units.reviewed !== null || entry.units.failed !== null,
  );
  return {
    casesWithUsage: usages.length,
    units: {
      submitted: sumOptional(units.map((entry) => entry.units.submitted)),
      reviewed: sumOptional(units.map((entry) => entry.units.reviewed)),
      failed: sumOptional(units.map((entry) => entry.units.failed)),
      casesReported: units.length,
    },
    requests: sumOptional(usages.map((usage) => usage.requests)),
    retries: sumOptional(usages.map((usage) => usage.retries)),
    repairRequests: sumOptional(usages.map((usage) => usage.repairRequests)),
    incompleteRetries: sumOptional(usages.map((usage) => usage.incompleteRetries)),
    tokens: {
      input: tokenMetric(usages, (usage) => usage.inputTokens),
      output: tokenMetric(usages, (usage) => usage.outputTokens),
      reasoning: tokenMetric(usages, (usage) => usage.reasoningTokens),
      total: tokenMetric(usages, (usage) => usage.totalTokens),
    },
    cost: {
      subtotalUsd: sumOptional(usages.map((usage) => (usage.costKnown ? (usage.costUsd ?? null) : null))),
      totalUsd: costComplete ? knownCostTotal(requestCases) : null,
      knownCases: usages.filter((usage) => usage.costKnown && usage.costUsd !== undefined).length,
      requestCases: requestCases.length,
      complete: costComplete,
    },
  };
}

function buildLatencyMetric(values: readonly number[]): LatencyMetric {
  return {
    cases: values.length,
    p50Ms: nearestRankPercentile(values, MEDIAN_PERCENTILE),
    p95Ms: nearestRankPercentile(values, P95_PERCENTILE),
  };
}

function buildLatencyMetrics(cases: readonly ScoredCase[]): LatencyMetrics {
  const wallClock: number[] = [];
  const stages = new Map<string, number[]>();
  for (const entry of cases) {
    if (entry.entry.durationMs !== null) wallClock.push(entry.entry.durationMs);
    for (const stage of entry.stages) {
      const values = stages.get(stage.name);
      if (values === undefined) stages.set(stage.name, [stage.ms]);
      else values.push(stage.ms);
    }
  }
  return {
    wallClock: buildLatencyMetric(wallClock),
    stages: [...stages.keys()].sort(compareText).map((stage) => ({
      stage,
      ...buildLatencyMetric(stages.get(stage) ?? []),
    })),
  };
}

function buildCacheMetrics(cases: readonly ScoredCase[]): CacheMetrics | null {
  const reported = cases.flatMap((entry) => (entry.cache === null ? [] : [entry.cache]));
  if (reported.length === 0) return null;
  return {
    cases: reported.length,
    logicalUnits: sumOptional(reported.map((entry) => entry.logicalUnits)),
    hits: sumOptional(reported.map((entry) => entry.hits)),
    misses: sumOptional(reported.map((entry) => entry.misses)),
    providerRequests: sumOptional(reported.map((entry) => entry.providerRequests)),
    providerRequestsSaved: sumOptional(reported.map((entry) => entry.providerRequestsSaved)),
    entries: sumOptional(reported.map((entry) => entry.entries)),
    bytes: sumOptional(reported.map((entry) => entry.bytes)),
    evictions: sumOptional(reported.map((entry) => entry.evictions)),
  };
}

function buildCaseCounts(cases: readonly ScoredCase[]): CaseCounts {
  let complete = 0;
  let failed = 0;
  let ineligible = 0;
  let pending = 0;
  let notRun = 0;
  let scored = 0;
  for (const entry of cases) {
    if (entry.entry.status === "complete") complete += 1;
    else if (entry.entry.status === "failed") failed += 1;
    else if (entry.entry.status === "ineligible") ineligible += 1;
    else if (entry.entry.status === "pending") pending += 1;
    else notRun += 1;
    if (entry.entry.scored) scored += 1;
  }
  return { total: cases.length, complete, failed, ineligible, pending, notRun, scored };
}

/**
 * ADR 0047 D6 scorer. Pure: scores recorded cases, never reads files, never
 * calls a clock, provider, or random source. `generatedAt` is injected so
 * re-scoring identical inputs stays byte-identical.
 */
export function buildScoreReport(input: ScoreReportInput): EvalScoreReport {
  const sortedCases = [...input.cases].sort((left, right) => compareText(left.caseId, right.caseId));
  for (const entry of sortedCases) {
    if (!CASE_ID_PATTERN.test(entry.caseId)) {
      throw new EvalScoreError(`invalid case id ${JSON.stringify(entry.caseId)}`);
    }
  }
  for (let index = 1; index < sortedCases.length; index += 1) {
    const previous = sortedCases[index - 1];
    const current = sortedCases[index];
    if (previous !== undefined && current !== undefined && previous.caseId === current.caseId) {
      throw new EvalScoreError(`duplicate case id ${current.caseId}`);
    }
  }

  const scored = sortedCases.map(scoreCase);
  const included = scored.filter((entry) => entry.entry.scored);
  const includedClassification = included.flatMap((entry) =>
    entry.classification === null ? [] : [entry.classification],
  );
  const bugCases = included
    .filter((entry) => entry.entry.kind !== "clean")
    .flatMap((entry) => (entry.classification === null ? [] : [entry.classification]));

  return {
    reportSchemaVersion: SCORE_REPORT_SCHEMA_VERSION,
    scorerVersion: SCORER_VERSION,
    runId: input.runId,
    generatedAt: input.generatedAt,
    codebleachCommit: input.codebleachCommit,
    suiteId: input.suiteId,
    corpusHash: input.corpusHash,
    caseIds: sortedCases.map((entry) => entry.caseId),
    partialCorpus: input.partialCorpus,
    identity: {
      ...input.identity,
      resolvedConfig: input.identity.resolvedConfig ?? null,
      scorerVersion: SCORER_VERSION,
    },
    caseCounts: buildCaseCounts(scored),
    incompleteCases: scored
      .filter((entry) => !entry.entry.scored)
      .map((entry) => ({
        caseId: entry.entry.caseId,
        status: entry.entry.status,
        code: entry.entry.code,
      })),
    metrics: {
      bugCases: {
        raw: buildPopulationMetrics(bugCases, "raw"),
        accepted: buildPopulationMetrics(bugCases, "accepted"),
      },
      allCases: {
        raw: buildPopulationMetrics(includedClassification, "raw"),
        accepted: buildPopulationMetrics(includedClassification, "accepted"),
      },
    },
    categories: {
      raw: buildCategoryMetrics(bugCases, "raw"),
      accepted: buildCategoryMetrics(bugCases, "accepted"),
      confusion: {
        raw: buildConfusion(bugCases, "raw"),
        accepted: buildConfusion(bugCases, "accepted"),
      },
    },
    clean: buildCleanMetrics(scored),
    usage: buildUsageMetrics(included),
    latency: buildLatencyMetrics(included),
    cache: buildCacheMetrics(included),
    cases: scored.map((entry) => entry.entry),
  };
}

/** Canonical JSON (sorted keys), trailing newline, `\n` line endings. */
export function renderScoreReportJson(report: EvalScoreReport): string {
  return `${canonicalJson(report)}\n`;
}

function formatMetric(value: number | null, digits = 4): string {
  return value === null ? "null" : value.toFixed(digits);
}

function formatInteger(value: number | null): string {
  return value === null ? "null" : String(value);
}

function formatUsd(value: number | null): string {
  return value === null ? "null" : value.toFixed(6);
}

function cell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function metricsTable(pair: PopulationPair): string[] {
  const lines = [
    "| Population | TP | FP | FN | Precision | Recall | F1 | Duplicates | Duplicate rate |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const [label, metrics] of [
    ["Raw", pair.raw],
    ["Accepted", pair.accepted],
  ] as const) {
    lines.push(
      `| ${label} | ${metrics.truePositives} | ${metrics.falsePositives} | ${metrics.falseNegatives} | ` +
        `${formatMetric(metrics.precision)} | ${formatMetric(metrics.recall)} | ${formatMetric(metrics.f1)} | ` +
        `${metrics.duplicates} | ${formatMetric(metrics.duplicateRate)} |`,
    );
  }
  return lines;
}

function categoryTable(categories: readonly CategoryMetrics[]): string[] {
  const lines = [
    "| Category | TP | FP | FN | Precision | Recall | F1 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  if (categories.length === 0) {
    lines.push("| _none_ | 0 | 0 | 0 | null | null | null |");
    return lines;
  }
  for (const entry of categories) {
    lines.push(
      `| ${cell(entry.category)} | ${entry.truePositives} | ${entry.falsePositives} | ${entry.falseNegatives} | ` +
        `${formatMetric(entry.precision)} | ${formatMetric(entry.recall)} | ${formatMetric(entry.f1)} |`,
    );
  }
  return lines;
}

function confusionTable(confusion: CategoryConfusion): string[] {
  const header = `| Predicted \\ Expected | ${confusion.expectedCategories.map(cell).join(" | ")} |`;
  const separator = `| --- | ${confusion.expectedCategories.map(() => "---").join(" | ")} |`;
  const lines = [header, separator];
  for (let row = 0; row < confusion.predictedCategories.length; row += 1) {
    const label = confusion.predictedCategories[row] ?? "";
    const counts = confusion.counts[row] ?? [];
    lines.push(
      `| ${cell(label)} | ${confusion.expectedCategories.map((_, column) => counts[column] ?? 0).join(" | ")} |`,
    );
  }
  return lines;
}

function renderIncomplete(incompleteCases: readonly IncompleteCase[]): string[] {
  if (incompleteCases.length === 0) return ["No incomplete cases."];
  return [
    "| Case | Status | Code |",
    "| --- | --- | --- |",
    ...incompleteCases.map((entry) => `| ${cell(entry.caseId)} | ${cell(entry.status)} | ${cell(entry.code)} |`),
  ];
}

function renderCaseTable(cases: readonly CaseScore[]): string[] {
  const lines = [
    "| Case | Kind | Status | Scored | Raw FP | Accepted FP | Code |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of cases) {
    lines.push(
      `| ${cell(entry.caseId)} | ${entry.kind} | ${entry.status} | ${entry.scored} | ` +
        `${entry.raw.falsePositives} | ${entry.accepted.falsePositives} | ${cell(entry.code)} |`,
    );
  }
  return lines;
}

function renderUsage(report: EvalScoreReport): string[] {
  const usage = report.usage;
  return [
    `- Cases with usage: ${usage.casesWithUsage}`,
    `- Units submitted/reviewed/failed: ${formatInteger(usage.units.submitted)} / ` +
      `${formatInteger(usage.units.reviewed)} / ${formatInteger(usage.units.failed)}`,
    `- Provider requests: ${formatInteger(usage.requests)}`,
    `- Retries: ${formatInteger(usage.retries)}`,
    `- Repair requests: ${formatInteger(usage.repairRequests)}`,
    `- Cap escalations: ${formatInteger(usage.incompleteRetries)}`,
    "",
    "| Tokens | Total | Known cases | Coverage |",
    "| --- | --- | --- | --- |",
    `| Input | ${formatInteger(usage.tokens.input.total)} | ${usage.tokens.input.knownCases} | ` +
      `${formatMetric(usage.tokens.input.coverage)} |`,
    `| Output | ${formatInteger(usage.tokens.output.total)} | ${usage.tokens.output.knownCases} | ` +
      `${formatMetric(usage.tokens.output.coverage)} |`,
    `| Reasoning | ${formatInteger(usage.tokens.reasoning.total)} | ${usage.tokens.reasoning.knownCases} | ` +
      `${formatMetric(usage.tokens.reasoning.coverage)} |`,
    `| Total | ${formatInteger(usage.tokens.total.total)} | ${usage.tokens.total.knownCases} | ` +
      `${formatMetric(usage.tokens.total.coverage)} |`,
    "",
    "| Cost | Value |",
    "| --- | --- |",
    `| Subtotal (USD) | ${formatUsd(usage.cost.subtotalUsd)} |`,
    `| Total (USD) | ${formatUsd(usage.cost.totalUsd)} |`,
    `| Known-cost cases | ${usage.cost.knownCases} |`,
    `| Requesting cases | ${usage.cost.requestCases} |`,
    `| Complete | ${usage.cost.complete} |`,
  ];
}

function renderLatency(report: EvalScoreReport): string[] {
  const lines = [
    "| Dimension | Cases | p50 (ms) | p95 (ms) |",
    "| --- | --- | --- | --- |",
    `| wall-clock | ${report.latency.wallClock.cases} | ${formatMetric(report.latency.wallClock.p50Ms, 2)} | ` +
      `${formatMetric(report.latency.wallClock.p95Ms, 2)} |`,
  ];
  for (const stage of report.latency.stages) {
    lines.push(
      `| stage:${cell(stage.stage)} | ${stage.cases} | ${formatMetric(stage.p50Ms, 2)} | ` +
        `${formatMetric(stage.p95Ms, 2)} |`,
    );
  }
  return lines;
}

function renderCache(report: EvalScoreReport): string[] {
  const cache = report.cache;
  if (cache === null) return ["No cache counters reported."];
  return [
    `- Cases reporting cache counters: ${cache.cases}`,
    `- Logical units: ${formatInteger(cache.logicalUnits)}`,
    `- Hits: ${formatInteger(cache.hits)}`,
    `- Misses: ${formatInteger(cache.misses)}`,
    `- Provider requests: ${formatInteger(cache.providerRequests)}`,
    `- Provider requests saved: ${formatInteger(cache.providerRequestsSaved)}`,
    `- Entries: ${formatInteger(cache.entries)}`,
    `- Bytes: ${formatInteger(cache.bytes)}`,
    `- Evictions: ${formatInteger(cache.evictions)}`,
  ];
}

/**
 * ADR 0047 D6 Markdown summary, generated from the same report object. Only
 * aggregate-safe fields: no source, prompts, evidence, raw payloads, secrets,
 * or file paths.
 */
export function renderScoreReportMarkdown(report: EvalScoreReport): string {
  const lines = [
    "# CodeBleach evaluation score",
    "",
    `- Run: ${cell(report.runId)}`,
    `- Generated: ${cell(report.generatedAt)}`,
    `- Scorer version: ${report.scorerVersion}`,
    `- Suite: ${cell(report.suiteId)}`,
    `- Corpus hash: ${cell(report.corpusHash ?? "null")}`,
    `- CodeBleach commit: ${cell(report.codebleachCommit ?? "null")}`,
    `- Partial corpus: ${report.partialCorpus}`,
    `- Cases: ${report.caseCounts.scored} scored / ${report.caseCounts.total} total ` +
      `(${report.incompleteCases.length} incomplete)`,
    `- Usage/latency/cache aggregates: scored cases only (complete + readable artifact)`,
    "",
    "## Bug cases (headline)",
    "",
    ...metricsTable(report.metrics.bugCases),
    "",
    "## All cases",
    "",
    ...metricsTable(report.metrics.allCases),
    "",
    "## Clean controls",
    "",
    `- Clean cases: ${report.clean.caseCount} (adjudicated: ${report.clean.adjudicatedCaseCount})`,
    `- Cases with raw findings: ${report.clean.casesWithRawFindings} / ${report.clean.caseCount} ` +
      `(${formatMetric(report.clean.rawFindingCasePercent, 2)}%)`,
    `- Adjudicated cases with raw findings: ${report.clean.adjudicatedCasesWithRawFindings} / ` +
      `${report.clean.adjudicatedCaseCount} (${formatMetric(report.clean.adjudicatedRawFindingCasePercent, 2)}%)`,
    `- Total raw findings: ${report.clean.totalRawFindings}`,
    `- Total accepted findings: ${report.clean.totalAcceptedFindings}`,
    "",
    "## Per-category (bug cases, raw)",
    "",
    ...categoryTable(report.categories.raw),
    "",
    "## Per-category (bug cases, accepted)",
    "",
    ...categoryTable(report.categories.accepted),
    "",
    "## Category confusion (bug cases, raw)",
    "",
    ...confusionTable(report.categories.confusion.raw),
    "",
    "## Category confusion (bug cases, accepted)",
    "",
    ...confusionTable(report.categories.confusion.accepted),
    "",
    "## Usage",
    "",
    ...renderUsage(report),
    "",
    "## Latency",
    "",
    ...renderLatency(report),
    "",
    "## Cache",
    "",
    ...renderCache(report),
    "",
    "## Cases",
    "",
    ...renderCaseTable(report.cases),
    "",
    "## Incomplete cases",
    "",
    ...renderIncomplete(report.incompleteCases),
    "",
  ];
  return lines.join("\n");
}
