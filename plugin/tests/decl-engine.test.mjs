// 引擎红例（批 A）：条目检测、排序、JSON 安全、两种出口。
// 直接运行：node tests/decl-engine.test.mjs（也供套件包装读取 checks）。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareAccessPoint, isJsonSafe, run, serializeEntries } from "./decl-engine.mjs";

const differ = (decl, live) => {
  const entries = [];
  for (const key of Object.keys(live)) {
    if (!(key in decl)) entries.push({ key, kind: "no-decl", hint: "实况有、声明无" });
  }
  for (const key of Object.keys(decl)) {
    if (!(key in live)) entries.push({ key, kind: "no-live", hint: "声明有、实况无" });
  }
  return entries;
};

const dummy = (decl, live, compare = differ) => ({
  name: "dummy",
  decl,
  live: () => live,
  compare,
});

function tempDir() {
  return mkdtempSync(join(tmpdir(), "decl-engine-test-"));
}

// 红例①：删一条声明 —— live 里有、decl 里没有的那条必须进清单（no-decl）。
async function redExampleOne() {
  const entries = compareAccessPoint(dummy({ a: true }, { a: true, b: true }));
  const hit = entries.find((entry) => entry.key === "b" && entry.kind === "no-decl");
  if (hit === undefined) throw new Error(`期望 no-decl b，实得 ${JSON.stringify(entries)}`);
}

// 红例②：live 漏掉一个 —— decl 里有、实况里没有的那条必须进清单（no-live）。
async function redExampleTwo() {
  const entries = compareAccessPoint(dummy({ a: true, b: true }, { a: true }));
  const hit = entries.find((entry) => entry.key === "b" && entry.kind === "no-live");
  if (hit === undefined) throw new Error(`期望 no-live b，实得 ${JSON.stringify(entries)}`);
}

async function sortedAndStable() {
  const entries = compareAccessPoint(dummy({}, { c: true, a: true, b: true }));
  const keys = entries.map((entry) => entry.key);
  if (keys.join(",") !== "a,b,c") throw new Error(`期望 a,b,c，实得 ${keys.join(",")}`);
  const again = compareAccessPoint(dummy({}, { b: true, c: true, a: true }));
  if (serializeEntries(entries) !== serializeEntries(again)) throw new Error("同树两次序列化不一致");
}

async function rejectsNonJson() {
  const problem = isJsonSafe(new Map([["a", 1]]));
  if (problem === null) throw new Error("Map 应被判为不可 JSON 化");
  let threw = false;
  try {
    compareAccessPoint(
      dummy({}, { a: true }, () => [{ key: "x", kind: "no-decl", decl: new Map([["a", 1]]) }]),
    );
  } catch {
    threw = true;
  }
  if (!threw) throw new Error("条目里带 Map 应抛错");
}

async function reportExitZero() {
  const result = await run({ accessPoints: [dummy({}, { a: true })] });
  if (result.exitCode !== 0) throw new Error(`报告模式应 exit 0，实得 ${result.exitCode}`);
  if (result.total !== 1) throw new Error(`期望 1 条，实得 ${result.total}`);
}

async function enforceExitOne() {
  const result = await run({ accessPoints: [dummy({}, { a: true })], enforce: true });
  if (result.exitCode !== 1) throw new Error(`enforce 差异非空应 exit 1，实得 ${result.exitCode}`);
  const clean = await run({ accessPoints: [dummy({ a: true }, { a: true })], enforce: true });
  if (clean.exitCode !== 0) throw new Error(`enforce 无差异应 exit 0，实得 ${clean.exitCode}`);
}

async function writesReportFile() {
  const dir = tempDir();
  try {
    await run({ accessPoints: [dummy({}, { b: true })], outDir: dir });
    const file = join(dir, "dummy.json");
    if (!existsSync(file)) throw new Error(`期望写出 ${file}`);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0].key !== "b") {
      throw new Error(`落盘内容不对：${JSON.stringify(parsed)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const checks = [
  ["引擎红例①：删一条声明 → 清单出现 no-decl", redExampleOne],
  ["引擎红例②：live 漏掉一个 → 清单出现 no-live", redExampleTwo],
  ["清单按 key 排序且两次序列化一致", sortedAndStable],
  ["条目里的非 JSON 值被拒", rejectsNonJson],
  ["报告模式恒 exit 0", reportExitZero],
  ["enforce 差异非空 exit 1、无差异 exit 0", enforceExitOne],
  ["清单按接入点名落盘", writesReportFile],
];

async function main() {
  let failed = 0;
  for (const [name, fn] of checks) {
    try {
      const result = await fn();
      if (result === false) throw new Error("返回 false");
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}：${error?.message ?? error}`);
    }
  }
  console.log(`\n通过 ${checks.length - failed} 项，失败 ${failed} 项`);
  process.exitCode = failed > 0 ? 1 : 0;
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) await main();
