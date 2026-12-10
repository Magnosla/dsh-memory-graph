// 票键目录与语句命令词：两处 shell 守卫共用的唯一实现
// （rawWorkdirOf / resolvedDirOf / ticketDirOf / commandWords）。
//
// 2026-12-10（P4 · E-01）：mutation-guard 与 pwsh-guard 原来各抄一份这四个函数，两份抄本的
// 文档注释已经漂了。漂移的坏法是静默的：票键里的目录口径不一致，同一条命令换个目录就不再
// 要确认；切词口径不一致，引号内的空白被切开后命令词判定跟着变。只留一份，两边 import。
//
// 不拥有：命令是否危险（那在各自守卫里）、lex 切句（lib/pwsh-guard.mjs）、参数解析（lib/guard-args.mjs）。
// 纯函数，无 IO。层：lib。
import { parseArgs } from "./guard-args.mjs";

/** 命令原文里的 workdir（arguments 可能是对象，也可能是 JSON 字符串）。 */
export function rawWorkdirOf(execution) {
  const args = parseArgs(execution?.arguments);
  return typeof args?.workdir === "string" ? args.workdir : "";
}

/** 注入的同步目录解析；service 不在/抛错都返回空串，不猜。 */
export function resolvedDirOf(execution, resolveDir) {
  try {
    const dir = typeof resolveDir === "function" ? resolveDir(execution) : "";
    return typeof dir === "string" ? dir : "";
  } catch {
    return "";
  }
}

/** 票键里的目录：解析后的目录优先，拿不到就退回 workdir 原值。 */
export function ticketDirOf(execution, resolveDir) {
  const resolved = resolvedDirOf(execution, resolveDir);
  return resolved !== "" ? resolved : rawWorkdirOf(execution);
}

/** 一条语句的命令词：空白切分（引号内的空白不切），引号保留在词上，供程序名/参数/动词判定。 */
export function commandWords(statement) {
  const words = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i];
    if (quote === "") {
      if (ch === "`") {
        current += ch + (statement[i + 1] ?? "");
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current !== "") words.push(current);
        current = "";
        continue;
      }
      current += ch;
      continue;
    }
    current += ch;
    if (ch === quote) quote = "";
  }
  if (current !== "") words.push(current);
  return words;
}
