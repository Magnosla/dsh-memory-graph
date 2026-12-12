// 统一参数解析（2026-12-12，用户拍板：先让 gate 立起来，后续脚本逐个迁移）。
//
// 契约（零依赖、纯函数）：
//   parseArgs(argv, spec) -> { values, rest, help, errors }
//   spec = {
//     flags: [{ name, type: "string"|"number"|"boolean", required?, default?, values?, repeatable?, inlineOnly? }],
//     positionals: [{ name, required?, rest? }],
//   }
// 支持：--flag、--flag=value、--flag value、`--` 之后全部进 rest、--help（help:true，由调用方打印）。
// 未知 flag 进 errors（带出路句），不静默忽略；必填缺失/类型错/重复也进 errors。
//
// 迁移状态：已迁移 = gate.mjs；未迁移 = 其余脚本（check-injection / release / diary / tables / …）。
// 新脚本必须用本模块；旧脚本逐个迁移，迁移时删掉手写解析，别两套并存。

const isFlagToken = (token) => token.startsWith("--");

/** 参数帮助文本（调用方负责打印；不在这里写 console）。 */
export function helpText(spec = {}) {
  const flags = Array.isArray(spec.flags) ? spec.flags : [];
  const positionals = Array.isArray(spec.positionals) ? spec.positionals : [];
  const parts = [];
  parts.push("可用参数：");
  for (const flag of flags) {
    const shape = flag.type === "boolean" ? "" : "=<值>";
    const notes = [
      flag.required === true ? "必填" : "",
      Array.isArray(flag.values) ? flag.values.join(" | ") : "",
      flag.repeatable === true ? "可重复" : "",
      flag.inlineOnly === true ? "只接受 --name=<值>" : "",
    ].filter((note) => note !== "");
    parts.push(`  --${flag.name}${shape}${notes.length > 0 ? `（${notes.join("；")}）` : ""}`);
  }
  if (positionals.length > 0) {
    parts.push("位置参数：");
    for (const positional of positionals) {
      const notes = [positional.required === true ? "必填" : "可选", positional.rest === true ? "其余全部" : ""]
        .filter((note) => note !== "")
        .join("；");
      parts.push(`  ${positional.name}（${notes}）`);
    }
  }
  if (flags.length === 0 && positionals.length === 0) parts.push("  （无）");
  return parts.join("\n");
}

/**
 * 解析 argv（纯函数）。返回 errors 里是给人看的句子；调用方决定怎么打印/退出。
 * 未知参数一律报错（这是与「静默忽略」的分界）。
 */
export function parseArgs(argv, spec = {}) {
  const flags = Array.isArray(spec.flags) ? spec.flags : [];
  const positionals = Array.isArray(spec.positionals) ? spec.positionals : [];
  const byName = new Map(flags.map((flag) => [flag.name, flag]));
  const values = {};
  for (const flag of flags) {
    if (flag.default !== undefined) values[flag.name] = flag.default;
  }
  const rest = [];
  const errors = [];
  const tokens = Array.isArray(argv) ? argv.map(String) : [];
  const positionalValues = [];
  let help = false;

  const assignPositional = (token) => {
    const at = positionals[positionalValues.length];
    if (at === undefined || at.rest === true) {
      rest.push(token);
      return;
    }
    positionalValues.push(token);
    values[at.name] = token;
  };

  const setFlag = (flag, raw) => {
    let value;
    if (flag.type === "boolean") {
      value = true;
    } else if (raw === undefined) {
      errors.push(`参数 --${flag.name} 需要一个值；用 --help 看用法`);
      return;
    } else if (flag.type === "number") {
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        errors.push(`参数 --${flag.name} 需要数字，收到 ${JSON.stringify(raw)}`);
        return;
      }
      value = num;
    } else {
      value = raw;
    }
    if (Array.isArray(flag.values) && !flag.values.includes(value)) {
      errors.push(`参数 --${flag.name} 只能是 ${flag.values.join(" | ")}，收到 ${JSON.stringify(value)}`);
      return;
    }
    if (flag.repeatable === true) {
      if (!Array.isArray(values[flag.name])) values[flag.name] = [];
      values[flag.name].push(value);
      return;
    }
    if (values[flag.name] !== undefined) {
      errors.push(`参数 --${flag.name} 重复；要多次使用请声明 repeatable`);
      return;
    }
    values[flag.name] = value;
  };

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === "--") {
      rest.push(...tokens.slice(index + 1));
      break;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      break;
    }
    if (!isFlagToken(token)) {
      assignPositional(token);
      index += 1;
      continue;
    }
    const body = token.slice(2);
    if (body === "") {
      errors.push("未知参数 --；用 --help 看可用参数");
      index += 1;
      continue;
    }
    const eq = body.indexOf("=");
    const name = eq < 0 ? body : body.slice(0, eq);
    const inline = eq < 0 ? undefined : body.slice(eq + 1);
    const flag = byName.get(name);
    if (flag === undefined) {
      errors.push(`未知参数 --${name}；用 --help 看可用参数`);
      index += 1;
      continue;
    }
    if (flag.inlineOnly === true && inline === undefined) {
      errors.push(`参数 --${name} 只接受 --${name}=<值> 形式`);
      index += 1;
      continue;
    }
    if (flag.type === "boolean") {
      if (inline !== undefined) {
        errors.push(`参数 --${name} 是开关，不接受值`);
      } else {
        setFlag(flag, undefined);
      }
      index += 1;
      continue;
    }
    if (inline !== undefined) {
      setFlag(flag, inline);
      index += 1;
      continue;
    }
    const next = tokens[index + 1];
    if (next === undefined || (isFlagToken(next) && flag.type !== "number")) {
      setFlag(flag, undefined);
      index += 1;
      continue;
    }
    setFlag(flag, next);
    index += 2;
  }

  for (const positional of positionals) {
    if (positional.rest !== true && positional.required === true && values[positional.name] === undefined) {
      errors.push(`缺少必填参数：${positional.name}`);
    }
  }
  for (const flag of flags) {
    if (flag.required === true && values[flag.name] === undefined) {
      errors.push(`缺少必填参数：--${flag.name}`);
    }
  }

  return { values, rest, help, errors };
}

/**
 * CLI 脚本的轻量壳（2026-12-12）：解析 → --help 打印并 exit 0；errors → 打印 + exit 1；
 * 否则返回值供脚本继续用。位置参数与子命令原样保留（脚本自己分派）。
 */
export function enforceCli(argv, spec, { exit = process.exit, print = console.log, printError = console.error } = {}) {
  const cli = parseArgs(argv, spec);
  if (cli.help) {
    print(helpText(spec));
    exit(0);
  }
  if (cli.errors.length > 0) {
    printError(cli.errors.join("\n"));
    printError("用 --help 看可用参数。");
    exit(1);
  }
  return cli;
}
