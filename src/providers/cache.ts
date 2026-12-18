import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { ReviewerError } from "../core/errors.ts";
import type { ReviewCacheCounters } from "../types/review.ts";
import { runProcess, type ProcessFailureDetails } from "../utils/spawn.ts";

// ADR 0047 D8 bounds. Changing any value is a cache-contract change.
export const RESPONSE_CACHE_KEY_VERSION = 1 as const;
export const RESPONSE_CACHE_ENTRY_VERSION = 1 as const;
export const RESPONSE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const RESPONSE_CACHE_MAX_ENTRIES = 512;
export const RESPONSE_CACHE_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
export const RESPONSE_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const RESPONSE_CACHE_DIR = ".reviewer-cache";
export const RESPONSE_CACHE_LAYOUT = "primary-v1";

const KEY_PATTERN = /^[0-9a-f]{64}$/;
const ENTRY_FILE_PATTERN = /^[0-9a-f]{64}\.json$/;
const GIT_TIMEOUT_MS = 10_000;
const NOT_A_GIT_REPOSITORY = "not a git repository";
// Pin Git diagnostics to English: localized stderr would not match
// NOT_A_GIT_REPOSITORY and would wrongly fail closed outside work trees.
const WORK_TREE_PROBE_ENV: Record<string, string | undefined> = {
  LC_ALL: "C",
  LANG: "C",
  LANGUAGE: undefined,
  GIT_TERMINAL_PROMPT: "0",
};
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const CACHE_USAGE_SCHEMA = z.strictObject({
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  costKnown: z.boolean(),
});

/** Original usage for labeled savings diagnostics; never merged into current spend. */
export type ResponseCacheUsage = z.infer<typeof CACHE_USAGE_SCHEMA>;

// Cache entries are a trust boundary: strict fields, then the caller re-validates `raw`.
const CACHE_ENTRY_SCHEMA = z.strictObject({
  entryVersion: z.literal(RESPONSE_CACHE_ENTRY_VERSION),
  key: z.string().regex(KEY_PATTERN),
  provider: z.string().min(1),
  model: z.string().min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
  raw: z.unknown(),
  usage: CACHE_USAGE_SCHEMA.optional(),
});

export interface ResponseCacheKeyInput {
  provider: string;
  model: string;
  system: string;
  user: string;
  maxTokens: number | null;
  temperature: number | null;
  promptVersion: string;
  promptHash: string;
  rawOutputSchemaVersion: number;
  jsonSchemaSha256: string;
}

export interface ResponseCacheLimits {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly maxEntryBytes: number;
}

const DEFAULT_LIMITS: ResponseCacheLimits = {
  ttlMs: RESPONSE_CACHE_TTL_MS,
  maxEntries: RESPONSE_CACHE_MAX_ENTRIES,
  maxTotalBytes: RESPONSE_CACHE_MAX_TOTAL_BYTES,
  maxEntryBytes: RESPONSE_CACHE_MAX_ENTRY_BYTES,
};

export interface ResponseCacheOpenOptions {
  /** Cache root base; production passes process.cwd(), never --repo (ADR 0047 D8). */
  readonly cwd: string;
  /** Reviewed repository root, hashed into the repo scope. */
  readonly repoRoot: string;
  readonly prNumber?: number | undefined;
  readonly now?: (() => number) | undefined;
  /** Test seam; production uses the pinned ADR bounds. */
  readonly limits?: Partial<ResponseCacheLimits> | undefined;
}

export interface JsonCacheContext {
  readonly cache: ResponseCache;
  readonly promptVersion: string;
  readonly promptHash: string;
  readonly rawOutputSchemaVersion: number;
}

export interface ResponseCacheRunInput<T> {
  readonly key: string;
  readonly schema: z.ZodType<T>;
  readonly provider: string;
  readonly model: string;
  readonly load: () => Promise<T>;
  readonly usage?: (() => ResponseCacheUsage | undefined) | undefined;
}

type CacheLookup<T> = { readonly found: true; readonly value: T } | { readonly found: false };

interface CacheFile {
  readonly name: string;
  readonly path: string;
  readonly size: number;
}

interface CacheLayout {
  readonly base: string;
  readonly repoScope: string;
  readonly prScope: string;
  readonly root: string;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ADR 0047 D4: recursively sorted keys, finite numbers only, UTF-8 bytes.
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonical JSON requires finite numbers");
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) continue;
      output[key] = canonicalize(entry);
    }
    return output;
  }
  throw new Error(`canonical JSON does not support ${typeof value}`);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** ADR 0047 D8 key v1; excluded inputs (timeout, signal, base/head SHAs) never enter it. */
export function responseCacheKey(input: ResponseCacheKeyInput): string {
  return sha256Hex(
    canonicalJson({
      keyVersion: RESPONSE_CACHE_KEY_VERSION,
      provider: input.provider,
      model: input.model,
      systemSha256: sha256Hex(input.system),
      userSha256: sha256Hex(input.user),
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      promptVersion: input.promptVersion,
      promptHash: input.promptHash,
      rawOutputSchemaVersion: input.rawOutputSchemaVersion,
      jsonSchemaSha256: input.jsonSchemaSha256,
    }),
  );
}

/** Hashes the serialized request schema, never the Zod object identity. */
export function jsonSchemaFingerprint(schema: z.ZodType): string {
  return sha256Hex(canonicalJson(z.toJSONSchema(schema)));
}

function resolveLimits(overrides: Partial<ResponseCacheLimits> | undefined): ResponseCacheLimits {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ReviewerError({
        code: "INTERNAL",
        message: `response cache limit ${name} must be a positive integer`,
      });
    }
  }
  return limits;
}

function repoScopeFor(repoRoot: string): string {
  // ADR 0047 D4/D8: canonical JSON over the absolute resolved repo root with
  // POSIX separators, so the scope is stable within a checkout on every OS.
  return sha256Hex(canonicalJson(resolve(repoRoot).replaceAll("\\", "/")));
}

function cacheLayoutFor(input: ResponseCacheOpenOptions): CacheLayout {
  if (typeof input.repoRoot !== "string" || input.repoRoot.length === 0) {
    throw new ReviewerError({
      code: "CONFIG_INVALID",
      message: "response cache requires a repository root path",
    });
  }
  const prNumber = input.prNumber;
  if (prNumber !== undefined && (!Number.isSafeInteger(prNumber) || prNumber < 1)) {
    throw new ReviewerError({
      code: "CONFIG_INVALID",
      message: `invalid pull-request number for the response cache: ${String(prNumber)}`,
    });
  }
  const base = resolve(input.cwd);
  const repoScope = repoScopeFor(input.repoRoot);
  const prScope = prNumber === undefined ? "local" : `pr-${prNumber}`;
  const root = join(base, RESPONSE_CACHE_DIR, RESPONSE_CACHE_LAYOUT, repoScope, prScope);
  return { base, repoScope, prScope, root };
}

function processDetails(error: unknown): ProcessFailureDetails | undefined {
  if (!(error instanceof ReviewerError)) return undefined;
  const cause = error.cause;
  return typeof cause === "object" && cause !== null ? (cause as ProcessFailureDetails) : undefined;
}

function isNotGitRepository(stderr: Uint8Array | undefined): boolean {
  if (stderr === undefined) return false;
  return new TextDecoder("utf-8", { fatal: false }).decode(stderr).toLowerCase().includes(NOT_A_GIT_REPOSITORY);
}

async function insideWorkTree(cwd: string): Promise<boolean> {
  try {
    await runProcess({
      cmd: ["git", "rev-parse", "--show-toplevel"],
      cwd,
      env: WORK_TREE_PROBE_ENV,
      timeoutMs: GIT_TIMEOUT_MS,
      includeFailureOutput: true,
    });
    return true;
  } catch (error) {
    // Only the canonical non-repository exit proves outside any work tree;
    // every other failure (corrupt config, timeout, overflow) fails closed.
    const details = processDetails(error);
    if (details?.reason === "exit" && details.exitCode === 128 && isNotGitRepository(details.stderr)) {
      return false;
    }
    throw new ReviewerError({
      code: "CONFIG_INVALID",
      message: "CACHE_ROOT_NOT_IGNORED: could not determine whether the cache root is inside a Git work tree",
      cause: error,
    });
  }
}

// ADR 0047 D8: checked at open, before any read or write, and fail-closed.
async function assertCacheRootIgnored(root: string, cwd: string): Promise<void> {
  if (!(await insideWorkTree(cwd))) return;
  try {
    await runProcess({ cmd: ["git", "check-ignore", "-q", "--", root], cwd, timeoutMs: GIT_TIMEOUT_MS });
  } catch (error) {
    const details = processDetails(error);
    const reason =
      details?.reason === "exit" && details.exitCode === 1
        ? "is not Git-ignored"
        : "could not be proven Git-ignored (ignore check failed)";
    throw new ReviewerError({
      code: "CONFIG_INVALID",
      message: `CACHE_ROOT_NOT_IGNORED: response cache root ${reason}: ${root}`,
      cause: error,
    });
  }
}

function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

let tempSequence = 0;

/**
 * Local, opt-in response cache at the schema-valid completion boundary
 * (ADR 0047 D8). Every read/write failure is a safe miss; only open-time
 * ignore enforcement fails the run.
 */
export class ResponseCache {
  readonly root: string;

  private readonly base: string;
  private readonly scopeSegments: readonly string[];
  private readonly limits: ResponseCacheLimits;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<{ value: unknown; hit: boolean }>>();
  private writeQueue: Promise<void> = Promise.resolve();
  private logicalUnits = 0;
  private hits = 0;
  private misses = 0;
  private providerRequests = 0;
  private providerRequestsSaved = 0;
  private evictions = 0;
  private lastScan: { entries: number; bytes: number } | undefined;

  constructor(options: ResponseCacheOpenOptions) {
    const layout = cacheLayoutFor(options);
    this.base = layout.base;
    this.root = layout.root;
    this.scopeSegments = [RESPONSE_CACHE_DIR, RESPONSE_CACHE_LAYOUT, layout.repoScope, layout.prScope];
    this.limits = resolveLimits(options.limits);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * One logical cache request. Same-key in-flight calls share a single
   * promise, so concurrent units cannot double-call the provider.
   */
  async runCached<T>(input: ResponseCacheRunInput<T>): Promise<{ value: T; hit: boolean }> {
    this.logicalUnits += 1;
    const existing = this.inFlight.get(input.key);
    if (existing !== undefined) {
      let shared: { value: unknown; hit: boolean };
      try {
        shared = await existing;
      } catch (error) {
        // A coalesced miss whose provider call failed is still a miss for this unit.
        this.misses += 1;
        throw error;
      }
      const value = input.schema.parse(shared.value);
      if (shared.hit) {
        this.hits += 1;
        this.providerRequestsSaved += 1;
      } else {
        this.misses += 1;
      }
      return { value, hit: shared.hit };
    }
    const pending = this.resolve(input);
    this.inFlight.set(input.key, pending);
    try {
      const result = await pending;
      if (result.hit) {
        this.hits += 1;
        this.providerRequestsSaved += 1;
      } else {
        this.misses += 1;
      }
      return result;
    } catch (error) {
      // The cache was consulted and missed even though the provider work failed.
      this.misses += 1;
      throw error;
    } finally {
      this.inFlight.delete(input.key);
    }
  }

  /** Counts actual provider calls made while producing a miss. */
  recordProviderRequests(count: number): void {
    if (count > 0) this.providerRequests += count;
  }

  counters(): ReviewCacheCounters {
    return {
      logicalUnits: this.logicalUnits,
      hits: this.hits,
      misses: this.misses,
      providerRequests: this.providerRequests,
      providerRequestsSaved: this.providerRequestsSaved,
      ...(this.lastScan === undefined ? {} : { entries: this.lastScan.entries, bytes: this.lastScan.bytes }),
      evictions: this.evictions,
    };
  }

  // Rejects symlinked or non-directory cache path segments (no symlink traversal).
  private async rootChainIntact(): Promise<boolean> {
    let current = this.base;
    for (const segment of this.scopeSegments) {
      current = join(current, segment);
      try {
        const info = await lstat(current);
        if (!info.isDirectory()) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Strict re-parse + schema re-validation; any failure is a miss, never an error. */
  async read<T>(key: string, schema: z.ZodType<T>): Promise<CacheLookup<T>> {
    const path = this.entryPath(key);
    if (path === undefined) return { found: false };
    if (!(await this.rootChainIntact())) return { found: false };
    let size: number;
    try {
      const info = await lstat(path);
      if (!info.isFile()) {
        await this.removeEntry(path);
        return { found: false };
      }
      size = info.size;
    } catch {
      return { found: false };
    }
    if (size > this.limits.maxEntryBytes) {
      await this.removeEntry(path);
      return { found: false };
    }
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      await this.removeEntry(path);
      return { found: false };
    }
    if (Buffer.byteLength(text, "utf8") > this.limits.maxEntryBytes) {
      await this.removeEntry(path);
      return { found: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      await this.removeEntry(path);
      return { found: false };
    }
    const entry = CACHE_ENTRY_SCHEMA.safeParse(parsed);
    if (!entry.success) {
      await this.removeEntry(path);
      return { found: false };
    }
    const createdAt = Date.parse(entry.data.createdAt);
    const expiresAt = Date.parse(entry.data.expiresAt);
    if (
      entry.data.key !== key ||
      !Number.isFinite(createdAt) ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= this.now()
    ) {
      await this.removeEntry(path);
      return { found: false };
    }
    const validated = schema.safeParse(entry.data.raw);
    if (!validated.success) {
      await this.removeEntry(path);
      return { found: false };
    }
    return { found: true, value: validated.data };
  }

  private async resolve<T>(input: ResponseCacheRunInput<T>): Promise<{ value: T; hit: boolean }> {
    const cached = await this.read(input.key, input.schema);
    if (cached.found) return { value: cached.value, hit: true };
    const value = await input.load();
    await this.write(input.key, value, {
      provider: input.provider,
      model: input.model,
      usage: input.usage?.(),
    });
    return { value, hit: false };
  }

  // In-process writes serialize so entry/byte caps stay exact under concurrency.
  private write<T>(
    key: string,
    value: T,
    meta: { provider: string; model: string; usage?: ResponseCacheUsage | undefined },
  ): Promise<void> {
    const next = this.writeQueue.then(() => this.writeEntry(key, value, meta));
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async writeEntry<T>(
    key: string,
    value: T,
    meta: { provider: string; model: string; usage?: ResponseCacheUsage | undefined },
  ): Promise<void> {
    const path = this.entryPath(key);
    if (path === undefined) return;
    let temp: string | undefined;
    try {
      const now = this.now();
      const serialized = JSON.stringify({
        entryVersion: RESPONSE_CACHE_ENTRY_VERSION,
        key,
        provider: meta.provider,
        model: meta.model,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.limits.ttlMs).toISOString(),
        raw: value,
        ...(meta.usage === undefined ? {} : { usage: meta.usage }),
      });
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > this.limits.maxEntryBytes || bytes > this.limits.maxTotalBytes) return;
      const retained = await this.retain(bytes, path);
      if (retained === undefined) return;
      await this.ensureRoot();
      temp = join(this.root, `${key}.json.tmp.${process.pid}.${tempSequence++}`);
      await writeFile(temp, serialized, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
      await rename(temp, path);
      this.lastScan = { entries: retained.entries + 1, bytes: retained.bytes + bytes };
    } catch {
      // Fail open: persistence is optional acceleration; the validated result is
      // already returned (ADR 0047 D8). Temp cleanup runs below.
    } finally {
      if (temp !== undefined) {
        await rm(temp, { force: true }).catch(() => {
          // Best-effort cleanup of a failed atomic write; the temp name is never read as an entry.
        });
      }
    }
  }

  // Create each cache directory segment with restrictive permissions where supported.
  private async ensureRoot(): Promise<void> {
    let current = this.base;
    for (const segment of this.scopeSegments) {
      current = join(current, segment);
      try {
        await mkdir(current, { mode: DIR_MODE });
      } catch (error) {
        if (fsErrorCode(error) !== "EEXIST") throw error;
      }
      const info = await lstat(current);
      if (!info.isDirectory()) throw new Error("cache path segment is not a real directory");
    }
  }

  // Returns the surviving inventory, or undefined when the new entry cannot fit.
  private async retain(
    incomingBytes: number,
    targetPath: string,
  ): Promise<{ entries: number; bytes: number } | undefined> {
    const existing = await this.scan();
    const target = existing.find((file) => file.path === targetPath);
    const targetCount = target === undefined ? 0 : 1;
    const targetBytes = target?.size ?? 0;
    let entries = existing.length - targetCount;
    let bytes = existing.reduce((total, file) => total + file.size, 0) - targetBytes;
    if (entries + 1 <= this.limits.maxEntries && bytes + incomingBytes <= this.limits.maxTotalBytes) {
      return { entries, bytes };
    }
    const live: Array<{ file: CacheFile; createdAt: number }> = [];
    for (const file of existing) {
      // An existing entry at the target path is replaced by this write.
      if (file.path === targetPath) continue;
      const meta = await this.entryMetadata(file);
      if (meta === undefined) {
        await this.removeEntry(file.path);
        this.evictions += 1;
        continue;
      }
      live.push({ file, createdAt: meta.createdAt });
    }
    live.sort((a, b) => a.createdAt - b.createdAt || compareText(a.file.name, b.file.name));
    entries = live.length;
    bytes = live.reduce((total, entry) => total + entry.file.size, 0);
    while (
      live.length > 0 &&
      (entries + 1 > this.limits.maxEntries || bytes + incomingBytes > this.limits.maxTotalBytes)
    ) {
      const victim = live.shift();
      if (victim === undefined) break;
      await this.removeEntry(victim.file.path);
      entries -= 1;
      bytes -= victim.file.size;
      this.evictions += 1;
    }
    if (entries + 1 > this.limits.maxEntries || bytes + incomingBytes > this.limits.maxTotalBytes) return undefined;
    return { entries, bytes };
  }

  private async scan(): Promise<CacheFile[]> {
    if (!(await this.rootChainIntact())) return [];
    let names: Array<{ name: string; isFile: () => boolean }>;
    try {
      names = await readdir(this.root, { withFileTypes: true });
    } catch {
      // Missing or unreadable cache root means no entries; writes still fail open.
      return [];
    }
    const files: CacheFile[] = [];
    for (const entry of names) {
      if (!entry.isFile() || !ENTRY_FILE_PATTERN.test(entry.name)) continue;
      const path = join(this.root, entry.name);
      try {
        const info = await lstat(path);
        if (!info.isFile()) continue;
        files.push({ name: entry.name, path, size: info.size });
      } catch {
        // Vanished between readdir and lstat; the next scan sees the truth.
      }
    }
    return files;
  }

  private async entryMetadata(file: CacheFile): Promise<{ createdAt: number } | undefined> {
    if (file.size > this.limits.maxEntryBytes) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file.path, "utf8"));
    } catch {
      // Unreadable or truncated entry is corrupt; retention removes it as a safe miss.
      return undefined;
    }
    const entry = CACHE_ENTRY_SCHEMA.safeParse(parsed);
    if (!entry.success) return undefined;
    if (entry.data.key !== file.name.slice(0, -".json".length)) return undefined;
    const createdAt = Date.parse(entry.data.createdAt);
    const expiresAt = Date.parse(entry.data.expiresAt);
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= this.now()) return undefined;
    return { createdAt };
  }

  private entryPath(key: string): string | undefined {
    // 64-hex only: the filename cannot escape the cache root.
    if (!KEY_PATTERN.test(key)) return undefined;
    return join(this.root, `${key}.json`);
  }

  private async removeEntry(path: string): Promise<void> {
    await rm(path, { force: true }).catch(() => {
      // Best-effort deletion of a bad entry; it stays a safe miss if removal fails.
    });
  }
}

/** Opens the cache after proving its root is Git-ignored (ADR 0047 D8). */
export async function openResponseCache(options: ResponseCacheOpenOptions): Promise<ResponseCache> {
  const cache = new ResponseCache(options);
  await assertCacheRootIgnored(cache.root, resolve(options.cwd));
  return cache;
}
