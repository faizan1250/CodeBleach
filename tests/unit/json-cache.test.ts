import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ReviewerError } from "../../src/core/errors.ts";
import { FakeProvider, type ScriptedStep } from "../../src/providers/fake.ts";
import { completeJsonWithStats, newJsonCallStats, type JsonCallStats } from "../../src/providers/json.ts";
import {
  jsonSchemaFingerprint,
  ResponseCache,
  responseCacheKey,
  type JsonCacheContext,
} from "../../src/providers/cache.ts";
import type { LlmProvider, LlmRequest, LlmResponse } from "../../src/providers/types.ts";

const PayloadSchema = z.strictObject({ tag: z.string() });
const ExtendedSchema = z.strictObject({ tag: z.string(), extra: z.string().optional() });

class NamedProvider implements LlmProvider {
  readonly capabilities = { structuredOutput: false, streaming: false };
  readonly name: string;
  private readonly inner: FakeProvider;

  constructor(name: string, steps: ScriptedStep[]) {
    this.name = name;
    this.inner = new FakeProvider(steps);
  }

  get calls(): LlmRequest[] {
    return this.inner.calls;
  }

  complete(request: LlmRequest): Promise<LlmResponse> {
    return this.inner.complete(request);
  }
}

class ForbiddenProvider implements LlmProvider {
  readonly capabilities = { structuredOutput: false, streaming: false };
  readonly name: string;
  calls = 0;

  constructor(name = "fake") {
    this.name = name;
  }

  complete(): Promise<LlmResponse> {
    this.calls += 1;
    return Promise.reject(new Error("provider must not be called on a cache hit"));
  }
}

class AbortAwareProvider implements LlmProvider {
  readonly name = "fake";
  readonly capabilities = { structuredOutput: false, streaming: false };
  complete(_request: LlmRequest, signal?: AbortSignal): Promise<LlmResponse> {
    if (signal?.aborted === true) {
      return Promise.reject(new ReviewerError({ code: "PROVIDER_FAILED", message: "request aborted" }));
    }
    return Promise.resolve({ text: '{"tag":"unexpected"}', model: "fake" });
  }
}

class DeferredProvider implements LlmProvider {
  readonly name = "fake";
  readonly capabilities = { structuredOutput: false, streaming: false };
  calls: LlmRequest[] = [];
  private resolver: ((response: LlmResponse) => void) | undefined;

  complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls.push(request);
    return new Promise<LlmResponse>((resolve) => {
      this.resolver = resolve;
    });
  }

  resolve(text: string): void {
    this.resolver?.({ text, model: "fake" });
  }
}

async function setup(): Promise<{
  cwd: string;
  repo: string;
  cleanup: () => Promise<void>;
}> {
  const base = await mkdtemp(join(tmpdir(), "codebleach-json-cache-"));
  const cwd = join(base, "cwd");
  const repo = join(base, "repo");
  await mkdir(cwd);
  await mkdir(repo);
  return { cwd, repo, cleanup: () => rm(base, { recursive: true, force: true }) };
}

function context(cache: ResponseCache, overrides: Partial<Omit<JsonCacheContext, "cache">> = {}): JsonCacheContext {
  return {
    cache,
    promptVersion: "code-review-v1",
    promptHash: "hash-1",
    rawOutputSchemaVersion: 1,
    ...overrides,
  };
}

function baseRequest(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    system: "system prompt marker-SYSTEM-ONLY-2 sk-secret-key-bytes",
    user: "user prompt marker-REQUEST-ONLY-1 ses_secretSession",
    maxTokens: 128,
    temperature: 0.1,
    model: "model-x",
    ...overrides,
  };
}

function keyFor(request: LlmRequest, schema: z.ZodType = PayloadSchema, name = "fake"): string {
  return responseCacheKey({
    provider: name,
    model: request.model ?? "muse-spark-1.3-contributor",
    system: request.system,
    user: request.user,
    maxTokens: request.maxTokens ?? null,
    temperature: request.temperature ?? null,
    promptVersion: "code-review-v1",
    promptHash: "hash-1",
    rawOutputSchemaVersion: 1,
    jsonSchemaSha256: jsonSchemaFingerprint(schema),
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewerError);
    return (error as ReviewerError).code;
  }
  throw new Error("expected ReviewerError");
}

describe("completeJsonWithStats response cache seam", () => {
  test("miss writes valid raw output; hit skips provider and adds no historical usage", async () => {
    const env = await setup();
    try {
      const cache = new ResponseCache({ cwd: env.cwd, repoRoot: env.repo });
      const request = baseRequest();
      const provider = new NamedProvider("fake", [
        {
          respond: { tag: "cached" },
          usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 2 },
          costUsd: 0.01,
          retries: 1,
        },
      ]);
      const stats = newJsonCallStats();
      const first = await completeJsonWithStats(provider, request, PayloadSchema, stats, undefined, context(cache));
      expect(first).toEqual({ tag: "cached" });
      expect(stats).toMatchObject({
        requests: 1,
        retries: 1,
        repairs: 0,
        inputTokens: 10,
        outputTokens: 5,
        reasoningTokens: 2,
        costUsd: 0.01,
        costKnown: true,
      });
      expect(provider.calls).toHaveLength(1);

      const key = keyFor(request);
      const entryPath = join(cache.root, `${key}.json`);
      const text = await readFile(entryPath, "utf8");
      expect(text).not.toContain("marker-SYSTEM-ONLY-2");
      expect(text).not.toContain("marker-REQUEST-ONLY-1");
      expect(text).not.toContain("sk-secret-key-bytes");
      expect(text).not.toContain("ses_secretSession");
      const entry = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(entry).sort()).toEqual(
        ["createdAt", "entryVersion", "expiresAt", "key", "model", "provider", "raw", "usage"].sort(),
      );
      expect(entry).toMatchObject({
        key,
        provider: "fake",
        model: "model-x",
        raw: { tag: "cached" },
        usage: {
          requests: 1,
          inputTokens: 10,
          outputTokens: 5,
          reasoningTokens: 2,
          costUsd: 0.01,
          costKnown: true,
        },
      });

      // Timeout and a live abort signal are excluded from the semantic key.
      const controller = new AbortController();
      const secondStats = newJsonCallStats();
      const forbidden = new ForbiddenProvider();
      const second = await completeJsonWithStats(
        forbidden,
        { ...request, timeoutMs: 99_999 },
        PayloadSchema,
        secondStats,
        controller.signal,
        context(cache),
      );
      expect(second).toEqual({ tag: "cached" });
      expect(forbidden.calls).toBe(0);
      expect(secondStats).toMatchObject({ requests: 0, retries: 0, repairs: 0, costKnown: false });
      expect(secondStats.inputTokens).toBeUndefined();
      expect(secondStats.outputTokens).toBeUndefined();
      expect(secondStats.reasoningTokens).toBeUndefined();
      expect(secondStats.costUsd).toBeUndefined();
      expect(cache.counters()).toMatchObject({
        logicalUnits: 2,
        hits: 1,
        misses: 1,
        providerRequests: 1,
        providerRequestsSaved: 1,
        entries: 1,
        evictions: 0,
      });
    } finally {
      await env.cleanup();
    }
  });

  test("repair success caches only the final valid output under the original logical key", async () => {
    const env = await setup();
    try {
      const cache = new ResponseCache({ cwd: env.cwd, repoRoot: env.repo });
      const request = baseRequest();
      const provider = new NamedProvider("fake", [
        { respond: "not json" },
        { respond: { tag: "repaired" }, usage: { inputTokens: 4, outputTokens: 2 } },
      ]);
      const stats = newJsonCallStats();
      const result = await completeJsonWithStats(provider, request, PayloadSchema, stats, undefined, context(cache));
      expect(result).toEqual({ tag: "repaired" });
      expect(provider.calls).toHaveLength(2);
      expect(provider.calls[1]?.user).toContain("previous response was invalid");
      expect(provider.calls[1]?.user).toContain("user prompt marker-REQUEST-ONLY-1");
      expect(stats).toMatchObject({ requests: 2, repairs: 1, inputTokens: 4, outputTokens: 2, costKnown: false });

      const entryText = await readFile(join(cache.root, `${keyFor(request)}.json`), "utf8");
      const entry = JSON.parse(entryText) as { raw: unknown; usage: { requests: number } };
      expect(entry.raw).toEqual({ tag: "repaired" });
      expect(entryText).not.toContain("not json");
      expect(entry.usage.requests).toBe(2);

      const hitStats = newJsonCallStats();
      const forbidden = new ForbiddenProvider();
      const hit = await completeJsonWithStats(forbidden, request, PayloadSchema, hitStats, undefined, context(cache));
      expect(hit).toEqual({ tag: "repaired" });
      expect(forbidden.calls).toBe(0);
      expect(hitStats.requests).toBe(0);
      expect(cache.counters()).toMatchObject({
        logicalUnits: 2,
        hits: 1,
        misses: 1,
        providerRequests: 2,
        providerRequestsSaved: 1,
        entries: 1,
      });
    } finally {
      await env.cleanup();
    }
  });

  test("invalid-after-repair, provider error, incomplete, abort, and failed repair never cache", async () => {
    const env = await setup();
    try {
      const cache = new ResponseCache({ cwd: env.cwd, repoRoot: env.repo });
      let calls = 0;
      const nextRequest = (): LlmRequest => baseRequest({ user: `request-${++calls}` });

      const invalid = new NamedProvider("fake", [{ respond: "bad" }, { respond: "still bad" }]);
      const invalidStats = newJsonCallStats();
      expect(
        await errorCode(
          completeJsonWithStats(invalid, nextRequest(), PayloadSchema, invalidStats, undefined, context(cache)),
        ),
      ).toBe("PROVIDER_BAD_OUTPUT");
      expect(invalidStats).toMatchObject({ requests: 2, repairs: 1 });

      const providerError = new Error("socket hangup");
      const failed = new NamedProvider("fake", [{ respond: providerError }]);
      const failedStats = newJsonCallStats();
      await expect(
        completeJsonWithStats(failed, nextRequest(), PayloadSchema, failedStats, undefined, context(cache)),
      ).rejects.toBe(providerError);
      expect(failedStats.requests).toBe(1);

      const incompleteError = new ReviewerError({
        code: "PROVIDER_FAILED",
        message: "provider response incomplete: max_output_tokens",
        incompleteReason: "max_output_tokens",
      });
      const incomplete = new NamedProvider("fake", [{ respond: incompleteError }]);
      const incompleteStats = newJsonCallStats();
      await expect(
        completeJsonWithStats(incomplete, nextRequest(), PayloadSchema, incompleteStats, undefined, context(cache)),
      ).rejects.toBe(incompleteError);

      const refusal = new ReviewerError({ code: "PROVIDER_FAILED", message: "provider refused the request" });
      const refused = new NamedProvider("fake", [{ respond: refusal }]);
      await expect(
        completeJsonWithStats(refused, nextRequest(), PayloadSchema, newJsonCallStats(), undefined, context(cache)),
      ).rejects.toBe(refusal);

      const controller = new AbortController();
      controller.abort();
      const abortStats = newJsonCallStats();
      expect(
        await errorCode(
          completeJsonWithStats(
            new AbortAwareProvider(),
            nextRequest(),
            PayloadSchema,
            abortStats,
            controller.signal,
            context(cache),
          ),
        ),
      ).toBe("PROVIDER_FAILED");

      const repairFailed = new NamedProvider("fake", [{ respond: "bad" }, { respond: providerError }]);
      await expect(
        completeJsonWithStats(
          repairFailed,
          nextRequest(),
          PayloadSchema,
          newJsonCallStats(),
          undefined,
          context(cache),
        ),
      ).rejects.toBe(providerError);

      expect(await pathExists(cache.root)).toBe(false);
      expect(cache.counters()).toMatchObject({
        logicalUnits: 6,
        hits: 0,
        misses: 6,
        providerRequests: 8,
        providerRequestsSaved: 0,
        evictions: 0,
      });
    } finally {
      await env.cleanup();
    }
  });

  test("key construction failures reject before provider calls or cache writes", async () => {
    const env = await setup();
    try {
      const cache = new ResponseCache({ cwd: env.cwd, repoRoot: env.repo });

      const badKeyProvider = new NamedProvider("fake", [{ respond: { tag: "unexpected" } }]);
      await expect(
        completeJsonWithStats(
          badKeyProvider,
          baseRequest({ temperature: Number.NaN }),
          PayloadSchema,
          newJsonCallStats(),
          undefined,
          context(cache),
        ),
      ).rejects.toThrow("canonical JSON requires finite numbers");
      expect(badKeyProvider.calls).toHaveLength(0);

      const badSchemaProvider = new NamedProvider("fake", [{ respond: { tag: "unexpected" } }]);
      await expect(
        completeJsonWithStats(
          badSchemaProvider,
          baseRequest(),
          z.bigint(),
          newJsonCallStats(),
          undefined,
          context(cache),
        ),
      ).rejects.toThrow("BigInt cannot be represented in JSON Schema");
      expect(badSchemaProvider.calls).toHaveLength(0);

      expect(await pathExists(cache.root)).toBe(false);
      expect(await pathExists(join(env.cwd, ".reviewer-cache"))).toBe(false);
      expect(cache.counters()).toMatchObject({
        logicalUnits: 0,
        hits: 0,
        misses: 0,
        providerRequests: 0,
        providerRequestsSaved: 0,
        evictions: 0,
      });
    } finally {
      await env.cleanup();
    }
  });

  test("each semantic change misses while the identical request hits", async () => {
    const env = await setup();
    try {
      const cache = new ResponseCache({ cwd: env.cwd, repoRoot: env.repo });
      const base = baseRequest();
      const baseContext = context(cache);
      const variants: Array<{
        readonly label: string;
        readonly providerName?: string;
        readonly request?: LlmRequest;
        readonly ctx?: Partial<Omit<JsonCacheContext, "cache">>;
        readonly schema?: z.ZodType;
      }> = [
        { label: "base" },
        { label: "user", request: baseRequest({ user: `${base.user}!` }) },
        { label: "system", request: baseRequest({ system: `${base.system}!` }) },
        { label: "maxTokens", request: baseRequest({ maxTokens: 129 }) },
        { label: "temperature", request: baseRequest({ temperature: 0.2 }) },
        { label: "model", request: baseRequest({ model: "model-y" }) },
        { label: "provider", providerName: "other-provider" },
        { label: "promptVersion", ctx: { promptVersion: "code-review-v2" } },
        { label: "promptHash", ctx: { promptHash: "hash-2" } },
        { label: "rawOutputSchemaVersion", ctx: { rawOutputSchemaVersion: 2 } },
        { label: "jsonSchema", schema: ExtendedSchema },
      ];
      for (const variant of variants) {
        const request = variant.request ?? base;
        const schema = variant.schema ?? PayloadSchema;
        const providerName = variant.providerName ?? "fake";
        const cacheContext: JsonCacheContext = { ...baseContext, ...variant.ctx };
        const provider = new NamedProvider(providerName, [{ respond: { tag: variant.label } }]);
        const missStats = newJsonCallStats();
        const miss = await completeJsonWithStats(provider, request, schema, missStats, undefined, cacheContext);
        expect(miss, variant.label).toEqual({ tag: variant.label });
        expect(provider.calls.length, variant.label).toBe(1);
        expect(missStats.requests, variant.label).toBe(1);

        const forbidden = new ForbiddenProvider(providerName);
        const hitStats = newJsonCallStats();
        const hit = await completeJsonWithStats(forbidden, request, schema, hitStats, undefined, cacheContext);
        expect(hit, variant.label).toEqual({ tag: variant.label });
        expect(forbidden.calls, variant.label).toBe(0);
        expect(hitStats.requests, variant.label).toBe(0);
      }
      expect(cache.counters()).toMatchObject({
        logicalUnits: variants.length * 2,
        hits: variants.length,
        misses: variants.length,
        providerRequests: variants.length,
        providerRequestsSaved: variants.length,
        entries: variants.length,
      });
    } finally {
      await env.cleanup();
    }
  });

  test("TTL expiry re-runs the provider and counts a miss", async () => {
    const env = await setup();
    try {
      let now = 1_700_000_000_000;
      const cache = new ResponseCache({
        cwd: env.cwd,
        repoRoot: env.repo,
        now: () => now,
        limits: { ttlMs: 1000 },
      });
      const request = baseRequest();
      const first = new NamedProvider("fake", [
        { respond: { tag: "first" }, usage: { inputTokens: 5, outputTokens: 1 }, costUsd: 0.01 },
      ]);
      const firstStats = newJsonCallStats();
      expect(await completeJsonWithStats(first, request, PayloadSchema, firstStats, undefined, context(cache))).toEqual(
        { tag: "first" },
      );
      expect(firstStats).toMatchObject({ requests: 1, inputTokens: 5, outputTokens: 1, costUsd: 0.01 });

      now += 1000;
      const second = new NamedProvider("fake", [
        { respond: { tag: "second" }, usage: { inputTokens: 6, outputTokens: 2 }, costUsd: 0.02 },
      ]);
      const secondStats = newJsonCallStats();
      expect(
        await completeJsonWithStats(second, request, PayloadSchema, secondStats, undefined, context(cache)),
      ).toEqual({ tag: "second" });
      expect(second.calls).toHaveLength(1);
      expect(secondStats).toMatchObject({
        requests: 1,
        inputTokens: 6,
        outputTokens: 2,
        costUsd: 0.02,
        costKnown: true,
      });
      expect(cache.counters()).toMatchObject({
        logicalUnits: 2,
        hits: 0,
        misses: 2,
        providerRequests: 2,
        providerRequestsSaved: 0,
        entries: 1,
        evictions: 0,
      });
    } finally {
      await env.cleanup();
    }
  });

  test("corrupt entries are safe misses and are replaced after a fresh provider result", async () => {
    const env = await setup();
    try {
      const cache = new ResponseCache({ cwd: env.cwd, repoRoot: env.repo });
      const request = baseRequest();
      const key = keyFor(request);
      await mkdir(cache.root, { recursive: true });
      await writeFile(join(cache.root, `${key}.json`), "{garbage", "utf8");

      const provider = new NamedProvider("fake", [{ respond: { tag: "recovered" } }]);
      const stats = newJsonCallStats();
      const result = await completeJsonWithStats(provider, request, PayloadSchema, stats, undefined, context(cache));
      expect(result).toEqual({ tag: "recovered" });
      expect(provider.calls).toHaveLength(1);
      expect(stats.requests).toBe(1);
      const stored = JSON.parse(await readFile(join(cache.root, `${key}.json`), "utf8")) as { raw: unknown };
      expect(stored.raw).toEqual({ tag: "recovered" });
      expect(cache.counters()).toMatchObject({ logicalUnits: 1, hits: 0, misses: 1, providerRequests: 1 });

      const invalidRawRequest = baseRequest({ user: "another-request" });
      const invalidRawKey = keyFor(invalidRawRequest);
      await writeFile(
        join(cache.root, `${invalidRawKey}.json`),
        JSON.stringify({
          entryVersion: 1,
          key: invalidRawKey,
          provider: "fake",
          model: "model-x",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          raw: { tag: 123 },
        }),
        "utf8",
      );
      const provider2 = new NamedProvider("fake", [{ respond: { tag: "recovered-2" } }]);
      const result2 = await completeJsonWithStats(
        provider2,
        invalidRawRequest,
        PayloadSchema,
        newJsonCallStats(),
        undefined,
        context(cache),
      );
      expect(result2).toEqual({ tag: "recovered-2" });
      expect(provider2.calls).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test("same-key concurrent calls make one provider request", async () => {
    const env = await setup();
    try {
      const cache = new ResponseCache({ cwd: env.cwd, repoRoot: env.repo });
      const request = baseRequest();
      const provider = new DeferredProvider();
      const statsOne: JsonCallStats = newJsonCallStats();
      const statsTwo: JsonCallStats = newJsonCallStats();
      const first = completeJsonWithStats(provider, request, PayloadSchema, statsOne, undefined, context(cache));
      const second = completeJsonWithStats(provider, request, PayloadSchema, statsTwo, undefined, context(cache));
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 10));
      expect(provider.calls).toHaveLength(1);
      provider.resolve('{"tag":"shared"}');
      const [one, two] = await Promise.all([first, second]);
      expect(one).toEqual({ tag: "shared" });
      expect(two).toEqual({ tag: "shared" });
      expect(statsOne.requests + statsTwo.requests).toBe(1);
      expect(cache.counters()).toMatchObject({
        logicalUnits: 2,
        hits: 0,
        misses: 2,
        providerRequests: 1,
        providerRequestsSaved: 0,
        entries: 1,
      });
    } finally {
      await env.cleanup();
    }
  });
});
