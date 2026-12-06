import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const WORKFLOW_URL = new URL("../../.github/workflows/review.yml", import.meta.url);
const README_URL = new URL("../../README.md", import.meta.url);
const SMOKE_URL = new URL("../../docs/disposable-pr-smoke.md", import.meta.url);
const GATE_STEP = "Check training consent and API key";

// GitHub Actions expression without tripping noTemplateCurlyInString.
function expr(name: string): string {
  return ["$", "{{ ", name, " }}"].join("");
}

// Shell predicates assembled from fragments to keep noTemplateCurlyInString quiet.
const REASONS_COUNT = ["$", "{#reasons[@]}"].join("");
const ZERO_REASONS = `if [ ${REASONS_COUNT} -eq 0 ]; then`;
const REASONS_ALL = ["$", "{reasons[@]}"].join("");
const REASON_LOOP = `for reason in "${REASONS_ALL}"; do`;

async function workflow(): Promise<string> {
  return readFile(WORKFLOW_URL, "utf8");
}

// One step block: from its "- name:" marker to the next step marker.
function stepBlock(text: string, name: string): string {
  const start = text.indexOf(`- name: ${name}`);
  if (start === -1) throw new Error(`missing step: ${name}`);
  const rest = text.slice(start);
  const nextStep = rest.indexOf("\n      - name:", 1);
  return nextStep === -1 ? rest : rest.slice(0, nextStep);
}

// De-indented shell body of a step's "run: |" block.
function shellScript(text: string, name: string): string {
  const block = stepBlock(text, name);
  const start = block.indexOf("run: |");
  if (start === -1) throw new Error(`step has no shell block: ${name}`);
  return block
    .slice(start)
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .join("\n");
}

function steps(text: string): string[] {
  return text.split("\n      - name: ").slice(1);
}

describe("p7-05 review workflow", () => {
  test("triggers on PR open/sync/reopen only", async () => {
    const text = await workflow();
    expect(text).toContain("pull_request:");
    expect(text).toContain("types: [opened, synchronize, reopened]");
    expect(text).not.toContain("pull_request_target");
  });

  test("keeps least-privilege permissions", async () => {
    const text = await workflow();
    expect(text).toContain("contents: read");
    expect(text).toContain("pull-requests: write");
    expect(text).not.toContain("contents: write");
    expect(text).not.toContain("issues: write");
    expect(text).not.toContain("checks: write");
    expect(text).not.toContain("actions: write");
  });

  test("skips fork and Dependabot PRs before any secret use", async () => {
    const text = await workflow();
    expect(text).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(text).toContain("github.event.pull_request.user.login != 'dependabot[bot]'");
    expect(text).toContain("github.actor != 'dependabot[bot]'");
  });

  test("pins every action to a full commit SHA, no floating tags", async () => {
    const text = await workflow();
    expect(text).toContain("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1");
    expect(text).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0");
    expect(text).toContain("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2");
    expect(text.match(/uses:[^\n]*@v\d/g)).toBeNull();
  });

  test("checks out the trusted base and never executes PR-head code", async () => {
    const text = await workflow();
    expect(text).toContain(`ref: ${expr("github.event.pull_request.base.sha")}`);
    expect(text).toContain("fetch-depth: 0");
    expect(text).toContain("persist-credentials: false");
    expect(text).toContain("bun install --frozen-lockfile");
    expect(text).toContain("bun-version-file: .bun-version");
  });

  test("reads training consent from the repository variable, not a constant", async () => {
    const text = await workflow();
    const gate = stepBlock(text, GATE_STEP);
    expect(gate).toContain(`TRAINING_CONSENT: ${expr("vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING")}`);
    // Never hard-code consent anywhere, and hand the CLI the operator's value.
    expect(text).not.toContain('CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING: "true"');
    expect(stepBlock(text, "Run CodeBleach review and publish")).toContain(
      `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING: ${expr("vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING")}`,
    );
  });

  test('enables only the exact string "true"', async () => {
    const text = await workflow();
    const script = shellScript(text, GATE_STEP);
    // Negated exact-match comparison is the only consent test; no case
    // folding, trimming, or boolean coercion that would accept "True" or "1".
    expect(script).toContain('if [ "$TRAINING_CONSENT" != "true" ]; then');
    expect(script).not.toMatch(/toLowerCase|toUpperCase|--ignore-case|tr '\[:upper:\]'/);
    for (const value of ['"True"', '"1"', '"false"', '"yes"', '"TRUE"']) {
      expect(script).not.toContain(value);
    }
    const acceptAt = script.indexOf("enabled=true");
    expect(script).toContain(ZERO_REASONS);
    expect(acceptAt).toBeGreaterThan(script.indexOf(ZERO_REASONS));
    expect(script.indexOf("enabled=false")).toBeGreaterThan(acceptAt);
  });

  test("skips when the repository variable is missing or empty", async () => {
    const text = await workflow();
    const script = shellScript(text, GATE_STEP);
    expect(script).toContain('-z "$TRAINING_CONSENT"');
    expect(script).toContain("CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING is unset; expected the exact value true");
    expect(script).toContain("enabled=false");
  });

  test("skips when the API key is missing or empty", async () => {
    const text = await workflow();
    const script = shellScript(text, GATE_STEP);
    expect(script).toContain('-z "$OPENCODE_API_KEY"');
    expect(script).toContain("OPENCODE_API_KEY secret is unset");
    // Both conditions feed the same gate, so either one alone blocks a run.
    expect(script).toContain("reasons+=(");
    expect(script).toContain(ZERO_REASONS);
  });

  test("records every skip reason in the job summary and exits 0", async () => {
    const text = await workflow();
    const script = shellScript(text, GATE_STEP);
    expect(script).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(script).toContain(REASON_LOOP);
    expect(script).toContain('echo "- Reason: $reason" >> "$GITHUB_STEP_SUMMARY"');
    expect(script).toContain("Live review skipped: no checkout, install, provider call, or publish ran.");
    expect(script).toContain("exit 0");
    expect(script).not.toContain("exit 1");
  });

  test("gates every privileged step behind consent plus key", async () => {
    const text = await workflow();
    const privileged = steps(text).filter(
      (step) => !step.startsWith(GATE_STEP) && (step.includes("uses: ") || step.includes("run: ")),
    );
    expect(privileged.length).toBe(7);
    for (const step of privileged) {
      expect(step).toContain("steps.consent.outputs.enabled == 'true'");
    }
    // Gate itself: consumes the key but runs before consent is established,
    // and performs no checkout, install, provider, or publish work.
    const gate = stepBlock(text, GATE_STEP);
    expect(gate).not.toContain("actions/checkout");
    expect(gate).not.toContain("bun install");
    expect(gate).not.toContain("bun run src/cli");
  });

  test("passes live secrets only to gated steps", async () => {
    const text = await workflow();
    for (const name of [
      `GITHUB_TOKEN: ${expr("secrets.GITHUB_TOKEN")}`,
      `OPENCODE_API_KEY: ${expr("secrets.OPENCODE_API_KEY")}`,
      `GITHUB_REPOSITORY: ${expr("github.repository")}`,
      `CODEBLEACH_PR_NUMBER: ${expr("github.event.pull_request.number")}`,
      `CODEBLEACH_BASE_SHA: ${expr("github.event.pull_request.base.sha")}`,
      `CODEBLEACH_HEAD_SHA: ${expr("github.event.pull_request.head.sha")}`,
    ]) {
      expect(text).toContain(name);
    }
    expect(text.match(/secrets\.GITHUB_TOKEN/g)?.length).toBe(1);
    // Key gate step reads the secret to decide skip vs run; the review step consumes it.
    expect(text.match(/secrets\.OPENCODE_API_KEY/g)?.length).toBe(2);
  });

  test("runs live publish with bounded runtime, concurrency, and artifact", async () => {
    const text = await workflow();
    expect(text).not.toContain("--dry-run");
    expect(text).not.toContain("convention-advisory");
    expect(text).toContain("timeout-minutes: 25");
    expect(text).toContain(`group: codebleach-pr-${expr("github.event.pull_request.number")}`);
    expect(text).toContain("cancel-in-progress: true");
    expect(text).toContain("path: .reviewer-out/");
    expect(text).toContain("retention-days: 7");
    expect(text).toContain("if: always()");
  });

  test("falls back to the pull refspec when raw SHA fetch fails", async () => {
    const text = await workflow();
    expect(text).toContain("PR_NUMBER=");
    expect(text).toContain(expr("github.event.pull_request.number"));
    expect(text).toContain(["pull/", "{PR_NUMBER}/head"].join("$"));
    expect(text).toContain('git fetch --no-tags --depth=1 origin "$HEAD_SHA" || git fetch');
  });

  test("publishes an always-run job summary without secrets", async () => {
    const text = await workflow();
    expect(text).toContain("Publish job summary");
    expect(text).toContain("always() && steps.consent.outputs.enabled == 'true'");
    expect(text).toContain("bun run scripts/job-summary.ts --artifact .reviewer-out/run.json");
    expect(text).not.toContain("continue-on-error");
  });

  test("real review errors still fail the job", async () => {
    const text = await workflow();
    expect(text).not.toContain("continue-on-error");
    expect(text).toContain("Run CodeBleach review and publish");
  });

  test("documents repository consent as independent of the workspace toggle", async () => {
    const [readme, smoke] = await Promise.all([readFile(README_URL, "utf8"), readFile(SMOKE_URL, "utf8")]);
    expect(readme).toContain("workspace training-data toggle");
    expect(smoke).toContain("does not replace the OpenCode workspace training-data toggle");
  });
});
