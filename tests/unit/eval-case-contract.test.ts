import { describe, expect, test } from "bun:test";
import { isSafeRepositoryPath, parseCaseJson, parseManifestJson } from "../../evals/types.ts";

const REAL_SHA = "0123456789abcdef0123456789abcdef01234567";

function historicalCase() {
  return {
    schemaVersion: 1 as const,
    id: "historical-null-check-001",
    kind: "historical-bug" as const,
    language: "typescript" as const,
    fixture: { baseDir: "base" as const, headDir: "head" as const },
    provenance: {
      kind: "historical" as const,
      repository: "owner/repo",
      repositoryUrl: "https://github.com/owner/repo",
      sourcePrUrl: "https://github.com/owner/repo/pull/123",
      sourceFixCommit: REAL_SHA,
      license: "MIT",
      reconstruction: "reverse-fix" as const,
      attribution: "owner/repo PR #123, MIT",
    },
    expected: [{ file: "src/example.ts", line: 42, lineTolerance: 2, category: "bug" as const }],
    goldReview: { status: "adjudicated" as const, reviewCount: 2 },
  };
}

function syntheticCase() {
  return {
    schemaVersion: 1 as const,
    id: "synthetic-race-003",
    kind: "synthetic-bug" as const,
    language: "typescript" as const,
    fixture: { baseDir: "base" as const, headDir: "head" as const },
    provenance: { kind: "authored" as const, license: "MIT", note: "Authored seeded defect." },
    expected: [{ file: "src/example.ts", line: 10, lineTolerance: 1, category: "concurrency" as const }],
    goldReview: { status: "pending" as const, reviewCount: 0 },
  };
}

function cleanCase() {
  return {
    schemaVersion: 1 as const,
    id: "clean-rename-007",
    kind: "clean" as const,
    language: "typescript" as const,
    fixture: { baseDir: "base" as const, headDir: "head" as const },
    provenance: { kind: "authored" as const, license: "MIT", note: "Authored clean control." },
    expected: [],
    goldReview: { status: "pending" as const, reviewCount: 0 },
  };
}

function parse(value: unknown) {
  return parseCaseJson(JSON.stringify(value), "case.json");
}

function expectInvalid(value: unknown): void {
  const result = parse(value);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.issues.length).toBeGreaterThan(0);
  expect(result.issues.every((issue) => issue.code === "case_invalid_schema")).toBe(true);
}

describe("eval case parser", () => {
  test("parses valid historical, synthetic, and clean cases", () => {
    expect(parse(historicalCase()).ok).toBe(true);
    expect(parse(syntheticCase()).ok).toBe(true);
    expect(parse(cleanCase()).ok).toBe(true);
  });

  test("rejects malformed JSON", () => {
    const result = parseCaseJson("{", "case.json");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]?.code).toBe("case_invalid_json");
  });

  test("rejects unknown keys at every level", () => {
    expectInvalid({ ...cleanCase(), extra: true });
    expectInvalid({ ...cleanCase(), fixture: { baseDir: "base", headDir: "head", extra: true } });
    expectInvalid({
      ...syntheticCase(),
      expected: [{ file: "src/example.ts", line: 10, lineTolerance: 1, category: "bug", extra: true }],
    });
    expectInvalid({ ...cleanCase(), goldReview: { status: "pending", reviewCount: 0, extra: true } });
  });

  test("rejects case ids that break the directory-name pattern", () => {
    expectInvalid({ ...cleanCase(), id: "Upper-Case" });
    expectInvalid({ ...cleanCase(), id: "ab" });
    expectInvalid({ ...cleanCase(), id: "-leading" });
  });

  test("rejects unsupported languages and categories", () => {
    expectInvalid({ ...cleanCase(), language: "python" });
    expectInvalid({
      ...syntheticCase(),
      expected: [{ file: "src/example.ts", line: 10, lineTolerance: 1, category: "convention" }],
    });
  });

  test("rejects malformed line and tolerance values", () => {
    const expected = (line: number, lineTolerance: number) => [
      { file: "src/example.ts", line, lineTolerance, category: "bug" },
    ];
    expectInvalid({ ...syntheticCase(), expected: expected(0, 1) });
    expectInvalid({ ...syntheticCase(), expected: expected(10, -1) });
    expectInvalid({ ...syntheticCase(), expected: expected(10, 11) });
    expectInvalid({ ...syntheticCase(), expected: expected(10, 1.5) });
    expectInvalid({ ...syntheticCase(), expected: expected(10.5, 1) });
  });

  test("rejects unsafe expected file paths", () => {
    const paths = [
      "../src/a.ts",
      "/src/a.ts",
      "src\\a.ts",
      "src//a.ts",
      "src/./a.ts",
      "src/../a.ts",
      ".git/config",
      "",
    ];
    for (const file of paths) {
      expectInvalid({
        ...syntheticCase(),
        expected: [{ file, line: 1, lineTolerance: 0, category: "bug" }],
      });
    }
  });

  test("rejects overlapping tolerance windows and accepts separate ones", () => {
    const overlapping = [
      { file: "src/example.ts", line: 40, lineTolerance: 2, category: "bug" },
      { file: "src/example.ts", line: 44, lineTolerance: 2, category: "bug" },
    ];
    expectInvalid({ ...syntheticCase(), expected: overlapping });

    const separate = [
      { file: "src/example.ts", line: 40, lineTolerance: 2, category: "bug" },
      { file: "src/example.ts", line: 45, lineTolerance: 2, category: "bug" },
    ];
    expect(parse({ ...syntheticCase(), expected: separate }).ok).toBe(true);
  });

  test("requires empty expectations for clean cases and non-empty for bug cases", () => {
    expectInvalid({
      ...cleanCase(),
      expected: [{ file: "src/example.ts", line: 1, lineTolerance: 0, category: "bug" }],
    });
    expectInvalid({ ...syntheticCase(), expected: [] });
  });

  test("requires two reviews before adjudication", () => {
    expectInvalid({ ...cleanCase(), goldReview: { status: "adjudicated", reviewCount: 1 } });
    expect(parse({ ...cleanCase(), goldReview: { status: "adjudicated", reviewCount: 2 } }).ok).toBe(true);
  });

  test("rejects placeholder and malformed fix SHAs", () => {
    const variants = ["a".repeat(40), "0".repeat(40), REAL_SHA.slice(0, 39), REAL_SHA.toUpperCase()];
    for (const sourceFixCommit of variants) {
      expectInvalid({
        ...historicalCase(),
        provenance: { ...historicalCase().provenance, sourceFixCommit },
      });
    }
  });

  test("requires repository URLs to name the same repository", () => {
    expectInvalid({
      ...historicalCase(),
      provenance: { ...historicalCase().provenance, repositoryUrl: "https://github.com/other/repo" },
    });
    expectInvalid({
      ...historicalCase(),
      provenance: { ...historicalCase().provenance, sourcePrUrl: "https://github.com/other/repo/pull/1" },
    });
    expectInvalid({
      ...historicalCase(),
      provenance: { ...historicalCase().provenance, sourcePrUrl: "https://github.com/owner/repo/pull/abc" },
    });
    expectInvalid({
      ...historicalCase(),
      provenance: { ...historicalCase().provenance, sourcePrUrl: "http://github.com/owner/repo/pull/1" },
    });
  });

  test("rejects placeholder licenses and provenance kind mismatch", () => {
    expectInvalid({
      ...historicalCase(),
      provenance: { ...historicalCase().provenance, license: "UNKNOWN" },
    });
    expectInvalid({
      ...historicalCase(),
      provenance: { kind: "authored", license: "MIT", note: "wrong provenance kind" },
    });
    expectInvalid({
      ...syntheticCase(),
      provenance: { kind: "historical", repository: "owner/repo" },
    });
  });
});

describe("repository path safety", () => {
  test("accepts repository-relative POSIX paths", () => {
    expect(isSafeRepositoryPath("src/a.ts")).toBe(true);
    expect(isSafeRepositoryPath(".reviewer.yml")).toBe(true);
    expect(isSafeRepositoryPath("a/.gitignore")).toBe(true);
    expect(isSafeRepositoryPath("src/deep/nested/file.tsx")).toBe(true);
  });

  test("rejects traversal, absolute, and malformed paths", () => {
    for (const path of ["", "/src/a.ts", "src\\a.ts", "../a.ts", "src/../a.ts", "src/./a.ts", "src//a.ts", "src/"]) {
      expect(isSafeRepositoryPath(path)).toBe(false);
    }
  });

  test("rejects .git segments, control characters, and over-long paths", () => {
    expect(isSafeRepositoryPath(".git/config")).toBe(false);
    expect(isSafeRepositoryPath("src/.GIT/config")).toBe(false);
    expect(isSafeRepositoryPath("src/a\u0001.ts")).toBe(false);
    expect(isSafeRepositoryPath("src/a\u007f.ts")).toBe(false);
    expect(isSafeRepositoryPath(`src/${"a".repeat(240)}.ts`)).toBe(false);
  });
});

describe("eval manifest parser", () => {
  const manifest = { schemaVersion: 1 as const, suiteId: "primary-v1" as const, cases: ["aa-bb", "cc-dd"] };

  test("parses a sorted unique manifest", () => {
    const result = parseManifestJson(JSON.stringify(manifest));
    expect(result.ok).toBe(true);
  });

  test("rejects duplicate and unsorted case ids", () => {
    const duplicate = parseManifestJson(JSON.stringify({ ...manifest, cases: ["aa-bb", "aa-bb"] }));
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.issues[0]?.message).toContain("duplicate");

    const unsorted = parseManifestJson(JSON.stringify({ ...manifest, cases: ["cc-dd", "aa-bb"] }));
    expect(unsorted.ok).toBe(false);
    if (!unsorted.ok) expect(unsorted.issues[0]?.message).toContain("sorted");
  });

  test("rejects unknown keys and unsupported versions", () => {
    expect(parseManifestJson(JSON.stringify({ ...manifest, extra: true })).ok).toBe(false);
    expect(parseManifestJson(JSON.stringify({ ...manifest, schemaVersion: 2 })).ok).toBe(false);
    expect(parseManifestJson(JSON.stringify({ ...manifest, suiteId: "other" })).ok).toBe(false);
  });

  test("parses an explicit single-category attestation", () => {
    const attested = {
      ...manifest,
      singleCategoryAttestation: { rationale: "The curated sources only contain bug defects." },
    };
    expect(parseManifestJson(JSON.stringify(attested)).ok).toBe(true);
    expect(parseManifestJson(JSON.stringify(manifest)).ok).toBe(true);
  });

  test("rejects a single-category attestation without a rationale", () => {
    expect(parseManifestJson(JSON.stringify({ ...manifest, singleCategoryAttestation: { rationale: "" } })).ok).toBe(
      false,
    );
    expect(parseManifestJson(JSON.stringify({ ...manifest, singleCategoryAttestation: {} })).ok).toBe(false);
    expect(
      parseManifestJson(JSON.stringify({ ...manifest, singleCategoryAttestation: { rationale: "x", extra: true } })).ok,
    ).toBe(false);
  });

  test("rejects a whitespace-only attestation rationale", () => {
    expect(
      parseManifestJson(JSON.stringify({ ...manifest, singleCategoryAttestation: { rationale: " \t\n " } })).ok,
    ).toBe(false);
  });

  test("rejects malformed manifest JSON", () => {
    const result = parseManifestJson("[");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.code).toBe("manifest_invalid_json");
  });
});
