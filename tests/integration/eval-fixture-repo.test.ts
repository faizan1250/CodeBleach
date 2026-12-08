import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../../src/config/load.ts";
import { runProcess } from "../../src/utils/spawn.ts";
import { materializeFixture, readCaseFixture } from "../../evals/fixture-repo.ts";
import { FIXTURE_LIMITS } from "../../evals/types.ts";

interface FixtureSpec {
  readonly base: Readonly<Record<string, string>>;
  readonly head: Readonly<Record<string, string>>;
}

const ATTR_BASE = "*.ts text eol=lf\n*.crlf.txt text eol=crlf\n*.id.txt ident\n";
const ATTR_HEAD = "*.ts text eol=lf\n*.crlf.txt text eol=crlf\n*.id.txt ident\nsrc/generated.ts -diff\n";
const IGNORE = ".reviewer-cache/\nignored.txt\n";
const CONFIG_BASE = "version: 1\nrules:\n  - id: eval-rule\n    kind: convention\n    text: Base fixture rule.\n";
const CONFIG_HEAD = "version: 1\nrules:\n  - id: eval-rule\n    kind: convention\n    text: Head fixture rule.\n";

const FIXTURE: FixtureSpec = {
  base: {
    ".gitattributes": ATTR_BASE,
    ".gitignore": IGNORE,
    ".reviewer.yml": CONFIG_BASE,
    "ignored.txt": "committed despite ignore\n",
    "notes.id.txt": "before\n",
    "src/app.ts": "export const value = 1;\r\nexport const other = 2;\r\n",
  },
  head: {
    ".gitattributes": ATTR_HEAD,
    ".gitignore": IGNORE,
    ".reviewer.yml": CONFIG_HEAD,
    "ignored.txt": "committed despite ignore\n",
    "notes.crlf.txt": "alpha\nbeta\n",
    "notes.id.txt": "after $Id$\n",
    "src/app.ts": "export const value = 1;\r\nexport const other = 3;\r\n",
    "src/generated.ts": "export const generated = true;\n",
  },
};

// ADR 0047 D3: fixed bytes, paths, identity, and commit dates make these
// commit SHAs OS-independent; a drift means the fixture contract changed.
const EXPECTED_BASE_SHA = "2db07dc847479996a8aeaa76db93557bf0a228ce";
const EXPECTED_HEAD_SHA = "7f3c023de2776380647ba87cf9f30ca90524d0ad";

function specFile(spec: Readonly<Record<string, string>>, path: string): string {
  const value = spec[path];
  if (value === undefined) throw new Error(`fixture spec has no ${path}`);
  return value;
}

async function writeSnapshot(root: string, files: Readonly<Record<string, string | Uint8Array>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function makeCase(spec: FixtureSpec): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "codebleach-eval-case-"));
  await writeSnapshot(join(dir, "base"), spec.base);
  await writeSnapshot(join(dir, "head"), spec.head);
  return {
    dir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function gitBytes(dir: string, args: readonly string[]): Promise<Uint8Array> {
  const result = await runProcess({ cmd: ["git", ...args], cwd: dir });
  return result.stdout;
}

async function gitText(dir: string, args: readonly string[]): Promise<string> {
  return new TextDecoder().decode(await gitBytes(dir, args));
}

async function gitSha(dir: string, args: readonly string[]): Promise<string> {
  return (await gitText(dir, args)).trim();
}

async function isIgnored(dir: string, path: string): Promise<boolean> {
  const result = await runProcess({ cmd: ["git", "check-ignore", "-q", path], cwd: dir }).then(
    () => true,
    () => false,
  );
  return result;
}

async function makeControlRepo(
  spec: FixtureSpec,
  caseId: string,
): Promise<{ dir: string; baseSha: string; headSha: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "codebleach-eval-control-"));
  const git = async (args: readonly string[]): Promise<string> => gitText(dir, args);
  try {
    await git(["init", "--quiet"]);
    for (const [key, value] of [
      ["user.name", "CodeBleach Eval"],
      ["user.email", "eval@codebleach.invalid"],
      ["commit.gpgsign", "false"],
      ["core.autocrlf", "false"],
      ["core.eol", "lf"],
    ] as const) {
      await git(["config", "--local", key, value]);
    }
    await writeSnapshot(dir, spec.base);
    await git(["add", "-A"]);
    await git(["commit", "--quiet", "-m", `eval base ${caseId}`]);
    const baseSha = await gitSha(dir, ["rev-parse", "HEAD"]);

    for (const path of Object.keys(spec.base)) {
      if (!(path in spec.head)) await rm(join(dir, path), { force: true });
    }
    await writeSnapshot(dir, spec.head);
    await git(["add", "-A"]);
    await git(["commit", "--quiet", "-m", `eval head ${caseId}`]);
    const headSha = await gitSha(dir, ["rev-parse", "HEAD"]);

    return {
      dir,
      baseSha,
      headSha,
      cleanup: async () => {
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function canCreateSymlinks(): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), "codebleach-eval-symlink-"));
  try {
    await writeFile(join(dir, "target.txt"), "target\n");
    await symlink("target.txt", join(dir, "link.txt"), "file");
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const SYMLINKS_SUPPORTED = await canCreateSymlinks();
// FIFO creation needs a POSIX host; device nodes additionally need root, so a
// FIFO exercises the same non-regular-file rejection branch.
const FIFO_SUPPORTED = process.platform !== "win32";

const GIT_TEST_TIMEOUT_MS = 30_000;
const FIXTURE_CASE_ID = "fixture-case-001";

async function evalTempRepos(): Promise<string[]> {
  const names = await readdir(tmpdir());
  return names.filter((name) => /^codebleach-eval-(?:support-)?[A-Za-z0-9]{6}$/.test(name));
}

describe("eval fixture materializer", () => {
  test(
    "produces byte-stable commits and preserves fixture bytes",
    async () => {
      const fixture = await makeCase(FIXTURE);
      try {
        const first = await materializeFixture(FIXTURE_CASE_ID, fixture.dir);
        const second = await materializeFixture(FIXTURE_CASE_ID, fixture.dir);
        expect(first.ok).toBe(true);
        expect(second.ok).toBe(true);
        if (!first.ok || !second.ok) return;

        try {
          expect(first.value.baseSha).toMatch(/^[0-9a-f]{40}$/);
          expect(first.value.headSha).toMatch(/^[0-9a-f]{40}$/);
          expect(first.value.baseSha).not.toBe(first.value.headSha);
          expect(second.value.baseSha).toBe(first.value.baseSha);
          expect(second.value.headSha).toBe(first.value.headSha);
          expect(second.value.fixtureHash).toBe(first.value.fixtureHash);

          for (const [path, content] of Object.entries(FIXTURE.base)) {
            const blob = new TextDecoder().decode(
              await gitBytes(first.value.dir, ["cat-file", "blob", `${first.value.baseSha}:${path}`]),
            );
            expect(blob).toBe(content);
          }
          for (const [path, content] of Object.entries(FIXTURE.head)) {
            const blob = new TextDecoder().decode(
              await gitBytes(first.value.dir, ["cat-file", "blob", `${first.value.headSha}:${path}`]),
            );
            expect(blob).toBe(content);
          }

          for (const path of [".gitattributes", ".gitignore", ".reviewer.yml", "ignored.txt"]) {
            expect(await readFile(join(first.value.dir, path), "utf8")).toBe(specFile(FIXTURE.head, path));
          }
          // Blobs stay byte-exact; `eol` and `ident` transform only on checkout.
          expect(await readFile(join(first.value.dir, "src/app.ts"), "utf8")).toBe(
            specFile(FIXTURE.head, "src/app.ts"),
          );
          expect(await readFile(join(first.value.dir, "notes.crlf.txt"), "utf8")).toBe(
            specFile(FIXTURE.head, "notes.crlf.txt").replaceAll("\n", "\r\n"),
          );
          const identDisk = await readFile(join(first.value.dir, "notes.id.txt"), "utf8");
          const identMatch = /^after \$Id: ([0-9a-f]{40}) \$\n$/.exec(identDisk);
          expect(identMatch).not.toBeNull();
          if (identMatch !== null) {
            expect(identMatch[1]).toBe(
              await gitSha(first.value.dir, ["rev-parse", `${first.value.headSha}:notes.id.txt`]),
            );
          }

          const config = await loadConfig(first.value.dir);
          expect(config.ok).toBe(true);
          if (config.ok) {
            expect(config.value.source).toBe("file");
            expect(config.value.config.rules[0]?.text).toBe("Head fixture rule.");
          }
          expect(await isIgnored(first.value.dir, ".reviewer-cache/")).toBe(true);
          expect(await gitSha(first.value.dir, ["rev-parse", "HEAD"])).toBe(first.value.headSha);
          expect(await gitSha(first.value.dir, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
        } finally {
          await first.value.cleanup();
          await second.value.cleanup();
        }
      } finally {
        await fixture.cleanup();
      }
    },
    GIT_TEST_TIMEOUT_MS,
  );

  test(
    "pins the same base and head SHAs on every OS",
    async () => {
      const fixture = await makeCase(FIXTURE);
      try {
        const result = await materializeFixture(FIXTURE_CASE_ID, fixture.dir);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        try {
          expect(result.value.baseSha).toBe(EXPECTED_BASE_SHA);
          expect(result.value.headSha).toBe(EXPECTED_HEAD_SHA);
        } finally {
          await result.value.cleanup();
        }
      } finally {
        await fixture.cleanup();
      }
    },
    GIT_TEST_TIMEOUT_MS,
  );

  test(
    "matches an ordinary git checkout for config, attributes, ignore, and binary diff",
    async () => {
      const fixture = await makeCase(FIXTURE);
      const materialized = await materializeFixture(FIXTURE_CASE_ID, fixture.dir);
      const control = await makeControlRepo(FIXTURE, FIXTURE_CASE_ID);
      try {
        expect(materialized.ok).toBe(true);
        if (!materialized.ok) return;
        for (const path of [".gitattributes", ".gitignore", ".reviewer.yml"]) {
          expect(await readFile(join(materialized.value.dir, path), "utf8")).toBe(
            await readFile(join(control.dir, path), "utf8"),
          );
        }

        const materializedConfig = await loadConfig(materialized.value.dir);
        const controlConfig = await loadConfig(control.dir);
        expect(materializedConfig.ok && controlConfig.ok).toBe(true);
        if (materializedConfig.ok && controlConfig.ok) {
          expect(materializedConfig.value.config.rules).toEqual(controlConfig.value.config.rules);
        }

        expect(await isIgnored(materialized.value.dir, ".reviewer-cache/")).toBe(true);
        expect(await isIgnored(control.dir, ".reviewer-cache/")).toBe(true);
        expect(await isIgnored(materialized.value.dir, "src/generated.ts")).toBe(false);

        const materializedDiff = await gitText(materialized.value.dir, [
          "diff",
          materialized.value.baseSha,
          materialized.value.headSha,
          "--",
          "src/generated.ts",
        ]);
        const controlDiff = await gitText(control.dir, [
          "diff",
          control.baseSha,
          control.headSha,
          "--",
          "src/generated.ts",
        ]);
        expect(materializedDiff).toBe(controlDiff);
        expect(materializedDiff).toContain("Binary files");
      } finally {
        if (materialized.ok) await materialized.value.cleanup();
        await control.cleanup();
        await fixture.cleanup();
      }
    },
    GIT_TEST_TIMEOUT_MS,
  );

  test(
    "removes the temporary repository on cleanup",
    async () => {
      const fixture = await makeCase(FIXTURE);
      try {
        const materialized = await materializeFixture(FIXTURE_CASE_ID, fixture.dir);
        expect(materialized.ok).toBe(true);
        if (!materialized.ok) return;
        await materialized.value.cleanup();
        await expect(readFile(join(materialized.value.dir, ".reviewer.yml"))).rejects.toThrow();
      } finally {
        await fixture.cleanup();
      }
    },
    GIT_TEST_TIMEOUT_MS,
  );

  test(
    "removes the temporary repository when materialization is aborted",
    async () => {
      const fixture = await makeCase(FIXTURE);
      try {
        const before = new Set(await evalTempRepos());
        const controller = new AbortController();
        controller.abort();
        const result = await materializeFixture(FIXTURE_CASE_ID, fixture.dir, { signal: controller.signal });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.issues.map((entry) => entry.code)).toEqual(["fixture_git_failed"]);
        const leftovers = (await evalTempRepos()).filter((name) => !before.has(name));
        expect(leftovers).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    },
    GIT_TEST_TIMEOUT_MS,
  );
});

describe("eval fixture validation", () => {
  test("reports missing base and head directories", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codebleach-eval-case-"));
    try {
      const result = await readCaseFixture(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.issues.map((entry) => entry.code)).toContain("fixture_missing");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects NUL bytes and invalid UTF-8", async () => {
    const nul = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 1;\n" },
    });
    const invalid = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 1;\n" },
    });
    try {
      await writeFile(join(nul.dir, "head", "src/b.ts"), "a\0b");
      const nulResult = await readCaseFixture(nul.dir);
      expect(nulResult.ok).toBe(false);
      if (!nulResult.ok) expect(nulResult.issues.map((entry) => entry.code)).toContain("fixture_binary");

      await writeFile(join(invalid.dir, "head", "src/b.ts"), Buffer.from([0xff, 0xfe, 0xfd]));
      const invalidResult = await readCaseFixture(invalid.dir);
      expect(invalidResult.ok).toBe(false);
      if (!invalidResult.ok) expect(invalidResult.issues.map((entry) => entry.code)).toContain("fixture_binary");
    } finally {
      await nul.cleanup();
      await invalid.cleanup();
    }
  });

  test("rejects oversize files and file-count overflow", async () => {
    const oversize = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 1;\n" },
    });
    const many = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: Object.fromEntries(
        Array.from({ length: FIXTURE_LIMITS.maxFilesPerSide + 1 }, (_, index) => [
          `src/file-${index}.ts`,
          "export {};\n",
        ]),
      ),
    });
    try {
      await writeFile(join(oversize.dir, "head", "src/big.ts"), "x".repeat(FIXTURE_LIMITS.maxBytesPerFile + 1));
      const oversizeResult = await readCaseFixture(oversize.dir);
      expect(oversizeResult.ok).toBe(false);
      if (!oversizeResult.ok) {
        expect(oversizeResult.issues.map((entry) => entry.code)).toContain("fixture_file_too_large");
      }

      const manyResult = await readCaseFixture(many.dir);
      expect(manyResult.ok).toBe(false);
      if (!manyResult.ok) expect(manyResult.issues.map((entry) => entry.code)).toContain("fixture_too_many_files");
    } finally {
      await oversize.cleanup();
      await many.cleanup();
    }
  });

  test("rejects a side that exceeds the byte budget", async () => {
    const fileCount = Math.floor(FIXTURE_LIMITS.maxBytesPerSide / FIXTURE_LIMITS.maxBytesPerFile) + 1;
    const chunk = "x".repeat(FIXTURE_LIMITS.maxBytesPerFile);
    const fixture = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: Object.fromEntries(Array.from({ length: fileCount }, (_, index) => [`src/big-${index}.ts`, chunk])),
    });
    try {
      const result = await readCaseFixture(fixture.dir);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.issues.map((entry) => entry.code)).toContain("fixture_side_too_large");
    } finally {
      await fixture.cleanup();
    }
  });

  test.skipIf(!FIFO_SUPPORTED)("rejects a FIFO entry", async () => {
    const fixture = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    try {
      await runProcess({ cmd: ["mkfifo", join(fixture.dir, "head", "src", "pipe.ts")] });
      const result = await readCaseFixture(fixture.dir);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.issues.map((entry) => entry.code)).toContain("fixture_entry_unsupported");
    } finally {
      await fixture.cleanup();
    }
  });

  test.skipIf(!SYMLINKS_SUPPORTED)("rejects symlinks", async () => {
    const fixture = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 1;\n" },
    });
    try {
      await symlink("a.ts", join(fixture.dir, "head", "src", "link.ts"), "file");
      const result = await readCaseFixture(fixture.dir);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.issues.map((entry) => entry.code)).toContain("fixture_symlink");
    } finally {
      await fixture.cleanup();
    }
  });

  test("rejects a .git entry inside a fixture", async () => {
    const fixture = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    try {
      await mkdir(join(fixture.dir, "head", ".git"), { recursive: true });
      await writeFile(join(fixture.dir, "head", ".git", "config"), "[core]\n");
      const result = await readCaseFixture(fixture.dir);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.issues.map((entry) => entry.code)).toContain("fixture_path_unsafe");
    } finally {
      await fixture.cleanup();
    }
  });

  test("reports identical sides as unchanged", async () => {
    const fixture = await makeCase({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 1;\n" },
    });
    try {
      const result = await readCaseFixture(fixture.dir);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.changedPaths).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });
});
