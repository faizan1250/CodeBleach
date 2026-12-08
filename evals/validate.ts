import type { Dirent, Stats } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { detectLanguage } from "../src/diff/paths.ts";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { readCaseFixture, type CaseFixture } from "./fixture-repo.ts";
import {
  type EvalCase,
  type EvalIssue,
  type EvalIssueCode,
  type EvalManifest,
  type GoldReviewStatus,
  parseCaseJson,
  parseManifestJson,
  SUITE_FLOOR,
  type SuiteReadinessCode,
} from "./types.ts";

export interface CaseSummary {
  readonly id: string;
  readonly kind: EvalCase["kind"];
  readonly language: EvalCase["language"];
  readonly expected: number;
  readonly goldReview: GoldReviewStatus;
  readonly caseHash: string;
  readonly fixtureHash: string;
}

export interface SuiteReadiness {
  readonly codes: readonly SuiteReadinessCode[];
  readonly counts: {
    readonly total: number;
    readonly historicalBug: number;
    readonly syntheticBug: number;
    readonly clean: number;
    readonly historicalRepositories: number;
    readonly expectedCategories: Readonly<Record<string, number>>;
  };
}

export interface CorpusValidation {
  readonly schemaVersion: 1;
  readonly suiteReady: boolean;
  readonly cases: readonly CaseSummary[];
  readonly issues: readonly EvalIssue[];
  readonly suite: SuiteReadiness;
  readonly corpusHash: string | null;
}

function issue(code: EvalIssueCode, path: string, message: string): EvalIssue {
  return { code, path, message };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === "string" ? code : undefined;
}

function countTextLines(bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0;
  let lines = 0;
  for (const byte of bytes) {
    if (byte === 0x0a) lines += 1;
  }
  return bytes[bytes.byteLength - 1] === 0x0a ? lines : lines + 1;
}

function emptyReport(issues: readonly EvalIssue[]): CorpusValidation {
  return {
    schemaVersion: 1,
    suiteReady: false,
    cases: [],
    issues: sortIssues(issues),
    suite: {
      codes: ["suite_floor_unmet"],
      counts: {
        total: 0,
        historicalBug: 0,
        syntheticBug: 0,
        clean: 0,
        historicalRepositories: 0,
        expectedCategories: {},
      },
    },
    corpusHash: null,
  };
}

function sortIssues(issues: readonly EvalIssue[]): EvalIssue[] {
  const seen = new Set<string>();
  const unique: EvalIssue[] = [];
  for (const entry of issues) {
    const key = `${entry.code}\u0000${entry.path}\u0000${entry.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique.sort((left, right) => {
    if (left.path !== right.path) return compareText(left.path, right.path);
    if (left.code !== right.code) return compareText(left.code, right.code);
    return compareText(left.message, right.message);
  });
}

function checkFixture(caseValue: EvalCase, fixture: CaseFixture, prefix: string): EvalIssue[] {
  const issues: EvalIssue[] = [];
  const headFiles = new Map(fixture.head.files.map((file) => [file.path, file]));

  for (const [index, expected] of caseValue.expected.entries()) {
    const path = `${prefix}/case.json.expected.${index}`;
    const file = headFiles.get(expected.file);
    if (file === undefined) {
      issues.push(issue("fixture_expected_file_missing", path, `${expected.file} does not exist in the head fixture`));
      continue;
    }
    const lineCount = countTextLines(file.bytes);
    if (expected.line > lineCount) {
      issues.push(
        issue(
          "fixture_expected_line_out_of_range",
          path,
          `line ${expected.line} exceeds the head file line count ${lineCount}`,
        ),
      );
    }
  }

  if (fixture.changedPaths.length === 0) {
    issues.push(issue("fixture_unchanged", `${prefix}/head`, "base and head fixtures are identical"));
  } else if (!fixture.changedPaths.some((path) => detectLanguage(path) === caseValue.language)) {
    issues.push(
      issue(
        "fixture_no_language_change",
        `${prefix}/head`,
        `no changed file maps to the declared language ${caseValue.language}`,
      ),
    );
  }
  return issues;
}

async function readText(
  path: string,
): Promise<{ ok: true; text: string } | { ok: false; code: EvalIssueCode; message: string }> {
  try {
    return { ok: true, text: await readFile(path, "utf8") };
  } catch (error) {
    const code = fsErrorCode(error) === "ENOENT" ? "case_missing" : "case_read_failed";
    return { ok: false, code, message: errorMessage(error) };
  }
}

function evaluateSuite(
  cases: readonly CaseSummary[],
  issuesCount: number,
  historicalRepositories: ReadonlySet<string>,
  categoryHistogram: ReadonlyMap<string, number>,
  categoryCoverageAttested: boolean,
): { readonly suiteReady: boolean; readonly readiness: SuiteReadiness } {
  const historicalBug = cases.filter((entry) => entry.kind === "historical-bug").length;
  const syntheticBug = cases.filter((entry) => entry.kind === "synthetic-bug").length;
  const clean = cases.filter((entry) => entry.kind === "clean").length;
  const categories = [...categoryHistogram.keys()].sort(compareText);
  const expectedCategories: Record<string, number> = {};
  for (const category of categories) expectedCategories[category] = categoryHistogram.get(category) ?? 0;

  const floorMet =
    cases.length >= SUITE_FLOOR.totalCases &&
    historicalBug >= SUITE_FLOOR.historicalBug &&
    syntheticBug >= SUITE_FLOOR.syntheticBug &&
    clean >= SUITE_FLOOR.clean &&
    historicalRepositories.size >= SUITE_FLOOR.historicalRepositories;
  const goldPending = cases.length > 0 && cases.some((entry) => entry.goldReview !== "adjudicated");

  const categoryCoverageLow = categories.length < SUITE_FLOOR.expectedCategories;
  const codes: SuiteReadinessCode[] = [];
  if (!floorMet) codes.push("suite_floor_unmet");
  if (goldPending) codes.push("gold_pending");
  if (categoryCoverageLow) codes.push("category_coverage_low");

  // ADR 0047 D2: labels are never distorted to satisfy a diversity quota, so a
  // single-category corpus stays advisory only with an explicit owner
  // attestation; otherwise the shortfall blocks readiness.
  const categoryCoverageAccepted = !categoryCoverageLow || categoryCoverageAttested;

  return {
    suiteReady: issuesCount === 0 && floorMet && !goldPending && categoryCoverageAccepted,
    readiness: {
      codes,
      counts: {
        total: cases.length,
        historicalBug,
        syntheticBug,
        clean,
        historicalRepositories: historicalRepositories.size,
        expectedCategories,
      },
    },
  };
}

export async function validateCorpus(rootDir: string): Promise<CorpusValidation> {
  const root = resolve(rootDir);
  const issues: EvalIssue[] = [];

  let manifestText: string;
  try {
    manifestText = await readFile(join(root, "manifest.json"), "utf8");
  } catch (error) {
    const code = fsErrorCode(error) === "ENOENT" ? "manifest_missing" : "manifest_read_failed";
    return emptyReport([issue(code, "manifest.json", errorMessage(error))]);
  }
  const manifestResult = parseManifestJson(manifestText);
  if (!manifestResult.ok) return emptyReport(manifestResult.issues);
  const manifest: EvalManifest = manifestResult.value;

  let entries: Dirent[];
  try {
    entries = await readdir(join(root, "cases"), { withFileTypes: true });
  } catch (error) {
    const code = fsErrorCode(error) === "ENOENT" ? "cases_dir_missing" : "cases_dir_read_failed";
    return emptyReport([issue(code, "cases", errorMessage(error))]);
  }

  const caseDirectories: string[] = [];
  for (const entry of [...entries].sort((left, right) => compareText(left.name, right.name))) {
    const full = join(root, "cases", entry.name);
    let info: Stats;
    try {
      info = await lstat(full);
    } catch (error) {
      issues.push(issue("case_entry_invalid", `cases/${entry.name}`, errorMessage(error)));
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      issues.push(issue("case_entry_invalid", `cases/${entry.name}`, "case entries must be real directories"));
      continue;
    }
    caseDirectories.push(entry.name);
  }
  const directorySet = new Set(caseDirectories);

  const summaries: CaseSummary[] = [];
  const historicalRepositories = new Set<string>();
  const categoryHistogram = new Map<string, number>();

  for (const id of manifest.cases) {
    if (!directorySet.has(id)) {
      issues.push(issue("case_missing", `cases/${id}`, "case is listed in manifest.json but its directory is missing"));
      continue;
    }
    const caseDir = join(root, "cases", id);
    const sourcePath = `cases/${id}/case.json`;
    const read = await readText(join(caseDir, "case.json"));
    if (!read.ok) {
      issues.push(issue(read.code, sourcePath, read.message));
      continue;
    }
    const parsed = parseCaseJson(read.text, sourcePath);
    if (!parsed.ok) {
      issues.push(...parsed.issues);
      continue;
    }
    const caseValue = parsed.value;
    if (caseValue.id !== id) {
      issues.push(issue("case_id_mismatch", sourcePath, `case id ${caseValue.id} does not match directory ${id}`));
      continue;
    }

    const fixture = await readCaseFixture(caseDir);
    if (!fixture.ok) {
      issues.push(...fixture.issues.map((entry) => ({ ...entry, path: `cases/${id}/${entry.path}` })));
      continue;
    }
    const fixtureIssues = checkFixture(caseValue, fixture.value, `cases/${id}`);
    if (fixtureIssues.length > 0) {
      issues.push(...fixtureIssues);
      continue;
    }

    summaries.push({
      id,
      kind: caseValue.kind,
      language: caseValue.language,
      expected: caseValue.expected.length,
      goldReview: caseValue.goldReview.status,
      caseHash: sha256Hex(canonicalJson(caseValue)),
      fixtureHash: fixture.value.fixtureHash,
    });
    if (caseValue.kind === "historical-bug") historicalRepositories.add(caseValue.provenance.repository);
    for (const expected of caseValue.expected) {
      categoryHistogram.set(expected.category, (categoryHistogram.get(expected.category) ?? 0) + 1);
    }
  }

  const manifestIds = new Set(manifest.cases);
  for (const directory of caseDirectories) {
    if (!manifestIds.has(directory)) {
      issues.push(issue("case_unlisted", `cases/${directory}`, "case directory is not listed in manifest.json"));
    }
  }

  const sortedIssues = sortIssues(issues);
  const evaluation = evaluateSuite(
    summaries,
    sortedIssues.length,
    historicalRepositories,
    categoryHistogram,
    manifest.singleCategoryAttestation !== undefined,
  );
  const corpusHash =
    sortedIssues.length === 0 && summaries.length === manifest.cases.length
      ? sha256Hex(
          canonicalJson({
            schemaVersion: manifest.schemaVersion,
            suiteId: manifest.suiteId,
            cases: summaries.map((entry) => ({
              id: entry.id,
              caseHash: entry.caseHash,
              fixtureHash: entry.fixtureHash,
            })),
          }),
        )
      : null;

  return {
    schemaVersion: 1,
    suiteReady: evaluation.suiteReady,
    cases: summaries,
    issues: sortedIssues,
    suite: evaluation.readiness,
    corpusHash,
  };
}

const USAGE = "usage: bun evals/validate.ts [--root <evals-dir>]";

export async function runValidateCli(args: readonly string[]): Promise<number> {
  let rootOption: string | undefined;
  let helpRequested = false;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        root: { type: "string" },
        help: { type: "boolean", default: false },
      },
    });
    rootOption = parsed.values.root;
    helpRequested = parsed.values.help === true;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`evals validate: ${errorMessage(error)}`);
    console.error(USAGE);
    return 2;
  }
  if (helpRequested) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    console.error(`evals validate: unexpected argument ${positionals.join(" ")}`);
    console.error(USAGE);
    return 2;
  }

  const root = rootOption ?? import.meta.dir;
  const report = await validateCorpus(root);
  console.log(JSON.stringify(report, null, 2));
  for (const entry of report.issues) {
    console.error(`[${entry.code}] ${entry.path}: ${entry.message}`);
  }
  console.error(
    `evals validate: ${report.cases.length} valid case(s), ${report.issues.length} issue(s), suiteReady=${report.suiteReady}`,
  );
  return report.issues.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await runValidateCli(process.argv.slice(2)));
}
