// gate 的「怎么报」：静态核 expect 名、跑 selftest 步、覆盖行、失败行、变异失败要点。
//
// 2026-12-02 从 gate.mjs 拆出：这些函数只回答「红了怎么告诉人」，与「这轮该跑哪些检查」无关。
// gate.mjs 保留 createGate（选检查 + 跑 + 汇总）、writeFailureDigest（要写盘，lib 不准写）、
// autoReloadNote（重载链路）与 CLI 段，并对这里转发导出——既有的
// `import { coverageLine, … } from "./gate.mjs"` 不用改。
//
// 分工不变：控制台 = 哪红；失败摘要文件 = 为什么红。

import { closeSync, openSync } from "./fs-kernel.mjs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readText } from "./text-io.mjs";
import { catalog } from "./verify/catalog.mjs";
import { mutationObjects, parseMutationTable } from "./mutation-table.mjs";
import { expectProblems } from "./verify/expects.mjs";
import { literalCheckNames } from "./check-names.mjs";
import { MUTATION_TIMEOUT_MS, VERIFY_TIMEOUT_MS, timedOut } from "./verify/timeouts.mjs";

/** 静态核变异 expect 名：默认链路不跑变异时，写错名（或断言被改名）无人发现。只核「名字真实存在」。 */

/** 静态核变异 expect 名：默认链路不跑变异时，写错名（或断言被改名）无人发现。只核「名字真实存在」。 */
export function expectNameProblems(pluginDir, selftestOutPath) {
  let table;
  try {
    table = readText(join(pluginDir, "immunity", "tables", "mutations.mjs"));
  } catch {
    return []; // 没有变异表（夹具/副本）：没有可核的东西，不是漂移。
  }
  const objects = mutationObjects(table);
  // 2026-12-10（E-19）：解析只走 mutation-table.parseMutationTable（它内部就是同一套括号配平扫描，
  // 坏对象跳过）。这里再手写一遍 JSON.parse 循环＝第二处实现：一行两条、坏行处理都会分家。
  // 保留 objects 计数是为了下面的「解析不出」哨兵——格式漂移不能静默变绿。
  const mutations = parseMutationTable(table);
  // 2026-12-02（C-9）：没有哨兵时，格式一漂移就解析出 0 条，这道闸返回空 = 静默变绿。
  if (objects.length > 0 && mutations.length !== objects.length) {
    return [`变异表解析不出：${objects.length} 个像变异对象的块，只解析出 ${mutations.length} 条（格式漂移会让 expect 核对静默失效）`];
  }
  // 起点标记漂移（`{"name": "M…"` 多个空格）时 objects 为空、上一道哨兵不成立 → 静默绿（2026-12-04）。
  // 2026-12-05（M-10）：正则原先写 `\bname\s*:`——真表里键是带引号的 `"name"`，于是恒数出 0 个锚点，
  // `anchors > 0` 的哨兵整段失效（格式漂移时静默绿）。必须与 mutationObjects 的起点标记同形。
  const anchors = (table.match(/"name"\s*:\s*"M\d+/g) ?? []).length;
  if (anchors > 0 && objects.length !== anchors) {
    return [`变异表起点标记漂移：${anchors} 个 name 字段只识别出 ${objects.length} 个对象（格式漂移会让 expect 核对静默失效）`];
  }
  // 2026-12-10（GA-3）：读不到/解不出 ≠ 一条 expect 都不存在。返回一条自成一体的「清单读不到」，
  // 不再拿空清单去 expectProblems 逐条判「不存在」——那会把真因说成断言改名（且 gate 红得没方向）。
  // 没有变异条目时没有名字要核：空清单不是问题（夹具/副本里常见），别把它变成 gate 的失败。
  // 2026-12-12（§L 前置 5）：断言名 = tests/suites 直接 check("…") 的字面量 ∪ 本次 selftest 输出里的已知断言名。
  // 前者覆盖选跑没执行到的直接断言；后者覆盖「名字放在表/循环里传给 check(name)」的形态——那些名字虽是真字面量，
  // 但不在 check( 的相邻位置，单看静态扫描会漏。输出缺失时只用字面量集，不报「读不到」。
  const literalNames = literalCheckNames(pluginDir);
  const assertions = new Set(literalNames);
  try {
    for (const name of catalog({ selftestText: readText(selftestOutPath) }).assertions) assertions.add(name);
  } catch {
    // 输出不可用（夹具/选跑）：静态字面量集仍然有效；不把「没输出」判成断言改名。
  }
  if (assertions.size === 0 && mutations.length > 0) {
    return [`断言清单是空的（tests/suites 静态扫描 + selftest 输出都取不到名字）：变异 expect 名本回合核不了`];
  }
  return expectProblems({ mutations, assertions: [...assertions] });
}

export function defaultRun(pluginDir) {
  // DSH_GATE=1：子进程（mutate-check）据此在报表里写 via=gate。手跑的报表 via=hand，不进 tables 的门。
  return (command, args, capturePath) => {
    // 输出走文件而不是管道：沙箱下 stdio:"pipe" 可能开不出命名管道而 EPERM。
    const env = { ...process.env, DSH_GATE: "1" };
    // 超时（2026-12-02，M-10①）：verify 与变异两步都设上限，挂死就不再是永久挂。
    // 变异天然慢（全表约 90 s），所以按脚本名分档，别用一个阈值同时管两步。
    const timeout = String(args[0] ?? "").endsWith("mutate-check.mjs") ? MUTATION_TIMEOUT_MS : VERIFY_TIMEOUT_MS;
    const settle = (result) => {
      if (timedOut(result)) {
        console.error(`!! 超时：${args[0]} 跑了 ${timeout} ms 被掐掉（按工具坏处理，不是断言红）`);
        return 2;
      }
      return result.status ?? 1;
    };
    if (capturePath === undefined) {
      return settle(spawnSync(process.execPath, args, { cwd: pluginDir, stdio: "inherit", env, timeout }));
    }
    const fd = openSync(capturePath, "w");
    try {
      return settle(spawnSync(process.execPath, args, { cwd: pluginDir, stdio: ["ignore", fd, fd], env, timeout }));
    } finally {
      closeSync(fd);
    }
  };
}

/**
 * 跑 selftest 并把输出落到 outPath；红时控制台只回「索引」：哪些套件红、哪几条断言、汇总行。
 * 详情（期望/实际、临时路径）进 `writeFailureDigest` 的失败摘要文件——控制台与文件分工：
 *   控制台 = 哪红；文件 = 为什么红。之前把两者混在一起，34 条 FAIL 详情让 3.3k 字符的输出
 *   里 70% 是重复的临时路径与协议文本（2026-12-01 实测）。
 * 认不出的输出形状原样回显：宁可多，不可吞。`log` 可注入，测试用它接住回显。
 */
export function runSelftestStep({ run, selftestPath, outPath, extraArgs = [], log = console.log }) {
  const status = run("verify", [selftestPath, ...extraArgs], outPath);
  if (status !== 0) {
    // exit 2 是 verify 自己坏了（跑不起来 / JSON 缺失 / 退出码与 JSON 对不上），不是断言红：分开说。
    if (status === 2) log("!! verify 工具坏（exit 2）：先修 verify/selftest，别当断言失败修。");
    try {
      const text = readText(outPath);
      const groups = new Map();
      const summaries = [];
      let current = "";
      for (const line of text.split(/\r?\n/)) {
        if (/^== /.test(line)) {
          current = line;
          continue;
        }
        if (/^\s*(FAIL|CRASH)\b/.test(line)) {
          const name = line.trim().replace(/^(FAIL|CRASH)\s*/, "").split(" — ")[0];
          const key = current || "（未归套件）";
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(name);
          continue;
        }
        if (/^通过 \d+ 项/.test(line)) summaries.push(line);
      }
      const total = [...groups.values()].reduce((n, names) => n + names.length, 0);
      if (total > 0) {
        log(`!! selftest 红：${total} 条断言失败，详情见失败摘要文件`);
        for (const [suite, names] of groups) {
          log(suite);
          for (const name of names) log(`  ${name}`);
        }
        for (const line of summaries) log(line);
      } else {
        // 没有可识别的 FAIL/CRASH：形状变了，别把真信息吞掉。
        log(text);
      }
    } catch {
      log("（selftest 输出文件读不到，细节缺失）");
    }
    return false;
  }
  return true;
}

/**
 * 覆盖行：早退路径的 mutation 可能是 undefined（不是 null），只判 null 会抛 TypeError（外部清单 #4）。
 */
export function coverageLine(result) {
  if (result.mutation == null) {
    const ranMutation = Array.isArray(result.ran) && result.ran.some((step) => step === "mutation:changed" || step === "mutation:resume");
    return ranMutation ? "变异：跑了但没留下报表" : "变异：按需（--mutation）";
  }
  return `变异：选中 ${result.mutation.selected}/${result.mutation.total}（${result.mutation.full ? "全表" : "块"}）`;
}

/**
 * 变异失败要点：完整 stdout 可能被截断或被管道过滤，摘要把「失败变异名」与工具级问题留下来。
 * 两类行：`- M…`（每条失败变异的摘要行）与 `!!` 块（预检失败、工具坏等错误块）——
 * `!!` 块的意思在下一行，所以一直收到空行为止。空数组表示「输出里没有这两类行」，不是「没失败」。
 */
export function failureLines(text) {
  const out = [];
  let inBlock = false;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (/^!!/.test(line)) {
      out.push(line);
      inBlock = true;
      continue;
    }
    // 2026-12-02（T-3）：⚠ 行（如金丝雀表哈希漂移）原先只在 stdout，gate 的失败摘要与红时回显
    // 都抽不到它，等于唯一日常入口看不见。
    if (/^⚠/.test(line)) {
      out.push(line);
      continue;
    }
    if (/^- M/.test(line)) {
      out.push(line);
      continue;
    }
    if (inBlock) {
      if (line.trim() === "") inBlock = false;
      else out.push(line);
    }
  }
  return out;
}

/**
 * 报表里还没跑的条目数（2026-11-23）：--fail-fast 停在第一条红时，报表只有前半截。
 * 读失败/没有 results 都算 0（那不是「没跑完」，是「没有报表」）。
 */
export function unrunCount(reportPath) {
  try {
    const report = JSON.parse(readText(reportPath));
    if (!Array.isArray(report.results)) return 0;
    return report.results.filter((result) => result?.ran !== true).length;
  } catch {
    return 0;
  }
}

export function mutationFailureLines(path) {
  try {
    return failureLines(readText(path));
  } catch {
    return [];
  }
}
