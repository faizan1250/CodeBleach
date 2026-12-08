import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CaseSummary, CorpusValidation } from "../../evals/validate.ts";
import {
  buildChildEnv,
  buildReviewArgs,
  classifyCaseExecutionError,
  type CaseExecution,
  type CaseExecutionRequest,
  type EvalSelectionInput,
  inspectRunArtifact,
  PER_CASE_TIMEOUT_MS,
  RUN_BUDGET_MS,
  resolveRunOutDir,
  resolveSelection,
  runEval,
  runEvalCli,
  selectEvalTestFiles,
  type RunnerDeps,
} from "../../evals/run.ts";
import { ReviewerError } from "../../src/core/errors.ts";
import { API_KEY_ENV, TRAINING_OPT_IN_ENV } from "../../src/llm/constants.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const VALID_ENV: Record<string, string> = {
  [API_KEY_ENV]: "sk-test-secret",
  [TRAINING_OPT_IN_ENV]: "true",
};

function summary(id: string): CaseSummary {
  return {
    id,
    kind: "synthetic-bug",
    language: "typescript",
    expected: 1,
    goldReview: "pending",
    caseHash: `case-hash-${id}`,
    fixtureHash: `fixture-hash-${id}`,
  };
}

function corpus(cases: readonly CaseSummary[], options: { suiteReady?: boolean } = {}): CorpusValidation {
  return {
    schemaVersion: 1,
    suiteReady: options.suiteReady ?? true,
    cases,
    issues: [],
    suite: {
      codes: options.suiteReady === false ? ["suite_floor_unmet", "gold_pending"] : [],
      counts: {
        total: cases.length,
        historicalBug: 0,
        syntheticBug: cases.length,
        clean: 0,
        historicalRepositories: 0,
        expectedCategories: { bug: cases.length },
      },
    },
    corpusHash: "corpus-hash",
  };
}

function validArtifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    runId: "artifact-run",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    configSource: "defaults",
    status: "completed",
    stages: [{ name: "diff", status: "completed", ms: 1 }],
    config: { version: 1 },
    diff: { files: [] },
    units: [],
    contextStatus: "complete",
    contextDiagnostics: null,
    findings: [],
    reviewStatus: "complete",
    reviewPromptVersion: "1",
    reviewPromptHash: "prompt-hash",
    reviewModel: "muse-spark-1.3-contributor",
    reviewUnitsSubmitted: 1,
    reviewUnitsReviewed: 1,
    reviewUnitsFailed: 0,
    reviewUsage: { requests: 1, retries: 0, repairRequests: 0, incompleteRetries: 0, costKnown: false },
    reviewDiagnostics: [],
    validated: [],
    validationSummary: {
      total: 0,
      accepted: 0,
      rejected: 0,
      inconclusive: 0,
      duplicates: 0,
      policyFiltered: 0,
      checksSkipped: 0,
    },
    publishResult: null,
    ...overrides,
  };
}

interface Harness {
  readonly deps: Partial<RunnerDeps>;
  readonly executed: CaseExecutionRequest[];
  readonly materialized: string[];
  readonly cleanups: string[];
}

function makeHarness(options: {
  readonly validation?: CorpusValidation;
  readonly artifact?: (request: CaseExecutionRequest) => Record<string, unknown> | null;
  readonly execution?: (request: CaseExecutionRequest) => CaseExecution | Promise<CaseExecution>;
  readonly fixtureFailure?: boolean;
}): Harness {
  const executed: CaseExecutionRequest[] = [];
  const materialized: string[] = [];
  const cleanups: string[] = [];
  const validation = options.validation ?? corpus([summary("case-a")]);
  const deps: Partial<RunnerDeps> = {
    validateCorpus: () => Promise.resolve(validation),
    materializeFixture: async (caseId) => {
      if (options.fixtureFailure === true) {
        return {
          ok: false,
          issues: [{ code: "fixture_missing", path: `cases/${caseId}/head`, message: "head fixture is missing" }],
        };
      }
      const dir = await mkdtemp(join(tmpdir(), "codebleach-runner-unit-"));
      materialized.push(dir);
      return {
        ok: true,
        value: {
          dir,
          baseSha: "c".repeat(40),
          headSha: "d".repeat(40),
          fixtureHash: `materialized-${caseId}`,
          cleanup: async () => {
            cleanups.push(dir);
            await rm(dir, { recursive: true, force: true });
          },
        },
      };
    },
    executeCase: async (request): Promise<CaseExecution> => {
      executed.push(request);
      if (options.execution !== undefined) return options.execution(request);
      const artifact = options.artifact === undefined ? validArtifact() : options.artifact(request);
      if (artifact !== null) {
        await writeFile(join(request.outputDir, "run.json"), JSON.stringify(artifact, null, 2));
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: new TextEncoder().encode("review done\n"),
        stderr: new TextEncoder().encode("log line\n"),
        durationMs: 4,
      };
    },
    now: () => Date.now(),
  };
  return { deps, executed, materialized, cleanups };
}

async function withReportsRoot<T>(run: (reportsRoot: string) => Promise<T>): Promise<T> {
  const reportsRoot = await mkdtemp(join(tmpdir(), "codebleach-runner-reports-"));
  try {
    return await run(reportsRoot);
  } finally {
    await rm(reportsRoot, { recursive: true, force: true });
  }
}

function runOptions(
  reportsRoot: string,
  deps: Partial<RunnerDeps>,
  overrides: {
    readonly env?: Record<string, string>;
    readonly selection?: EvalSelectionInput;
    readonly signal?: AbortSignal;
    readonly runId?: string;
  } = {},
): Parameters<typeof runEval>[0] {
  return {
    root: join(REPO_ROOT, "evals"),
    reportsRoot,
    runId: overrides.runId ?? "run-unit",
    ...(overrides.selection === undefined ? {} : { selection: overrides.selection }),
    env: overrides.env ?? VALID_ENV,
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    deps,
  };
}

describe("eval runner completion contract", () => {
  test("a complete run.json on exit 0 is complete", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({});
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.exitCode).toBe(0);
      expect(result.report.status).toBe("complete");
      expect(result.report.cases[0]?.status).toBe("complete");
      expect(result.report.cases[0]?.promptHash).toBe("prompt-hash");
      expect(result.report.cases[0]?.configHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.report.baselineEligible).toBe(true);

      const caseResult = JSON.parse(
        await readFile(join(result.outDir, "cases", "case-a", "case-result.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(caseResult.status).toBe("complete");
      expect(caseResult.baseSha).toBe("c".repeat(40));
      expect(caseResult.fixtureHash).toBe("materialized-case-a");
      expect(await readFile(join(result.outDir, "cases", "case-a", "stdout.log"), "utf8")).toBe("review done\n");
    });
  });

  test("exit 0 with a partial review is failed, never complete", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({ artifact: () => validArtifact({ reviewStatus: "partial" }) });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.exitCode).toBe(1);
      expect(result.report.status).toBe("incomplete");
      expect(result.report.cases[0]?.status).toBe("failed");
      expect(result.report.cases[0]?.code).toBe("case_review_incomplete");
    });
  });

  test("exit 0 with a failed review unit is failed", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({ artifact: () => validArtifact({ reviewUnitsFailed: 2 }) });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.report.cases[0]?.code).toBe("case_units_failed");
    });
  });

  test("exit 0 without run.json is failed", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({ artifact: () => null });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.report.cases[0]?.status).toBe("failed");
      expect(result.report.cases[0]?.code).toBe("case_run_json_missing");
    });
  });

  test("malformed run.json is failed", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({
        execution: async (request): Promise<CaseExecution> => {
          await writeFile(join(request.outputDir, "run.json"), "{not json");
          return {
            ok: true,
            exitCode: 0,
            stdout: new Uint8Array(),
            stderr: new Uint8Array(),
            durationMs: 1,
          };
        },
      });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.report.cases[0]?.code).toBe("case_run_json_invalid");
    });
  });

  test("a non-null publishResult fails even in dry-run", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({ artifact: () => validArtifact({ publishResult: { published: 0 } }) });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.report.cases[0]?.code).toBe("case_publish_present");
    });
  });

  test("a non-zero CLI exit is failed without trusting the artifact", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({
        execution: async (): Promise<CaseExecution> => ({
          ok: true,
          exitCode: 2,
          stdout: new Uint8Array(),
          stderr: new TextEncoder().encode("boom\n"),
          durationMs: 3,
        }),
      });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.report.cases[0]?.code).toBe("case_exit_nonzero");
    });
  });
});

describe("eval runner eligibility and cleanup", () => {
  test("a missing fixture is ineligible, not failed", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({ fixtureFailure: true });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.report.cases[0]?.status).toBe("ineligible");
      expect(result.report.cases[0]?.code).toBe("case_fixture_invalid");
      expect(harness.executed).toEqual([]);
    });
  });

  test("a full run with suiteReady false never executes a case", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({
        validation: corpus([summary("case-a"), summary("case-b")], { suiteReady: false }),
      });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.exitCode).toBe(3);
      expect(result.report.status).toBe("ineligible");
      expect(result.report.cases.map((entry) => entry.code)).toEqual(["suite_not_ready", "suite_not_ready"]);
      expect(harness.executed).toEqual([]);
    });
  });

  test("a subset stays allowed on a structurally valid but not-ready corpus", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({
        validation: corpus([summary("case-a"), summary("case-b")], { suiteReady: false }),
      });
      const result = await runEval(runOptions(reportsRoot, harness.deps, { selection: { caseIds: ["case-a"] } }));
      expect(result.report.partialCorpus).toBe(true);
      expect(result.report.baselineEligible).toBe(false);
      expect(result.report.cases[0]?.status).toBe("complete");
      expect(harness.executed).toHaveLength(1);
    });
  });

  test("missing operator gate records pending without execution", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({});
      const result = await runEval(runOptions(reportsRoot, harness.deps, { env: {} }));
      expect(result.exitCode).toBe(3);
      expect(result.report.status).toBe("pending");
      expect(result.report.cases[0]?.status).toBe("pending");
      expect(result.report.cases[0]?.code).toBe("operator_gate_missing");
      expect(harness.executed).toEqual([]);
    });
  });

  test("timeout is failed and the fixture is removed", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({
        execution: async (): Promise<CaseExecution> => ({
          ok: false,
          code: "case_timeout",
          message: "timed out",
          durationMs: 10,
        }),
      });
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      expect(result.report.cases[0]?.status).toBe("failed");
      expect(result.report.cases[0]?.code).toBe("case_timeout");
      expect(harness.cleanups).toHaveLength(1);
      const fixtureDir = harness.materialized[0];
      expect(fixtureDir).toBeDefined();
      if (fixtureDir !== undefined) await expect(access(fixtureDir)).rejects.toThrow();
    });
  });

  test("cancellation before the first case records not-run entries", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({});
      const controller = new AbortController();
      controller.abort();
      const result = await runEval(runOptions(reportsRoot, harness.deps, { signal: controller.signal }));
      expect(result.report.status).toBe("incomplete");
      expect(result.report.cases[0]?.status).toBe("not-run");
      expect(result.report.cases[0]?.code).toBe("run_cancelled");
      expect(harness.executed).toEqual([]);
    });
  });

  test("keeps manifest order for a requested subset", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({
        validation: corpus([summary("case-a"), summary("case-b"), summary("case-c")]),
      });
      const result = await runEval(
        runOptions(reportsRoot, harness.deps, { selection: { caseIds: ["case-c", "case-a"] } }),
      );
      expect(result.report.caseIds).toEqual(["case-a", "case-c"]);
      expect(harness.executed.map((entry) => entry.caseId)).toEqual(["case-a", "case-c"]);
    });
  });

  test("writes no secret into any local report", async () => {
    await withReportsRoot(async (reportsRoot) => {
      const harness = makeHarness({});
      const result = await runEval(runOptions(reportsRoot, harness.deps));
      for (const path of [
        join(result.outDir, "report.json"),
        join(result.outDir, "report.md"),
        join(result.outDir, "cases", "case-a", "case-result.json"),
      ]) {
        expect(await readFile(path, "utf8")).not.toContain("sk-test-secret");
      }
    });
  });
});

describe("eval runner invocation safety", () => {
  test("argv is always dry-run and never enables forbidden modes", () => {
    const args = buildReviewArgs(
      { baseSha: "a".repeat(40), headSha: "b".repeat(40), fixtureDir: "/tmp/fixture", outputDir: "/tmp/out" },
      "/repo/src/cli/index.ts",
    );
    expect(args).toContain("--dry-run");
    expect(args).toContain("--no-env-file");
    expect(args).toContain("review");
    for (const forbidden of ["--no-llm", "--convention-advisory", "--cache", "--demo"]) {
      expect(args).not.toContain(forbidden);
    }
  });

  test("child environment drops GitHub identity and unrelated variables", () => {
    const env = buildChildEnv({
      PATH: "/bin",
      GITHUB_TOKEN: "ghs_secret",
      GITHUB_REPOSITORY: "owner/repo",
      CODEBLEACH_PR_NUMBER: "7",
      CODEBLEACH_BASE_SHA: "a".repeat(40),
      CODEBLEACH_HEAD_SHA: "b".repeat(40),
      [API_KEY_ENV]: "sk-test",
      [TRAINING_OPT_IN_ENV]: "true",
    });
    expect(env.PATH).toBe("/bin");
    expect(env[API_KEY_ENV]).toBe("sk-test");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GITHUB_REPOSITORY).toBeUndefined();
    expect(env.CODEBLEACH_PR_NUMBER).toBeUndefined();
    expect(env.CODEBLEACH_BASE_SHA).toBeUndefined();
    expect(env.CODEBLEACH_HEAD_SHA).toBeUndefined();

    const withoutOperator = buildChildEnv(
      { [API_KEY_ENV]: "sk-test", [TRAINING_OPT_IN_ENV]: "true" },
      { includeOperatorEnv: false },
    );
    expect(Object.hasOwn(withoutOperator, API_KEY_ENV)).toBe(true);
    expect(Object.hasOwn(withoutOperator, TRAINING_OPT_IN_ENV)).toBe(true);
    expect(withoutOperator[API_KEY_ENV]).toBeUndefined();
    expect(withoutOperator[TRAINING_OPT_IN_ENV]).toBeUndefined();
  });

  test("rejects --no-llm and --convention-advisory as live modes", async () => {
    expect(await runEvalCli(["live", "--no-llm"])).toBe(2);
    expect(await runEvalCli(["live", "--convention-advisory"])).toBe(2);
    expect(await runEvalCli(["live", "--case", "a", "--max-cases", "1"])).toBe(2);
    expect(await runEvalCli(["live", "--case", "not-a-real-case"])).toBe(2);
  });

  test("rejects report paths outside the reports root", async () => {
    const root = await mkdtemp(join(tmpdir(), "codebleach-runner-root-"));
    try {
      expect(resolveRunOutDir({ reportsRoot: root, runId: "run-1" })).toBe(join(root, "run-1"));
      expect(() => resolveRunOutDir({ reportsRoot: root, runId: "run-1", out: join(root, "..", "escape") })).toThrow();
      expect(() => resolveRunOutDir({ reportsRoot: root, runId: "../escape" })).toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("pins timeout and budget constants", () => {
    expect(PER_CASE_TIMEOUT_MS).toBe(20 * 60 * 1000);
    expect(RUN_BUDGET_MS).toBe(330 * 60 * 1000);
  });

  test("classifies process failures into stable codes", () => {
    const timeout = new ReviewerError({ code: "GIT_FAILED", message: "timed out", cause: { reason: "timeout" } });
    expect(classifyCaseExecutionError(timeout).code).toBe("case_timeout");
    const aborted = new ReviewerError({ code: "GIT_FAILED", message: "aborted", cause: { reason: "abort" } });
    expect(classifyCaseExecutionError(aborted).code).toBe("case_aborted");
    const exited = new ReviewerError({ code: "GIT_FAILED", message: "exit", cause: { reason: "exit" } });
    expect(classifyCaseExecutionError(exited).code).toBe("case_exit_nonzero");
    expect(classifyCaseExecutionError(new Error("other")).code).toBe("case_spawn_failed");
  });
});

describe("eval runner selection and wiring", () => {
  test("rejects mixed selectors and unknown case ids", () => {
    expect(() => resolveSelection(["a", "b"], { caseIds: ["a"], maxCases: 1 })).toThrow();
    expect(() => resolveSelection(["a", "b"], { caseIds: ["missing"] })).toThrow();
    expect(resolveSelection(["a", "b"], undefined)).toEqual({ caseIds: ["a", "b"], partialCorpus: false });
  });

  test("inspects the exact completion fields", () => {
    expect(inspectRunArtifact(validArtifact()).ok).toBe(true);
    expect(inspectRunArtifact(validArtifact({ schemaVersion: 3 }))).toMatchObject({
      ok: false,
      code: "case_run_schema_unsupported",
    });
    expect(inspectRunArtifact(validArtifact({ status: "failed" }))).toMatchObject({
      ok: false,
      code: "case_run_incomplete",
    });
    expect(inspectRunArtifact(validArtifact({ diff: null }))).toMatchObject({
      ok: false,
      code: "case_diff_missing",
    });
    expect(inspectRunArtifact(validArtifact({ validationSummary: null }))).toMatchObject({
      ok: false,
      code: "case_validation_missing",
    });
    expect(
      inspectRunArtifact(validArtifact({ error: { code: "INTERNAL", message: "x", retryable: false } })),
    ).toMatchObject({ ok: false, code: "case_error_present" });
  });

  test("selects only eval tests plus the fake provider for test-fixtures", () => {
    const files = selectEvalTestFiles(
      ["eval-runner.test.ts", "review-engine.test.ts", "fake-provider.test.ts"],
      ["eval-fixture-repo.test.ts", "pipeline.test.ts"],
    );
    expect(files).toEqual([
      join("tests", "integration", "eval-fixture-repo.test.ts"),
      join("tests", "unit", "eval-runner.test.ts"),
      join("tests", "unit", "fake-provider.test.ts"),
    ]);
  });
});

describe("eval reports stay git-ignored", () => {
  test("evals/reports is ignored", async () => {
    const ignore = await readFile(join(REPO_ROOT, ".gitignore"), "utf8");
    expect(ignore.split(/\r?\n/)).toContain("evals/reports/");
  });
});
