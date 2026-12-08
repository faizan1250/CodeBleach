import type { Dirent, Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { runProcess } from "../src/utils/spawn.ts";
import { fixtureContentHash, sha256Hex, type FixtureFileDigest } from "./canonical.ts";
import { FIXTURE_LIMITS, isSafeRepositoryPath, type EvalIssue, type EvalIssueCode, type ParseResult } from "./types.ts";

// ADR 0047 D3: fixtures are untrusted data. Reads stay bounded, only regular
// UTF-8 text files are accepted, and nothing from a fixture is ever executed.

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_STDOUT_BYTES = 1024 * 1024;
const GIT_MAX_STDERR_BYTES = 1024 * 1024;
const ISSUE_MESSAGE_CHARS = 500;
const BASE_COMMIT_DATE = "2000-01-01T00:00:00+0000";
const HEAD_COMMIT_DATE = "2000-01-02T00:00:00+0000";

const GIT_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "CodeBleach Eval",
  GIT_AUTHOR_EMAIL: "eval@codebleach.invalid",
  GIT_COMMITTER_NAME: "CodeBleach Eval",
  GIT_COMMITTER_EMAIL: "eval@codebleach.invalid",
};

export interface FixtureFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export interface FixtureSnapshot {
  readonly files: readonly FixtureFile[];
  readonly totalBytes: number;
}

export interface CaseFixture {
  readonly base: FixtureSnapshot;
  readonly head: FixtureSnapshot;
  readonly changedPaths: readonly string[];
  readonly fixtureHash: string;
}

export interface MaterializedFixture {
  readonly dir: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly fixtureHash: string;
  cleanup(): Promise<void>;
}

export interface MaterializeOptions {
  readonly signal?: AbortSignal;
}

export type FixtureResult<T> = ParseResult<T>;

function issue(code: EvalIssueCode, path: string, message: string): EvalIssue {
  return { code, path, message };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > ISSUE_MESSAGE_CHARS ? `${message.slice(0, ISSUE_MESSAGE_CHARS)}…` : message;
}

function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === "string" ? code : undefined;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function toGitPath(path: string): string {
  return toPosix(resolve(path));
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function textRejection(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return "file contains NUL bytes";
  try {
    UTF8_DECODER.decode(bytes);
    return null;
  } catch {
    return "file is not valid UTF-8 text";
  }
}

async function collectSide(
  caseDir: string,
  side: "base" | "head",
): Promise<{ files: FixtureFile[]; issues: EvalIssue[] }> {
  const root = join(caseDir, side);
  const files: FixtureFile[] = [];
  const issues: EvalIssue[] = [];
  const seenPaths = new Map<string, string>();
  let totalBytes = 0;
  let stopped = false;

  try {
    const info = await lstat(root);
    if (info.isSymbolicLink()) {
      return { files, issues: [issue("fixture_symlink", side, `${side} fixture directory must not be a symlink`)] };
    }
    if (!info.isDirectory()) {
      return { files, issues: [issue("fixture_not_directory", side, `${side} fixture must be a directory`)] };
    }
  } catch (error) {
    const code = fsErrorCode(error) === "ENOENT" ? "fixture_missing" : "fixture_read_failed";
    return { files, issues: [issue(code, side, errorMessage(error))] };
  }

  const walk = async (dir: string, relativeDir: string): Promise<void> => {
    if (stopped) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      issues.push(
        issue("fixture_read_failed", relativeDir.length === 0 ? side : `${side}/${relativeDir}`, errorMessage(error)),
      );
      return;
    }
    entries.sort((left, right) => compareText(left.name, right.name));

    for (const entry of entries) {
      if (stopped) return;
      const path = relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
      if (!isSafeRepositoryPath(path)) {
        issues.push(
          issue("fixture_path_unsafe", `${side}/${path}`, "path is absolute, escaped, or uses a forbidden segment"),
        );
        continue;
      }
      const lowerPath = path.toLowerCase();
      const previous = seenPaths.get(lowerPath);
      if (previous !== undefined && previous !== path) {
        issues.push(issue("fixture_path_collision", `${side}/${path}`, `differs from ${previous} only by case`));
        continue;
      }
      seenPaths.set(lowerPath, path);

      const full = join(dir, entry.name);
      let info: Stats;
      try {
        info = await lstat(full);
      } catch (error) {
        issues.push(issue("fixture_read_failed", `${side}/${path}`, errorMessage(error)));
        continue;
      }
      if (info.isSymbolicLink()) {
        issues.push(issue("fixture_symlink", `${side}/${path}`, "symlinks are not allowed in fixtures"));
        continue;
      }
      if (info.isDirectory()) {
        await walk(full, path);
        continue;
      }
      if (!info.isFile()) {
        issues.push(issue("fixture_entry_unsupported", `${side}/${path}`, "only regular files are allowed"));
        continue;
      }
      if (info.size > FIXTURE_LIMITS.maxBytesPerFile) {
        issues.push(
          issue("fixture_file_too_large", `${side}/${path}`, `file exceeds ${FIXTURE_LIMITS.maxBytesPerFile} bytes`),
        );
        continue;
      }
      if (files.length >= FIXTURE_LIMITS.maxFilesPerSide) {
        issues.push(issue("fixture_too_many_files", side, `side exceeds ${FIXTURE_LIMITS.maxFilesPerSide} files`));
        stopped = true;
        return;
      }
      if (totalBytes + info.size > FIXTURE_LIMITS.maxBytesPerSide) {
        issues.push(issue("fixture_side_too_large", side, `side exceeds ${FIXTURE_LIMITS.maxBytesPerSide} bytes`));
        stopped = true;
        return;
      }

      let bytes: Uint8Array;
      try {
        bytes = await readFile(full);
      } catch (error) {
        issues.push(issue("fixture_read_failed", `${side}/${path}`, errorMessage(error)));
        continue;
      }
      if (bytes.byteLength > FIXTURE_LIMITS.maxBytesPerFile) {
        issues.push(
          issue("fixture_file_too_large", `${side}/${path}`, `file exceeds ${FIXTURE_LIMITS.maxBytesPerFile} bytes`),
        );
        continue;
      }
      const rejection = textRejection(bytes);
      if (rejection !== null) {
        issues.push(issue("fixture_binary", `${side}/${path}`, rejection));
        continue;
      }
      totalBytes += bytes.byteLength;
      files.push({ path, bytes, sha256: sha256Hex(bytes) });
    }
  };

  await walk(root, "");
  if (files.length === 0 && issues.length === 0) {
    issues.push(issue("fixture_empty", side, `${side} fixture contains no files`));
  }
  files.sort((left, right) => compareText(left.path, right.path));
  return { files, issues };
}

function changedPaths(base: readonly FixtureFile[], head: readonly FixtureFile[]): string[] {
  const baseHashes = new Map(base.map((file) => [file.path, file.sha256]));
  const headHashes = new Map(head.map((file) => [file.path, file.sha256]));
  const paths = new Set([...baseHashes.keys(), ...headHashes.keys()]);
  return [...paths].filter((path) => baseHashes.get(path) !== headHashes.get(path)).sort(compareText);
}

function digests(files: readonly FixtureFile[]): FixtureFileDigest[] {
  return files.map((file) => ({ path: file.path, bytes: file.bytes.byteLength, sha256: file.sha256 }));
}

function totalBytes(files: readonly FixtureFile[]): number {
  return files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
}

export async function readCaseFixture(caseDir: string): Promise<FixtureResult<CaseFixture>> {
  const base = await collectSide(caseDir, "base");
  const head = await collectSide(caseDir, "head");
  const issues = [...base.issues, ...head.issues];
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      base: { files: base.files, totalBytes: totalBytes(base.files) },
      head: { files: head.files, totalBytes: totalBytes(head.files) },
      changedPaths: changedPaths(base.files, head.files),
      fixtureHash: fixtureContentHash(digests(base.files), digests(head.files)),
    },
  };
}

function gitEnvironment(configGlobal: string): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {};
  // runProcess already scrubs GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE and object
  // redirection; GIT_CONFIG_* and GIT_ATTR_* would still let user or system
  // state supply a filter, attribute file, or config include.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_CONFIG_") || key.startsWith("GIT_ATTR_")) environment[key] = undefined;
  }
  environment.GIT_CONFIG_NOSYSTEM = "1";
  environment.GIT_ATTR_NOSYSTEM = "1";
  environment.GIT_CONFIG_GLOBAL = configGlobal;
  environment.GIT_TERMINAL_PROMPT = "0";
  Object.assign(environment, GIT_IDENTITY);
  return environment;
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

interface GitCall {
  readonly environment: Record<string, string | undefined>;
  readonly stdin?: Uint8Array;
  readonly signal: AbortSignal | undefined;
}

async function git(dir: string, args: readonly string[], call: GitCall): Promise<string> {
  const result = await runProcess({
    cmd: ["git", ...args],
    cwd: dir,
    env: call.environment,
    timeoutMs: GIT_TIMEOUT_MS,
    maxStdoutBytes: GIT_MAX_STDOUT_BYTES,
    maxStderrBytes: GIT_MAX_STDERR_BYTES,
    ...(call.stdin === undefined ? {} : { stdinData: call.stdin }),
    ...(call.signal === undefined ? {} : { signal: call.signal }),
  });
  return decode(result.stdout).trim();
}

async function buildTree(
  dir: string,
  indexFile: string,
  files: readonly FixtureFile[],
  environment: Record<string, string | undefined>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const indexEnvironment = { ...environment, GIT_INDEX_FILE: indexFile };
  await rm(indexFile, { force: true });
  for (const file of files) {
    const blob = await git(dir, ["hash-object", "-w", "--no-filters", "--stdin"], {
      environment,
      stdin: file.bytes,
      signal,
    });
    if (!/^[0-9a-f]{40}$/.test(blob)) throw new Error(`hash-object returned an invalid blob id for ${file.path}`);
    await git(dir, ["update-index", "--add", "--cacheinfo", `100644,${blob},${file.path}`], {
      environment: indexEnvironment,
      signal,
    });
  }
  const tree = await git(dir, ["write-tree"], { environment: indexEnvironment, signal });
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error("write-tree returned an invalid tree id");
  return tree;
}

async function commitTree(
  dir: string,
  tree: string,
  parent: string | null,
  message: string,
  date: string,
  environment: Record<string, string | undefined>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const args = ["commit-tree", tree];
  if (parent !== null) args.push("-p", parent);
  args.push("-m", message);
  const commit = await git(dir, args, {
    environment: { ...environment, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    signal,
  });
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("commit-tree returned an invalid commit id");
  return commit;
}

/**
 * Rebuilds the fixture commits from plumbing only, then checks out the head
 * tree so the CLI reads the head config, attributes, and ignore files.
 */
export async function materializeFixture(
  caseId: string,
  caseDir: string,
  options: MaterializeOptions = {},
): Promise<FixtureResult<MaterializedFixture>> {
  const signal = options.signal;
  const inspection = await readCaseFixture(caseDir);
  if (!inspection.ok) return inspection;

  const dir = await mkdtemp(join(tmpdir(), "codebleach-eval-"));
  let supportDir: string | null = null;
  let keep = false;
  try {
    supportDir = await mkdtemp(join(tmpdir(), "codebleach-eval-support-"));
    const emptyGlobal = join(supportDir, "empty-global");
    const emptyTemplate = join(supportDir, "empty-template");
    await writeFile(emptyGlobal, "", "utf8");
    await mkdir(emptyTemplate, { recursive: true });
    const baseEnvironment = gitEnvironment(toGitPath(emptyGlobal));

    await git(dir, ["init", "--quiet", `--template=${toGitPath(emptyTemplate)}`], {
      environment: baseEnvironment,
      signal,
    });

    const evalDir = join(dir, ".git", "eval");
    await mkdir(evalDir, { recursive: true });
    const emptyExcludes = join(evalDir, "empty-excludes");
    const emptyAttributes = join(evalDir, "empty-attributes");
    await writeFile(emptyExcludes, "", "utf8");
    await writeFile(emptyAttributes, "", "utf8");

    const localConfig: ReadonlyArray<readonly [string, string]> = [
      ["core.autocrlf", "false"],
      ["core.eol", "lf"],
      ["core.symlinks", "false"],
      ["commit.gpgsign", "false"],
      ["core.excludesFile", toGitPath(emptyExcludes)],
      ["core.attributesFile", toGitPath(emptyAttributes)],
    ];
    for (const [key, value] of localConfig) {
      await git(dir, ["config", "--local", key, value], { environment: baseEnvironment, signal });
    }

    const baseIndex = toGitPath(join(evalDir, "index-base"));
    const headIndex = toGitPath(join(evalDir, "index-head"));
    const baseTree = await buildTree(dir, baseIndex, inspection.value.base.files, baseEnvironment, signal);
    const baseSha = await commitTree(
      dir,
      baseTree,
      null,
      `eval base ${caseId}`,
      BASE_COMMIT_DATE,
      baseEnvironment,
      signal,
    );
    const headTree = await buildTree(dir, headIndex, inspection.value.head.files, baseEnvironment, signal);
    const headSha = await commitTree(
      dir,
      headTree,
      baseSha,
      `eval head ${caseId}`,
      HEAD_COMMIT_DATE,
      baseEnvironment,
      signal,
    );

    await git(dir, ["update-ref", "refs/heads/main", headSha], { environment: baseEnvironment, signal });
    await git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"], { environment: baseEnvironment, signal });
    const checkoutEnvironment = { ...baseEnvironment, GIT_INDEX_FILE: headIndex };
    // checkout-index reads attributes from the index, so head `.gitattributes`
    // drives on-disk bytes; committed blobs themselves stay exact.
    await git(dir, ["checkout-index", "-a", "-f"], { environment: checkoutEnvironment, signal });

    keep = true;
    const support = supportDir;
    const cleanup = async (): Promise<void> => {
      await Promise.all([rm(dir, { recursive: true, force: true }), rm(support, { recursive: true, force: true })]);
    };
    return {
      ok: true,
      value: { dir, baseSha, headSha, fixtureHash: inspection.value.fixtureHash, cleanup },
    };
  } catch (error) {
    return { ok: false, issues: [issue("fixture_git_failed", caseId, errorMessage(error))] };
  } finally {
    if (!keep) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      if (supportDir !== null) await rm(supportDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
