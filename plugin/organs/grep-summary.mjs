// grep 结果摘要：结果过大时，全文写系统临时目录，只回一份摘要。
//
// 为什么：grep 的返回是「命中的整行」，代价 = 命中数 × 行宽；一次 219 条命中就能到 5 万字符。
// 结果又是纯的（同样的参数 + 同样的文件 → 同样的结果），所以把全量落到本地、只回摘要，
// 想细看再 read，不会丢不可复现的东西（pwsh 才需要保留 spill，因为重跑不一定一样）。
//
// 摘要包含：总命中行数、宿主截断时「只返回前几条」与已返回部分的条数/文件数、
// 前 20 条（源文件行号）、按文件的命中数与「本地行号范围」（截断时注明仅已返回部分）、
// 本地输出路径。**本地行号指写到本地的那个文件的行号，不是源文件行号**——摘要里会写明。
//
// 注意：宿主 grep 自己在 250 条时就会截断（文本是 "Found 250 of 1206 matches"），
// 这时「完整」是不可能的——摘要必须说明本地只有已返回的那部分。
//
// 阈值：全文 > 10,000 字符 或 命中 > 100 条，任一满足就摘要；否则原样。
// 目录：系统临时目录（不进记忆树，避免被下一次根目录 grep 搜回来）；保留最近 20 份。
import { mkdirSync, readdirSync, rmSync, statSync } from "../lib/fs-kernel.mjs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeText } from "../lib/text-io.mjs";

// 宿主契约：immunity/tables/host-contracts.mjs#HC-4（`Found N of M matches` 头与 `Line N:` 行是宿主渲染文本；
// 宿主改文案会让解析退化成「每个命中行当成一个文件」的假摘要）。
const MATCH_RE = /^Line (\d+): (.*)$/;
const FOUND_RE = /^Found (\d+)(?: of (\d+))? matches?/;
const KEEP_GROUPS = 20;

/**
 * @param {{ dir?: string, now?: () => number, keepFiles?: number, keepMatches?: number,
 *          thresholdChars?: number, thresholdMatches?: number }} [options]
 * @returns {{ parseGrepText: Function, summarize: Function,
 *            thresholds: { chars: number, matches: number }, keepMatches: number }}
 */
export function createGrepSummary({
  dir = join(tmpdir(), "dsh-grep-summary"),
  now = () => Date.now(),
  keepFiles = 20,
  keepMatches = 20,
  thresholdChars = 10_000,
  thresholdMatches = 100,
} = {}) {
  /** 把渲染文本拆成文件与命中；localLine 是在这份文本里的 1-based 行号。 */
  function parseGrepText(text) {
    const lines = String(text).split(/\r?\n/);
    const files = [];
    let total = null;
    let shown = null;
    let current = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (i === 0) {
        const found = FOUND_RE.exec(line);
        if (found !== null) {
          shown = Number(found[1]);
          total = found[2] === undefined ? shown : Number(found[2]);
          continue;
        }
      }
      if (line === "") continue;
      // 宿主的尾注（如 "… could not be saved …"）不是文件，跳过。
      if (line.startsWith("(")) continue;
      const match = MATCH_RE.exec(line);
      if (match !== null) {
        if (current !== null) {
          current.matches.push({ localLine: i + 1, line: Number(match[1]), text: match[2] });
        }
        continue;
      }
      current = { path: line, matches: [] };
      files.push(current);
    }
    const matches = files.flatMap((file) => file.matches);
    return { total: total ?? matches.length, shown: shown ?? matches.length, files, matches, lineCount: lines.length };
  }

  function prune() {
    try {
      const entries = readdirSync(dir)
        .filter((name) => name.startsWith("grep-"))
        .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const entry of entries.slice(keepFiles)) {
        rmSync(join(dir, entry.name), { force: true });
      }
    } catch {
      // 清理失败不影响这次结果。
    }
  }

  /**
   * @param {string} text grep 的渲染文本
   * @returns {{ summary: string, path: string, total: number, files: number, matches: number } | null}
   */
  function summarize(text) {
    const raw = String(text);
    const parsed = parseGrepText(raw);
    // 格式哨兵（2026-12-02）：解析不出任何命中就是宿主渲染格式变了——宁可不摘要，也不发
    // 一份「命中 N 行 / N 个文件、前 0 条」的假摘要（那时每个命中行都被当成一个文件）。
    if (parsed.matches.length === 0 && parsed.files.length > 0) return null;
    if (raw.length <= thresholdChars && parsed.matches.length <= thresholdMatches) return null;
    mkdirSync(dir, { recursive: true });
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
    const path = join(dir, `grep-${stamp}-${randomUUID().slice(0, 8)}.txt`);
    writeText(path, raw);
    prune();

    const truncated = parsed.shown < parsed.total;
    const head = [];
    for (const file of parsed.files) {
      for (const match of file.matches) {
        if (head.length >= keepMatches) break;
        const snippet = match.text.length > 160 ? `${match.text.slice(0, 160)}…` : match.text;
        head.push(`${head.length + 1}. ${file.path}:${match.line} — ${snippet}`);
      }
      if (head.length >= keepMatches) break;
    }
    const ranked = parsed.files
      .filter((file) => file.matches.length > 0)
      .sort((a, b) => b.matches.length - a.matches.length);
    const groups = ranked.slice(0, KEEP_GROUPS).map((file) => {
      const first = file.matches[0].localLine;
      const last = file.matches[file.matches.length - 1].localLine;
      return `- ${file.path}: ${file.matches.length} 行；本地行号 ${first}–${last}`;
    });
    if (ranked.length > KEEP_GROUPS) {
      const rest = ranked.slice(KEEP_GROUPS);
      groups.push(`- …其余 ${rest.length} 个文件（合计 ${rest.reduce((sum, file) => sum + file.matches.length, 0)} 行）略`);
    }
    const lines = [
      truncated
        ? `grep 命中 ${parsed.total} 行（宿主只返回 ${parsed.shown} 条）；已返回部分：${parsed.matches.length} 条 / ${parsed.files.length} 个文件。`
        : `grep 命中 ${parsed.total} 行 / ${parsed.files.length} 个文件；结果较大，已改为摘要。`,
      `本地输出：${path}（共 ${parsed.lineCount} 行${truncated ? "，只是宿主已返回的那部分，不是全部" : ""}；下面「本地行号」指这个文件的行号，不是源文件）`,
      "",
      `前 ${Math.min(keepMatches, parsed.matches.length)} 条命中（源文件行号）：`,
      ...head,
      "",
      truncated ? "按文件（仅已返回部分；命中数；本地行号范围）：" : "按文件（命中数；本地行号范围）：",
      ...groups,
      "",
      `要看全文：read ${path} offset/limit；要更少命中：收窄 pattern/include/path 再搜。`,
    ];
    return { summary: lines.join("\n"), path, total: parsed.total, files: parsed.files.length, matches: parsed.matches.length };
  }

  return { parseGrepText, summarize, thresholds: { chars: thresholdChars, matches: thresholdMatches }, keepMatches };
}
