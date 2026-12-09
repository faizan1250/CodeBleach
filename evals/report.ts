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
 * Both files are staged and renamed, Markdown first: `score.json` only appears
 * after the pair is complete, so its presence never pairs new JSON with stale MD.
 */
export async function writeScoreReport(outDir: string, report: EvalScoreReport): Promise<ScoreReportPaths> {
  await mkdir(outDir, { recursive: true });
  const jsonPath = join(outDir, "score.json");
  const markdownPath = join(outDir, "score.md");
  const suffix = `.tmp.${process.pid}`;
  const jsonTemp = `${jsonPath}${suffix}`;
  const markdownTemp = `${markdownPath}${suffix}`;
  await Promise.all([
    writeFile(jsonTemp, renderScoreReportJson(report), "utf8"),
    writeFile(markdownTemp, renderScoreReportMarkdown(report), "utf8"),
  ]);
  await rename(markdownTemp, markdownPath);
  await rename(jsonTemp, jsonPath);
  return { jsonPath, markdownPath };
}
