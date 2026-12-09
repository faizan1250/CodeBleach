import { z } from "zod";

// Contract pinned by ADR 0047 D2/D3/D4. Changing any bound or shape is a
// corpus-contract change and needs a reviewed ADR amendment.

export const EVAL_SCHEMA_VERSION = 1 as const;
export const EVAL_SUITE_ID = "primary-v1" as const;
export const CASE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,63}$/;
export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_EXPECTED_LINE_TOLERANCE = 10;
export const MAX_PROVENANCE_TEXT_CHARS = 500;

export const FIXTURE_LIMITS = {
  maxFilesPerSide: 200,
  maxBytesPerSide: 10 * 1024 * 1024,
  maxBytesPerFile: 1024 * 1024,
  maxPathLength: 240,
} as const;

export const SUITE_FLOOR = {
  totalCases: 30,
  historicalBug: 10,
  syntheticBug: 10,
  clean: 10,
  historicalRepositories: 5,
  expectedCategories: 2,
} as const;

export const EVAL_LANGUAGES = ["typescript", "tsx", "javascript"] as const;

// `convention` is deliberately absent: Phase 6 advisory output never enters
// Phase 8 primary metrics.
export const PRIMARY_CATEGORIES = [
  "bug",
  "null-handling",
  "security",
  "concurrency",
  "error-handling",
  "breaking-change",
  "resource-leak",
  "performance",
  "api-usage",
] as const;

export type EvalLanguage = (typeof EVAL_LANGUAGES)[number];
export type PrimaryCategory = (typeof PRIMARY_CATEGORIES)[number];
export type CaseKind = "historical-bug" | "synthetic-bug" | "clean";
export type GoldReviewStatus = "pending" | "adjudicated";

export type EvalIssueCode =
  | "manifest_missing"
  | "manifest_read_failed"
  | "manifest_invalid_json"
  | "manifest_invalid_schema"
  | "cases_dir_missing"
  | "cases_dir_read_failed"
  | "case_entry_invalid"
  | "case_missing"
  | "case_read_failed"
  | "case_invalid_json"
  | "case_invalid_schema"
  | "case_id_mismatch"
  | "case_unlisted"
  | "fixture_missing"
  | "fixture_not_directory"
  | "fixture_symlink"
  | "fixture_read_failed"
  | "fixture_path_unsafe"
  | "fixture_path_collision"
  | "fixture_entry_unsupported"
  | "fixture_binary"
  | "fixture_file_too_large"
  | "fixture_side_too_large"
  | "fixture_too_many_files"
  | "fixture_empty"
  | "fixture_unchanged"
  | "fixture_no_language_change"
  | "fixture_expected_file_missing"
  | "fixture_expected_line_out_of_range"
  | "fixture_git_failed";

export type SuiteReadinessCode = "suite_floor_unmet" | "gold_pending" | "category_coverage_low";

export interface EvalIssue {
  readonly code: EvalIssueCode;
  readonly path: string;
  readonly message: string;
}

const SHA_40_PATTERN = /^[0-9a-f]{40}$/;
const SPDX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/;
const RESERVED_LICENSES = new Set(["UNKNOWN", "NONE", "TODO", "TBD", "UNLICENSED", "NOASSERTION"]);
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function isSafeRepositoryPath(path: string): boolean {
  if (path.length === 0 || path.length > FIXTURE_LIMITS.maxPathLength) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  for (const char of path) {
    const code = char.codePointAt(0);
    if (code === undefined || code < 0x20 || code === 0x7f) return false;
  }
  return path
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git");
}

export function isPlaceholderSha(value: string): boolean {
  return SHA_40_PATTERN.test(value) && new Set(value).size === 1;
}

const RepositoryPathSchema = z
  .string()
  .min(1)
  .max(FIXTURE_LIMITS.maxPathLength)
  .check((ctx) => {
    if (!isSafeRepositoryPath(ctx.value)) {
      ctx.issues.push({
        code: "custom",
        message: "must be a repository-relative POSIX path without absolute, backslash, empty, '.' or '..' segments",
        input: ctx.value,
      });
    }
  });

const LicenseSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(SPDX_PATTERN, "must be an SPDX license identifier")
  .check((ctx) => {
    if (RESERVED_LICENSES.has(ctx.value.toUpperCase())) {
      ctx.issues.push({
        code: "custom",
        message: `placeholder license ${JSON.stringify(ctx.value)} is not an SPDX license`,
        input: ctx.value,
      });
    }
  });

const RepositorySchema = z.string().min(1).max(140).regex(REPOSITORY_PATTERN, "must look like owner/repo");

const HistoricalProvenanceSchema = z
  .strictObject({
    kind: z.literal("historical"),
    repository: RepositorySchema,
    repositoryUrl: z.string().min(1).max(300),
    sourcePrUrl: z.string().min(1).max(300),
    sourceFixCommit: z.string().regex(SHA_40_PATTERN, "must be 40 lowercase hex characters"),
    license: LicenseSchema,
    reconstruction: z.literal("reverse-fix"),
    attribution: z.string().min(1).max(MAX_PROVENANCE_TEXT_CHARS),
  })
  .check((ctx) => {
    const provenance = ctx.value;
    const repositoryUrl = `https://github.com/${provenance.repository}`;
    if (provenance.repositoryUrl !== repositoryUrl) {
      ctx.issues.push({
        code: "custom",
        message: `repositoryUrl must be ${repositoryUrl}`,
        input: provenance.repositoryUrl,
        path: ["repositoryUrl"],
      });
    }
    const pullPrefix = `${repositoryUrl}/pull/`;
    const pullNumber = provenance.sourcePrUrl.slice(pullPrefix.length);
    if (!provenance.sourcePrUrl.startsWith(pullPrefix) || !/^[1-9][0-9]*$/.test(pullNumber)) {
      ctx.issues.push({
        code: "custom",
        message: `sourcePrUrl must be ${pullPrefix}<positive-number>`,
        input: provenance.sourcePrUrl,
        path: ["sourcePrUrl"],
      });
    }
    if (isPlaceholderSha(provenance.sourceFixCommit)) {
      ctx.issues.push({
        code: "custom",
        message: "sourceFixCommit must not be a placeholder",
        input: provenance.sourceFixCommit,
        path: ["sourceFixCommit"],
      });
    }
  });

const AuthoredProvenanceSchema = z.strictObject({
  kind: z.literal("authored"),
  license: LicenseSchema,
  note: z.string().min(1).max(MAX_PROVENANCE_TEXT_CHARS),
});

const FixtureRefSchema = z.strictObject({
  baseDir: z.literal("base"),
  headDir: z.literal("head"),
});

const GoldReviewSchema = z
  .strictObject({
    status: z.enum(["pending", "adjudicated"]),
    reviewCount: z.number().int().min(0),
  })
  .check((ctx) => {
    if (ctx.value.status === "adjudicated" && ctx.value.reviewCount < 2) {
      ctx.issues.push({
        code: "custom",
        message: "adjudicated gold review requires reviewCount >= 2",
        input: ctx.value.reviewCount,
        path: ["reviewCount"],
      });
    }
  });

const ExpectedDefectSchema = z.strictObject({
  file: RepositoryPathSchema,
  line: z.number().int().min(1),
  lineTolerance: z.number().int().min(0).max(MAX_EXPECTED_LINE_TOLERANCE),
  category: z.enum(PRIMARY_CATEGORIES),
});

const ExpectedDefectsSchema = z.array(ExpectedDefectSchema).check((ctx) => {
  const sorted = ctx.value
    .map((expected, index) => ({ expected, index }))
    .sort((left, right) => {
      if (left.expected.file !== right.expected.file) return left.expected.file < right.expected.file ? -1 : 1;
      if (left.expected.category !== right.expected.category) {
        return left.expected.category < right.expected.category ? -1 : 1;
      }
      if (left.expected.line !== right.expected.line) return left.expected.line - right.expected.line;
      return left.index - right.index;
    });
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (previous === undefined || current === undefined) continue;
    if (previous.expected.file !== current.expected.file) continue;
    if (previous.expected.category !== current.expected.category) continue;
    const previousEnd = previous.expected.line + previous.expected.lineTolerance;
    const currentStart = current.expected.line - current.expected.lineTolerance;
    if (currentStart <= previousEnd) {
      ctx.issues.push({
        code: "custom",
        message: "expected defects share a file/category with overlapping line-tolerance windows",
        input: current.expected,
        path: [current.index],
      });
    }
  }
});

const CaseBaseSchema = z.strictObject({
  schemaVersion: z.literal(EVAL_SCHEMA_VERSION),
  id: z.string().regex(CASE_ID_PATTERN, "must match ^[a-z0-9][a-z0-9-]{2,63}$"),
  language: z.enum(EVAL_LANGUAGES),
  fixture: FixtureRefSchema,
  expected: ExpectedDefectsSchema,
  goldReview: GoldReviewSchema,
});

export const EvalCaseSchema = z
  .discriminatedUnion("kind", [
    CaseBaseSchema.extend({
      kind: z.literal("historical-bug"),
      provenance: HistoricalProvenanceSchema,
    }),
    CaseBaseSchema.extend({
      kind: z.literal("synthetic-bug"),
      provenance: AuthoredProvenanceSchema,
    }),
    CaseBaseSchema.extend({
      kind: z.literal("clean"),
      provenance: AuthoredProvenanceSchema,
    }),
  ])
  .check((ctx) => {
    if (ctx.value.kind === "clean" && ctx.value.expected.length !== 0) {
      ctx.issues.push({
        code: "custom",
        message: "clean cases must have an empty expected array",
        input: ctx.value.expected.length,
        path: ["expected"],
      });
    }
    if (ctx.value.kind !== "clean" && ctx.value.expected.length === 0) {
      ctx.issues.push({
        code: "custom",
        message: "bug-kind cases require at least one expected defect",
        input: ctx.value.expected.length,
        path: ["expected"],
      });
    }
  });

// ADR 0047 D2: a genuine single-category corpus is advisory only when the
// owner attests the limitation; the rationale is also recorded in the README.
const SingleCategoryAttestationSchema = z.strictObject({
  rationale: z.string().trim().min(1).max(MAX_PROVENANCE_TEXT_CHARS),
});

export const ManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(EVAL_SCHEMA_VERSION),
    suiteId: z.literal(EVAL_SUITE_ID),
    cases: z.array(z.string().regex(CASE_ID_PATTERN, "must match ^[a-z0-9][a-z0-9-]{2,63}$")),
    singleCategoryAttestation: SingleCategoryAttestationSchema.optional(),
  })
  .check((ctx) => {
    const ids = ctx.value.cases;
    for (let index = 1; index < ids.length; index += 1) {
      const previous = ids[index - 1];
      const current = ids[index];
      if (previous === undefined || current === undefined) continue;
      if (current === previous) {
        ctx.issues.push({
          code: "custom",
          message: `duplicate case id ${current}`,
          input: current,
          path: ["cases", index],
        });
      } else if (current < previous) {
        ctx.issues.push({
          code: "custom",
          message: `case ids must be lexicographically sorted (${current} after ${previous})`,
          input: current,
          path: ["cases", index],
        });
      }
    }
  });

export type HistoricalProvenance = z.infer<typeof HistoricalProvenanceSchema>;
export type AuthoredProvenance = z.infer<typeof AuthoredProvenanceSchema>;
export type EvalManifest = z.infer<typeof ManifestSchema>;
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly EvalIssue[] };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseWithSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  sourcePath: string,
  code: EvalIssueCode,
): ParseResult<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      code,
      path: issue.path.length === 0 ? sourcePath : `${sourcePath}.${issue.path.map(String).join(".")}`,
      message: issue.message,
    })),
  };
}

function parseJson(text: string, sourcePath: string, code: EvalIssueCode): ParseResult<unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, issues: [{ code, path: sourcePath, message: `invalid JSON: ${errorMessage(error)}` }] };
  }
  return { ok: true, value };
}

export function parseManifestJson(text: string, sourcePath = "manifest.json"): ParseResult<EvalManifest> {
  const json = parseJson(text, sourcePath, "manifest_invalid_json");
  if (!json.ok) return json;
  return parseWithSchema(ManifestSchema, json.value, sourcePath, "manifest_invalid_schema");
}

export function parseCaseJson(text: string, sourcePath: string): ParseResult<EvalCase> {
  const json = parseJson(text, sourcePath, "case_invalid_json");
  if (!json.ok) return json;
  return parseWithSchema(EvalCaseSchema, json.value, sourcePath, "case_invalid_schema");
}
