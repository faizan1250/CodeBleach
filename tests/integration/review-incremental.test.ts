import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ContextEngineImpl } from "../../src/context/engine.ts";
import type { PipelineInput, Publisher, RunSummary } from "../../src/core/contracts.ts";
import { createLogger } from "../../src/core/logger.ts";
import { runPipeline } from "../../src/core/pipeline.ts";
import { stubPublisher } from "../../src/core/stubs.ts";
import { GitDiffEngine } from "../../src/diff/git.ts";
import { ResponseCache } from "../../src/providers/cache.ts";
import type { LlmProvider, LlmRequest, LlmResponse } from "../../src/providers/types.ts";
import { ReviewEngineImpl } from "../../src/review/engine.ts";
import type { DiffResult } from "../../src/types/diff.ts";
import type { PrMeta } from "../../src/types/github.ts";
import type { PublishResult } from "../../src/types/publish.ts";
import type { AcceptedValidatedFinding } from "../../src/types/validation.ts";
import { createValidationEngine } from "../../src/validate/engine.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";

const OPT_IN_ENV = {
  CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING: "true",
  OPENCODE_API_KEY: "dummy-key",
};

const BASE_AUTH =
  'import { normalizeName } from "./util.ts";\n\n' +
  "export function check(user: { name: string | null }): boolean {\n" +
  "  return normalizeName(user.name).length > 0;\n" +
  "}\n";
const HEAD_AUTH =
  'import { normalizeName } from "./util.ts";\n\n' +
  "export function check(user: { name: string | null }): boolean {\n" +
  "  if (user.name) return true;\n" +
  "  return normalizeName(user.name).length > 0;\n" +
  "}\n";
const BASE_UTIL = "export function normalizeName(name: string | null): string {\n" + '  return name ?? "";\n' + "}\n";
const HEAD_UTIL =
  "export function normalizeName(name: string | null): string {\n" +
  '  return name === null ? "" : name.trim();\n' +
  "}\n";
const BASE_BILLING = "export function total(amount: number): number {\n  return amount;\n}\n";
const HEAD_BILLING = "export function total(amount: number): number {\n  return Math.max(0, amount);\n}\n";
const HEAD_BILLING_ALT = "export function total(amount: number): number {\n  return Math.abs(amount);\n}\n";

const AUTH_FINDINGS = [
  {
    title: "Truthiness check conflates empty name with null",
    severity: "high",
    category: "null-handling",
    file: "src/auth.ts",
    line: 4,
    description:
      "user.name truthiness returns false for an empty string, unlike the null check; the changed branch misses the documented null-handling contract.",
    suggestion: "Compare user.name !== null explicitly.",
    confidence: 0.9,
    evidence: [{ file: "src/auth.ts", startLine: 4, endLine: 4, quote: "if (user.name) return true;" }],
    introducedByPr: true,
  },
];

const TRACKED_PATHS = ["src/auth.ts", "src/billing.ts", "src/util.ts"] as const;

function unitMarker(path: string): string {
  return `"file":{"path":"${path}"`;
}

function calledPaths(provider: { readonly calls: readonly LlmRequest[] }): string[] {
  const paths: string[] = [];
  for (const call of provider.calls) {
    for (const path of TRACKED_PATHS) {
      if (call.user.includes(unitMarker(path))) paths.push(path);
    }
  }
  return paths.sort();
}

class PromptAwareProvider implements LlmProvider {
  readonly name = "fake";
  readonly capabilities = { structuredOutput: false, streaming: false };
  readonly calls: LlmRequest[] = [];

  complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls.push({ ...request });
    const findings = request.user.includes(unitMarker("src/auth.ts")) ? AUTH_FINDINGS : [];
    return Promise.resolve({
      text: JSON.stringify({ findings }),
      model: "fake-model",
      usage: { inputTokens: 11, outputTokens: 7 },
      costUsd: 0.02,
    });
  }
}

class ForbiddenProvider implements LlmProvider {
  readonly name = "fake";
  readonly capabilities = { structuredOutput: false, streaming: false };
  readonly calls: LlmRequest[] = [];

  complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls.push({ ...request });
    return Promise.reject(new Error("provider must not be called on a cache hit"));
  }
}

class RecordingPublisher implements Publisher {
  readonly calls: Array<{ readonly findings: AcceptedValidatedFinding[]; readonly meta: PrMeta }> = [];

  publish(findings: AcceptedValidatedFinding[], _diff: DiffResult, meta: PrMeta): Promise<PublishResult> {
    this.calls.push({ findings, meta });
    return Promise.resolve({ published: findings.length, skipped: 0, failures: [], runFailures: [] });
  }
}

interface TestArtifact {
  readonly schemaVersion: number;
  readonly units: ReadonlyArray<{ readonly id: string; readonly file: { readonly path: string } }>;
  readonly findings: ReadonlyArray<{
    readonly id: string;
    readonly fingerprint: string;
    readonly file: string;
    readonly line: number;
    readonly headSha: string;
    readonly origin: { readonly unitId: string };
  }>;
  readonly validated: ReadonlyArray<{
    readonly status: string;
    readonly finding: { readonly id: string; readonly headSha: string };
    readonly checks: ReadonlyArray<{ readonly code: string; readonly outcome: string }>;
    readonly derivedTarget?: {
      readonly file: string;
      readonly line: number;
      readonly side: string;
      readonly kind: string;
    };
  }>;
  readonly reviewStatus: string;
  readonly reviewUsage: {
    readonly requests: number;
    readonly retries: number;
    readonly repairRequests: number;
    readonly incompleteRetries: number;
    readonly costKnown: boolean;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly reasoningTokens?: number;
    readonly totalTokens?: number;
    readonly costUsd?: number;
  };
  readonly validationSummary: {
    readonly total: number;
    readonly accepted: number;
    readonly rejected: number;
    readonly inconclusive: number;
    readonly duplicates: number;
    readonly policyFiltered: number;
    readonly checksSkipped: number;
  };
  readonly cache?: {
    readonly logicalUnits: number;
    readonly hits: number;
    readonly misses: number;
    readonly providerRequests: number;
    readonly providerRequestsSaved: number;
    readonly entries?: number;
    readonly bytes?: number;
    readonly evictions?: number;
  };
  readonly publishResult: PublishResult | null;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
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

interface IncrementalFixture {
  readonly repoDir: string;
  readonly scratch: string;
  readonly base: string;
  readonly head1: string;
  readonly head2: string;
  readonly head3: string;
  readonly head4: string;
  readonly head5: string;
  readonly cleanup: () => Promise<void>;
}

async function createFixture(): Promise<IncrementalFixture> {
  const repo = await makeRepo();
  const scratch = await mkdtemp(join(tmpdir(), "codebleach-incremental-"));
  try {
    const base = await writeAndCommit(
      repo.dir,
      { "src/auth.ts": BASE_AUTH, "src/util.ts": BASE_UTIL, "src/billing.ts": BASE_BILLING },
      "base",
    );
    const head1 = await writeAndCommit(repo.dir, { "src/auth.ts": HEAD_AUTH }, "head1 auth change");
    const head2 = await writeAndCommit(repo.dir, { "src/billing.ts": HEAD_BILLING }, "head2 unrelated change");
    const head3 = await writeAndCommit(repo.dir, { "src/util.ts": HEAD_UTIL }, "head3 context dependency change");
    const head4 = await writeAndCommit(repo.dir, { "src/billing.ts": BASE_BILLING }, "head4 removed unit");
    const head5 = await writeAndCommit(repo.dir, { "src/billing.ts": HEAD_BILLING_ALT }, "head5 changed hunk");
    return {
      repoDir: repo.dir,
      scratch,
      base,
      head1,
      head2,
      head3,
      head4,
      head5,
      cleanup: async () => {
        await rm(scratch, { recursive: true, force: true });
        await repo.cleanup();
      },
    };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    await repo.cleanup().catch(() => {});
    throw error;
  }
}

async function runPipelineWithCache(input: {
  readonly fixture: IncrementalFixture;
  readonly head: string;
  readonly outName: string;
  readonly provider: LlmProvider;
  readonly cache: ResponseCache;
  readonly runId: string;
  readonly dryRun?: boolean | undefined;
  readonly pr?: PrMeta | undefined;
  readonly publisher?: Publisher | undefined;
}): Promise<{ readonly summary: RunSummary; readonly artifact: TestArtifact }> {
  const outDir = join(input.fixture.scratch, input.outName);
  const logger = createLogger({ level: "error", runId: input.runId });
  const review = new ReviewEngineImpl({
    provider: input.provider,
    logger,
    env: OPT_IN_ENV,
    headSha: input.head,
    cache: input.cache,
  });
  const pipelineInput: PipelineInput = {
    repoDir: input.fixture.repoDir,
    baseSha: input.fixture.base,
    headSha: input.head,
    dryRun: input.dryRun ?? true,
    outDir,
    runId: input.runId,
    env: OPT_IN_ENV,
    ...(input.pr === undefined ? {} : { pr: input.pr }),
  };
  const summary = await runPipeline(
    {
      diff: new GitDiffEngine({ logger }),
      context: new ContextEngineImpl({ logger }),
      review,
      validation: createValidationEngine({ repoDir: input.fixture.repoDir }),
      publisher: input.publisher ?? stubPublisher,
      logger,
    },
    pipelineInput,
  );
  expect(summary.status).toBe("completed");
  const artifact = JSON.parse(await readFile(join(outDir, "run.json"), "utf8")) as TestArtifact;
  return { summary, artifact };
}

function freshCache(fixture: IncrementalFixture, cwd: string = fixture.scratch): ResponseCache {
  return new ResponseCache({ cwd, repoRoot: fixture.repoDir });
}

describe("p8-07 incremental exact-request reuse", () => {
  test("unchanged requests hit, changed context or new units miss, and removed units stay gone", async () => {
    const fixture = await createFixture();
    try {
      // Run 1: pinned fixture base..head1, one auth unit; miss writes the entry.
      const cache1 = freshCache(fixture);
      expect(await pathExists(cache1.root)).toBe(false);
      const provider1 = new PromptAwareProvider();
      const run1 = await runPipelineWithCache({
        fixture,
        head: fixture.head1,
        outName: "out-1",
        provider: provider1,
        cache: cache1,
        runId: "inc-1",
      });
      expect(calledPaths(provider1)).toEqual(["src/auth.ts"]);
      expect(run1.artifact.units.map((unit) => unit.file.path)).toEqual(["src/auth.ts"]);
      expect(run1.artifact.findings).toHaveLength(1);
      expect(run1.artifact.validated).toHaveLength(1);
      expect(run1.artifact.validated[0]?.status).toBe("accepted");
      expect(run1.artifact.reviewUsage).toMatchObject({
        requests: 1,
        retries: 0,
        repairRequests: 0,
        incompleteRetries: 0,
        inputTokens: 11,
        outputTokens: 7,
        costKnown: true,
        costUsd: 0.02,
      });
      expect(run1.artifact.cache).toMatchObject({
        logicalUnits: 1,
        hits: 0,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 0,
        entries: 1,
        evictions: 0,
      });
      const finding1 = run1.artifact.findings[0];
      const unit1Id = run1.artifact.units[0]?.id ?? "";
      expect(finding1?.headSha).toBe(fixture.head1);
      expect(finding1?.origin.unitId).toBe(unit1Id);
      expect(await readdir(cache1.root)).toHaveLength(1);

      // Run 2: same head again, reopened cache: hit, zero provider calls, no tokens/cost.
      const forbidden2 = new ForbiddenProvider();
      const run2 = await runPipelineWithCache({
        fixture,
        head: fixture.head1,
        outName: "out-2",
        provider: forbidden2,
        cache: freshCache(fixture),
        runId: "inc-2",
      });
      expect(calledPaths(forbidden2)).toEqual([]);
      expect(run2.artifact.reviewStatus).toBe("complete");
      expect(run2.artifact.findings).toHaveLength(1);
      expect(run2.artifact.validated[0]?.status).toBe("accepted");
      expect(run2.artifact.reviewUsage.requests).toBe(0);
      expect(run2.artifact.reviewUsage.inputTokens).toBeUndefined();
      expect(run2.artifact.reviewUsage.outputTokens).toBeUndefined();
      expect(run2.artifact.reviewUsage.costKnown).toBe(false);
      expect(run2.artifact.reviewUsage.costUsd).toBeUndefined();
      expect(run2.artifact.cache).toMatchObject({
        logicalUnits: 1,
        hits: 1,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 1,
        evictions: 0,
      });
      expect(run2.artifact.cache?.entries).toBeUndefined();
      expect(run2.artifact.findings[0]?.id).not.toBe(finding1?.id);
      expect(run2.artifact.findings[0]?.fingerprint).toBe(finding1?.fingerprint);

      // Run 3: unrelated changed file adds one unit; auth prompt is identical and hits.
      const provider3 = new PromptAwareProvider();
      const run3 = await runPipelineWithCache({
        fixture,
        head: fixture.head2,
        outName: "out-3",
        provider: provider3,
        cache: freshCache(fixture),
        runId: "inc-3",
      });
      expect(run3.artifact.units.map((unit) => unit.file.path).sort()).toEqual(["src/auth.ts", "src/billing.ts"]);
      expect(calledPaths(provider3)).toEqual(["src/billing.ts"]);
      expect(run3.artifact.findings).toHaveLength(1);
      expect(run3.artifact.validated[0]?.status).toBe("accepted");
      expect(run3.artifact.reviewUsage).toMatchObject({
        requests: 1,
        inputTokens: 11,
        outputTokens: 7,
        costKnown: true,
        costUsd: 0.02,
      });
      expect(run3.artifact.cache).toMatchObject({
        logicalUnits: 2,
        hits: 1,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 1,
        entries: 2,
        evictions: 0,
      });

      // Run 4: same head as run 3; both units hit (auth entry from head1, billing
      // from head2) with zero provider calls, re-normalized to the current head.
      const forbidden4 = new ForbiddenProvider();
      const run4 = await runPipelineWithCache({
        fixture,
        head: fixture.head2,
        outName: "out-4",
        provider: forbidden4,
        cache: freshCache(fixture),
        runId: "inc-4",
      });
      expect(calledPaths(forbidden4)).toEqual([]);
      expect(run4.artifact.findings).toHaveLength(1);
      const finding4 = run4.artifact.findings[0];
      expect(finding4?.headSha).toBe(fixture.head2);
      expect(finding4?.id).not.toBe(finding1?.id);
      expect(finding4?.fingerprint).toBe(finding1?.fingerprint);
      const authUnit = run4.artifact.units.find((unit) => unit.file.path === "src/auth.ts");
      expect(finding4?.origin.unitId).toBe(authUnit?.id);
      expect(run4.artifact.validated[0]?.finding.headSha).toBe(fixture.head2);
      expect(run4.artifact.reviewUsage.requests).toBe(0);
      expect(run4.artifact.cache).toMatchObject({
        logicalUnits: 2,
        hits: 2,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 2,
        evictions: 0,
      });

      // Run 5: changed context dependency (util.ts imported by auth.ts) invalidates
      // auth even though its own file/hunk is unchanged; unrelated billing still hits.
      const provider5 = new PromptAwareProvider();
      const run5 = await runPipelineWithCache({
        fixture,
        head: fixture.head3,
        outName: "out-5",
        provider: provider5,
        cache: freshCache(fixture),
        runId: "inc-5",
      });
      expect(run5.artifact.units.map((unit) => unit.file.path).sort()).toEqual([
        "src/auth.ts",
        "src/billing.ts",
        "src/util.ts",
      ]);
      expect(calledPaths(provider5)).toEqual(["src/auth.ts", "src/util.ts"]);
      expect(run5.artifact.findings).toHaveLength(1);
      expect(run5.artifact.validated[0]?.status).toBe("accepted");
      expect(run5.artifact.reviewUsage).toMatchObject({
        requests: 2,
        inputTokens: 22,
        outputTokens: 14,
        costKnown: true,
        costUsd: 0.04,
      });
      expect(run5.artifact.cache).toMatchObject({
        logicalUnits: 3,
        hits: 1,
        misses: 2,
        providerRequests: 2,
        providerRequestsSaved: 1,
        entries: 4,
        evictions: 0,
      });

      // Run 6: billing reverted so its unit disappears; cached entry is never reused.
      const forbidden6 = new ForbiddenProvider();
      const run6 = await runPipelineWithCache({
        fixture,
        head: fixture.head4,
        outName: "out-6",
        provider: forbidden6,
        cache: freshCache(fixture),
        runId: "inc-6",
      });
      expect(calledPaths(forbidden6)).toEqual([]);
      expect(run6.artifact.units.map((unit) => unit.file.path).sort()).toEqual(["src/auth.ts", "src/util.ts"]);
      expect(run6.artifact.findings).toHaveLength(1);
      expect(run6.artifact.findings[0]?.file).toBe("src/auth.ts");
      expect(run6.artifact.validated[0]?.status).toBe("accepted");
      expect(run6.artifact.reviewUsage.requests).toBe(0);
      expect(run6.artifact.cache).toMatchObject({
        logicalUnits: 2,
        hits: 2,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 2,
        evictions: 0,
      });

      // Run 7: new head content changes the billing hunk; that unit misses while
      // auth and util prompts are unchanged and still hit.
      const provider7 = new PromptAwareProvider();
      const run7 = await runPipelineWithCache({
        fixture,
        head: fixture.head5,
        outName: "out-7",
        provider: provider7,
        cache: freshCache(fixture),
        runId: "inc-7",
      });
      expect(run7.artifact.units.map((unit) => unit.file.path).sort()).toEqual([
        "src/auth.ts",
        "src/billing.ts",
        "src/util.ts",
      ]);
      expect(calledPaths(provider7)).toEqual(["src/billing.ts"]);
      expect(run7.artifact.findings).toHaveLength(1);
      expect(run7.artifact.validated[0]?.status).toBe("accepted");
      expect(run7.artifact.reviewUsage).toMatchObject({
        requests: 1,
        inputTokens: 11,
        outputTokens: 7,
        costKnown: true,
        costUsd: 0.02,
      });
      expect(run7.artifact.cache).toMatchObject({
        logicalUnits: 3,
        hits: 2,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 2,
        entries: 5,
        evictions: 0,
      });
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  test("rule changes miss while current validation and publisher gates re-run on hits", async () => {
    const fixture = await createFixture();
    try {
      // Default config baseline at head4: auth + util units miss and are cached.
      const baselineProvider = new PromptAwareProvider();
      const baseline = await runPipelineWithCache({
        fixture,
        head: fixture.head4,
        outName: "cfg-baseline",
        provider: baselineProvider,
        cache: freshCache(fixture),
        runId: "cfg-1",
      });
      expect(calledPaths(baselineProvider)).toEqual(["src/auth.ts", "src/util.ts"]);
      expect(baseline.artifact.validated[0]?.status).toBe("accepted");
      expect(baseline.artifact.cache).toMatchObject({
        logicalUnits: 2,
        hits: 0,
        misses: 2,
        providerRequests: 2,
        providerRequestsSaved: 0,
        entries: 2,
      });

      // Explicit rule change alters both prompts: both units miss.
      await writeFile(
        join(fixture.repoDir, ".reviewer.yml"),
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
      const ruleProvider = new PromptAwareProvider();
      const ruled = await runPipelineWithCache({
        fixture,
        head: fixture.head4,
        outName: "cfg-rule",
        provider: ruleProvider,
        cache: freshCache(fixture),
        runId: "cfg-2",
      });
      expect(calledPaths(ruleProvider)).toEqual(["src/auth.ts", "src/util.ts"]);
      expect(ruled.artifact.validated[0]?.status).toBe("accepted");
      expect(ruled.artifact.cache).toMatchObject({
        logicalUnits: 2,
        hits: 0,
        misses: 2,
        providerRequests: 2,
        providerRequestsSaved: 0,
      });

      // Category scope changes the system prompt: both units miss.
      await writeFile(
        join(fixture.repoDir, ".reviewer.yml"),
        ["version: 1", "review:", "  categories:", "    security: false", ""].join("\n"),
        "utf8",
      );
      const categoryProvider = new PromptAwareProvider();
      const category = await runPipelineWithCache({
        fixture,
        head: fixture.head4,
        outName: "cfg-category",
        provider: categoryProvider,
        cache: freshCache(fixture),
        runId: "cfg-2b",
      });
      expect(calledPaths(categoryProvider)).toEqual(["src/auth.ts", "src/util.ts"]);
      expect(category.artifact.cache).toMatchObject({
        logicalUnits: 2,
        hits: 0,
        misses: 2,
        providerRequests: 2,
        providerRequestsSaved: 0,
      });

      // Config change that does not touch the prompt bytes hits, but current-run
      // validation still applies the new policy and rejects the cached raw finding.
      await writeFile(
        join(fixture.repoDir, ".reviewer.yml"),
        ["version: 1", "review:", "  severity_threshold: critical", ""].join("\n"),
        "utf8",
      );
      const strictForbidden = new ForbiddenProvider();
      const strict = await runPipelineWithCache({
        fixture,
        head: fixture.head4,
        outName: "cfg-strict",
        provider: strictForbidden,
        cache: freshCache(fixture),
        runId: "cfg-3",
      });
      expect(calledPaths(strictForbidden)).toEqual([]);
      expect(strict.artifact.findings).toHaveLength(1);
      expect(strict.artifact.reviewUsage.requests).toBe(0);
      expect(strict.artifact.cache).toMatchObject({
        logicalUnits: 2,
        hits: 2,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 2,
      });
      expect(strict.artifact.validated).toHaveLength(1);
      expect(strict.artifact.validated[0]?.status).toBe("rejected");
      expect(strict.artifact.validationSummary).toMatchObject({ total: 1, accepted: 0, rejected: 1 });
      expect(
        strict.artifact.validated[0]?.checks.some(
          (check) => check.code === "severity_below_threshold" && check.outcome === "failed",
        ),
      ).toBe(true);

      // Publisher gate on a cache hit: a current-run rejected finding is not published.
      const prMeta: PrMeta = {
        owner: "owner",
        repo: "repo",
        number: 7,
        baseSha: fixture.base,
        headSha: fixture.head4,
      };
      const rejectedPublisher = new RecordingPublisher();
      const rejectedHit = await runPipelineWithCache({
        fixture,
        head: fixture.head4,
        outName: "cfg-publish-rejected",
        provider: new ForbiddenProvider(),
        cache: freshCache(fixture),
        runId: "cfg-4",
        dryRun: false,
        pr: prMeta,
        publisher: rejectedPublisher,
      });
      expect(rejectedHit.artifact.cache).toMatchObject({ hits: 2, misses: 0, providerRequests: 0 });
      expect(rejectedPublisher.calls).toHaveLength(1);
      expect(rejectedPublisher.calls[0]?.findings).toEqual([]);
      expect(rejectedPublisher.calls[0]?.meta).toEqual(prMeta);
      expect(rejectedHit.artifact.publishResult).toMatchObject({ published: 0 });

      // Restore default validation policy: the hit is accepted and published with
      // the current head SHA/target and current PR metadata.
      await rm(join(fixture.repoDir, ".reviewer.yml"), { force: true });
      const acceptedPublisher = new RecordingPublisher();
      const acceptedHit = await runPipelineWithCache({
        fixture,
        head: fixture.head4,
        outName: "cfg-publish-accepted",
        provider: new ForbiddenProvider(),
        cache: freshCache(fixture),
        runId: "cfg-5",
        dryRun: false,
        pr: prMeta,
        publisher: acceptedPublisher,
      });
      expect(acceptedHit.artifact.cache).toMatchObject({ hits: 2, misses: 0, providerRequests: 0 });
      expect(acceptedPublisher.calls).toHaveLength(1);
      const published = acceptedPublisher.calls[0]?.findings ?? [];
      expect(published).toHaveLength(1);
      expect(published[0]?.status).toBe("accepted");
      expect(published[0]?.finding.headSha).toBe(fixture.head4);
      expect(published[0]?.derivedTarget).toMatchObject({
        file: "src/auth.ts",
        line: 4,
        side: "RIGHT",
        kind: "added",
      });
      expect(acceptedPublisher.calls[0]?.meta).toEqual(prMeta);
      expect(acceptedHit.artifact.publishResult).toMatchObject({ published: 1 });
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  test("corrupt entries miss fresh and a blocked cache root fails open without failing the run", async () => {
    const fixture = await createFixture();
    try {
      // Missing cache directory is a normal miss; the valid entry is written.
      const cache = freshCache(fixture);
      expect(await pathExists(cache.root)).toBe(false);
      const first = await runPipelineWithCache({
        fixture,
        head: fixture.head1,
        outName: "fail-miss",
        provider: new PromptAwareProvider(),
        cache,
        runId: "fail-1",
      });
      expect(first.artifact.validated[0]?.status).toBe("accepted");
      expect(first.artifact.cache).toMatchObject({ logicalUnits: 1, hits: 0, misses: 1, entries: 1 });
      const files = await readdir(cache.root);
      expect(files).toHaveLength(1);

      // Corrupting the entry turns the next run into a safe miss with a fresh call.
      for (const name of files) {
        await writeFile(join(cache.root, name), "{garbage", "utf8");
      }
      const corruptedProvider = new PromptAwareProvider();
      const corrupted = await runPipelineWithCache({
        fixture,
        head: fixture.head1,
        outName: "fail-corrupt",
        provider: corruptedProvider,
        cache: freshCache(fixture),
        runId: "fail-2",
      });
      expect(calledPaths(corruptedProvider)).toEqual(["src/auth.ts"]);
      expect(corrupted.artifact.validated[0]?.status).toBe("accepted");
      expect(corrupted.artifact.cache).toMatchObject({
        logicalUnits: 1,
        hits: 0,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 0,
        entries: 1,
      });
      const repaired = JSON.parse(await readFile(join(cache.root, files[0] ?? "missing.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(typeof repaired.key).toBe("string");

      // A blocked cache root (regular file where the cache directory belongs)
      // fails open: provider still runs and the valid result is returned.
      const blockedCwd = join(fixture.scratch, "blocked-cwd");
      await mkdir(blockedCwd, { recursive: true });
      await writeFile(join(blockedCwd, ".reviewer-cache"), "blocked", "utf8");
      const blockedProvider = new PromptAwareProvider();
      const blocked = await runPipelineWithCache({
        fixture,
        head: fixture.head1,
        outName: "fail-blocked",
        provider: blockedProvider,
        cache: freshCache(fixture, blockedCwd),
        runId: "fail-3",
      });
      expect(calledPaths(blockedProvider)).toEqual(["src/auth.ts"]);
      expect(blocked.artifact.reviewStatus).toBe("complete");
      expect(blocked.artifact.validated[0]?.status).toBe("accepted");
      expect(blocked.artifact.cache).toMatchObject({
        logicalUnits: 1,
        hits: 0,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 0,
        evictions: 0,
      });
      expect(blocked.artifact.cache?.entries).toBeUndefined();
      expect(blocked.artifact.cache?.bytes).toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);
});
