import { describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validateCorpus } from "../../evals/validate.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const EVALS_ROOT = join(REPO_ROOT, "evals");

async function readJsonRecord(path: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path} is not a JSON object`);
  }
  const record: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) record[key] = entry;
  return record;
}

async function writeSnapshot(root: string, files: Readonly<Record<string, string | Uint8Array>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

interface CorpusCaseSpec {
  readonly id: string;
  readonly kind: "historical-bug" | "synthetic-bug" | "clean";
  readonly language?: string;
  readonly base: Readonly<Record<string, string | Uint8Array>>;
  readonly head: Readonly<Record<string, string | Uint8Array>>;
  readonly expected?: ReadonlyArray<{ file: string; line: number; lineTolerance: number; category: string }>;
  readonly goldReview?: { status: string; reviewCount: number };
  readonly repository?: string;
}

const REAL_SHA = "0123456789abcdef0123456789abcdef01234567";

async function writeManifest(root: string, caseIds: readonly string[], attestationRationale?: string): Promise<void> {
  const cases = [...caseIds].sort();
  const manifest = {
    schemaVersion: 1,
    suiteId: "primary-v1",
    cases,
    ...(attestationRationale === undefined ? {} : { singleCategoryAttestation: { rationale: attestationRationale } }),
  };
  await writeFile(join(root, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function writeCorpusCase(root: string, spec: CorpusCaseSpec): Promise<string> {
  const caseDir = join(root, "cases", spec.id);
  await writeSnapshot(join(caseDir, "base"), spec.base);
  await writeSnapshot(join(caseDir, "head"), spec.head);
  const expected =
    spec.expected ?? (spec.kind === "clean" ? [] : [{ file: "src/a.ts", line: 1, lineTolerance: 0, category: "bug" }]);
  const repository = spec.repository ?? "owner/eval-repo";
  const provenance =
    spec.kind === "historical-bug"
      ? {
          kind: "historical",
          repository,
          repositoryUrl: `https://github.com/${repository}`,
          sourcePrUrl: `https://github.com/${repository}/pull/1`,
          sourceFixCommit: REAL_SHA,
          license: "MIT",
          reconstruction: "reverse-fix",
          attribution: "Unit-test case.",
        }
      : { kind: "authored", license: "MIT", note: "Unit-test case." };
  const caseJson = {
    schemaVersion: 1,
    id: spec.id,
    kind: spec.kind,
    language: spec.language ?? "typescript",
    fixture: { baseDir: "base", headDir: "head" },
    provenance,
    expected,
    goldReview: spec.goldReview ?? { status: "pending", reviewCount: 0 },
  };
  await writeFile(join(caseDir, "case.json"), `${JSON.stringify(caseJson, null, 2)}\n`);
  return caseDir;
}

async function makeCorpusRoot(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "codebleach-eval-corpus-"));
  return {
    root,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

const CHANGED_TYPESCRIPT = {
  base: { "src/a.ts": "export const value = 1;\n" },
  head: { "src/a.ts": "export const value = 2;\n" },
};

async function runValidateProcess(root: string): Promise<number> {
  const child = Bun.spawn([process.execPath, "evals/validate.ts", "--root", root], {
    cwd: REPO_ROOT,
    stdout: "ignore",
    stderr: "ignore",
  });
  return child.exited;
}

interface FullCorpusOptions {
  readonly secondCategory: boolean;
}

async function writeFullCorpus(root: string, options: FullCorpusOptions): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    for (const [prefix, kind] of [
      ["clean", "clean"],
      ["synthetic", "synthetic-bug"],
      ["historical", "historical-bug"],
    ] as const) {
      const id = `${prefix}-corpus-${index}`;
      const expected =
        options.secondCategory && index === 0 && kind !== "clean"
          ? [{ file: "src/a.ts", line: 1, lineTolerance: 0, category: "null-handling" }]
          : undefined;
      await writeCorpusCase(root, {
        id,
        kind,
        ...CHANGED_TYPESCRIPT,
        ...(expected === undefined ? {} : { expected }),
        repository: `owner/repo-${index % 5}`,
        goldReview: { status: "adjudicated", reviewCount: 2 },
      });
      ids.push(id);
    }
  }
  return ids;
}

describe("eval corpus validation", () => {
  test("validates the committed template corpus without claiming readiness", async () => {
    const report = await validateCorpus(EVALS_ROOT);
    expect(report.issues).toEqual([]);
    expect(report.cases.map((entry) => entry.id)).toEqual(["template-clean-002", "template-synthetic-001"]);
    expect(report.suiteReady).toBe(false);
    expect(report.suite.codes).toContain("suite_floor_unmet");
    expect(report.suite.codes).toContain("gold_pending");
    expect(report.suite.codes).toContain("category_coverage_low");
    expect(report.suite.counts).toEqual({
      total: 2,
      historicalBug: 0,
      syntheticBug: 1,
      clean: 1,
      historicalRepositories: 0,
      expectedCategories: { "null-handling": 1 },
    });
    expect(report.corpusHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("blocks readiness for an unattested single-category corpus", async () => {
    const corpus = await makeCorpusRoot();
    try {
      const ids = await writeFullCorpus(corpus.root, { secondCategory: false });
      await writeManifest(corpus.root, ids);
      const report = await validateCorpus(corpus.root);
      expect(report.issues).toEqual([]);
      expect(report.suite.counts).toEqual({
        total: 30,
        historicalBug: 10,
        syntheticBug: 10,
        clean: 10,
        historicalRepositories: 5,
        expectedCategories: { bug: 20 },
      });
      expect(report.suite.codes).toEqual(["category_coverage_low"]);
      expect(report.suiteReady).toBe(false);
    } finally {
      await corpus.cleanup();
    }
  });

  test("accepts a single-category corpus with an owner attestation", async () => {
    const corpus = await makeCorpusRoot();
    try {
      const ids = await writeFullCorpus(corpus.root, { secondCategory: false });
      await writeManifest(corpus.root, ids, "The curated sources only contain bug defects.");
      const report = await validateCorpus(corpus.root);
      expect(report.issues).toEqual([]);
      expect(report.suite.codes).toEqual(["category_coverage_low"]);
      expect(report.suiteReady).toBe(true);
    } finally {
      await corpus.cleanup();
    }
  });

  test("accepts a two-category corpus without attestation", async () => {
    const corpus = await makeCorpusRoot();
    try {
      const ids = await writeFullCorpus(corpus.root, { secondCategory: true });
      await writeManifest(corpus.root, ids);
      const report = await validateCorpus(corpus.root);
      expect(report.issues).toEqual([]);
      expect(report.suite.counts.expectedCategories).toEqual({ bug: 18, "null-handling": 2 });
      expect(report.suite.codes).toEqual([]);
      expect(report.suiteReady).toBe(true);
    } finally {
      await corpus.cleanup();
    }
  });

  test("reports a missing manifest", async () => {
    const corpus = await makeCorpusRoot();
    try {
      const report = await validateCorpus(corpus.root);
      expect(report.issues.map((entry) => entry.code)).toEqual(["manifest_missing"]);
      expect(report.corpusHash).toBeNull();
    } finally {
      await corpus.cleanup();
    }
  });

  test("reports missing and unlisted case directories", async () => {
    const corpus = await makeCorpusRoot();
    try {
      await writeManifest(corpus.root, ["synthetic-test-001"]);
      await mkdir(join(corpus.root, "cases", "synthetic-test-001"), { recursive: true });
      await mkdir(join(corpus.root, "cases", "unlisted-test-999"), { recursive: true });
      const report = await validateCorpus(corpus.root);
      const codes = report.issues.map((entry) => entry.code);
      expect(codes).toContain("case_missing");
      expect(codes).toContain("case_unlisted");
    } finally {
      await corpus.cleanup();
    }
  });

  test("reports a case id that disagrees with its directory", async () => {
    const corpus = await makeCorpusRoot();
    try {
      await writeManifest(corpus.root, ["synthetic-test-001"]);
      const caseDir = await writeCorpusCase(corpus.root, {
        id: "synthetic-test-001",
        kind: "clean",
        ...CHANGED_TYPESCRIPT,
      });
      const casePath = join(caseDir, "case.json");
      const caseJson = await readJsonRecord(casePath);
      caseJson["id"] = "synthetic-test-002";
      await writeFile(casePath, `${JSON.stringify(caseJson)}\n`);
      const report = await validateCorpus(corpus.root);
      expect(report.issues.map((entry) => entry.code)).toContain("case_id_mismatch");
    } finally {
      await corpus.cleanup();
    }
  });

  test("reports missing expected files and out-of-range lines", async () => {
    const corpus = await makeCorpusRoot();
    try {
      await writeManifest(corpus.root, ["synthetic-test-001"]);
      await writeCorpusCase(corpus.root, {
        id: "synthetic-test-001",
        kind: "synthetic-bug",
        ...CHANGED_TYPESCRIPT,
        expected: [{ file: "src/missing.ts", line: 1, lineTolerance: 0, category: "bug" }],
      });
      const missingFile = await validateCorpus(corpus.root);
      expect(missingFile.issues.map((entry) => entry.code)).toContain("fixture_expected_file_missing");

      await writeCorpusCase(corpus.root, {
        id: "synthetic-test-001",
        kind: "synthetic-bug",
        ...CHANGED_TYPESCRIPT,
        expected: [{ file: "src/a.ts", line: 99, lineTolerance: 0, category: "bug" }],
      });
      const outOfRange = await validateCorpus(corpus.root);
      expect(outOfRange.issues.map((entry) => entry.code)).toContain("fixture_expected_line_out_of_range");
    } finally {
      await corpus.cleanup();
    }
  });

  test("reports unchanged fixtures and changes in the wrong language", async () => {
    const unchanged = await makeCorpusRoot();
    const wrongLanguage = await makeCorpusRoot();
    try {
      await writeManifest(unchanged.root, ["synthetic-test-001"]);
      await writeCorpusCase(unchanged.root, {
        id: "synthetic-test-001",
        kind: "synthetic-bug",
        base: { "src/a.ts": "export const value = 1;\n" },
        head: { "src/a.ts": "export const value = 1;\n" },
      });
      const unchangedReport = await validateCorpus(unchanged.root);
      expect(unchangedReport.issues.map((entry) => entry.code)).toContain("fixture_unchanged");

      await writeManifest(wrongLanguage.root, ["synthetic-test-001"]);
      await writeCorpusCase(wrongLanguage.root, {
        id: "synthetic-test-001",
        kind: "synthetic-bug",
        base: { "README.md": "before\n" },
        head: { "README.md": "after\n" },
        expected: [{ file: "README.md", line: 1, lineTolerance: 0, category: "bug" }],
      });
      const wrongLanguageReport = await validateCorpus(wrongLanguage.root);
      expect(wrongLanguageReport.issues.map((entry) => entry.code)).toContain("fixture_no_language_change");
    } finally {
      await unchanged.cleanup();
      await wrongLanguage.cleanup();
    }
  });

  test("reports malformed case JSON, schema errors, and binary fixtures", async () => {
    const malformed = await makeCorpusRoot();
    const schema = await makeCorpusRoot();
    const binary = await makeCorpusRoot();
    try {
      await writeManifest(malformed.root, ["synthetic-test-001"]);
      const malformedDir = await writeCorpusCase(malformed.root, {
        id: "synthetic-test-001",
        kind: "clean",
        ...CHANGED_TYPESCRIPT,
      });
      await writeFile(join(malformedDir, "case.json"), "{");
      const malformedReport = await validateCorpus(malformed.root);
      expect(malformedReport.issues.map((entry) => entry.code)).toContain("case_invalid_json");

      await writeManifest(schema.root, ["synthetic-test-001"]);
      const schemaDir = await writeCorpusCase(schema.root, {
        id: "synthetic-test-001",
        kind: "clean",
        ...CHANGED_TYPESCRIPT,
      });
      const schemaJson = await readJsonRecord(join(schemaDir, "case.json"));
      schemaJson["unexpected"] = true;
      await writeFile(join(schemaDir, "case.json"), `${JSON.stringify(schemaJson)}\n`);
      const schemaReport = await validateCorpus(schema.root);
      expect(schemaReport.issues.map((entry) => entry.code)).toContain("case_invalid_schema");

      await writeManifest(binary.root, ["synthetic-test-001"]);
      await writeCorpusCase(binary.root, {
        id: "synthetic-test-001",
        kind: "synthetic-bug",
        base: { "src/a.ts": "export const value = 1;\n" },
        head: { "src/a.ts": "export const value = 2;\n", "src/b.ts": Buffer.from([0x61, 0x00, 0x62]) },
      });
      const binaryReport = await validateCorpus(binary.root);
      expect(binaryReport.issues.map((entry) => entry.code)).toContain("fixture_binary");
      expect(binaryReport.issues.some((entry) => entry.path.startsWith("cases/synthetic-test-001/head/"))).toBe(true);
    } finally {
      await malformed.cleanup();
      await schema.cleanup();
      await binary.cleanup();
    }
  });

  test("copies of the committed cases validate and expose a stable corpus hash", async () => {
    const corpus = await makeCorpusRoot();
    try {
      await cp(join(EVALS_ROOT, "cases"), join(corpus.root, "cases"), { recursive: true });
      await writeManifest(corpus.root, ["template-clean-002", "template-synthetic-001"]);
      const first = await validateCorpus(corpus.root);
      const second = await validateCorpus(corpus.root);
      expect(first.issues).toEqual([]);
      expect(first.corpusHash).toMatch(/^[0-9a-f]{64}$/);
      expect(second.corpusHash).toBe(first.corpusHash);
    } finally {
      await corpus.cleanup();
    }
  });
});

describe("eval validate CLI", () => {
  test("exits 0 for a structurally valid corpus and 1 for an invalid one", async () => {
    const corpus = await makeCorpusRoot();
    const invalid = await makeCorpusRoot();
    try {
      await writeManifest(corpus.root, ["synthetic-test-001"]);
      await writeCorpusCase(corpus.root, {
        id: "synthetic-test-001",
        kind: "synthetic-bug",
        ...CHANGED_TYPESCRIPT,
      });
      expect(await runValidateProcess(corpus.root)).toBe(0);
      expect(await runValidateProcess(invalid.root)).toBe(1);
    } finally {
      await corpus.cleanup();
      await invalid.cleanup();
    }
  });
});
