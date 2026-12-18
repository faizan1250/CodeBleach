import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeScoreReport } from "../../evals/report.ts";
import {
  buildScoreReport,
  classifyExpectedToPredicted,
  EvalScoreError,
  matchExpectedToPredicted,
  MEDIAN_PERCENTILE,
  nearestRankPercentile,
  P95_PERCENTILE,
  renderScoreReportJson,
  renderScoreReportMarkdown,
  SCORER_VERSION,
  SCORE_REPORT_SCHEMA_VERSION,
  type ScoreCaseInput,
  type ScoreExpectedDefect,
  type ScorePrediction,
  type ScoreReportInput,
} from "../../evals/score.ts";
import type { PrimaryCategory } from "../../evals/types.ts";

const COMMIT = "a".repeat(40);

function expected(
  file: string,
  line: number,
  lineTolerance = 0,
  category: PrimaryCategory = "bug",
): ScoreExpectedDefect {
  return { file, line, lineTolerance, category };
}

function prediction(file: string, line: number, category: PrimaryCategory = "bug"): ScorePrediction {
  return { file, line, category };
}

function lineDistance(defect: ScoreExpectedDefect, candidate: ScorePrediction): number | null {
  if (defect.file !== candidate.file || defect.category !== candidate.category) return null;
  const distance = Math.abs(defect.line - candidate.line);
  return distance <= defect.lineTolerance ? distance : null;
}

function acceptedValidated(file: string, line: number, category: PrimaryCategory = "bug"): Record<string, unknown> {
  return {
    finding: { file, line, category },
    status: "accepted",
    checks: [],
    derivedTarget: { file, line, side: "RIGHT", kind: "added" },
    derivedAttribution: {
      introducedByPr: true,
      basis: { kind: "added-lines", evidenceIndex: 0, file, lines: [line] },
    },
  };
}

interface ArtifactOptions {
  readonly findings?: readonly unknown[];
  readonly validated?: readonly unknown[];
  readonly usage?: unknown;
  readonly units?: {
    readonly submitted: number | null;
    readonly reviewed: number | null;
    readonly failed: number | null;
  };
  readonly stages?: readonly unknown[];
  readonly cache?: unknown;
  readonly schemaVersion?: number;
}

function artifact(options: ArtifactOptions = {}): Record<string, unknown> {
  return {
    schemaVersion: options.schemaVersion ?? 2,
    findings: options.findings ?? [],
    validated: options.validated ?? [],
    reviewUsage: options.usage ?? null,
    reviewUnitsSubmitted: options.units?.submitted ?? null,
    reviewUnitsReviewed: options.units?.reviewed ?? null,
    reviewUnitsFailed: options.units?.failed ?? null,
    stages: options.stages ?? [],
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  };
}

function usage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requests: 1,
    retries: 0,
    repairRequests: 0,
    incompleteRetries: 0,
    costKnown: false,
    ...overrides,
  };
}

function bugCase(overrides: Partial<ScoreCaseInput> & { readonly caseId: string }): ScoreCaseInput {
  return {
    caseId: overrides.caseId,
    kind: overrides.kind ?? "synthetic-bug",
    goldReview: overrides.goldReview ?? "adjudicated",
    status: overrides.status ?? "complete",
    code: overrides.code ?? "complete",
    durationMs: overrides.durationMs === undefined ? 100 : overrides.durationMs,
    expected: overrides.expected ?? [],
    artifact: overrides.artifact === undefined ? artifact() : overrides.artifact,
  };
}

function reportInput(cases: readonly ScoreCaseInput[], overrides: Partial<ScoreReportInput> = {}): ScoreReportInput {
  return {
    runId: "run-test",
    generatedAt: "2026-01-01T00:00:00.000Z",
    codebleachCommit: COMMIT,
    suiteId: "primary-v1",
    corpusHash: "corpus-hash",
    partialCorpus: false,
    identity: {
      provider: "muse-spark",
      model: "muse-spark-1",
      promptVersion: "1",
      promptHash: "prompt-hash",
      configHash: "config-hash",
      rawOutputSchemaVersion: 1,
    },
    cases,
    ...overrides,
  };
}

describe("matching", () => {
  test("matches an exact location", () => {
    const result = matchExpectedToPredicted([expected("src/a.ts", 10)], [prediction("src/a.ts", 10)]);
    expect(result).toEqual({
      pairs: [{ expectedIndex: 0, predictionIndex: 0, lineDistance: 0 }],
      cardinality: 1,
      totalDistance: 0,
    });
  });

  test("accepts a line inside tolerance", () => {
    const result = matchExpectedToPredicted([expected("src/a.ts", 10, 2)], [prediction("src/a.ts", 12)]);
    expect(result.cardinality).toBe(1);
    expect(result.totalDistance).toBe(2);
  });

  test("rejects a line outside tolerance", () => {
    const result = classifyExpectedToPredicted([expected("src/a.ts", 10, 1)], [prediction("src/a.ts", 12)]);
    expect(result.counts).toMatchObject({
      truePositives: 0,
      falsePositives: 1,
      falseNegatives: 1,
      duplicates: 0,
    });
  });

  test("requires the same path", () => {
    const result = classifyExpectedToPredicted([expected("src/a.ts", 10, 5)], [prediction("src/b.ts", 10)]);
    expect(result.counts.truePositives).toBe(0);
    expect(result.counts.falsePositives).toBe(1);
  });

  test("requires the same category", () => {
    const result = classifyExpectedToPredicted(
      [expected("src/a.ts", 10, 5, "bug")],
      [prediction("src/a.ts", 10, "security")],
    );
    expect(result.counts.truePositives).toBe(0);
    expect(result.counts.falsePositives).toBe(1);
  });

  test("finds maximum cardinality where greedy order would fail", () => {
    const defects = [expected("src/a.ts", 10, 2), expected("src/a.ts", 12)];
    const predictions = [prediction("src/a.ts", 12), prediction("src/a.ts", 10)];
    const result = matchExpectedToPredicted(defects, predictions);
    expect(result.cardinality).toBe(2);
    expect(result.pairs).toEqual([
      { expectedIndex: 0, predictionIndex: 1, lineDistance: 0 },
      { expectedIndex: 1, predictionIndex: 0, lineDistance: 0 },
    ]);
  });

  test("never matches one prediction to two expected defects", () => {
    const result = matchExpectedToPredicted(
      [expected("src/a.ts", 10, 5), expected("src/a.ts", 12, 5)],
      [prediction("src/a.ts", 11)],
    );
    expect(result.cardinality).toBe(1);
    expect(result.pairs).toEqual([{ expectedIndex: 0, predictionIndex: 0, lineDistance: 1 }]);
    expect(result.totalDistance).toBe(1);
  });

  test("finds maximum cardinality across overlapping expected windows", () => {
    const result = matchExpectedToPredicted(
      [expected("src/a.ts", 10, 5), expected("src/a.ts", 12, 5)],
      [prediction("src/a.ts", 10), prediction("src/a.ts", 12)],
    );
    expect(result.cardinality).toBe(2);
  });

  test("minimizes total line distance before lexicographic order", () => {
    const defects = [expected("src/a.ts", 10, 10), expected("src/a.ts", 14, 10)];
    const predictions = [prediction("src/a.ts", 12), prediction("src/a.ts", 10)];
    const result = matchExpectedToPredicted(defects, predictions);
    expect(result.totalDistance).toBe(2);
    expect(result.pairs).toEqual([
      { expectedIndex: 0, predictionIndex: 1, lineDistance: 0 },
      { expectedIndex: 1, predictionIndex: 0, lineDistance: 2 },
    ]);
  });

  test("breaks ties by smallest prediction index in expected order", () => {
    const result = matchExpectedToPredicted(
      [expected("src/a.ts", 10), expected("src/a.ts", 20)],
      [prediction("src/a.ts", 10), prediction("src/a.ts", 10), prediction("src/a.ts", 20)],
    );
    expect(result.pairs).toEqual([
      { expectedIndex: 0, predictionIndex: 0, lineDistance: 0 },
      { expectedIndex: 1, predictionIndex: 2, lineDistance: 0 },
    ]);
  });

  test("prefers a smaller prediction sequence over matching the earliest defect", () => {
    const defects = [expected("src/a.ts", 30), expected("src/a.ts", 20), expected("src/a.ts", 30, 10)];
    const predictions = [prediction("src/a.ts", 20), prediction("src/a.ts", 30)];
    const result = matchExpectedToPredicted(defects, predictions);
    expect(result.cardinality).toBe(2);
    expect(result.totalDistance).toBe(0);
    expect(result.pairs).toEqual([
      { expectedIndex: 1, predictionIndex: 0, lineDistance: 0 },
      { expectedIndex: 2, predictionIndex: 1, lineDistance: 0 },
    ]);
  });

  test("is permutation-invariant for classification counts", () => {
    const defects = [expected("src/a.ts", 10, 2), expected("src/b.ts", 5, 1)];
    const predictions = [
      prediction("src/a.ts", 10),
      prediction("src/a.ts", 11),
      prediction("src/b.ts", 5),
      prediction("src/c.ts", 1),
    ];
    const baseline = classifyExpectedToPredicted(defects, predictions).counts;
    const permutedPredictions = [predictions[2], predictions[0], predictions[3], predictions[1]].filter(
      (entry): entry is ScorePrediction => entry !== undefined,
    );
    expect(classifyExpectedToPredicted(defects, permutedPredictions).counts).toEqual(baseline);
    const permutedDefects = [defects[1], defects[0]].filter(
      (entry): entry is ScoreExpectedDefect => entry !== undefined,
    );
    expect(classifyExpectedToPredicted(permutedDefects, predictions).counts).toEqual(baseline);
  });

  test("agrees with brute-force optimal matching on seeded random cases", () => {
    let seed = 12345;
    const random = (limit: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    for (let trial = 0; trial < 100; trial += 1) {
      const defects: ScoreExpectedDefect[] = [];
      for (let index = 0; index < 1 + random(3); index += 1) {
        defects.push({
          file: random(2) === 0 ? "a" : "b",
          line: 1 + random(8),
          lineTolerance: random(3),
          category: random(2) === 0 ? "bug" : "security",
        });
      }
      const predictions: ScorePrediction[] = [];
      for (let index = 0; index < 1 + random(4); index += 1) {
        predictions.push({
          file: random(2) === 0 ? "a" : "b",
          line: 1 + random(8),
          category: random(2) === 0 ? "bug" : "security",
        });
      }

      const matchings: {
        readonly pairs: { readonly expected: number; readonly prediction: number; readonly distance: number }[];
      }[] = [];
      const walk = (
        expectedIndex: number,
        used: ReadonlySet<number>,
        pairs: { expected: number; prediction: number; distance: number }[],
      ): void => {
        if (expectedIndex === defects.length) {
          matchings.push({ pairs: [...pairs] });
          return;
        }
        walk(expectedIndex + 1, used, pairs);
        const defect = defects[expectedIndex];
        if (defect === undefined) return;
        for (let predictionIndex = 0; predictionIndex < predictions.length; predictionIndex += 1) {
          if (used.has(predictionIndex)) continue;
          const candidate = predictions[predictionIndex];
          if (candidate === undefined) continue;
          const distance = lineDistance(defect, candidate);
          if (distance === null) continue;
          const nextUsed = new Set(used);
          nextUsed.add(predictionIndex);
          pairs.push({ expected: expectedIndex, prediction: predictionIndex, distance });
          walk(expectedIndex + 1, nextUsed, pairs);
          pairs.pop();
        }
      };
      walk(0, new Set(), []);

      const cardinality = Math.max(...matchings.map((entry) => entry.pairs.length));
      const atCardinality = matchings.filter((entry) => entry.pairs.length === cardinality);
      const distance = Math.min(
        ...atCardinality.map((entry) => entry.pairs.reduce((sum, pair) => sum + pair.distance, 0)),
      );
      const optimal = atCardinality
        .filter((entry) => entry.pairs.reduce((sum, pair) => sum + pair.distance, 0) === distance)
        .map((entry) =>
          [...entry.pairs].sort((left, right) => left.expected - right.expected).map((pair) => pair.prediction),
        )
        .sort((left, right) => {
          for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
            const leftValue = left[index] ?? 0;
            const rightValue = right[index] ?? 0;
            if (leftValue !== rightValue) return leftValue - rightValue;
          }
          return left.length - right.length;
        });

      const actual = matchExpectedToPredicted(defects, predictions);
      expect(actual.cardinality).toBe(cardinality);
      expect(actual.totalDistance).toBe(distance);
      expect(actual.pairs.map((pair) => pair.predictionIndex)).toEqual(optimal[0] ?? []);
    }
  });

  test("returns empty counts for empty inputs", () => {
    expect(classifyExpectedToPredicted([], []).counts).toEqual({
      expected: 0,
      predicted: 0,
      truePositives: 0,
      falsePositives: 0,
      falseNegatives: 0,
      duplicates: 0,
      lineDistance: 0,
    });
    expect(classifyExpectedToPredicted([], [prediction("src/a.ts", 1)]).counts).toMatchObject({
      falsePositives: 1,
      falseNegatives: 0,
    });
    expect(classifyExpectedToPredicted([expected("src/a.ts", 1)], []).counts).toMatchObject({
      falsePositives: 0,
      falseNegatives: 1,
    });
  });
});

describe("classification", () => {
  test("counts a second prediction for the same defect as a duplicate false positive", () => {
    const result = classifyExpectedToPredicted(
      [expected("src/a.ts", 10, 2)],
      [prediction("src/a.ts", 10), prediction("src/a.ts", 11)],
    );
    expect(result.counts).toMatchObject({
      truePositives: 1,
      falsePositives: 1,
      falseNegatives: 0,
      duplicates: 1,
    });
  });

  test("does not count a far prediction as a duplicate", () => {
    const result = classifyExpectedToPredicted(
      [expected("src/a.ts", 10, 2)],
      [prediction("src/a.ts", 10), prediction("src/a.ts", 20)],
    );
    expect(result.counts.falsePositives).toBe(1);
    expect(result.counts.duplicates).toBe(0);
  });

  test("does not count a different-category prediction as a duplicate", () => {
    const result = classifyExpectedToPredicted(
      [expected("src/a.ts", 10, 2, "bug")],
      [prediction("src/a.ts", 10, "bug"), prediction("src/a.ts", 11, "null-handling")],
    );
    expect(result.counts.falsePositives).toBe(1);
    expect(result.counts.duplicates).toBe(0);
  });

  test("builds per-category metrics and an unmatched confusion bucket", () => {
    const result = classifyExpectedToPredicted(
      [expected("src/a.ts", 10, 0, "bug"), expected("src/a.ts", 20, 0, "null-handling")],
      [prediction("src/a.ts", 10, "bug"), prediction("src/a.ts", 20, "bug"), prediction("src/a.ts", 99, "security")],
    );
    expect(result.counts).toMatchObject({ truePositives: 1, falsePositives: 2, falseNegatives: 1 });
    expect(result.categoryTallies.get("bug")).toEqual({ truePositives: 1, falsePositives: 1, falseNegatives: 0 });
    expect(result.categoryTallies.get("null-handling")).toEqual({
      truePositives: 0,
      falsePositives: 0,
      falseNegatives: 1,
    });
    expect(result.categoryTallies.get("security")).toEqual({ truePositives: 0, falsePositives: 1, falseNegatives: 0 });
    expect(result.confusion).toEqual([
      { predictedCategory: "bug", expectedCategory: "bug" },
      { predictedCategory: "bug", expectedCategory: "unmatched" },
      { predictedCategory: "security", expectedCategory: "unmatched" },
      { predictedCategory: "unmatched", expectedCategory: "null-handling" },
    ]);
  });
});

describe("percentiles", () => {
  test("returns null on an empty population", () => {
    expect(nearestRankPercentile([], MEDIAN_PERCENTILE)).toBeNull();
    expect(nearestRankPercentile([], P95_PERCENTILE)).toBeNull();
  });

  test("uses nearest-rank boundaries", () => {
    expect(nearestRankPercentile([42], MEDIAN_PERCENTILE)).toBe(42);
    expect(nearestRankPercentile([42], P95_PERCENTILE)).toBe(42);
    expect(nearestRankPercentile([10, 20], MEDIAN_PERCENTILE)).toBe(10);
    expect(nearestRankPercentile([10, 20], P95_PERCENTILE)).toBe(20);
    expect(nearestRankPercentile([40, 10, 30, 20], MEDIAN_PERCENTILE)).toBe(20);
    expect(nearestRankPercentile([40, 10, 30, 20], P95_PERCENTILE)).toBe(40);
    expect(nearestRankPercentile([10, 20, 30], MEDIAN_PERCENTILE)).toBe(20);
  });

  test("uses ceil(percentile * n) for larger populations", () => {
    const twenty = Array.from({ length: 20 }, (_, index) => index + 1);
    expect(nearestRankPercentile(twenty, MEDIAN_PERCENTILE)).toBe(10);
    expect(nearestRankPercentile(twenty, P95_PERCENTILE)).toBe(19);
    const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(nearestRankPercentile(hundred, MEDIAN_PERCENTILE)).toBe(50);
    expect(nearestRankPercentile(hundred, P95_PERCENTILE)).toBe(95);
  });

  test("rejects invalid percentiles and non-finite inputs", () => {
    expect(() => nearestRankPercentile([1], 0)).toThrow(EvalScoreError);
    expect(() => nearestRankPercentile([1], 1.01)).toThrow(EvalScoreError);
    expect(() => nearestRankPercentile([1], Number.NaN)).toThrow(EvalScoreError);
    expect(() => nearestRankPercentile([Number.POSITIVE_INFINITY], 0.5)).toThrow(EvalScoreError);
  });
});

describe("accepted population", () => {
  test("diverges from raw when validation rejects a finding", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          expected: [expected("src/a.ts", 10)],
          artifact: artifact({
            findings: [{ ...prediction("src/a.ts", 10), title: "raw" }],
            validated: [{ finding: { file: "src/a.ts", line: 10, category: "bug" }, status: "rejected", checks: [] }],
          }),
        }),
      ]),
    );
    expect(report.metrics.bugCases.raw).toMatchObject({ truePositives: 1, falsePositives: 0, falseNegatives: 0 });
    expect(report.metrics.bugCases.accepted).toMatchObject({
      truePositives: 0,
      falsePositives: 0,
      falseNegatives: 1,
    });
  });

  test("uses derivedTarget and requires the accepted invariant", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          expected: [expected("src/a.ts", 10, 1)],
          artifact: artifact({
            findings: [],
            validated: [
              acceptedValidated("src/a.ts", 11),
              {
                finding: { file: "src/a.ts", line: 10, category: "bug" },
                status: "accepted",
                checks: [],
              },
            ],
          }),
        }),
      ]),
    );
    expect(report.metrics.bugCases.accepted).toMatchObject({ truePositives: 1, falsePositives: 0, falseNegatives: 0 });
    expect(report.cases[0]?.acceptedContractViolations).toBe(1);
  });

  test("ignores rejected and inconclusive validated entries", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          expected: [expected("src/a.ts", 10)],
          artifact: artifact({
            validated: [
              { finding: { file: "src/a.ts", line: 10, category: "bug" }, status: "rejected", checks: [] },
              { finding: { file: "src/a.ts", line: 10, category: "bug" }, status: "inconclusive", checks: [] },
            ],
          }),
        }),
      ]),
    );
    expect(report.metrics.bugCases.accepted.truePositives).toBe(0);
    expect(report.cases[0]?.acceptedContractViolations).toBe(0);
  });

  test("ignores malformed raw findings safely", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          expected: [expected("src/a.ts", 10)],
          artifact: artifact({
            findings: [
              { file: "src/a.ts", line: 0, category: "bug" },
              { file: "", line: 10, category: "bug" },
              { file: "src/a.ts", line: 10, category: "unknown" },
              null,
            ],
          }),
        }),
      ]),
    );
    expect(report.cases[0]?.malformedRawFindings).toBe(4);
    expect(report.metrics.bugCases.raw.predicted).toBe(0);
  });
});

describe("clean controls", () => {
  test("reports clean cases with and without raw findings", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-bug",
          expected: [expected("src/a.ts", 10)],
          artifact: artifact({ findings: [{ file: "src/a.ts", line: 10, category: "bug" }] }),
        }),
        bugCase({
          caseId: "case-clean-a",
          kind: "clean",
          goldReview: "adjudicated",
          expected: [],
          artifact: artifact({ findings: [{ file: "src/a.ts", line: 1, category: "bug" }] }),
        }),
        bugCase({
          caseId: "case-clean-b",
          kind: "clean",
          goldReview: "pending",
          expected: [],
          artifact: artifact(),
        }),
      ]),
    );
    expect(report.clean).toEqual({
      caseCount: 2,
      adjudicatedCaseCount: 1,
      casesWithRawFindings: 1,
      adjudicatedCasesWithRawFindings: 1,
      rawFindingCasePercent: 50,
      adjudicatedRawFindingCasePercent: 100,
      totalRawFindings: 1,
      totalAcceptedFindings: 0,
    });
    expect(report.metrics.bugCases.raw).toMatchObject({ truePositives: 1, falsePositives: 0, falseNegatives: 0 });
    expect(report.metrics.allCases.raw).toMatchObject({ truePositives: 1, falsePositives: 1, falseNegatives: 0 });
  });

  test("keeps bug metrics empty for an all-clean suite", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({ caseId: "case-clean-a", kind: "clean", expected: [], artifact: artifact() }),
        bugCase({ caseId: "case-clean-b", kind: "clean", expected: [], artifact: artifact() }),
      ]),
    );
    expect(report.caseCounts.scored).toBe(2);
    expect(report.metrics.bugCases.raw).toMatchObject({
      caseCount: 0,
      truePositives: 0,
      precision: null,
      recall: null,
      f1: null,
      duplicateRate: null,
    });
    expect(report.categories.raw).toEqual([]);
  });

  test("counts unparseable raw findings on clean cases", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-clean",
          kind: "clean",
          expected: [],
          artifact: artifact({ findings: [{ file: "", line: 1, category: "bug" }, null] }),
        }),
      ]),
    );
    expect(report.cases[0]?.malformedRawFindings).toBe(2);
    expect(report.clean.casesWithRawFindings).toBe(1);
    expect(report.clean.adjudicatedCasesWithRawFindings).toBe(1);
    expect(report.clean.rawFindingCasePercent).toBe(100);
    expect(report.clean.totalRawFindings).toBe(2);
    expect(report.clean.totalAcceptedFindings).toBe(0);
  });

  test("reports clean rate zero and null denominators", () => {
    const withClean = buildScoreReport(
      reportInput([bugCase({ caseId: "case-clean", kind: "clean", expected: [], artifact: artifact() })]),
    );
    expect(withClean.clean.rawFindingCasePercent).toBe(0);
    const empty = buildScoreReport(reportInput([]));
    expect(empty.clean.caseCount).toBe(0);
    expect(empty.clean.rawFindingCasePercent).toBeNull();
    expect(empty.clean.adjudicatedRawFindingCasePercent).toBeNull();
  });
});

describe("metrics", () => {
  test("keeps null denominators null and nulls F1 accordingly", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-missed",
          expected: [expected("src/a.ts", 10)],
          artifact: artifact(),
        }),
        bugCase({
          caseId: "case-false",
          kind: "clean",
          expected: [],
          artifact: artifact(),
        }),
      ]),
    );
    expect(report.metrics.bugCases.raw).toMatchObject({
      truePositives: 0,
      falsePositives: 0,
      falseNegatives: 1,
      precision: null,
      recall: 0,
      f1: null,
      duplicateRate: null,
    });
  });

  test("computes precision, recall, F1, and duplicate rate", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          expected: [expected("src/a.ts", 10, 2)],
          artifact: artifact({
            findings: [
              { file: "src/a.ts", line: 10, category: "bug" },
              { file: "src/a.ts", line: 11, category: "bug" },
            ],
          }),
        }),
      ]),
    );
    expect(report.metrics.bugCases.raw).toMatchObject({
      truePositives: 1,
      falsePositives: 1,
      falseNegatives: 0,
      duplicates: 1,
      precision: 0.5,
      recall: 1,
      f1: 2 / 3,
      duplicateRate: 0.5,
    });
  });

  test("builds category metrics and confusion from bug cases", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          expected: [expected("src/a.ts", 10, 0, "bug"), expected("src/a.ts", 20, 0, "null-handling")],
          artifact: artifact({
            findings: [
              { file: "src/a.ts", line: 10, category: "bug" },
              { file: "src/a.ts", line: 20, category: "bug" },
              { file: "src/a.ts", line: 99, category: "security" },
            ],
          }),
        }),
      ]),
    );
    expect(report.categories.raw).toEqual([
      {
        category: "bug",
        truePositives: 1,
        falsePositives: 1,
        falseNegatives: 0,
        precision: 0.5,
        recall: 1,
        f1: 2 / 3,
      },
      {
        category: "null-handling",
        truePositives: 0,
        falsePositives: 0,
        falseNegatives: 1,
        precision: null,
        recall: 0,
        f1: null,
      },
      {
        category: "security",
        truePositives: 0,
        falsePositives: 1,
        falseNegatives: 0,
        precision: 0,
        recall: null,
        f1: null,
      },
    ]);
    expect(report.categories.confusion.raw).toEqual({
      predictedCategories: ["bug", "security", "unmatched"],
      expectedCategories: ["bug", "null-handling", "unmatched"],
      counts: [
        [1, 0, 1],
        [0, 0, 1],
        [0, 1, 0],
      ],
    });
  });
});

describe("usage", () => {
  test("sums known token and request values and reports coverage", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          artifact: artifact({
            usage: usage({
              requests: 2,
              retries: 1,
              repairRequests: 1,
              inputTokens: 10,
              outputTokens: 5,
              totalTokens: 15,
              costUsd: 0.02,
              costKnown: true,
            }),
            units: { submitted: 3, reviewed: 3, failed: 0 },
          }),
        }),
        bugCase({
          caseId: "case-b",
          artifact: artifact({ usage: usage({ requests: 0 }) }),
        }),
      ]),
    );
    expect(report.usage.casesWithUsage).toBe(2);
    expect(report.usage.requests).toBe(2);
    expect(report.usage.retries).toBe(1);
    expect(report.usage.repairRequests).toBe(1);
    expect(report.usage.incompleteRetries).toBe(0);
    expect(report.usage.tokens.input).toEqual({ total: 10, knownCases: 1, coverage: 0.5 });
    expect(report.usage.tokens.output).toEqual({ total: 5, knownCases: 1, coverage: 0.5 });
    expect(report.usage.tokens.total).toEqual({ total: 15, knownCases: 1, coverage: 0.5 });
    expect(report.usage.tokens.reasoning).toEqual({ total: null, knownCases: 0, coverage: 0 });
    expect(report.usage.units).toEqual({ submitted: 3, reviewed: 3, failed: 0, casesReported: 1 });
    expect(report.usage.cost).toEqual({
      subtotalUsd: 0.02,
      totalUsd: 0.02,
      knownCases: 1,
      requestCases: 1,
      complete: true,
    });
  });

  test("keeps cost total null when a requesting case lacks a known cost", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          artifact: artifact({ usage: usage({ requests: 1, costUsd: 0.01, costKnown: true }) }),
        }),
        bugCase({
          caseId: "case-b",
          artifact: artifact({ usage: usage({ requests: 1, costKnown: false }) }),
        }),
      ]),
    );
    expect(report.usage.cost.subtotalUsd).toBe(0.01);
    expect(report.usage.cost.totalUsd).toBeNull();
    expect(report.usage.cost.complete).toBe(false);
    expect(report.usage.cost.knownCases).toBe(1);
    expect(report.usage.cost.requestCases).toBe(2);
  });

  test("reports nulls when no case reports usage", () => {
    const report = buildScoreReport(reportInput([bugCase({ caseId: "case-a", artifact: artifact() })]));
    expect(report.usage.casesWithUsage).toBe(0);
    expect(report.usage.requests).toBeNull();
    expect(report.usage.units).toEqual({ submitted: null, reviewed: null, failed: null, casesReported: 0 });
    expect(report.usage.tokens.input).toEqual({ total: null, knownCases: 0, coverage: null });
    expect(report.usage.cost).toEqual({
      subtotalUsd: null,
      totalUsd: null,
      knownCases: 0,
      requestCases: 0,
      complete: false,
    });
  });

  test("ignores malformed usage and non-finite values", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          artifact: artifact({
            usage: usage({ requests: -1 }),
          }),
        }),
        bugCase({
          caseId: "case-b",
          artifact: artifact({
            usage: usage({
              inputTokens: Number.POSITIVE_INFINITY,
              outputTokens: Number.NaN,
              costUsd: Number.NEGATIVE_INFINITY,
              costKnown: true,
            }),
          }),
        }),
      ]),
    );
    expect(report.usage.casesWithUsage).toBe(1);
    expect(report.usage.tokens.input.total).toBeNull();
    expect(report.usage.tokens.output.total).toBeNull();
    expect(report.usage.cost.subtotalUsd).toBeNull();
  });
});

describe("latency and cache", () => {
  test("uses nearest-rank wall-clock and stage percentiles", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          durationMs: 10,
          artifact: artifact({
            stages: [
              { name: "diff", status: "completed", ms: 1 },
              { name: "mystery", status: "completed", ms: 999 },
              { name: "review", status: "completed", ms: 100 },
            ],
          }),
        }),
        bugCase({
          caseId: "case-b",
          durationMs: 20,
          artifact: artifact({ stages: [{ name: "diff", status: "completed", ms: 2 }] }),
        }),
        bugCase({ caseId: "case-c", durationMs: 30, artifact: artifact() }),
        bugCase({ caseId: "case-d", durationMs: 40, artifact: artifact() }),
      ]),
    );
    expect(report.latency.wallClock).toEqual({ cases: 4, p50Ms: 20, p95Ms: 40 });
    expect(report.latency.stages).toEqual([
      { stage: "diff", cases: 2, p50Ms: 1, p95Ms: 2 },
      { stage: "review", cases: 1, p50Ms: 100, p95Ms: 100 },
    ]);
  });

  test("excludes incomplete-case durations from latency", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-failed",
          status: "failed",
          code: "case_timeout",
          durationMs: 999,
          artifact: null,
        }),
      ]),
    );
    expect(report.latency.wallClock).toEqual({ cases: 0, p50Ms: null, p95Ms: null });
  });

  test("aggregates optional cache counters", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-a",
          artifact: artifact({ cache: { logicalUnits: 2, hits: 1, misses: 1, providerRequests: 1 } }),
        }),
        bugCase({ caseId: "case-b", artifact: artifact() }),
      ]),
    );
    expect(report.cache).toEqual({
      cases: 1,
      logicalUnits: 2,
      hits: 1,
      misses: 1,
      providerRequests: 1,
      providerRequestsSaved: null,
      entries: null,
      bytes: null,
      evictions: null,
    });
    expect(buildScoreReport(reportInput([])).cache).toBeNull();
  });

  test("sums per-case cache counters and renders them in Markdown deterministically", () => {
    const artifacts = {
      "case-a": {
        logicalUnits: 2,
        hits: 1,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 1,
        entries: 2,
        bytes: 100,
        evictions: 0,
      },
      "case-b": {
        logicalUnits: 1,
        hits: 1,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 1,
        entries: 1,
        bytes: 40,
        evictions: 2,
      },
    };
    const build = () =>
      buildScoreReport(
        reportInput([
          bugCase({ caseId: "case-a", artifact: artifact({ cache: artifacts["case-a"] }) }),
          bugCase({ caseId: "case-b", artifact: artifact({ cache: artifacts["case-b"] }) }),
          bugCase({ caseId: "case-c", artifact: artifact() }),
        ]),
      );
    const report = build();
    expect(report.cache).toEqual({
      cases: 2,
      logicalUnits: 3,
      hits: 2,
      misses: 1,
      providerRequests: 1,
      providerRequestsSaved: 2,
      entries: 3,
      bytes: 140,
      evictions: 2,
    });
    const markdown = renderScoreReportMarkdown(report);
    for (const line of [
      "## Cache",
      "- Cases reporting cache counters: 2",
      "- Logical units: 3",
      "- Hits: 2",
      "- Misses: 1",
      "- Provider requests: 1",
      "- Provider requests saved: 2",
      "- Entries: 3",
      "- Bytes: 140",
      "- Evictions: 2",
    ]) {
      expect(markdown).toContain(line);
    }
    expect(renderScoreReportJson(build())).toBe(renderScoreReportJson(report));
  });
});

function goldenReport(): ReturnType<typeof buildScoreReport> {
  return buildScoreReport({
    runId: "run-golden",
    generatedAt: "2026-01-01T00:00:00.000Z",
    codebleachCommit: COMMIT,
    suiteId: "primary-v1",
    corpusHash: "corpus-hash",
    partialCorpus: false,
    identity: {
      provider: "muse-spark",
      model: "muse-spark-1",
      promptVersion: "1",
      promptHash: "prompt-hash",
      configHash: "config-hash",
      rawOutputSchemaVersion: 1,
    },
    cases: [
      {
        caseId: "case-a",
        kind: "synthetic-bug",
        goldReview: "adjudicated",
        status: "complete",
        code: "complete",
        durationMs: 200,
        expected: [expected("src/a.ts", 10)],
        artifact: artifact({
          findings: [{ file: "src/a.ts", line: 10, category: "bug" }],
          validated: [acceptedValidated("src/a.ts", 10)],
          usage: usage({
            requests: 1,
            inputTokens: 10,
            outputTokens: 2,
            totalTokens: 12,
            costUsd: 0.001,
            costKnown: true,
          }),
          units: { submitted: 1, reviewed: 1, failed: 0 },
          stages: [
            { name: "diff", status: "completed", ms: 1 },
            { name: "review", status: "completed", ms: 100 },
          ],
        }),
      },
      {
        caseId: "case-clean",
        kind: "clean",
        goldReview: "adjudicated",
        status: "complete",
        code: "complete",
        durationMs: 50,
        expected: [],
        artifact: artifact(),
      },
    ],
  });
}

const GOLDEN_JSON =
  '{"cache":null,"caseCounts":{"complete":2,"failed":0,"ineligible":0,"notRun":0,"pending":0,"scored":2,"total":2},"caseIds":["case-a","case-clean"],"cases":[{"accepted":{"duplicates":0,"expected":1,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"predicted":1,"truePositives":1},"acceptedContractViolations":0,"caseId":"case-a","code":"complete","durationMs":200,"expectedDefects":1,"goldReview":"adjudicated","kind":"synthetic-bug","malformedRawFindings":0,"raw":{"duplicates":0,"expected":1,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"predicted":1,"truePositives":1},"scored":true,"status":"complete"},{"accepted":{"duplicates":0,"expected":0,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"predicted":0,"truePositives":0},"acceptedContractViolations":0,"caseId":"case-clean","code":"complete","durationMs":50,"expectedDefects":0,"goldReview":"adjudicated","kind":"clean","malformedRawFindings":0,"raw":{"duplicates":0,"expected":0,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"predicted":0,"truePositives":0},"scored":true,"status":"complete"}],"categories":{"accepted":[{"category":"bug","f1":1,"falseNegatives":0,"falsePositives":0,"precision":1,"recall":1,"truePositives":1}],"confusion":{"accepted":{"counts":[[1,0],[0,0]],"expectedCategories":["bug","unmatched"],"predictedCategories":["bug","unmatched"]},"raw":{"counts":[[1,0],[0,0]],"expectedCategories":["bug","unmatched"],"predictedCategories":["bug","unmatched"]}},"raw":[{"category":"bug","f1":1,"falseNegatives":0,"falsePositives":0,"precision":1,"recall":1,"truePositives":1}]},"clean":{"adjudicatedCaseCount":1,"adjudicatedCasesWithRawFindings":0,"adjudicatedRawFindingCasePercent":0,"caseCount":1,"casesWithRawFindings":0,"rawFindingCasePercent":0,"totalAcceptedFindings":0,"totalRawFindings":0},"codebleachCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","corpusHash":"corpus-hash","generatedAt":"2026-01-01T00:00:00.000Z","identity":{"configHash":"config-hash","model":"muse-spark-1","promptHash":"prompt-hash","promptVersion":"1","provider":"muse-spark","rawOutputSchemaVersion":1,"resolvedConfig":null,"scorerVersion":1},"incompleteCases":[],"latency":{"stages":[{"cases":1,"p50Ms":1,"p95Ms":1,"stage":"diff"},{"cases":1,"p50Ms":100,"p95Ms":100,"stage":"review"}],"wallClock":{"cases":2,"p50Ms":50,"p95Ms":200}},"metrics":{"allCases":{"accepted":{"caseCount":2,"duplicateRate":0,"duplicates":0,"expected":1,"f1":1,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"precision":1,"predicted":1,"recall":1,"truePositives":1},"raw":{"caseCount":2,"duplicateRate":0,"duplicates":0,"expected":1,"f1":1,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"precision":1,"predicted":1,"recall":1,"truePositives":1}},"bugCases":{"accepted":{"caseCount":1,"duplicateRate":0,"duplicates":0,"expected":1,"f1":1,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"precision":1,"predicted":1,"recall":1,"truePositives":1},"raw":{"caseCount":1,"duplicateRate":0,"duplicates":0,"expected":1,"f1":1,"falseNegatives":0,"falsePositives":0,"lineDistance":0,"precision":1,"predicted":1,"recall":1,"truePositives":1}}},"partialCorpus":false,"reportSchemaVersion":1,"runId":"run-golden","scorerVersion":1,"suiteId":"primary-v1","usage":{"casesWithUsage":1,"cost":{"complete":true,"knownCases":1,"requestCases":1,"subtotalUsd":0.001,"totalUsd":0.001},"incompleteRetries":0,"repairRequests":0,"requests":1,"retries":0,"tokens":{"input":{"coverage":1,"knownCases":1,"total":10},"output":{"coverage":1,"knownCases":1,"total":2},"reasoning":{"coverage":0,"knownCases":0,"total":null},"total":{"coverage":1,"knownCases":1,"total":12}},"units":{"casesReported":1,"failed":0,"reviewed":1,"submitted":1}}}\n';

const GOLDEN_MARKDOWN = `# CodeBleach evaluation score

- Run: run-golden
- Generated: 2026-01-01T00:00:00.000Z
- Scorer version: 1
- Suite: primary-v1
- Corpus hash: corpus-hash
- CodeBleach commit: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
- Partial corpus: false
- Cases: 2 scored / 2 total (0 incomplete)
- Usage/latency/cache aggregates: scored cases only (complete + readable artifact)

## Bug cases (headline)

| Population | TP | FP | FN | Precision | Recall | F1 | Duplicates | Duplicate rate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Raw | 1 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 | 0 | 0.0000 |
| Accepted | 1 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 | 0 | 0.0000 |

## All cases

| Population | TP | FP | FN | Precision | Recall | F1 | Duplicates | Duplicate rate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Raw | 1 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 | 0 | 0.0000 |
| Accepted | 1 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 | 0 | 0.0000 |

## Clean controls

- Clean cases: 1 (adjudicated: 1)
- Cases with raw findings: 0 / 1 (0.00%)
- Adjudicated cases with raw findings: 0 / 1 (0.00%)
- Total raw findings: 0
- Total accepted findings: 0

## Per-category (bug cases, raw)

| Category | TP | FP | FN | Precision | Recall | F1 |
| --- | --- | --- | --- | --- | --- | --- |
| bug | 1 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 |

## Per-category (bug cases, accepted)

| Category | TP | FP | FN | Precision | Recall | F1 |
| --- | --- | --- | --- | --- | --- | --- |
| bug | 1 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 |

## Category confusion (bug cases, raw)

| Predicted \\ Expected | bug | unmatched |
| --- | --- | --- |
| bug | 1 | 0 |
| unmatched | 0 | 0 |

## Category confusion (bug cases, accepted)

| Predicted \\ Expected | bug | unmatched |
| --- | --- | --- |
| bug | 1 | 0 |
| unmatched | 0 | 0 |

## Usage

- Cases with usage: 1
- Units submitted/reviewed/failed: 1 / 1 / 0
- Provider requests: 1
- Retries: 0
- Repair requests: 0
- Cap escalations: 0

| Tokens | Total | Known cases | Coverage |
| --- | --- | --- | --- |
| Input | 10 | 1 | 1.0000 |
| Output | 2 | 1 | 1.0000 |
| Reasoning | null | 0 | 0.0000 |
| Total | 12 | 1 | 1.0000 |

| Cost | Value |
| --- | --- |
| Subtotal (USD) | 0.001000 |
| Total (USD) | 0.001000 |
| Known-cost cases | 1 |
| Requesting cases | 1 |
| Complete | true |

## Latency

| Dimension | Cases | p50 (ms) | p95 (ms) |
| --- | --- | --- | --- |
| wall-clock | 2 | 50.00 | 200.00 |
| stage:diff | 1 | 1.00 | 1.00 |
| stage:review | 1 | 100.00 | 100.00 |

## Cache

No cache counters reported.

## Cases

| Case | Kind | Status | Scored | Raw FP | Accepted FP | Code |
| --- | --- | --- | --- | --- | --- | --- |
| case-a | synthetic-bug | complete | true | 0 | 0 | complete |
| case-clean | clean | complete | true | 0 | 0 | complete |

## Incomplete cases

No incomplete cases.
`;

describe("report", () => {
  test("renders the golden JSON report", () => {
    expect(renderScoreReportJson(goldenReport())).toBe(GOLDEN_JSON);
  });

  test("renders the golden Markdown report", () => {
    expect(renderScoreReportMarkdown(goldenReport())).toBe(GOLDEN_MARKDOWN);
  });

  test("counts statuses and excludes incomplete cases from metrics", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({
          caseId: "case-complete",
          expected: [expected("src/a.ts", 10)],
          artifact: artifact({ findings: [{ file: "src/a.ts", line: 10, category: "bug" }] }),
        }),
        bugCase({ caseId: "case-failed", status: "failed", code: "case_timeout", artifact: null }),
        bugCase({ caseId: "case-ineligible", status: "ineligible", code: "suite_not_ready", artifact: null }),
        bugCase({ caseId: "case-pending", status: "pending", code: "operator_gate_missing", artifact: null }),
        bugCase({ caseId: "case-not-run", status: "not-run", code: "run_cancelled", artifact: null }),
      ]),
    );
    expect(report.caseCounts).toEqual({
      total: 5,
      complete: 1,
      failed: 1,
      ineligible: 1,
      pending: 1,
      notRun: 1,
      scored: 1,
    });
    expect(report.incompleteCases).toEqual([
      { caseId: "case-failed", status: "failed", code: "case_timeout" },
      { caseId: "case-ineligible", status: "ineligible", code: "suite_not_ready" },
      { caseId: "case-not-run", status: "not-run", code: "run_cancelled" },
      { caseId: "case-pending", status: "pending", code: "operator_gate_missing" },
    ]);
    expect(report.metrics.bugCases.raw.truePositives).toBe(1);
  });

  test("reports an all-failure suite without fabricating metrics", () => {
    const report = buildScoreReport(
      reportInput([
        bugCase({ caseId: "case-failed", status: "failed", code: "case_timeout", artifact: null }),
        bugCase({ caseId: "case-ineligible", status: "ineligible", code: "suite_not_ready", artifact: null }),
      ]),
    );
    expect(report.caseCounts).toMatchObject({ total: 2, failed: 1, ineligible: 1, scored: 0 });
    expect(report.metrics.bugCases.raw).toMatchObject({
      caseCount: 0,
      truePositives: 0,
      precision: null,
      recall: null,
      f1: null,
      duplicateRate: null,
    });
    expect(report.clean.caseCount).toBe(0);
    expect(report.latency.wallClock).toEqual({ cases: 0, p50Ms: null, p95Ms: null });
  });

  test("marks a complete case with a missing or invalid artifact incomplete", () => {
    const missing = buildScoreReport(reportInput([bugCase({ caseId: "case-missing", artifact: null })]));
    expect(missing.caseCounts).toMatchObject({ complete: 1, scored: 0 });
    expect(missing.incompleteCases).toEqual([{ caseId: "case-missing", status: "complete", code: "artifact_missing" }]);

    const invalid = buildScoreReport(
      reportInput([bugCase({ caseId: "case-invalid", artifact: artifact({ schemaVersion: 1 }) })]),
    );
    expect(invalid.incompleteCases).toEqual([{ caseId: "case-invalid", status: "complete", code: "artifact_invalid" }]);
  });

  test("rejects duplicate and invalid case ids", () => {
    expect(() => buildScoreReport(reportInput([bugCase({ caseId: "case-a" }), bugCase({ caseId: "case-a" })]))).toThrow(
      EvalScoreError,
    );
    expect(() => buildScoreReport(reportInput([bugCase({ caseId: "Not A Case" })]))).toThrow(EvalScoreError);
  });

  test("sorts cases and case ids deterministically", () => {
    const report = buildScoreReport(
      reportInput([bugCase({ caseId: "case-c" }), bugCase({ caseId: "case-a" }), bugCase({ caseId: "case-b" })]),
    );
    expect(report.caseIds).toEqual(["case-a", "case-b", "case-c"]);
    expect(report.cases.map((entry) => entry.caseId)).toEqual(["case-a", "case-b", "case-c"]);
  });

  test("re-scoring identical inputs is byte-identical", () => {
    const cases = [
      bugCase({
        caseId: "case-a",
        expected: [expected("src/a.ts", 10, 1)],
        artifact: artifact({
          findings: [{ file: "src/a.ts", line: 10, category: "bug" }],
          validated: [acceptedValidated("src/a.ts", 10)],
          usage: usage({ inputTokens: 10, totalTokens: 10, costUsd: 0.01, costKnown: true }),
        }),
      }),
      bugCase({ caseId: "case-clean", kind: "clean", expected: [], artifact: artifact() }),
    ];
    const first = renderScoreReportJson(buildScoreReport(reportInput(cases)));
    const second = renderScoreReportJson(buildScoreReport(reportInput(cases)));
    expect(second).toBe(first);
    expect(first.endsWith("\n")).toBe(true);
  });

  test("changes only generatedAt when the injected clock changes", () => {
    const cases = [bugCase({ caseId: "case-a", artifact: artifact() })];
    const first = JSON.parse(renderScoreReportJson(buildScoreReport(reportInput(cases)))) as Record<string, unknown>;
    const second = JSON.parse(
      renderScoreReportJson(buildScoreReport(reportInput(cases, { generatedAt: "2026-02-02T00:00:00.000Z" }))),
    ) as Record<string, unknown>;
    expect(first.generatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(second.generatedAt).toBe("2026-02-02T00:00:00.000Z");
    const withoutClock = (value: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(value).filter(([key]) => key !== "generatedAt"));
    expect(withoutClock(second)).toEqual(withoutClock(first));
  });

  test("pins schema and scorer versions", () => {
    const report = buildScoreReport(reportInput([]));
    expect(report.reportSchemaVersion).toBe(SCORE_REPORT_SCHEMA_VERSION);
    expect(report.scorerVersion).toBe(SCORER_VERSION);
    expect(report.identity.scorerVersion).toBe(SCORER_VERSION);
  });

  test("writes canonical JSON and Markdown through the IO boundary", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "codebleach-score-"));
    try {
      const report = buildScoreReport(
        reportInput([
          bugCase({
            caseId: "case-a",
            expected: [expected("src/a.ts", 10)],
            artifact: artifact({
              findings: [{ file: "src/a.ts", line: 10, category: "bug" }],
              usage: usage({ requests: 1, totalTokens: 10, costUsd: 0.01, costKnown: true }),
            }),
          }),
        ]),
      );
      const paths = await writeScoreReport(outDir, report);
      expect(paths.jsonPath).toBe(join(outDir, "score.json"));
      expect(paths.markdownPath).toBe(join(outDir, "score.md"));
      expect(await readFile(paths.jsonPath, "utf8")).toBe(renderScoreReportJson(report));
      expect(await readFile(paths.markdownPath, "utf8")).toBe(renderScoreReportMarkdown(report));
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("does not publish score.json when the Markdown rename fails", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "codebleach-score-"));
    try {
      await mkdir(join(outDir, "score.md"));
      const report = buildScoreReport(reportInput([bugCase({ caseId: "case-a" })]));
      await expect(writeScoreReport(outDir, report)).rejects.toThrow();
      await expect(access(join(outDir, "score.json"))).rejects.toThrow();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
