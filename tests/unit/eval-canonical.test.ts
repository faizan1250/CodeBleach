import { describe, expect, test } from "bun:test";
import { canonicalJson, fixtureContentHash, sha256Hex, type FixtureFileDigest } from "../../evals/canonical.ts";

const A: FixtureFileDigest = { path: "src/a.ts", bytes: 3, sha256: sha256Hex("aaa") };
const B: FixtureFileDigest = { path: "src/b.ts", bytes: 3, sha256: sha256Hex("bbb") };

describe("canonical JSON", () => {
  test("sorts keys recursively and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
    expect(canonicalJson([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]');
  });

  test("drops undefined object entries and rejects non-finite numbers", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow("finite numbers");
  });

  test("hashes bytes and text identically", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
  });
});

describe("fixture content hash", () => {
  test("is independent of input order", () => {
    expect(fixtureContentHash([B, A], [])).toBe(fixtureContentHash([A, B], []));
  });

  test("covers both sides and every digest field", () => {
    const baseline = fixtureContentHash([A], [B]);
    expect(fixtureContentHash([], [B])).not.toBe(baseline);
    expect(fixtureContentHash([A], [{ ...B, bytes: 4 }])).not.toBe(baseline);
    expect(fixtureContentHash([A], [{ ...B, sha256: sha256Hex("ccc") }])).not.toBe(baseline);
  });
});
