import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const WORKFLOW_URL = new URL("../../.github/workflows/eval.yml", import.meta.url);
const GATE_STEP = "Check live opt-in, training consent, and API key";
const LIVE_STEP = "Run full live evaluation";
const ENABLED = "steps.consent.outputs.enabled == 'true'";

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

// Top-level YAML block from one key to the next.
function section(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from === -1) throw new Error(`missing section start: ${start}`);
  const to = text.indexOf(end, from + start.length);
  if (to === -1) throw new Error(`missing section end: ${end}`);
  return text.slice(from, to);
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

describe("p8-05 eval workflow", () => {
  test("only a manual dispatch triggers the workflow", async () => {
    const text = await workflow();
    const on = section(text, "\non:\n", "\npermissions:");
    expect(on).toContain("workflow_dispatch:");
    expect(on).not.toContain("push:");
    expect(on).not.toContain("pull_request:");
    expect(on).not.toContain("schedule:");
    expect(on).not.toContain("workflow_call:");
    expect(on).not.toContain("repository_dispatch:");
    expect(on).not.toContain("merge_group:");
    expect(text).not.toContain("pull_request_target");
    expect(text).not.toContain("github.event.pull_request");
  });

  test("declares a boolean run_live opt-in defaulting to false", async () => {
    const text = await workflow();
    const on = section(text, "\non:\n", "\npermissions:");
    expect(on).toContain("run_live:");
    expect(on).toContain("required: true");
    expect(on).toContain("type: boolean");
    expect(on).toContain("default: false");
  });

  test("guards the eval job on a main dispatch", async () => {
    const text = await workflow();
    // Job-level keys sit at 4 spaces; a step-level guard would be deeper.
    const jobGuard = "\n    if: github.ref == 'refs/heads/main'\n";
    const guardAt = text.indexOf(jobGuard);
    expect(guardAt).toBeGreaterThan(-1);
    expect(text.match(/if: github\.ref == 'refs\/heads\/main'/g)).toHaveLength(1);
    expect(guardAt).toBeLessThan(text.indexOf("\n    steps:"));
    expect(text).not.toMatch(/github\.ref\s*!=\s*'refs\/heads\/main'/);
  });

  test("keeps read-only permissions", async () => {
    const text = await workflow();
    const block = section(text, "\npermissions:\n", "\nconcurrency:");
    expect(block).toContain("contents: read");
    // A job-level permissions block would override the workflow-level one.
    expect(text.match(/^[ \t]*permissions:/gm)).toHaveLength(1);
    expect(text).not.toMatch(/^[ \t]+permissions:/m);
    for (const scope of [
      "contents: write",
      "pull-requests:",
      "issues:",
      "checks:",
      "actions:",
      "id-token:",
      "packages:",
      "statuses:",
      "security-events:",
      "deployments:",
    ]) {
      expect(block).not.toContain(scope);
    }
  });

  test("pins every action to a full commit SHA", async () => {
    const text = await workflow();
    expect(text).toContain("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1");
    expect(text).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0");
    expect(text).toContain("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2");
    const uses = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("uses: "));
    expect(uses.length).toBe(3);
    for (const line of uses) expect(line).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    expect(text.match(/uses:[^\n]*@v\d/g)).toBeNull();
  });

  test("checks the live gates before checkout, install, or provider work", async () => {
    const text = await workflow();
    expect(steps(text)[0]?.startsWith(GATE_STEP)).toBe(true);
    const gate = stepBlock(text, GATE_STEP);
    expect(gate).not.toContain("actions/checkout");
    expect(gate).not.toContain("bun install");
    expect(gate).not.toContain("evals/run.ts");
    const gateAt = text.indexOf(`- name: ${GATE_STEP}`);
    for (const later of ["- name: Checkout main", "- name: Install dependencies", `- name: ${LIVE_STEP}`]) {
      expect(gateAt).toBeLessThan(text.indexOf(later));
    }
  });

  test("requires the dispatch opt-in, exact consent, and key in one gate", async () => {
    const text = await workflow();
    const gate = stepBlock(text, GATE_STEP);
    expect(gate).toContain(`RUN_LIVE: ${expr("inputs.run_live")}`);
    expect(gate).toContain(`OPENCODE_API_KEY: ${expr("secrets.OPENCODE_API_KEY")}`);
    expect(gate).toContain(`TRAINING_CONSENT: ${expr("vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING")}`);
    const script = shellScript(text, GATE_STEP);
    expect(script).toContain('if [ "$RUN_LIVE" != "true" ]; then');
    expect(script).toContain('if [ "$TRAINING_CONSENT" != "true" ]; then');
    // Negated exact-match comparison is the only consent test; no case
    // folding, trimming, or boolean coercion that would accept "True" or "1".
    expect(script).not.toMatch(/toLowerCase|toUpperCase|--ignore-case|tr '\[:upper:\]'/);
    for (const value of ['"True"', '"1"', '"false"', '"yes"', '"TRUE"']) {
      expect(script).not.toContain(value);
    }
  });

  test('enables only when every gate is exactly "true"', async () => {
    const script = shellScript(await workflow(), GATE_STEP);
    const acceptAt = script.indexOf("enabled=true");
    expect(script).toContain(ZERO_REASONS);
    expect(acceptAt).toBeGreaterThan(script.indexOf(ZERO_REASONS));
    expect(script.indexOf("enabled=false")).toBeGreaterThan(acceptAt);
  });

  test("skips successfully with every reason in the job summary", async () => {
    const script = shellScript(await workflow(), GATE_STEP);
    expect(script).toContain('-z "$RUN_LIVE"');
    expect(script).toContain("run_live is unset; expected true");
    expect(script).toContain('-z "$TRAINING_CONSENT"');
    expect(script).toContain("CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING is unset; expected the exact value true");
    expect(script).toContain('-z "$OPENCODE_API_KEY"');
    expect(script).toContain("OPENCODE_API_KEY secret is unset");
    expect(script).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(script).toContain(REASON_LOOP);
    expect(script).toContain('echo "- Reason: $reason" >> "$GITHUB_STEP_SUMMARY"');
    expect(script).toContain("Live evaluation skipped: no checkout, install, provider call, or publish ran.");
    expect(script).toContain("exit 0");
    expect(script).not.toContain("exit 1");
  });

  test("passes the operator's consent value and never hard-codes it", async () => {
    const text = await workflow();
    const live = stepBlock(text, LIVE_STEP);
    expect(live).toContain(
      `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING: ${expr("vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING")}`,
    );
    expect(live).toContain(`OPENCODE_API_KEY: ${expr("secrets.OPENCODE_API_KEY")}`);
    expect(text).not.toMatch(/CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING:\s*"?true"?/);
    expect(text).not.toContain("secrets.GITHUB_TOKEN");
    expect(text).not.toContain("GITHUB_TOKEN");
    expect(text).not.toContain("--publish");
  });

  test("gates every privileged step on the consent decision", async () => {
    const text = await workflow();
    const privileged = steps(text).filter(
      (step) => !step.startsWith(GATE_STEP) && (step.includes("uses: ") || step.includes("run: ")),
    );
    expect(privileged.length).toBe(5);
    for (const step of privileged) expect(step).toContain(ENABLED);
  });

  test("runs the full corpus through the guarded live mode", async () => {
    const text = await workflow();
    const script = shellScript(text, LIVE_STEP);
    expect(script).toContain("bun --no-env-file evals/run.ts live --allow-live");
    expect(script).toContain('--run-id "$RUN_ID"');
    expect(script).not.toContain("--case");
    expect(script).not.toContain("--max-cases");
    expect(script).not.toContain("--convention-advisory");
    expect(script).not.toContain("--no-llm");
    expect(text).toContain(`RUN_ID: dispatch-${expr("github.run_id")}-${expr("github.run_attempt")}`);
  });

  test("uploads only the aggregate report", async () => {
    const text = await workflow();
    const upload = stepBlock(text, "Upload aggregate report");
    expect(upload).toContain(`evals/reports/${expr("env.RUN_ID")}/report.json`);
    expect(upload).toContain(`evals/reports/${expr("env.RUN_ID")}/report.md`);
    expect(upload).toContain("path: |");
    expect(upload).not.toMatch(/path: evals\/reports/);
    expect(upload).not.toContain("run.json");
    expect(upload).not.toContain("case-result.json");
    expect(upload).not.toContain("cases/");
    expect(upload).toContain("retention-days: 7");
    expect(upload).toContain("if-no-files-found: error");
    expect(upload).toContain(ENABLED);
  });

  test("makes the artifact name unique per workflow attempt", async () => {
    const upload = stepBlock(await workflow(), "Upload aggregate report");
    expect(upload).toContain(`name: codebleach-eval-${expr("github.run_id")}-${expr("github.run_attempt")}`);
  });

  test("bounds runtime, concurrency, and checkout history", async () => {
    const text = await workflow();
    expect(text).toContain("timeout-minutes: 360");
    expect(text).toContain("group: codebleach-eval");
    expect(text).toContain("cancel-in-progress: false");
    expect(text).toContain("fetch-depth: 1");
    expect(text).not.toContain("fetch-depth: 0");
    expect(text).toContain("persist-credentials: false");
  });

  test("documents both gates and the aggregate-only rule", async () => {
    const text = await workflow();
    expect(text).toContain("Two independent gates");
    expect(text).toContain("Aggregate-only artifact");
    expect(text).toContain("separate OpenCode workspace training-data toggle");
  });
});
