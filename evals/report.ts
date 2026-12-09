import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type EvalScoreReport, renderScoreReportJson, renderScoreReportMarkdown } from "./score.ts";

export interface ScoreReportPaths {
  readonly jsonPath: string;
  readonly markdownPath: string;
}

/**
 * IO boundary for the pure scorer. Writes `score.json` (canonical) and
 * `score.md` under `outDir`; callers own the clock and the output location.
 */
export async function writeScoreReport(outDir: string, report: EvalScoreReport): Promise<ScoreReportPaths> {
  await mkdir(outDir, { recursive: true });
  const jsonPath = join(outDir, "score.json");
  const markdownPath = join(outDir, "score.md");
  const temp = `${jsonPath}.tmp.${process.pid}`;
  await writeFile(temp, renderScoreReportJson(report), "utf8");
  await rename(temp, jsonPath);
  await writeFile(markdownPath, renderScoreReportMarkdown(report), "utf8");
  return { jsonPath, markdownPath };
}
