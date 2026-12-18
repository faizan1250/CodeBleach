import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { responseCacheRejection, runReview } from "../../src/cli/commands/review.ts";
import type { Logger } from "../../src/core/logger.ts";
import { ReviewerError } from "../../src/core/errors.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";

const originalLog = console.log.bind(console);

afterEach(() => {
  console.log = originalLog;
});

function captureLog(): string[] {
  const lines: string[] = [];
  console.log = ((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  }) as typeof console.log;
  return lines;
}

function nullLogger(): Logger {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function repoScopeFor(repoRoot: string): string {
  const resolved = resolve(repoRoot).replaceAll("\\", "/");
  return createHash("sha256").update(JSON.stringify(resolved), "utf8").digest("hex");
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

async function rejectionOf(promise: Promise<unknown>): Promise<ReviewerError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewerError);
    return error as ReviewerError;
  }
  throw new Error("expected ReviewerError");
}

describe("p8-06 --cache CLI opt-in", () => {
  test("responseCacheRejection allows only explicit live dry-run", () => {
    expect(responseCacheRejection({ demo: false, noLlm: false, dryRun: true })).toBeUndefined();
    expect(responseCacheRejection({ cache: false, demo: true, noLlm: true, dryRun: false })).toBeUndefined();
    expect(responseCacheRejection({ cache: true, demo: false, noLlm: false, dryRun: true })).toBeUndefined();
    expect(responseCacheRejection({ cache: true, demo: true, noLlm: false, dryRun: true })).toContain("--demo");
    expect(responseCacheRejection({ cache: true, demo: false, noLlm: true, dryRun: true })).toContain("--no-llm");
    expect(responseCacheRejection({ cache: true, demo: false, noLlm: false, dryRun: false })).toContain("--dry-run");
  });

  test("runReview rejects --cache with demo, --no-llm, and non-dry-run before provider work", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-cache-cli-"));
    const logger = nullLogger();
    try {
      const demo = await rejectionOf(
        runReview(
          {
            base: undefined,
            head: undefined,
            repo: dir,
            out: join(dir, "out-demo"),
            dryRun: true,
            demo: true,
            noLlm: false,
            cache: true,
            logLevel: "error",
            runId: "p8-06-cache-demo",
            secrets: [],
            env: {},
          },
          logger,
        ),
      );
      expect(demo.code).toBe("CONFIG_INVALID");
      expect(demo.message).toContain("--demo");

      const noLlm = await rejectionOf(
        runReview(
          {
            base: "a".repeat(40),
            head: "b".repeat(40),
            repo: dir,
            out: join(dir, "out-no-llm"),
            dryRun: true,
            demo: false,
            noLlm: true,
            cache: true,
            logLevel: "error",
            runId: "p8-06-cache-nollm",
            secrets: [],
            env: {},
          },
          logger,
        ),
      );
      expect(noLlm.code).toBe("CONFIG_INVALID");
      expect(noLlm.message).toContain("--no-llm");

      const live = await rejectionOf(
        runReview(
          {
            base: "a".repeat(40),
            head: "b".repeat(40),
            repo: dir,
            out: join(dir, "out-live"),
            dryRun: false,
            demo: false,
            noLlm: false,
            cache: true,
            logLevel: "error",
            runId: "p8-06-cache-live",
            secrets: [],
            env: {},
          },
          logger,
        ),
      );
      expect(live.code).toBe("CONFIG_INVALID");
      expect(live.message).toContain("--dry-run");
      expect(await pathExists(join(dir, "out-demo"))).toBe(false);
      expect(await pathExists(join(dir, "out-no-llm"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("default off: --no-llm run writes no cache block and creates no cache directory", async () => {
    const repo = await makeRepo();
    try {
      const base = await writeAndCommit(repo.dir, { "src/a.ts": "export const a = 1;\n" }, "base");
      const head = await writeAndCommit(repo.dir, { "src/a.ts": "export const a = 2;\n" }, "head");
      const out = join(repo.dir, "out");
      captureLog();
      const code = await runReview(
        {
          base,
          head,
          repo: repo.dir,
          out,
          dryRun: true,
          demo: false,
          noLlm: true,
          logLevel: "error",
          runId: "p8-06-cache-default-off",
          secrets: [],
          env: {},
        },
        nullLogger(),
      );
      expect(code).toBe(0);
      const artifact = JSON.parse(await readFile(join(out, "run.json"), "utf8")) as Record<string, unknown>;
      expect(artifact.schemaVersion).toBe(2);
      expect("cache" in artifact).toBe(false);
      expect(await pathExists(join(repo.dir, ".reviewer-cache"))).toBe(false);
      expect(await pathExists(join(out, ".reviewer-cache"))).toBe(false);
      const cwdCacheRoot = join(resolve(process.cwd()), ".reviewer-cache", "primary-v1", repoScopeFor(repo.dir));
      expect(await pathExists(cwdCacheRoot)).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });

  test("explicit --cache writes an additive zero-unit cache block in dry-run", async () => {
    const repo = await makeRepo();
    try {
      const head = await writeAndCommit(repo.dir, { "src/a.ts": "export const a = 1;\n" }, "only");
      const out = join(repo.dir, "out");
      captureLog();
      const code = await runReview(
        {
          base: head,
          head,
          repo: repo.dir,
          out,
          dryRun: true,
          demo: false,
          noLlm: false,
          cache: true,
          logLevel: "error",
          runId: "p8-06-cache-zero-units",
          secrets: [],
          env: {
            OPENCODE_API_KEY: "dummy-key",
            CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING: "true",
          },
        },
        nullLogger(),
      );
      expect(code).toBe(0);
      const artifact = JSON.parse(await readFile(join(out, "run.json"), "utf8")) as {
        schemaVersion: number;
        units: unknown[];
        reviewStatus: string;
        reviewUsage: { requests: number };
        cache: Record<string, number>;
      };
      expect(artifact.schemaVersion).toBe(2);
      expect(artifact.units).toEqual([]);
      expect(artifact.reviewStatus).toBe("complete");
      expect(artifact.reviewUsage.requests).toBe(0);
      expect(artifact.cache).toMatchObject({
        logicalUnits: 0,
        hits: 0,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 0,
        evictions: 0,
      });
      const cwdCacheRoot = join(resolve(process.cwd()), ".reviewer-cache", "primary-v1", repoScopeFor(repo.dir));
      expect(await pathExists(cwdCacheRoot)).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("p8-06 cache workflow and documentation guards", () => {
  test("review, eval, and CI workflows never enable the response or Actions cache", async () => {
    for (const name of ["review.yml", "eval.yml", "ci.yml"]) {
      const text = await readFile(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8");
      expect(text, name).not.toContain("--cache");
      expect(text, name).not.toContain(".reviewer-cache");
      expect(text, name).not.toContain("REVIEWER_CACHE");
      expect(text, name).not.toMatch(/actions\/cache/);
    }
  });

  test("cache and report directories stay git-ignored", async () => {
    const ignore = await readFile(new URL("../../.gitignore", import.meta.url), "utf8");
    const lines = ignore.split(/\r?\n/);
    expect(lines).toContain(".reviewer-cache/");
    expect(lines).toContain("evals/reports/");
  });

  test("README and validation docs document cache sensitivity, bounds, and clearing", async () => {
    const [readme, validation] = await Promise.all([
      readFile(new URL("../../README.md", import.meta.url), "utf8"),
      readFile(new URL("../../docs/validation.md", import.meta.url), "utf8"),
    ]);
    for (const needle of [
      "review --dry-run --cache",
      ".reviewer-cache/primary-v1/",
      "0600",
      "0700",
      "30-day TTL",
      "512 entries",
      "25 MiB total",
      "2 MiB per entry",
      "never logged, committed, uploaded, or shared",
      "CACHE_ROOT_NOT_IGNORED",
      "rm -rf .reviewer-cache",
      "actions/cache",
    ]) {
      expect(readme, needle).toContain(needle);
    }
    expect(validation).toContain("optional top-level `cache` counters block");
    expect(validation).toContain("review --cache --dry-run");
    expect(readme).toContain("Incremental reuse is exact-request reuse");
    expect(readme).toContain("separate ADR");
    const evalsReadme = await readFile(new URL("../../evals/README.md", import.meta.url), "utf8");
    for (const needle of [
      "Cache counters and incremental reuse",
      "never passes `--cache`",
      "aggregate `cache` block",
      "no cross-run eval cache-savings claim",
      "separate ADR",
    ]) {
      expect(evalsReadme, needle).toContain(needle);
    }
  });
});
