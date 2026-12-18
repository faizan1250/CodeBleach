import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ContextEngineImpl } from "../../src/context/engine.ts";
import { createLogger } from "../../src/core/logger.ts";
import { runPipeline } from "../../src/core/pipeline.ts";
import { stubPublisher } from "../../src/core/stubs.ts";
import { GitDiffEngine } from "../../src/diff/git.ts";
import { ResponseCache } from "../../src/providers/cache.ts";
import { FakeProvider } from "../../src/providers/fake.ts";
import type { LlmProvider, LlmRequest, LlmResponse } from "../../src/providers/types.ts";
import { ReviewEngineImpl } from "../../src/review/engine.ts";
import { createValidationEngine } from "../../src/validate/engine.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";

const OPT_IN_ENV = {
  CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING: "true",
  OPENCODE_API_KEY: "dummy-key",
};

const RAW_RESPONSE = {
  findings: [
    {
      title: "Truthiness check conflates empty name with null",
      severity: "high",
      category: "null-handling",
      file: "src/auth.ts",
      line: 2,
      description:
        "user.name truthiness returns false for an empty string, unlike the null check; the changed branch misses the documented null-handling contract.",
      suggestion: "Compare user.name !== null explicitly.",
      confidence: 0.9,
      evidence: [{ file: "src/auth.ts", startLine: 2, endLine: 2, quote: "if (user.name) return true;" }],
      introducedByPr: true,
    },
  ],
};

class ForbiddenProvider implements LlmProvider {
  readonly name = "fake";
  readonly capabilities = { structuredOutput: false, streaming: false };
  calls: LlmRequest[] = [];

  complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls.push(request);
    return Promise.reject(new Error("provider must not be called on a cache hit"));
  }
}

async function writeAndCommit(dir: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-m", message, "--quiet"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

async function runPipelineWithCache(input: {
  repoDir: string;
  base: string;
  head: string;
  outDir: string;
  provider: LlmProvider;
  cache: ResponseCache;
  runId: string;
}): Promise<void> {
  const logger = createLogger({ level: "error", runId: input.runId });
  const review = new ReviewEngineImpl({
    provider: input.provider,
    logger,
    env: OPT_IN_ENV,
    headSha: input.head,
    cache: input.cache,
  });
  const summary = await runPipeline(
    {
      diff: new GitDiffEngine({ logger }),
      context: new ContextEngineImpl({ logger }),
      review,
      validation: createValidationEngine({ repoDir: input.repoDir }),
      publisher: stubPublisher,
      logger,
    },
    {
      repoDir: input.repoDir,
      baseSha: input.base,
      headSha: input.head,
      dryRun: true,
      outDir: input.outDir,
      runId: input.runId,
      env: OPT_IN_ENV,
    },
  );
  expect(summary.status).toBe("completed");
}

function parseArtifact(text: string): {
  schemaVersion: number;
  units: Array<{ id: string }>;
  findings: Array<{
    id: string;
    fingerprint: string;
    headSha: string;
    origin: { unitId: string };
    file: string;
  }>;
  validated: Array<{
    status: string;
    finding: { headSha: string };
    derivedTarget?: { file: string; line: number; side: string; kind: string };
  }>;
  reviewStatus: string;
  reviewUsage: {
    requests: number;
    inputTokens?: number;
    outputTokens?: number;
    costKnown: boolean;
  };
  cache?: Record<string, number>;
} {
  return JSON.parse(text) as ReturnType<typeof parseArtifact>;
}

describe("p8-06 cached review pipeline", () => {
  test("cache hit reuses raw completion, refreshes head SHA and IDs, and re-runs validation", async () => {
    const repo = await makeRepo();
    const scratch = await mkdtemp(join(tmpdir(), "codebleach-cache-it-"));
    try {
      const base = await writeAndCommit(
        repo.dir,
        {
          "src/auth.ts":
            "export function check(user: { name: string | null }): boolean {\n  return user.name !== null;\n}\n",
        },
        "base",
      );
      const head = await writeAndCommit(
        repo.dir,
        {
          "src/auth.ts":
            "export function check(user: { name: string | null }): boolean {\n  if (user.name) return true;\n  return false;\n}\n",
        },
        "head",
      );
      await git(repo.dir, ["commit", "--allow-empty", "-m", "head metadata only", "--quiet"]);
      const head2 = await git(repo.dir, ["rev-parse", "HEAD"]);
      expect(head2).not.toBe(head);

      const cwd = join(scratch, "cwd");
      await mkdir(cwd);

      const cache = new ResponseCache({ cwd, repoRoot: repo.dir });
      const provider = new FakeProvider([{ respond: RAW_RESPONSE }]);
      const outOne = join(scratch, "out-1");
      await runPipelineWithCache({
        repoDir: repo.dir,
        base,
        head,
        outDir: outOne,
        provider,
        cache,
        runId: "cache-run-1",
      });
      expect(provider.calls).toHaveLength(1);
      const artifactOne = parseArtifact(await readFile(join(outOne, "run.json"), "utf8"));
      expect(artifactOne.schemaVersion).toBe(2);
      expect(artifactOne.reviewStatus).toBe("complete");
      expect(artifactOne.units).toHaveLength(1);
      expect(artifactOne.findings).toHaveLength(1);
      expect(artifactOne.validated).toHaveLength(1);
      expect(artifactOne.validated[0]?.status).toBe("accepted");
      const findingOne = artifactOne.findings[0];
      expect(findingOne).toBeDefined();
      if (findingOne === undefined) throw new Error("missing finding");
      expect(findingOne.file).toBe("src/auth.ts");
      expect(findingOne.headSha).toBe(head);
      const unitOneId = artifactOne.units[0]?.id ?? "";
      expect(unitOneId.length).toBeGreaterThan(0);
      expect(findingOne.origin.unitId).toBe(unitOneId);
      expect(artifactOne.reviewUsage.requests).toBe(1);
      expect(artifactOne.cache).toMatchObject({
        logicalUnits: 1,
        hits: 0,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 0,
        entries: 1,
        evictions: 0,
      });

      const reopened = new ResponseCache({ cwd, repoRoot: repo.dir });
      const forbidden = new ForbiddenProvider();
      const outTwo = join(scratch, "out-2");
      await runPipelineWithCache({
        repoDir: repo.dir,
        base,
        head: head2,
        outDir: outTwo,
        provider: forbidden,
        cache: reopened,
        runId: "cache-run-2",
      });
      expect(forbidden.calls).toHaveLength(0);
      const artifactTwo = parseArtifact(await readFile(join(outTwo, "run.json"), "utf8"));
      expect(artifactTwo.findings).toHaveLength(1);
      const findingTwo = artifactTwo.findings[0];
      expect(findingTwo).toBeDefined();
      if (findingTwo === undefined) throw new Error("missing finding");
      expect(findingTwo.headSha).toBe(head2);
      expect(findingTwo.id).not.toBe(findingOne.id);
      expect(findingTwo.fingerprint).toBe(findingOne.fingerprint);
      const unitTwoId = artifactTwo.units[0]?.id ?? "";
      expect(unitTwoId.length).toBeGreaterThan(0);
      expect(findingTwo.origin.unitId).toBe(unitTwoId);
      expect(findingTwo.origin.unitId).not.toBe(findingOne.origin.unitId);
      expect(artifactTwo.validated).toHaveLength(1);
      expect(artifactTwo.validated[0]?.status).toBe("accepted");
      expect(artifactTwo.validated[0]?.finding.headSha).toBe(head2);
      expect(artifactTwo.validated[0]?.derivedTarget).toMatchObject({
        file: "src/auth.ts",
        line: 2,
        side: "RIGHT",
        kind: "added",
      });
      expect(artifactTwo.reviewUsage.requests).toBe(0);
      expect(artifactTwo.reviewUsage.inputTokens).toBeUndefined();
      expect(artifactTwo.reviewUsage.outputTokens).toBeUndefined();
      expect(artifactTwo.reviewUsage.costKnown).toBe(false);
      expect(artifactTwo.cache).toMatchObject({
        logicalUnits: 1,
        hits: 1,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 1,
        evictions: 0,
      });

      // A config rule change alters the prompt bytes, so the next run misses.
      await writeFile(
        join(repo.dir, ".reviewer.yml"),
        [
          "version: 1",
          "rules:",
          "  - id: null-001",
          "    kind: architecture",
          '    text: "Prefer explicit null comparisons."',
          "    severity: high",
          "",
        ].join("\n"),
        "utf8",
      );
      const changedProvider = new FakeProvider([{ respond: RAW_RESPONSE }]);
      const outThree = join(scratch, "out-3");
      await runPipelineWithCache({
        repoDir: repo.dir,
        base,
        head: head2,
        outDir: outThree,
        provider: changedProvider,
        cache: reopened,
        runId: "cache-run-3",
      });
      expect(changedProvider.calls).toHaveLength(1);
      const artifactThree = parseArtifact(await readFile(join(outThree, "run.json"), "utf8"));
      expect(artifactThree.cache).toMatchObject({
        logicalUnits: 2,
        hits: 1,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 1,
      });

      const hitAfterConfigChange = new ForbiddenProvider();
      const outFour = join(scratch, "out-4");
      await runPipelineWithCache({
        repoDir: repo.dir,
        base,
        head: head2,
        outDir: outFour,
        provider: hitAfterConfigChange,
        cache: reopened,
        runId: "cache-run-4",
      });
      expect(hitAfterConfigChange.calls).toHaveLength(0);
      const artifactFour = parseArtifact(await readFile(join(outFour, "run.json"), "utf8"));
      expect(artifactFour.cache).toMatchObject({
        logicalUnits: 3,
        hits: 2,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 2,
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
      await repo.cleanup();
    }
  }, 60_000);
});
