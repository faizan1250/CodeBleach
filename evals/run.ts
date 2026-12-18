import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { ReviewerError } from "../src/core/errors.ts";
import { RUN_ARTIFACT_SCHEMA_VERSION } from "../src/core/run-artifact.ts";
import { API_KEY_ENV, FIXED_PROVIDER, TRAINING_OPT_IN_ENV } from "../src/llm/constants.ts";
import { isTrainingOptIn } from "../src/llm/training-gate.ts";
import type { ReviewCacheCounters, ReviewUsage } from "../src/types/review.ts";
import { runProcess, type ProcessFailureReason } from "../src/utils/spawn.ts";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import {
  materializeFixture,
  type FixtureResult,
  type MaterializedFixture,
  type MaterializeOptions,
} from "./fixture-repo.ts";
import { type CaseSummary, type CorpusValidation, validateCorpus, runValidateCli } from "./validate.ts";
import { EVAL_SUITE_ID, RUN_ID_PATTERN, type EvalIssue } from "./types.ts";

// ADR 0047 D5: per-case 20 min, run-level 330 min. Both are named constants and
// changing them is a runner-contract change.
export const PER_CASE_TIMEOUT_MS = 20 * 60 * 1000;
export const RUN_BUDGET_MS = 330 * 60 * 1000;
export const RUN_REPORT_SCHEMA_VERSION = 1 as const;

const CASE_STDOUT_LIMIT_BYTES = 4 * 1024 * 1024;
const CASE_STDERR_LIMIT_BYTES = 4 * 1024 * 1024;
const TEST_FIXTURES_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_MESSAGE_CHARS = 300;
const MAX_REPORT_ISSUES = 50;
const EVAL_TEST_PATTERN = /^eval-.*\.test\.ts$/;
const EXTRA_TEST_FILES: readonly string[] = [join("tests", "unit", "fake-provider.test.ts")];

const EVALS_DIR = import.meta.dir;
const REPO_ROOT = resolve(EVALS_DIR, "..");
const DEFAULT_REPORTS_ROOT = join(EVALS_DIR, "reports");
const CLI_PATH = join(REPO_ROOT, "src", "cli", "index.ts");

// ADR 0047 D5 child environment allowlist. Everything else is deleted so
// GITHUB_TOKEN, GITHUB_REPOSITORY, and CODEBLEACH_* PR identity never reach the
// review process.
const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "HOME",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  API_KEY_ENV,
  TRAINING_OPT_IN_ENV,
];

// Windows exposes Path/windir with non-canonical casing; match case-insensitively
// and emit the allowlist spelling so the child env is authoritative.
const CHILD_ENV_CANONICAL: ReadonlyMap<string, string> = new Map(
  CHILD_ENV_ALLOWLIST.map((key) => [key.toLowerCase(), key]),
);
const OPERATOR_ENV_KEYS: ReadonlySet<string> = new Set(
  [API_KEY_ENV, TRAINING_OPT_IN_ENV].map((key) => key.toLowerCase()),
);

type EnvRecord = Record<string, string | undefined>;

export class EvalUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalUsageError";
  }
}

export type EvalCaseStatus = "complete" | "failed" | "ineligible" | "pending" | "not-run";

export type CaseExecutionFailureCode =
  | "case_timeout"
  | "case_aborted"
  | "case_spawn_failed"
  | "case_exit_nonzero"
  | "case_output_limit";

// Codes a case can be forced into by the deadline signal, independent of the
// child's own result.
type DeadlineFailureCode = "case_aborted" | "case_timeout" | "run_budget_exceeded";

export type EvalCaseCode =
  | "complete"
  | CaseExecutionFailureCode
  | "case_run_json_missing"
  | "case_run_json_invalid"
  | "case_run_schema_unsupported"
  | "case_run_incomplete"
  | "case_review_incomplete"
  | "case_units_failed"
  | "case_diff_missing"
  | "case_validation_missing"
  | "case_error_present"
  | "case_publish_present"
  | "case_fixture_invalid"
  | "case_internal_error"
  | "case_cleanup_failed"
  | "suite_not_ready"
  | "corpus_invalid"
  | "case_missing"
  | "operator_gate_missing"
  | "run_cancelled"
  | "run_budget_exceeded";

export type EvalRunStatus = "complete" | "incomplete" | "ineligible" | "pending";

export interface EvalStageDuration {
  readonly name: string;
  readonly status: string;
  readonly ms: number;
}

export interface EvalValidationCounts {
  readonly total: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly inconclusive: number;
  readonly duplicates: number;
  readonly policyFiltered: number;
  readonly checksSkipped: number;
}

export interface EvalUnitCounts {
  readonly submitted: number | null;
  readonly reviewed: number | null;
  readonly failed: number | null;
}

export interface EvalCaseResult {
  readonly caseId: string;
  readonly status: EvalCaseStatus;
  readonly code: EvalCaseCode;
  readonly message: string | null;
  readonly durationMs: number;
  readonly caseHash: string | null;
  readonly fixtureHash: string | null;
  readonly baseSha: string | null;
  readonly headSha: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly promptVersion: string | null;
  readonly promptHash: string | null;
  readonly configHash: string | null;
  readonly units: EvalUnitCounts | null;
  readonly usage: ReviewUsage | null;
  /** Response-cache counters from run.json; null when the cache was disabled. */
  readonly cache: ReviewCacheCounters | null;
  readonly stages: readonly EvalStageDuration[];
  readonly validationSummary: EvalValidationCounts | null;
}

/** Aggregate cache counters over cases that reported them; mirrors the score report block. */
export interface EvalCacheSummary {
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

export interface EvalRunReport {
  readonly reportSchemaVersion: typeof RUN_REPORT_SCHEMA_VERSION;
  readonly runId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly suiteId: string;
  readonly corpusHash: string | null;
  readonly suiteReady: boolean;
  readonly readinessCodes: readonly string[];
  readonly partialCorpus: boolean;
  readonly baselineEligible: boolean;
  readonly status: EvalRunStatus;
  readonly caseIds: readonly string[];
  readonly counts: {
    readonly total: number;
    readonly complete: number;
    readonly failed: number;
    readonly ineligible: number;
    readonly pending: number;
    readonly notRun: number;
  };
  readonly cases: readonly EvalCaseResult[];
  /** Aggregate response-cache counters; null when no case reported cache counters. */
  readonly cache: EvalCacheSummary | null;
  readonly issues: readonly EvalIssue[];
}

export interface EvalRunResult {
  readonly report: EvalRunReport;
  readonly outDir: string;
  readonly exitCode: number;
}

export interface RunArtifactView {
  readonly model: string | null;
  readonly promptVersion: string | null;
  readonly promptHash: string | null;
  readonly configHash: string | null;
  readonly units: EvalUnitCounts;
  readonly usage: ReviewUsage | null;
  readonly cache: ReviewCacheCounters | null;
  readonly stages: readonly EvalStageDuration[];
  readonly validationSummary: EvalValidationCounts | null;
}

export type RunArtifactInspection =
  | { readonly ok: true; readonly view: RunArtifactView }
  | { readonly ok: false; readonly code: EvalCaseCode; readonly message: string };

export interface ReviewArgInput {
  readonly baseSha: string;
  readonly headSha: string;
  readonly fixtureDir: string;
  readonly outputDir: string;
}

export interface CaseExecutionRequest extends ReviewArgInput {
  readonly caseId: string;
  readonly caseDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly env: EnvRecord;
}

export type CaseExecution =
  | {
      readonly ok: true;
      readonly exitCode: number;
      readonly stdout: Uint8Array;
      readonly stderr: Uint8Array;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly code: CaseExecutionFailureCode;
      readonly message: string;
      readonly durationMs: number;
      readonly stdout?: Uint8Array | undefined;
      readonly stderr?: Uint8Array | undefined;
    };

export interface CaseExecutor {
  execute(request: CaseExecutionRequest): Promise<CaseExecution>;
}

export interface RunnerDeps {
  readonly validateCorpus: (rootDir: string) => Promise<CorpusValidation>;
  readonly materializeFixture: (
    caseId: string,
    caseDir: string,
    options?: MaterializeOptions | undefined,
  ) => Promise<FixtureResult<MaterializedFixture>>;
  readonly executeCase: CaseExecutor["execute"];
  readonly now: () => number;
}

export interface EvalSelectionInput {
  readonly caseIds?: readonly string[] | undefined;
  readonly maxCases?: number | undefined;
}

export interface RunEvalOptions {
  readonly root: string;
  readonly reportsRoot: string;
  readonly runId: string;
  readonly out?: string | undefined;
  readonly selection?: EvalSelectionInput | undefined;
  readonly env: EnvRecord;
  /** Explicit operator opt-in (`--allow-live`); the env gate alone is not enough. */
  readonly allowLive: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly perCaseTimeoutMs?: number | undefined;
  readonly runBudgetMs?: number | undefined;
  readonly deps?: Partial<RunnerDeps> | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bounded(value: string): string {
  return value.length > MAX_MESSAGE_CHARS ? `${value.slice(0, MAX_MESSAGE_CHARS)}…` : value;
}

const UTF8_ENCODER = new TextEncoder();
const EMPTY_BYTES = new Uint8Array();

function capLogBytes(bytes: Uint8Array, limit: number): Uint8Array {
  return bytes.byteLength > limit ? bytes.subarray(0, limit) : bytes;
}

// Keep captured stderr and append the bounded failure reason without exceeding
// the sidecar cap.
function failureStderr(stderr: Uint8Array, message: string): Uint8Array {
  const note = UTF8_ENCODER.encode(`\n[runner] ${bounded(message)}\n`);
  const budget = Math.max(0, CASE_STDERR_LIMIT_BYTES - note.byteLength);
  const head = stderr.byteLength > budget ? stderr.subarray(0, budget) : stderr;
  const out = new Uint8Array(head.byteLength + note.byteLength);
  out.set(head, 0);
  out.set(note, head.byteLength);
  return out;
}

function fsErrorCode(error: unknown): string | undefined {
  if (!isRecord(error) || typeof error.code !== "string") return undefined;
  return error.code;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  const number = nonNegativeNumber(value);
  return number !== null && Number.isSafeInteger(number) ? number : null;
}

export function buildChildEnv(base: EnvRecord, options: { readonly includeOperatorEnv?: boolean } = {}): EnvRecord {
  const includeOperator = options.includeOperatorEnv !== false;
  const env: EnvRecord = {};
  for (const [key, value] of Object.entries(base)) {
    const canonical = CHILD_ENV_CANONICAL.get(key.toLowerCase());
    if (canonical === undefined) {
      env[key] = undefined;
      continue;
    }
    if (!includeOperator && OPERATOR_ENV_KEYS.has(canonical.toLowerCase())) {
      env[canonical] = undefined;
      continue;
    }
    if (value !== undefined) env[canonical] = value;
  }
  return env;
}

export function buildReviewArgs(input: ReviewArgInput, cliPath: string): string[] {
  // Always dry-run: the eval path can never construct a publisher or publish.
  // --no-env-file keeps the review child from re-adding .env values (including
  // GITHUB_TOKEN or PR identity) that the allowlisted environment deleted.
  // --no-llm and --convention-advisory are deliberately absent.
  return [
    "--no-env-file",
    "run",
    cliPath,
    "review",
    "--base",
    input.baseSha,
    "--head",
    input.headSha,
    "--repo",
    input.fixtureDir,
    "--out",
    input.outputDir,
    "--dry-run",
    "--log-level",
    "info",
  ];
}

function processFailureReason(error: unknown): ProcessFailureReason | null {
  if (!(error instanceof ReviewerError)) return null;
  const cause: unknown = error.cause;
  if (!isRecord(cause)) return null;
  const reason = cause.reason;
  if (
    reason === "spawn" ||
    reason === "timeout" ||
    reason === "exit" ||
    reason === "output-limit" ||
    reason === "abort"
  ) {
    return reason;
  }
  return null;
}

export function classifyCaseExecutionError(error: unknown): {
  readonly code: CaseExecutionFailureCode;
  readonly message: string;
} {
  const reason = processFailureReason(error);
  const message = bounded(errorMessage(error));
  if (reason === "timeout") return { code: "case_timeout", message };
  if (reason === "abort") return { code: "case_aborted", message };
  if (reason === "output-limit") return { code: "case_output_limit", message };
  if (reason === "exit") return { code: "case_exit_nonzero", message };
  return { code: "case_spawn_failed", message };
}

function failureOutput(error: unknown): { stdout?: Uint8Array; stderr?: Uint8Array } {
  if (!(error instanceof ReviewerError) || !isRecord(error.cause)) return {};
  const stdout = error.cause.stdout;
  const stderr = error.cause.stderr;
  return {
    ...(stdout instanceof Uint8Array ? { stdout } : {}),
    ...(stderr instanceof Uint8Array ? { stderr } : {}),
  };
}

export function createChildCaseExecutor(input: { readonly repoRoot: string; readonly cliPath: string }): CaseExecutor {
  return {
    async execute(request: CaseExecutionRequest): Promise<CaseExecution> {
      const started = Date.now();
      try {
        const result = await runProcess({
          cmd: [process.execPath, ...buildReviewArgs(request, input.cliPath)],
          cwd: input.repoRoot,
          timeoutMs: request.timeoutMs,
          maxStdoutBytes: CASE_STDOUT_LIMIT_BYTES,
          maxStderrBytes: CASE_STDERR_LIMIT_BYTES,
          env: request.env,
          inheritEnv: false,
          includeFailureOutput: true,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          ok: true,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          durationMs: Date.now() - started,
        };
      } catch (error) {
        const failure = classifyCaseExecutionError(error);
        return { ok: false, ...failure, ...failureOutput(error), durationMs: Date.now() - started };
      }
    },
  };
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

function copyCacheCounters(value: unknown): ReviewCacheCounters | null {
  if (!isRecord(value)) return null;
  const logicalUnits = nonNegativeInteger(value.logicalUnits);
  const hits = nonNegativeInteger(value.hits);
  const misses = nonNegativeInteger(value.misses);
  const providerRequests = nonNegativeInteger(value.providerRequests);
  const providerRequestsSaved = nonNegativeInteger(value.providerRequestsSaved);
  if (
    logicalUnits === null ||
    hits === null ||
    misses === null ||
    providerRequests === null ||
    providerRequestsSaved === null
  ) {
    return null;
  }
  const counters: ReviewCacheCounters = {
    logicalUnits,
    hits,
    misses,
    providerRequests,
    providerRequestsSaved,
  };
  const entries = nonNegativeInteger(value.entries);
  const bytes = nonNegativeInteger(value.bytes);
  const evictions = nonNegativeInteger(value.evictions);
  if (entries !== null) counters.entries = entries;
  if (bytes !== null) counters.bytes = bytes;
  if (evictions !== null) counters.evictions = evictions;
  return counters;
}

function copyValidationSummary(value: unknown): EvalValidationCounts | null {
  if (!isRecord(value)) return null;
  const total = nonNegativeInteger(value.total);
  const accepted = nonNegativeInteger(value.accepted);
  const rejected = nonNegativeInteger(value.rejected);
  const inconclusive = nonNegativeInteger(value.inconclusive);
  const duplicates = nonNegativeInteger(value.duplicates);
  const policyFiltered = nonNegativeInteger(value.policyFiltered);
  const checksSkipped = nonNegativeInteger(value.checksSkipped);
  if (
    total === null ||
    accepted === null ||
    rejected === null ||
    inconclusive === null ||
    duplicates === null ||
    policyFiltered === null ||
    checksSkipped === null
  ) {
    return null;
  }
  return { total, accepted, rejected, inconclusive, duplicates, policyFiltered, checksSkipped };
}

function copyStages(value: unknown): EvalStageDuration[] {
  if (!Array.isArray(value)) return [];
  const stages: EvalStageDuration[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const name = stringOrNull(entry.name);
    const status = stringOrNull(entry.status);
    const ms = nonNegativeNumber(entry.ms);
    if (name === null || status === null || ms === null) continue;
    stages.push({ name, status, ms });
  }
  return stages;
}

function configHashOf(value: unknown): string | null {
  if (!isRecord(value)) return null;
  try {
    return sha256Hex(canonicalJson(value));
  } catch {
    return null;
  }
}

const CHANGED_FILE_STATUSES: ReadonlySet<string> = new Set(["added", "modified", "deleted", "renamed"]);

// Artifact v2 DiffResult: the SHAs identify the reviewed range and `files`
// carries ChangedFile entries. Empty files is a valid (no-change) diff.
function isDiffResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.baseSha !== "string" || typeof value.headSha !== "string") return false;
  if (typeof value.mergeBase !== "string" || !Array.isArray(value.files)) return false;
  return value.files.every(
    (file) =>
      isRecord(file) &&
      typeof file.path === "string" &&
      typeof file.status === "string" &&
      CHANGED_FILE_STATUSES.has(file.status),
  );
}

function artifactFailure(code: EvalCaseCode, message: string): RunArtifactInspection {
  return { ok: false, code, message: bounded(message) };
}

/**
 * ADR 0047 D5 completion contract. CLI exit 0 is never enough: the artifact
 * itself must prove a complete review with no publish result.
 */
export function inspectRunArtifact(value: unknown): RunArtifactInspection {
  if (!isRecord(value)) return artifactFailure("case_run_json_invalid", "run.json is not a JSON object");
  if (value.schemaVersion !== RUN_ARTIFACT_SCHEMA_VERSION) {
    return artifactFailure(
      "case_run_schema_unsupported",
      `schemaVersion ${String(value.schemaVersion)} is not ${RUN_ARTIFACT_SCHEMA_VERSION}`,
    );
  }
  if (value.status !== "completed") return artifactFailure("case_run_incomplete", `status is ${String(value.status)}`);
  if (value.reviewStatus !== "complete") {
    return artifactFailure("case_review_incomplete", `reviewStatus is ${String(value.reviewStatus)}`);
  }
  if (value.reviewUnitsFailed !== 0) {
    return artifactFailure("case_units_failed", `reviewUnitsFailed is ${String(value.reviewUnitsFailed)}`);
  }
  if (!isDiffResult(value.diff)) {
    return artifactFailure("case_diff_missing", "diff lacks the artifact v2 DiffResult shape");
  }
  const validationSummary = copyValidationSummary(value.validationSummary);
  if (validationSummary === null) {
    return artifactFailure(
      "case_validation_missing",
      "validationSummary lacks the artifact v2 ValidationSummary shape",
    );
  }
  if ("error" in value && value.error !== undefined && value.error !== null) {
    return artifactFailure("case_error_present", "run.json carries a persisted error");
  }
  if (value.publishResult !== null) {
    return artifactFailure("case_publish_present", "publishResult must be null");
  }

  return {
    ok: true,
    view: {
      model: stringOrNull(value.reviewModel),
      promptVersion: stringOrNull(value.reviewPromptVersion),
      promptHash: stringOrNull(value.reviewPromptHash),
      configHash: configHashOf(value.config),
      units: {
        submitted: nonNegativeInteger(value.reviewUnitsSubmitted),
        reviewed: nonNegativeInteger(value.reviewUnitsReviewed),
        failed: nonNegativeInteger(value.reviewUnitsFailed),
      },
      usage: copyUsage(value.reviewUsage),
      cache: copyCacheCounters(value.cache),
      stages: copyStages(value.stages),
      validationSummary,
    },
  };
}

async function readRunArtifact(path: string): Promise<RunArtifactInspection> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (fsErrorCode(error) === "ENOENT") return artifactFailure("case_run_json_missing", "run.json was not written");
    return artifactFailure("case_run_json_invalid", `failed to read run.json: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return artifactFailure("case_run_json_invalid", `run.json is not valid JSON: ${errorMessage(error)}`);
  }
  return inspectRunArtifact(parsed);
}

function reportStatus(cases: readonly EvalCaseResult[]): EvalRunStatus {
  if (cases.length === 0) return "ineligible";
  if (cases.every((entry) => entry.status === "complete")) return "complete";
  if (cases.every((entry) => entry.status === "pending")) return "pending";
  if (cases.every((entry) => entry.status === "ineligible")) return "ineligible";
  return "incomplete";
}

function baseCaseResult(input: {
  readonly caseId: string;
  readonly status: EvalCaseStatus;
  readonly code: EvalCaseCode;
  readonly message: string | null;
  readonly summary: CaseSummary | undefined;
}): EvalCaseResult {
  return {
    caseId: input.caseId,
    status: input.status,
    code: input.code,
    message: input.message === null ? null : bounded(input.message),
    durationMs: 0,
    caseHash: input.summary?.caseHash ?? null,
    fixtureHash: input.summary?.fixtureHash ?? null,
    baseSha: null,
    headSha: null,
    provider: null,
    model: null,
    promptVersion: null,
    promptHash: null,
    configHash: null,
    units: null,
    usage: null,
    cache: null,
    stages: [],
    validationSummary: null,
  };
}

function completedCaseResult(input: {
  readonly caseId: string;
  readonly status: EvalCaseStatus;
  readonly code: EvalCaseCode;
  readonly message: string | null;
  readonly durationMs: number;
  readonly summary: CaseSummary | undefined;
  readonly fixture: MaterializedFixture | null;
  readonly view: RunArtifactView | null;
}): EvalCaseResult {
  const fixture = input.fixture;
  const view = input.view;
  return {
    caseId: input.caseId,
    status: input.status,
    code: input.code,
    message: input.message === null ? null : bounded(input.message),
    durationMs: input.durationMs,
    caseHash: input.summary?.caseHash ?? null,
    fixtureHash: fixture?.fixtureHash ?? null,
    baseSha: fixture?.baseSha ?? null,
    headSha: fixture?.headSha ?? null,
    provider: fixture === null ? null : FIXED_PROVIDER,
    model: view?.model ?? null,
    promptVersion: view?.promptVersion ?? null,
    promptHash: view?.promptHash ?? null,
    configHash: view?.configHash ?? null,
    units: view?.units ?? null,
    usage: view?.usage ?? null,
    cache: view?.cache ?? null,
    stages: view?.stages ?? [],
    validationSummary: view?.validationSummary ?? null,
  };
}

function fixtureIssueMessage(issues: readonly EvalIssue[]): string {
  const first = issues[0];
  if (first === undefined) return "fixture is invalid";
  const extra = issues.length > 1 ? ` (+${issues.length - 1} more)` : "";
  return bounded(`${first.code}: ${first.path}: ${first.message}${extra}`);
}

export function resolveRunOutDir(input: {
  readonly reportsRoot: string;
  readonly runId: string;
  readonly out?: string | undefined;
}): string {
  if (!RUN_ID_PATTERN.test(input.runId)) {
    throw new EvalUsageError("run id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
  }
  const root = resolve(input.reportsRoot);
  const out = input.out === undefined ? join(root, input.runId) : resolve(input.out);
  const rel = relative(root, out);
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new EvalUsageError(`report output must be a directory inside ${root}`);
  }
  return out;
}

export function resolveSelection(
  allCaseIds: readonly string[],
  selection: EvalSelectionInput | undefined,
): { readonly caseIds: readonly string[]; readonly partialCorpus: boolean } {
  const requested = selection?.caseIds;
  const maxCases = selection?.maxCases;
  if (requested !== undefined && maxCases !== undefined) {
    throw new EvalUsageError("--case and --max-cases are mutually exclusive");
  }
  if (requested === undefined && maxCases === undefined) {
    return { caseIds: [...allCaseIds], partialCorpus: false };
  }
  if (maxCases !== undefined) {
    if (!Number.isSafeInteger(maxCases) || maxCases < 1) {
      throw new EvalUsageError("--max-cases must be a positive integer");
    }
    return { caseIds: allCaseIds.slice(0, maxCases), partialCorpus: true };
  }
  const ids = requested ?? [];
  const known = new Set(allCaseIds);
  for (const id of ids) {
    if (!known.has(id)) throw new EvalUsageError(`unknown case id: ${id}`);
  }
  const wanted = new Set(ids);
  return { caseIds: allCaseIds.filter((id) => wanted.has(id)), partialCorpus: true };
}

async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp.${process.pid}`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temp, path);
}

function renderMarkdown(report: EvalRunReport): string {
  const lines = [
    `# CodeBleach eval run ${report.runId}`,
    "",
    `- Status: ${report.status}`,
    `- Suite ready: ${report.suiteReady}`,
    `- Partial corpus: ${report.partialCorpus}`,
    `- Baseline eligible: ${report.baselineEligible}`,
    `- Corpus hash: ${report.corpusHash ?? "null"}`,
    `- Cases: ${report.counts.complete} complete, ${report.counts.failed} failed, ` +
      `${report.counts.ineligible} ineligible, ${report.counts.pending} pending, ${report.counts.notRun} not run`,
    "",
    "| Case | Status | Code | Duration (ms) | Cache hits | Cache misses | Evictions |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of report.cases) {
    const cache = entry.cache;
    lines.push(
      `| ${entry.caseId} | ${entry.status} | ${entry.code} | ${entry.durationMs} | ` +
        `${cache === null ? "n/a" : cache.hits} | ${cache === null ? "n/a" : cache.misses} | ` +
        `${cache === null || cache.evictions === undefined ? "n/a" : cache.evictions} |`,
    );
  }
  lines.push("");
  const cache = report.cache;
  if (cache === null) {
    lines.push("## Cache", "", "No cache counters reported.", "");
  } else {
    lines.push(
      "## Cache",
      "",
      `- Cases reporting cache counters: ${cache.cases}`,
      `- Logical units: ${cache.logicalUnits ?? "null"}`,
      `- Hits: ${cache.hits ?? "null"}`,
      `- Misses: ${cache.misses ?? "null"}`,
      `- Provider requests: ${cache.providerRequests ?? "null"}`,
      `- Provider requests saved: ${cache.providerRequestsSaved ?? "null"}`,
      `- Entries: ${cache.entries ?? "null"}`,
      `- Bytes: ${cache.bytes ?? "null"}`,
      `- Evictions: ${cache.evictions ?? "null"}`,
      "",
    );
  }
  return lines.join("\n");
}

async function writeRunReports(outDir: string, report: EvalRunReport): Promise<void> {
  await writeJsonFile(join(outDir, "report.json"), report);
  await writeFile(join(outDir, "report.md"), renderMarkdown(report), "utf8");
}

async function executeOneCase(input: {
  readonly caseId: string;
  readonly caseDir: string;
  readonly outputDir: string;
  readonly summary: CaseSummary | undefined;
  readonly timeoutMs: number;
  readonly timeoutCode: "case_timeout" | "run_budget_exceeded";
  readonly signal: AbortSignal | undefined;
  readonly env: EnvRecord;
  readonly deps: RunnerDeps;
}): Promise<EvalCaseResult> {
  await mkdir(input.outputDir, { recursive: true });
  const started = input.deps.now();
  let materialized: MaterializedFixture | null = null;
  let cleanupError: string | null = null;
  let result: EvalCaseResult | null = null;

  const callerAborted = (): boolean => input.signal?.aborted === true;
  let timedOut = false;
  const deadline = new AbortController();
  const onCallerAbort = (): void => deadline.abort();
  if (callerAborted()) deadline.abort();
  else input.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, input.timeoutMs);
  const signal = deadline.signal;

  // A deadline reached through the combined signal is not reported as a plain
  // abort: the cause decides between the case deadline and the run budget.
  const deadlineCode = (): DeadlineFailureCode | null => {
    if (callerAborted()) return "case_aborted";
    if (timedOut) return input.timeoutCode;
    return null;
  };
  const deadlineMessage = (code: DeadlineFailureCode): string => {
    switch (code) {
      case "case_aborted":
        return "case was cancelled by the operator";
      case "case_timeout":
        return `case exceeded the ${input.timeoutMs}ms per-case deadline`;
      case "run_budget_exceeded":
        return "case exceeded the remaining run budget";
    }
  };
  const writeFailureLogs = async (
    stdout: Uint8Array | undefined,
    stderr: Uint8Array | undefined,
    message: string,
  ): Promise<void> => {
    await writeFile(join(input.outputDir, "stdout.log"), capLogBytes(stdout ?? EMPTY_BYTES, CASE_STDOUT_LIMIT_BYTES));
    await writeFile(
      join(input.outputDir, "stderr.log"),
      failureStderr(capLogBytes(stderr ?? EMPTY_BYTES, CASE_STDERR_LIMIT_BYTES), message),
    );
  };

  try {
    const material = await input.deps.materializeFixture(input.caseId, input.caseDir, { signal });
    if (!material.ok) {
      const forced = deadlineCode();
      result = completedCaseResult({
        caseId: input.caseId,
        status: forced === null ? "ineligible" : "failed",
        code: forced ?? "case_fixture_invalid",
        message: forced === null ? fixtureIssueMessage(material.issues) : deadlineMessage(forced),
        durationMs: input.deps.now() - started,
        summary: input.summary,
        fixture: null,
        view: null,
      });
    } else {
      materialized = material.value;
      const execution = await input.deps.executeCase({
        caseId: input.caseId,
        caseDir: input.caseDir,
        outputDir: input.outputDir,
        fixtureDir: material.value.dir,
        baseSha: material.value.baseSha,
        headSha: material.value.headSha,
        timeoutMs: input.timeoutMs,
        signal,
        env: input.env,
      });
      const durationMs = input.deps.now() - started;
      const forced = deadlineCode();
      if (!execution.ok) {
        const code = forced ?? (execution.code === "case_timeout" ? input.timeoutCode : execution.code);
        const message = forced === null ? execution.message : deadlineMessage(forced);
        await writeFailureLogs(execution.stdout, execution.stderr, message);
        result = completedCaseResult({
          caseId: input.caseId,
          status: "failed",
          code,
          message,
          durationMs,
          summary: input.summary,
          fixture: material.value,
          view: null,
        });
      } else if (forced !== null) {
        await writeFailureLogs(execution.stdout, execution.stderr, deadlineMessage(forced));
        result = completedCaseResult({
          caseId: input.caseId,
          status: "failed",
          code: forced,
          message: deadlineMessage(forced),
          durationMs,
          summary: input.summary,
          fixture: material.value,
          view: null,
        });
      } else {
        await writeFile(join(input.outputDir, "stdout.log"), execution.stdout);
        await writeFile(join(input.outputDir, "stderr.log"), execution.stderr);
        if (execution.exitCode !== 0) {
          result = completedCaseResult({
            caseId: input.caseId,
            status: "failed",
            code: "case_exit_nonzero",
            message: `production CLI exited with code ${execution.exitCode}`,
            durationMs,
            summary: input.summary,
            fixture: material.value,
            view: null,
          });
        } else {
          const inspection = await readRunArtifact(join(input.outputDir, "run.json"));
          result = inspection.ok
            ? completedCaseResult({
                caseId: input.caseId,
                status: "complete",
                code: "complete",
                message: null,
                durationMs,
                summary: input.summary,
                fixture: material.value,
                view: inspection.view,
              })
            : completedCaseResult({
                caseId: input.caseId,
                status: "failed",
                code: inspection.code,
                message: inspection.message,
                durationMs,
                summary: input.summary,
                fixture: material.value,
                view: null,
              });
        }
      }
    }
  } catch (error) {
    const forced = deadlineCode();
    result = completedCaseResult({
      caseId: input.caseId,
      status: "failed",
      code: forced ?? "case_internal_error",
      message: forced === null ? errorMessage(error) : deadlineMessage(forced),
      durationMs: input.deps.now() - started,
      summary: input.summary,
      fixture: materialized,
      view: null,
    });
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onCallerAbort);
    if (materialized !== null) {
      try {
        await materialized.cleanup();
      } catch (error) {
        cleanupError = bounded(errorMessage(error));
      }
    }
  }

  let finalResult =
    result ??
    completedCaseResult({
      caseId: input.caseId,
      status: "failed",
      code: "case_internal_error",
      message: "case did not produce a result",
      durationMs: input.deps.now() - started,
      summary: input.summary,
      fixture: materialized,
      view: null,
    });
  if (cleanupError !== null) {
    finalResult =
      finalResult.status === "complete"
        ? {
            ...finalResult,
            status: "failed",
            code: "case_cleanup_failed",
            message: `fixture cleanup failed: ${cleanupError}`,
          }
        : {
            ...finalResult,
            message: finalResult.message === null ? `fixture cleanup failed: ${cleanupError}` : finalResult.message,
          };
  }
  await writeJsonFile(join(input.outputDir, "case-result.json"), finalResult);
  return finalResult;
}

function sumKnown(values: readonly (number | undefined)[]): number | null {
  let total = 0;
  let known = 0;
  for (const value of values) {
    if (value === undefined) continue;
    total += value;
    known += 1;
  }
  return known === 0 ? null : total;
}

function summarizeCache(cases: readonly EvalCaseResult[]): EvalCacheSummary | null {
  const reported = cases.flatMap((entry) => (entry.cache === null ? [] : [entry.cache]));
  if (reported.length === 0) return null;
  return {
    cases: reported.length,
    logicalUnits: sumKnown(reported.map((entry) => entry.logicalUnits)),
    hits: sumKnown(reported.map((entry) => entry.hits)),
    misses: sumKnown(reported.map((entry) => entry.misses)),
    providerRequests: sumKnown(reported.map((entry) => entry.providerRequests)),
    providerRequestsSaved: sumKnown(reported.map((entry) => entry.providerRequestsSaved)),
    entries: sumKnown(reported.map((entry) => entry.entries)),
    bytes: sumKnown(reported.map((entry) => entry.bytes)),
    evictions: sumKnown(reported.map((entry) => entry.evictions)),
  };
}

function countStatuses(cases: readonly EvalCaseResult[]): EvalRunReport["counts"] {
  let complete = 0;
  let failed = 0;
  let ineligible = 0;
  let pending = 0;
  let notRun = 0;
  for (const entry of cases) {
    if (entry.status === "complete") complete += 1;
    else if (entry.status === "failed") failed += 1;
    else if (entry.status === "ineligible") ineligible += 1;
    else if (entry.status === "pending") pending += 1;
    else notRun += 1;
  }
  return { total: cases.length, complete, failed, ineligible, pending, notRun };
}

function buildRunReport(input: {
  readonly runId: string;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly validation: CorpusValidation;
  readonly partialCorpus: boolean;
  readonly caseIds: readonly string[];
  readonly cases: readonly EvalCaseResult[];
}): EvalRunReport {
  const counts = countStatuses(input.cases);
  const status = reportStatus(input.cases);
  return {
    reportSchemaVersion: RUN_REPORT_SCHEMA_VERSION,
    runId: input.runId,
    startedAt: new Date(input.startedAtMs).toISOString(),
    completedAt: new Date(input.completedAtMs).toISOString(),
    suiteId: EVAL_SUITE_ID,
    corpusHash: input.validation.corpusHash,
    suiteReady: input.validation.suiteReady,
    readinessCodes: input.validation.suite.codes,
    partialCorpus: input.partialCorpus,
    baselineEligible:
      !input.partialCorpus &&
      input.validation.suiteReady &&
      counts.total > 0 &&
      counts.complete === counts.total &&
      status === "complete",
    status,
    caseIds: input.caseIds,
    counts,
    cases: input.cases,
    cache: summarizeCache(input.cases),
    issues: input.validation.issues.slice(0, MAX_REPORT_ISSUES).map((entry) => ({
      code: entry.code,
      path: entry.path,
      message: bounded(entry.message),
    })),
  };
}

const DEFAULT_DEPS: RunnerDeps = {
  validateCorpus,
  materializeFixture,
  executeCase: createChildCaseExecutor({ repoRoot: REPO_ROOT, cliPath: CLI_PATH }).execute,
  now: () => Date.now(),
};

export async function runEval(options: RunEvalOptions): Promise<EvalRunResult> {
  const deps: RunnerDeps = { ...DEFAULT_DEPS, ...options.deps };
  const outDir = resolveRunOutDir({
    reportsRoot: options.reportsRoot,
    runId: options.runId,
    ...(options.out === undefined ? {} : { out: options.out }),
  });

  const startedAtMs = deps.now();
  const validation = await deps.validateCorpus(options.root);
  const finish = async (report: EvalRunReport, exitCode: number): Promise<EvalRunResult> => {
    await writeRunReports(outDir, report);
    return { report, outDir, exitCode };
  };

  if (validation.issues.length > 0) {
    const caseIds = validation.cases.map((entry) => entry.id);
    const cases = validation.cases.map((entry) =>
      baseCaseResult({
        caseId: entry.id,
        status: "ineligible",
        code: "corpus_invalid",
        message: "corpus validation reported structural issues",
        summary: entry,
      }),
    );
    const report = buildRunReport({
      runId: options.runId,
      startedAtMs,
      completedAtMs: deps.now(),
      validation,
      partialCorpus: false,
      caseIds,
      cases,
    });
    return finish(report, 1);
  }

  const summaries = new Map(validation.cases.map((entry) => [entry.id, entry]));
  const selection = resolveSelection(
    validation.cases.map((entry) => entry.id),
    options.selection,
  );

  if (!selection.partialCorpus && !validation.suiteReady) {
    const cases = selection.caseIds.map((id) =>
      baseCaseResult({
        caseId: id,
        status: "ineligible",
        code: "suite_not_ready",
        message: "full live runs require suiteReady: true",
        summary: summaries.get(id),
      }),
    );
    const report = buildRunReport({
      runId: options.runId,
      startedAtMs,
      completedAtMs: deps.now(),
      validation,
      partialCorpus: false,
      caseIds: selection.caseIds,
      cases,
    });
    return finish(report, 3);
  }

  const apiKey = options.env[API_KEY_ENV];
  if (!options.allowLive || !isTrainingOptIn(options.env) || apiKey === undefined || apiKey.length === 0) {
    const cases = selection.caseIds.map((id) =>
      baseCaseResult({
        caseId: id,
        status: "pending",
        code: "operator_gate_missing",
        message: `live execution requires --allow-live, ${API_KEY_ENV}, and ${TRAINING_OPT_IN_ENV}=true`,
        summary: summaries.get(id),
      }),
    );
    const report = buildRunReport({
      runId: options.runId,
      startedAtMs,
      completedAtMs: deps.now(),
      validation,
      partialCorpus: selection.partialCorpus,
      caseIds: selection.caseIds,
      cases,
    });
    return finish(report, 3);
  }

  const perCaseTimeoutMs = options.perCaseTimeoutMs ?? PER_CASE_TIMEOUT_MS;
  if (!Number.isFinite(perCaseTimeoutMs) || perCaseTimeoutMs <= 0) {
    throw new EvalUsageError("per-case timeout must be a positive finite number");
  }
  const runBudgetMs = options.runBudgetMs ?? RUN_BUDGET_MS;
  if (!Number.isFinite(runBudgetMs) || runBudgetMs <= 0) {
    throw new EvalUsageError("run budget must be a positive finite number");
  }
  const deadline = startedAtMs + runBudgetMs;
  const childEnv = buildChildEnv(options.env);
  const cases: EvalCaseResult[] = [];

  for (const id of selection.caseIds) {
    const summary = summaries.get(id);
    if (options.signal?.aborted === true) {
      cases.push(
        baseCaseResult({
          caseId: id,
          status: "not-run",
          code: "run_cancelled",
          message: "run was cancelled before this case started",
          summary,
        }),
      );
      continue;
    }
    const remaining = deadline - deps.now();
    if (remaining <= 0) {
      cases.push(
        baseCaseResult({
          caseId: id,
          status: "not-run",
          code: "run_budget_exceeded",
          message: "run-level budget was exhausted before this case started",
          summary,
        }),
      );
      continue;
    }
    if (summary === undefined) {
      cases.push(
        baseCaseResult({
          caseId: id,
          status: "ineligible",
          code: "case_missing",
          message: "case is missing from the validated corpus",
          summary: undefined,
        }),
      );
      continue;
    }
    const timeoutMs = Math.min(perCaseTimeoutMs, remaining);
    const timeoutCode = remaining <= perCaseTimeoutMs ? "run_budget_exceeded" : "case_timeout";
    const result = await executeOneCase({
      caseId: id,
      caseDir: join(options.root, "cases", id),
      outputDir: join(outDir, "cases", id),
      summary,
      timeoutMs,
      timeoutCode,
      signal: options.signal,
      env: childEnv,
      deps,
    });
    cases.push(result);
  }

  const report = buildRunReport({
    runId: options.runId,
    startedAtMs,
    completedAtMs: deps.now(),
    validation,
    partialCorpus: selection.partialCorpus,
    caseIds: selection.caseIds,
    cases,
  });
  const exitCode = report.status === "complete" ? 0 : 1;
  return finish(report, exitCode);
}

function defaultRunId(): string {
  const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  return `run-${stamp}-${randomUUID().slice(0, 8)}`;
}

const USAGE = `codebleach eval runner

usage:
  bun evals/run.ts validate [--root <evals-dir>]
  bun evals/run.ts test-fixtures
  bun evals/run.ts live --allow-live [--case <id>]... [--max-cases <n>] [--out <dir>] [--run-id <id>]

live always runs the production CLI with --dry-run: no publisher, no GitHub token,
no --no-llm, and no --convention-advisory. It needs --allow-live plus
OPENCODE_API_KEY and CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true; otherwise every
selected case is recorded as pending and nothing executes. A full run
additionally requires suiteReady: true. Subsets (--case / --max-cases) are marked
partial and are never baseline-eligible. Reports are written under
evals/reports/ (git-ignored).

Bun loads a repo-root .env automatically, so a cleared shell is not enough
when .env defines the key or consent. Use
\`bun --no-env-file evals/run.ts live ...\` to verify the pending path, and
--allow-live to confirm live intent.`;

const TEST_FIXTURES_USAGE = "usage: bun evals/run.ts test-fixtures";
const LIVE_USAGE = `usage: bun evals/run.ts live --allow-live [--case <id>]... [--max-cases <n>] [--out <dir>] [--run-id <id>]

--allow-live is required. Live mode also needs OPENCODE_API_KEY and exact
CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true; missing any of these records every
selected case as pending (operator_gate_missing) and exits 3 before fixture
materialization. A full run additionally needs suiteReady: true; a not-ready
corpus is ineligible (suite_not_ready), not pending.

Bun loads a repo-root .env automatically. If .env defines the key or consent, a
cleared shell does not close the gate; use
\`bun --no-env-file evals/run.ts live ...\` to verify the pending path.`;

export function selectEvalTestFiles(unitFiles: readonly string[], integrationFiles: readonly string[]): string[] {
  const selected = [
    ...unitFiles.filter((name) => EVAL_TEST_PATTERN.test(name)).map((name) => join("tests", "unit", name)),
    ...integrationFiles
      .filter((name) => EVAL_TEST_PATTERN.test(name))
      .map((name) => join("tests", "integration", name)),
    ...EXTRA_TEST_FILES,
  ];
  return selected.sort();
}

async function listEvalTestFiles(): Promise<string[]> {
  const unit = await readdir(join(REPO_ROOT, "tests", "unit"));
  const integration = await readdir(join(REPO_ROOT, "tests", "integration"));
  return selectEvalTestFiles(unit, integration);
}

async function runTestFixturesCli(args: readonly string[]): Promise<number> {
  let helpRequested = false;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: { help: { type: "boolean", default: false } },
    });
    helpRequested = parsed.values.help === true;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`evals test-fixtures: ${errorMessage(error)}`);
    console.error(TEST_FIXTURES_USAGE);
    return 2;
  }
  if (helpRequested) {
    console.log(TEST_FIXTURES_USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    console.error(`evals test-fixtures: unexpected argument ${positionals.join(" ")}`);
    console.error(TEST_FIXTURES_USAGE);
    return 2;
  }

  const files = await listEvalTestFiles();
  if (files.length === 0) {
    console.error("evals test-fixtures: no eval test files found");
    return 1;
  }
  try {
    const result = await runProcess({
      cmd: [process.execPath, "--no-env-file", "test", ...files],
      cwd: REPO_ROOT,
      timeoutMs: TEST_FIXTURES_TIMEOUT_MS,
      maxStdoutBytes: 8 * 1024 * 1024,
      maxStderrBytes: 8 * 1024 * 1024,
      env: buildChildEnv(process.env, { includeOperatorEnv: false }),
      inheritEnv: false,
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.exitCode;
  } catch (error) {
    console.error(`evals test-fixtures: ${bounded(errorMessage(error))}`);
    return 1;
  }
}

async function runLiveCli(args: readonly string[]): Promise<number> {
  let parsed: {
    values: {
      case?: string[] | undefined;
      "max-cases"?: string | undefined;
      out?: string | undefined;
      "run-id"?: string | undefined;
      "allow-live"?: boolean | undefined;
      help?: boolean | undefined;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        case: { type: "string", multiple: true },
        "max-cases": { type: "string" },
        out: { type: "string" },
        "run-id": { type: "string" },
        "allow-live": { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    console.error(`evals live: ${errorMessage(error)}`);
    console.error(LIVE_USAGE);
    return 2;
  }
  if (parsed.values.help === true) {
    console.log(LIVE_USAGE);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    console.error(`evals live: unexpected argument ${parsed.positionals.join(" ")}`);
    console.error(LIVE_USAGE);
    return 2;
  }

  let maxCases: number | undefined;
  const maxRaw = parsed.values["max-cases"];
  if (maxRaw !== undefined) {
    if (!/^[1-9][0-9]*$/.test(maxRaw)) {
      console.error("evals live: --max-cases must be a positive integer");
      return 2;
    }
    maxCases = Number(maxRaw);
    if (!Number.isSafeInteger(maxCases)) {
      console.error("evals live: --max-cases is too large");
      return 2;
    }
  }
  const caseIds = parsed.values.case;
  if (caseIds !== undefined && maxCases !== undefined) {
    console.error("evals live: --case and --max-cases are mutually exclusive");
    return 2;
  }

  const runId = parsed.values["run-id"] ?? defaultRunId();
  let outDir: string;
  try {
    outDir = resolveRunOutDir({
      reportsRoot: DEFAULT_REPORTS_ROOT,
      runId,
      ...(parsed.values.out === undefined ? {} : { out: parsed.values.out }),
    });
  } catch (error) {
    console.error(`evals live: ${errorMessage(error)}`);
    return 2;
  }

  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    let result: EvalRunResult;
    try {
      result = await runEval({
        root: EVALS_DIR,
        reportsRoot: DEFAULT_REPORTS_ROOT,
        runId,
        out: outDir,
        selection: {
          ...(caseIds === undefined ? {} : { caseIds }),
          ...(maxCases === undefined ? {} : { maxCases }),
        },
        env: process.env,
        allowLive: parsed.values["allow-live"] === true,
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof EvalUsageError) {
        console.error(`evals live: ${error.message}`);
        return 2;
      }
      throw error;
    }
    console.log(
      JSON.stringify(
        {
          runId: result.report.runId,
          outDir: result.outDir,
          status: result.report.status,
          partialCorpus: result.report.partialCorpus,
          baselineEligible: result.report.baselineEligible,
          counts: result.report.counts,
        },
        null,
        2,
      ),
    );
    console.error(`evals live: ${result.report.status} report at ${join(result.outDir, "report.json")}`);
    return result.exitCode;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

export async function runEvalCli(args: readonly string[]): Promise<number> {
  const [mode, ...rest] = args;
  if (mode === undefined || mode === "--help" || mode === "-h") {
    console.log(USAGE);
    return mode === undefined ? 2 : 0;
  }
  if (mode === "validate") return runValidateCli(rest);
  if (mode === "test-fixtures") return runTestFixturesCli(rest);
  if (mode === "live") return runLiveCli(rest);
  console.error(`evals run: unknown mode ${mode}`);
  console.error(USAGE);
  return 2;
}

if (import.meta.main) {
  process.exit(await runEvalCli(process.argv.slice(2)));
}
