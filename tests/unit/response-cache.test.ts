import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { ReviewerError } from "../../src/core/errors.ts";
import {
  jsonSchemaFingerprint,
  openResponseCache,
  RESPONSE_CACHE_ENTRY_VERSION,
  RESPONSE_CACHE_KEY_VERSION,
  ResponseCache,
  responseCacheKey,
  type ResponseCacheKeyInput,
  type ResponseCacheLimits,
} from "../../src/providers/cache.ts";
import { makeRepo } from "../helpers/git-repo.ts";

const Schema = z.strictObject({ text: z.string() });

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function tempSetup(): Promise<{
  base: string;
  cwd: string;
  repo: string;
  cleanup: () => Promise<void>;
}> {
  const base = await mkdtemp(join(tmpdir(), "codebleach-cache-"));
  const cwd = join(base, "cwd");
  const repo = join(base, "repo");
  await mkdir(cwd);
  await mkdir(repo);
  return { base, cwd, repo, cleanup: () => rm(base, { recursive: true, force: true }) };
}

function repoScopeFor(repoRoot: string): string {
  return sha256(JSON.stringify(resolve(repoRoot).replaceAll("\\", "/")));
}

const KEY_INPUT: ResponseCacheKeyInput = {
  provider: "opencode-go",
  model: "muse-spark-1.3-contributor",
  system: "system prompt bytes",
  user: "user prompt bytes",
  maxTokens: 4096,
  temperature: 0.25,
  promptVersion: "code-review-v1",
  promptHash: "a".repeat(40),
  rawOutputSchemaVersion: 1,
  jsonSchemaSha256: "b".repeat(64),
};

function independentKey(input: ResponseCacheKeyInput): string {
  const tuple = {
    jsonSchemaSha256: input.jsonSchemaSha256,
    keyVersion: RESPONSE_CACHE_KEY_VERSION,
    maxTokens: input.maxTokens,
    model: input.model,
    promptHash: input.promptHash,
    promptVersion: input.promptVersion,
    provider: input.provider,
    rawOutputSchemaVersion: input.rawOutputSchemaVersion,
    systemSha256: sha256(input.system),
    temperature: input.temperature,
    userSha256: sha256(input.user),
  };
  return sha256(JSON.stringify(tuple));
}

function hexKey(character: string): string {
  return character.repeat(64);
}

function runInput(key: string, text = "value") {
  let loads = 0;
  return {
    key,
    schema: Schema,
    provider: "fake",
    model: "model-x",
    load: async () => {
      loads += 1;
      return { text };
    },
    loadCount: () => loads,
  };
}

function validEntry(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entryVersion: RESPONSE_CACHE_ENTRY_VERSION,
    key,
    provider: "fake",
    model: "model-x",
    createdAt: new Date(1_700_000_000_000).toISOString(),
    expiresAt: new Date(1_800_000_000_000).toISOString(),
    raw: { text: "cached" },
    ...overrides,
  };
}

describe("response cache key", () => {
  test("matches the ADR 0047 D8 versioned canonical tuple", () => {
    const key = responseCacheKey(KEY_INPUT);
    expect(key).toBe(independentKey(KEY_INPUT));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(responseCacheKey({ ...KEY_INPUT })).toBe(key);
  });

  test("every semantic input changes the key", () => {
    const base = responseCacheKey(KEY_INPUT);
    const variants: Array<readonly [string, Partial<ResponseCacheKeyInput>]> = [
      ["provider", { provider: "other-provider" }],
      ["model", { model: "other-model" }],
      ["system", { system: `${KEY_INPUT.system}!` }],
      ["user", { user: `${KEY_INPUT.user}!` }],
      ["maxTokens", { maxTokens: 4097 }],
      ["maxTokens null", { maxTokens: null }],
      ["temperature", { temperature: 0.5 }],
      ["temperature zero", { temperature: 0 }],
      ["promptVersion", { promptVersion: "code-review-v2" }],
      ["promptHash", { promptHash: "c".repeat(40) }],
      ["rawOutputSchemaVersion", { rawOutputSchemaVersion: 2 }],
      ["jsonSchemaSha256", { jsonSchemaSha256: "d".repeat(64) }],
    ];
    const keys = new Set<string>([base]);
    for (const [label, patch] of variants) {
      const changed = responseCacheKey({ ...KEY_INPUT, ...patch });
      expect(changed, label).not.toBe(base);
      expect(keys.has(changed), label).toBe(false);
      keys.add(changed);
    }
  });

  test("jsonSchemaFingerprint hashes serialized shape, not object identity", () => {
    const first = z.strictObject({ findings: z.array(z.string()) });
    const sameShape = z.strictObject({ findings: z.array(z.string()) });
    const constrained = z.strictObject({ findings: z.array(z.string()).max(3) });
    expect(jsonSchemaFingerprint(first)).toBe(jsonSchemaFingerprint(sameShape));
    expect(jsonSchemaFingerprint(first)).not.toBe(jsonSchemaFingerprint(constrained));
    expect(jsonSchemaFingerprint(first)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("response cache layout and open", () => {
  test("scopes root by cwd, resolved repo root, and pull request", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      expect(cache.root).toBe(
        join(resolve(setup.cwd), ".reviewer-cache", "primary-v1", repoScopeFor(setup.repo), "local"),
      );
      const relativeCache = new ResponseCache({ cwd: setup.cwd, repoRoot: `${setup.repo}/../repo` });
      expect(relativeCache.root).toBe(cache.root);

      const otherRepo = new ResponseCache({ cwd: setup.cwd, repoRoot: join(setup.repo, "..", "other") });
      expect(otherRepo.root).not.toBe(cache.root);

      const prSeven = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, prNumber: 7 });
      expect(prSeven.root).toBe(
        join(resolve(setup.cwd), ".reviewer-cache", "primary-v1", repoScopeFor(setup.repo), "pr-7"),
      );
      const prEight = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, prNumber: 8 });
      expect(prEight.root).not.toBe(prSeven.root);
      expect(prSeven.root).not.toBe(cache.root);
      expect(await pathExists(cache.root)).toBe(false);
      expect(await pathExists(join(setup.cwd, ".reviewer-cache"))).toBe(false);
    } finally {
      await setup.cleanup();
    }
  });

  test("rejects invalid PR numbers and empty repo root", async () => {
    const setup = await tempSetup();
    try {
      for (const prNumber of [0, -1, 1.5]) {
        let caught: unknown;
        try {
          new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, prNumber });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(ReviewerError);
        expect((caught as ReviewerError).code).toBe("CONFIG_INVALID");
      }
      expect(() => new ResponseCache({ cwd: setup.cwd, repoRoot: "" })).toThrow(ReviewerError);
      expect(() => new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, limits: { maxEntries: 0 } })).toThrow();
    } finally {
      await setup.cleanup();
    }
  });

  test("opens outside a Git work tree without reading or creating the cache root", async () => {
    const setup = await tempSetup();
    try {
      const cache = await openResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      expect(cache.root).toBe(
        join(resolve(setup.cwd), ".reviewer-cache", "primary-v1", repoScopeFor(setup.repo), "local"),
      );
      expect(await pathExists(cache.root)).toBe(false);
    } finally {
      await setup.cleanup();
    }
  });

  test("opens outside a Git work tree regardless of ambient locale", async () => {
    const setup = await tempSetup();
    const previous = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE };
    try {
      process.env.LC_ALL = "de_DE.UTF-8";
      process.env.LANG = "de_DE.UTF-8";
      process.env.LANGUAGE = "de";
      const cache = await openResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      expect(cache.root).toBe(
        join(resolve(setup.cwd), ".reviewer-cache", "primary-v1", repoScopeFor(setup.repo), "local"),
      );
      expect(await pathExists(cache.root)).toBe(false);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await setup.cleanup();
    }
  });

  test("refuses an unignored cache root inside a Git work tree, fails closed", async () => {
    const repo = await makeRepo();
    try {
      const failure = await openResponseCache({ cwd: repo.dir, repoRoot: repo.dir }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ReviewerError);
      expect((failure as ReviewerError).code).toBe("CONFIG_INVALID");
      expect((failure as ReviewerError).message).toContain("CACHE_ROOT_NOT_IGNORED");
      expect(await pathExists(join(repo.dir, ".reviewer-cache"))).toBe(false);

      await writeFile(join(repo.dir, ".gitignore"), ".reviewer-cache/\n", "utf8");
      const opened = await openResponseCache({ cwd: repo.dir, repoRoot: repo.dir });
      expect(opened.root).toBe(
        join(resolve(repo.dir), ".reviewer-cache", "primary-v1", repoScopeFor(repo.dir), "local"),
      );
      expect(await pathExists(opened.root)).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });

  test("refuses to open when the work-tree probe fails with a corrupt Git config", async () => {
    const repo = await makeRepo();
    try {
      await writeFile(join(repo.dir, ".git", "config"), "garbage [[[", "utf8");
      const failure = await openResponseCache({ cwd: repo.dir, repoRoot: repo.dir }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ReviewerError);
      expect((failure as ReviewerError).code).toBe("CONFIG_INVALID");
      expect((failure as ReviewerError).message).toContain("CACHE_ROOT_NOT_IGNORED");
      expect((failure as ReviewerError).message).toContain("could not determine");
      expect(await pathExists(join(repo.dir, ".reviewer-cache"))).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("response cache runCached", () => {
  test("miss loads and writes; repeat call hits without loading", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      const key = hexKey("a");
      const input = runInput(key, "first");
      const first = await cache.runCached(input);
      expect(first).toEqual({ value: { text: "first" }, hit: false });
      expect(input.loadCount()).toBe(1);
      const path = join(cache.root, `${key}.json`);
      expect(await pathExists(path)).toBe(true);
      const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      expect(Object.keys(stored).sort()).toEqual(
        ["createdAt", "entryVersion", "expiresAt", "key", "model", "provider", "raw"].sort(),
      );
      expect(stored).toMatchObject({
        entryVersion: RESPONSE_CACHE_ENTRY_VERSION,
        key,
        provider: "fake",
        model: "model-x",
        raw: { text: "first" },
      });

      const second = await cache.runCached(input);
      expect(second).toEqual({ value: { text: "first" }, hit: true });
      expect(input.loadCount()).toBe(1);
      expect(cache.counters()).toMatchObject({
        logicalUnits: 2,
        hits: 1,
        misses: 1,
        providerRequests: 0,
        providerRequestsSaved: 1,
        entries: 1,
        evictions: 0,
      });
      expect(cache.counters().bytes).toBeGreaterThan(0);
    } finally {
      await setup.cleanup();
    }
  });

  test("PR scope does not read local entries", async () => {
    const setup = await tempSetup();
    try {
      const local = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      const pr = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, prNumber: 7 });
      const key = hexKey("a");
      expect((await local.runCached(runInput(key, "local"))).hit).toBe(false);
      const prMiss = runInput(key, "pr");
      expect(await pr.runCached(prMiss)).toEqual({ value: { text: "pr" }, hit: false });
      expect(prMiss.loadCount()).toBe(1);
      expect((await pr.runCached(prMiss)).hit).toBe(true);
      expect((await local.runCached(runInput(key, "local"))).value).toEqual({ text: "local" });
    } finally {
      await setup.cleanup();
    }
  });

  test("TTL expiry is a safe miss and removes the entry", async () => {
    const setup = await tempSetup();
    try {
      let now = 1_700_000_000_000;
      const cache = new ResponseCache({
        cwd: setup.cwd,
        repoRoot: setup.repo,
        now: () => now,
        limits: { ttlMs: 1000 },
      });
      const key = hexKey("a");
      const input = runInput(key);
      expect((await cache.runCached(input)).hit).toBe(false);
      now += 999;
      expect((await cache.runCached(input)).hit).toBe(true);
      expect(input.loadCount()).toBe(1);
      now += 1;
      expect((await cache.runCached(input)).hit).toBe(false);
      expect(input.loadCount()).toBe(2);

      now += 1000;
      expect(await cache.read(key, Schema)).toEqual({ found: false });
      expect(await pathExists(join(cache.root, `${key}.json`))).toBe(false);
    } finally {
      await setup.cleanup();
    }
  });

  test("retention evicts expired entries before live ones", async () => {
    const setup = await tempSetup();
    try {
      let now = 1000;
      const cache = new ResponseCache({
        cwd: setup.cwd,
        repoRoot: setup.repo,
        now: () => now,
        limits: { ttlMs: 1000, maxEntries: 1, maxTotalBytes: 100_000, maxEntryBytes: 10_000 },
      });
      await cache.runCached(runInput(hexKey("a"), "expired"));
      now = 2000;
      const live = runInput(hexKey("b"), "live");
      expect((await cache.runCached(live)).hit).toBe(false);
      expect(await pathExists(join(cache.root, `${hexKey("a")}.json`))).toBe(false);
      expect(await pathExists(join(cache.root, `${hexKey("b")}.json`))).toBe(true);
      expect(cache.counters()).toMatchObject({ entries: 1, evictions: 1, misses: 2, hits: 0 });
    } finally {
      await setup.cleanup();
    }
  });

  test("entry cap evicts oldest createdAt and breaks ties by filename", async () => {
    const setup = await tempSetup();
    try {
      let now = 1000;
      const limits: Partial<ResponseCacheLimits> = {
        maxEntries: 2,
        maxTotalBytes: 100_000,
        maxEntryBytes: 10_000,
        ttlMs: 1_000_000,
      };
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, now: () => now, limits });
      now = 1000;
      await cache.runCached(runInput(hexKey("a"), "one"));
      now = 2000;
      await cache.runCached(runInput(hexKey("b"), "two"));
      now = 3000;
      await cache.runCached(runInput(hexKey("c"), "three"));
      expect((await readdir(cache.root)).sort()).toEqual([`${hexKey("b")}.json`, `${hexKey("c")}.json`]);
      expect(cache.counters()).toMatchObject({ entries: 2, evictions: 1 });

      const tieSetup = await tempSetup();
      try {
        let tieNow = 5000;
        const tied = new ResponseCache({
          cwd: tieSetup.cwd,
          repoRoot: tieSetup.repo,
          now: () => tieNow,
          limits,
        });
        await tied.runCached(runInput(hexKey("c"), "c"));
        await tied.runCached(runInput(hexKey("a"), "a"));
        await tied.runCached(runInput(hexKey("b"), "b"));
        tieNow = 5000;
        // Same createdAt: filename ascending evicts "a" first.
        expect((await readdir(tied.root)).sort()).toEqual([`${hexKey("b")}.json`, `${hexKey("c")}.json`]);
        expect(tied.counters()).toMatchObject({ entries: 2, evictions: 1 });
      } finally {
        await tieSetup.cleanup();
      }
    } finally {
      await setup.cleanup();
    }
  });

  test("total byte cap evicts oldest entries until the new entry fits", async () => {
    const setup = await tempSetup();
    try {
      const probe = new ResponseCache({
        cwd: setup.cwd,
        repoRoot: setup.repo,
        now: () => 1_700_000_000_000,
        limits: { maxEntries: 10, maxTotalBytes: 100_000, maxEntryBytes: 10_000 },
      });
      await probe.runCached(runInput(hexKey("a"), "text"));
      const size = (await stat(join(probe.root, `${hexKey("a")}.json`))).size;
      await rm(join(resolve(setup.cwd), ".reviewer-cache"), { recursive: true, force: true });

      let now = 1_700_000_000_000;
      const cache = new ResponseCache({
        cwd: setup.cwd,
        repoRoot: setup.repo,
        now: () => now,
        limits: {
          maxEntries: 100,
          maxTotalBytes: size * 2 + Math.floor(size / 2),
          maxEntryBytes: size * 2,
          ttlMs: 1_000_000,
        },
      });
      now += 1000;
      await cache.runCached(runInput(hexKey("a"), "text"));
      now += 1000;
      await cache.runCached(runInput(hexKey("b"), "text"));
      now += 1000;
      await cache.runCached(runInput(hexKey("c"), "text"));
      expect((await readdir(cache.root)).sort()).toEqual([`${hexKey("b")}.json`, `${hexKey("c")}.json`]);
      expect(cache.counters()).toMatchObject({ entries: 2, evictions: 1, misses: 3, hits: 0 });
      expect(cache.counters().bytes).toBe(size * 2);
    } finally {
      await setup.cleanup();
    }
  });

  test("oversized writes are skipped without evicting existing entries", async () => {
    const setup = await tempSetup();
    try {
      const normal = runInput(hexKey("a"), "ok");
      const probe = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      await probe.runCached(normal);
      const entryBudget = (await stat(join(probe.root, `${hexKey("a")}.json`))).size + 10;
      await rm(join(resolve(setup.cwd), ".reviewer-cache"), { recursive: true, force: true });

      const cache = new ResponseCache({
        cwd: setup.cwd,
        repoRoot: setup.repo,
        limits: { maxEntryBytes: entryBudget, maxTotalBytes: 100_000, maxEntries: 10 },
      });
      await cache.runCached(runInput(hexKey("a"), "ok"));
      const single = runInput(hexKey("b"), "x".repeat(500));
      const result = await cache.runCached(single);
      expect(result).toEqual({ value: { text: "x".repeat(500) }, hit: false });
      expect(await pathExists(join(cache.root, `${hexKey("b")}.json`))).toBe(false);
      expect(await pathExists(join(cache.root, `${hexKey("a")}.json`))).toBe(true);
      expect(cache.counters()).toMatchObject({ entries: 1, evictions: 0, misses: 2, hits: 0 });

      const tiny = new ResponseCache({
        cwd: join(setup.base, "tiny-cwd"),
        repoRoot: setup.repo,
        limits: { maxTotalBytes: 50, maxEntryBytes: 10_000 },
      });
      const tinyInput = runInput(hexKey("c"), "anything");
      expect(await tiny.runCached(tinyInput)).toEqual({ value: { text: "anything" }, hit: false });
      expect(await pathExists(tiny.root)).toBe(false);
      expect(tiny.counters()).toMatchObject({ misses: 1, hits: 0, evictions: 0 });
    } finally {
      await setup.cleanup();
    }
  });
});

describe("response cache corruption and persistence safety", () => {
  test("corrupt, truncated, wrong-version, wrong-key, extra, bad-raw, and bad-time entries are safe misses", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, now: () => 1_700_000_000_000 });
      await mkdir(cache.root, { recursive: true });
      const cases: Array<readonly [string, (key: string) => string]> = [
        ["bad-json", () => "{not json"],
        ["truncated", (key) => JSON.stringify(validEntry(key)).slice(0, 60)],
        ["wrong-version", (key) => JSON.stringify(validEntry(key, { entryVersion: 2 }))],
        ["wrong-key", (key) => JSON.stringify(validEntry(key, { key: hexKey("f") }))],
        ["extra-field", (key) => JSON.stringify({ ...validEntry(key), extra: true })],
        ["bad-raw", (key) => JSON.stringify(validEntry(key, { raw: { text: 123 } }))],
        ["bad-created-at", (key) => JSON.stringify(validEntry(key, { createdAt: "nope" }))],
        ["bad-expires-at", (key) => JSON.stringify(validEntry(key, { expiresAt: "not-a-date" }))],
        ["expired", (key) => JSON.stringify(validEntry(key, { expiresAt: new Date(1_699_999_999_999).toISOString() }))],
      ];
      const hexDigits = "123456789abc";
      for (let index = 0; index < cases.length; index += 1) {
        const entry = cases[index];
        if (entry === undefined) continue;
        const [label, content] = entry;
        const key = hexKey(hexDigits[index] ?? "a");
        const path = join(cache.root, `${key}.json`);
        await writeFile(path, content(key), "utf8");
        expect(await cache.read(key, Schema), label).toEqual({ found: false });
        expect(await pathExists(path), label).toBe(false);
      }

      const validKey = hexKey("d");
      await writeFile(join(cache.root, `${validKey}.json`), JSON.stringify(validEntry(validKey)), "utf8");
      expect(await cache.read(validKey, Schema)).toEqual({ found: true, value: { text: "cached" } });
    } finally {
      await setup.cleanup();
    }
  });

  test("oversized and non-regular entries are safe misses; stray files are ignored", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({
        cwd: setup.cwd,
        repoRoot: setup.repo,
        now: () => 1_700_000_000_000,
        limits: { maxEntryBytes: 400, maxTotalBytes: 100_000, maxEntries: 10 },
      });
      await mkdir(cache.root, { recursive: true });
      const bigKey = hexKey("a");
      const bigPath = join(cache.root, `${bigKey}.json`);
      await writeFile(bigPath, JSON.stringify(validEntry(bigKey, { raw: { text: "x".repeat(500) } })), "utf8");
      expect(await cache.read(bigKey, Schema)).toEqual({ found: false });
      expect(await pathExists(bigPath)).toBe(false);

      const dirKey = hexKey("b");
      await mkdir(join(cache.root, `${dirKey}.json`));
      expect(await cache.read(dirKey, Schema)).toEqual({ found: false });

      const stray = join(cache.root, "not-a-key.json");
      const temp = join(cache.root, "abc.json.tmp.1");
      await writeFile(stray, "stray", "utf8");
      await writeFile(temp, "temp", "utf8");
      const key = hexKey("c");
      await cache.runCached(runInput(key, "ok"));
      expect(await pathExists(stray)).toBe(true);
      expect(await pathExists(temp)).toBe(true);
      expect(cache.counters()).toMatchObject({ entries: 1, misses: 1 });
    } finally {
      await setup.cleanup();
    }
  });

  test("path-escape keys are safe misses and never write outside the cache root", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      expect(await cache.read("../../escape", Schema)).toEqual({ found: false });
      expect(await cache.read(hexKey("A"), Schema)).toEqual({ found: false });
      const input = runInput("../../escape", "escape");
      expect(await cache.runCached(input)).toEqual({ value: { text: "escape" }, hit: false });
      expect(await pathExists(cache.root)).toBe(false);
      expect(await pathExists(join(setup.base, "escape.json"))).toBe(false);
    } finally {
      await setup.cleanup();
    }
  });

  test("symlinked entries are never followed and are treated as safe misses", async () => {
    if (process.platform === "win32") return;
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, now: () => 1_700_000_000_000 });
      await mkdir(cache.root, { recursive: true });
      const key = hexKey("a");
      const outside = join(setup.base, "outside.json");
      await writeFile(outside, JSON.stringify(validEntry(key, { raw: { text: "outside" } })), "utf8");
      const linkPath = join(cache.root, `${key}.json`);
      await symlink(outside, linkPath, "file");
      expect(await cache.read(key, Schema)).toEqual({ found: false });
      expect(await pathExists(outside)).toBe(true);
      expect(await pathExists(linkPath)).toBe(false);
    } finally {
      await setup.cleanup();
    }
  });

  test("symlinked cache parent is never traversed for reads or writes", async () => {
    if (process.platform === "win32") return;
    const setup = await tempSetup();
    try {
      const outside = join(setup.base, "outside");
      const key = hexKey("a");
      const fakeRoot = join(outside, "primary-v1", repoScopeFor(setup.repo), "local");
      await mkdir(fakeRoot, { recursive: true });
      const entryText = JSON.stringify(validEntry(key, { raw: { text: "outside" } }));
      await writeFile(join(fakeRoot, `${key}.json`), entryText, "utf8");
      await symlink(outside, join(setup.cwd, ".reviewer-cache"), "dir");

      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo, now: () => 1_700_000_000_000 });
      expect(await cache.read(key, Schema)).toEqual({ found: false });
      const input = runInput(key, "fresh");
      expect(await cache.runCached(input)).toEqual({ value: { text: "fresh" }, hit: false });
      expect(input.loadCount()).toBe(1);
      expect(await readdir(fakeRoot)).toEqual([`${key}.json`]);
      expect(await readFile(join(fakeRoot, `${key}.json`), "utf8")).toBe(entryText);
    } finally {
      await setup.cleanup();
    }
  });

  test("a blocked cache root path is a fail-open miss on read and write", async () => {
    const setup = await tempSetup();
    try {
      // A regular file where the cache directory should be makes directory
      // creation and root-chain probes fail; persistence is optional.
      await writeFile(join(setup.cwd, ".reviewer-cache"), "blocked", "utf8");
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      const input = runInput(hexKey("a"), "value");
      expect(await cache.runCached(input)).toEqual({ value: { text: "value" }, hit: false });
      expect(input.loadCount()).toBe(1);
      expect(cache.counters()).toMatchObject({
        logicalUnits: 1,
        hits: 0,
        misses: 1,
        providerRequests: 0,
        providerRequestsSaved: 0,
        evictions: 0,
      });
      expect(cache.counters().entries).toBeUndefined();
      expect(cache.counters().bytes).toBeUndefined();
    } finally {
      await setup.cleanup();
    }
  });

  test("permission errors on read and write are fail-open safe misses", async () => {
    if (process.platform === "win32") return;
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      const key = hexKey("a");
      await cache.runCached(runInput(key, "first"));
      const entryPath = join(cache.root, `${key}.json`);
      await chmod(entryPath, 0o000);
      expect(await cache.read(key, Schema)).toEqual({ found: false });

      await chmod(cache.root, 0o500);
      try {
        const second = runInput(hexKey("b"), "second");
        expect(await cache.runCached(second)).toEqual({ value: { text: "second" }, hit: false });
        expect(second.loadCount()).toBe(1);
        expect(cache.counters()).toMatchObject({
          logicalUnits: 2,
          hits: 0,
          misses: 2,
          evictions: 0,
        });
      } finally {
        await chmod(cache.root, 0o700);
      }
    } finally {
      await setup.cleanup();
    }
  });

  test("atomic write failure leaves no temp file and still returns the value", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      const key = hexKey("a");
      // A directory at the entry path makes the temp-file rename fail.
      await mkdir(join(cache.root, `${key}.json`), { recursive: true });
      const input = runInput(key, "value");
      expect(await cache.runCached(input)).toEqual({ value: { text: "value" }, hit: false });
      expect(input.loadCount()).toBe(1);
      expect(await readdir(cache.root)).toEqual([`${key}.json`]);
      expect(cache.counters()).toMatchObject({ logicalUnits: 1, misses: 1, hits: 0, evictions: 0 });
    } finally {
      await setup.cleanup();
    }
  });

  test("writes use 0700 directories, 0600 files, and leave no temp file", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      const key = hexKey("a");
      await cache.runCached(runInput(key, "value"));
      expect(await readdir(cache.root)).toEqual([`${key}.json`]);
      if (process.platform === "win32") return;
      let current = cache.root;
      const base = resolve(setup.cwd);
      while (current !== base) {
        expect((await stat(current)).mode & 0o777).toBe(0o700);
        current = dirname(current);
      }
      expect((await stat(join(cache.root, `${key}.json`))).mode & 0o777).toBe(0o600);
    } finally {
      await setup.cleanup();
    }
  });
});

describe("response cache concurrency and counters", () => {
  test("same-key concurrent calls share one load and count both as misses", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      let loads = 0;
      let release: ((value: { text: string }) => void) | undefined;
      const gate = new Promise<{ text: string }>((resolveLoad) => {
        release = resolveLoad;
      });
      const input = {
        key: hexKey("a"),
        schema: Schema,
        provider: "fake",
        model: "model-x",
        load: () => {
          loads += 1;
          return gate;
        },
      };
      const first = cache.runCached(input);
      const second = cache.runCached(input);
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 10));
      expect(loads).toBe(1);
      release?.({ text: "shared" });
      const [one, two] = await Promise.all([first, second]);
      expect(one).toEqual({ value: { text: "shared" }, hit: false });
      expect(two).toEqual({ value: { text: "shared" }, hit: false });
      expect(cache.counters()).toMatchObject({
        logicalUnits: 2,
        hits: 0,
        misses: 2,
        providerRequestsSaved: 0,
        entries: 1,
      });
    } finally {
      await setup.cleanup();
    }
  });

  test("same-key shared failure counts as misses, clears in-flight state, and retries", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      let rejectLoad: ((error: Error) => void) | undefined;
      const gate = new Promise<{ text: string }>((_resolveLoad, reject) => {
        rejectLoad = reject;
      });
      const failing = {
        key: hexKey("a"),
        schema: Schema,
        provider: "fake",
        model: "model-x",
        load: () => gate,
      };
      const first = cache.runCached(failing).then(
        () => null,
        (error: unknown) => error,
      );
      const second = cache.runCached(failing).then(
        () => null,
        (error: unknown) => error,
      );
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 10));
      rejectLoad?.(new Error("provider down"));
      const [firstError, secondError] = await Promise.all([first, second]);
      expect(firstError).toBeInstanceOf(Error);
      expect(secondError).toBeInstanceOf(Error);
      expect((firstError as Error).message).toBe("provider down");
      expect((secondError as Error).message).toBe("provider down");
      expect(cache.counters()).toMatchObject({ logicalUnits: 2, hits: 0, misses: 2 });

      const retry = runInput(hexKey("a"), "recovered");
      expect(await cache.runCached(retry)).toEqual({ value: { text: "recovered" }, hit: false });
      expect(retry.loadCount()).toBe(1);
      expect(cache.counters()).toMatchObject({ logicalUnits: 3, hits: 0, misses: 3, entries: 1 });
    } finally {
      await setup.cleanup();
    }
  });

  test("concurrent writes of different keys stay within the entry cap", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({
        cwd: setup.cwd,
        repoRoot: setup.repo,
        limits: { maxEntries: 1, maxTotalBytes: 100_000, maxEntryBytes: 10_000 },
      });
      const [one, two] = await Promise.all([
        cache.runCached(runInput(hexKey("a"), "one")),
        cache.runCached(runInput(hexKey("b"), "two")),
      ]);
      expect(one.value).toEqual({ text: "one" });
      expect(two.value).toEqual({ text: "two" });
      expect((await readdir(cache.root)).length).toBe(1);
      expect(cache.counters()).toMatchObject({ entries: 1, evictions: 1, misses: 2, hits: 0 });
    } finally {
      await setup.cleanup();
    }
  });

  test("provider request counter ignores non-positive values", async () => {
    const setup = await tempSetup();
    try {
      const cache = new ResponseCache({ cwd: setup.cwd, repoRoot: setup.repo });
      expect(cache.counters()).toEqual({
        logicalUnits: 0,
        hits: 0,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 0,
        evictions: 0,
      });
      cache.recordProviderRequests(0);
      cache.recordProviderRequests(-3);
      cache.recordProviderRequests(2);
      expect(cache.counters().providerRequests).toBe(2);
    } finally {
      await setup.cleanup();
    }
  });
});
