import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runEval, type CaseExecutionRequest } from "../../evals/run.ts";
import { validateCorpus } from "../../evals/validate.ts";
import { API_KEY_ENV, TRAINING_OPT_IN_ENV } from "../../src/llm/constants.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const EVALS_ROOT = join(REPO_ROOT, "evals");
const CASE_ID = "template-synthetic-001";

function runArtifact(request: CaseExecutionRequest): Record<string, unknown> {
  return {
    schemaVersion: 2,
    runId: "artifact-run",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    baseSha: request.baseSha,
    headSha: request.headSha,
    configSource: "defaults",
    status: "completed",
    stages: [
      { name: "diff", status: "completed", ms: 1 },
      { name: "review", status: "completed", ms: 2 },
    ],
    config: { version: 1 },
    diff: { baseSha: request.baseSha, headSha: request.headSha, mergeBase: request.baseSha, files: [] },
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
  };
}

describe("eval runner dry-run integration", () => {
  test("materializes a real fixture, keeps artifacts out of it, and cleans up", async () => {
    const reportsRoot = await mkdtemp(join(tmpdir(), "codebleach-runner-e2e-"));
    const requests: CaseExecutionRequest[] = [];
    try {
      const validation = await validateCorpus(EVALS_ROOT);
      const expected = validation.cases.find((entry) => entry.id === CASE_ID);
      expect(expected).toBeDefined();

      const result = await runEval({
        root: EVALS_ROOT,
        reportsRoot,
        runId: "run-e2e",
        selection: { caseIds: [CASE_ID] },
        env: { [API_KEY_ENV]: "sk-test", [TRAINING_OPT_IN_ENV]: "true" },
        allowLive: true,
        deps: {
          executeCase: async (request) => {
            requests.push(request);
            await access(join(request.fixtureDir, ".git"));
            await writeFile(join(request.outputDir, "run.json"), JSON.stringify(runArtifact(request), null, 2));
            return {
              ok: true,
              exitCode: 0,
              stdout: new TextEncoder().encode("review done\n"),
              stderr: new TextEncoder().encode("log line\n"),
              durationMs: 5,
            };
          },
        },
      });

      expect(result.report.status).toBe("complete");
      expect(result.report.partialCorpus).toBe(true);
      expect(result.report.baselineEligible).toBe(false);
      expect(result.report.corpusHash).toBe(validation.corpusHash);
      expect(result.report.readinessCodes.length).toBeGreaterThan(0);

      const caseResult = result.report.cases[0];
      expect(caseResult?.status).toBe("complete");
      expect(caseResult?.caseHash).toBe(expected?.caseHash);
      expect(caseResult?.fixtureHash).toBe(expected?.fixtureHash);
      expect(caseResult?.baseSha).toMatch(/^[0-9a-f]{40}$/);
      expect(caseResult?.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(caseResult?.baseSha).toBe(requests[0]?.baseSha);

      const artifact = JSON.parse(await readFile(join(result.outDir, "cases", CASE_ID, "run.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(artifact.schemaVersion).toBe(2);
      expect(artifact.baseSha).toBe(requests[0]?.baseSha);

      expect(await readFile(join(result.outDir, "cases", CASE_ID, "stdout.log"), "utf8")).toBe("review done\n");
      expect(await readFile(join(result.outDir, "cases", CASE_ID, "stderr.log"), "utf8")).toBe("log line\n");
      expect(await readFile(join(result.outDir, "report.md"), "utf8")).toContain(CASE_ID);

      const fixtureDir = requests[0]?.fixtureDir;
      expect(fixtureDir).toBeDefined();
      if (fixtureDir !== undefined) {
        await expect(access(fixtureDir)).rejects.toThrow();
        await expect(access(join(fixtureDir, "run.json"))).rejects.toThrow();
      }
    } finally {
      await rm(reportsRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
