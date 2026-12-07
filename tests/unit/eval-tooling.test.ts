import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");

async function readJsonRecord(path: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  return asRecord(value, path);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} is not a JSON object`);
  }
  const record: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) record[key] = entry;
  return record;
}

describe("eval tooling wiring", () => {
  test("typechecks and excludes fixture sources", async () => {
    const tsconfig = await readJsonRecord(join(REPO_ROOT, "tsconfig.json"));
    const include = tsconfig["include"];
    expect(Array.isArray(include) ? include : []).toContain("evals/**/*.ts");
    const exclude = tsconfig["exclude"];
    expect(Array.isArray(exclude) ? exclude : []).toContain("evals/cases/**");
  });

  test("lints and formats evals but not fixtures", async () => {
    const biome = await readJsonRecord(join(REPO_ROOT, "biome.json"));
    const files = asRecord(biome["files"], "biome files");
    const includes = files["includes"];
    expect(Array.isArray(includes) ? includes : []).toContain("evals/**/*.ts");
    expect(Array.isArray(includes) ? includes : []).toContain("!evals/cases/**");
  });

  test("exposes the offline validate script", async () => {
    const packageJson = await readJsonRecord(join(REPO_ROOT, "package.json"));
    const scripts = asRecord(packageJson["scripts"], "package scripts");
    expect(scripts["evals:validate"]).toBe("bun evals/validate.ts");
    for (const script of ["lint", "format", "format:check"]) {
      expect(String(scripts[script])).toContain("evals");
    }
  });
});
