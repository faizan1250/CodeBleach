import { createHash } from "node:crypto";

// ADR 0047 D4: recursively sorted object keys, array order preserved, no
// insignificant whitespace, UTF-8 bytes, finite numbers only.

export interface FixtureFileDigest {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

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

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function byPath(left: FixtureFileDigest, right: FixtureFileDigest): number {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function sortedDigests(files: readonly FixtureFileDigest[]): FixtureFileDigest[] {
  return [...files].sort(byPath).map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 }));
}

export function fixtureContentHash(base: readonly FixtureFileDigest[], head: readonly FixtureFileDigest[]): string {
  return sha256Hex(canonicalJson({ base: sortedDigests(base), head: sortedDigests(head) }));
}
