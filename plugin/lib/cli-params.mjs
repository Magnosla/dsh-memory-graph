// CLI 参数表解析的唯一实现（2026-12-08 批 2a）。
//
// 为什么单独成模块：release.mjs 与 sync-docs.mjs 各有一份同名实现，changelog.mjs 的 value()
// 又是第三份且不查缺值——`--notes --date 2026-12-09` 会把 `--date` 写进正文（审计 P2）。
// 同类修法一旦落成「各改一处」就必然再漏一个入口，所以收成一份。
//
// 判据（与 2026-12-04 审计定的一致）：未知参数、重复参数、缺值一律 exit 2；`--` 开头的值算缺值。
export function parseParams(args, { known, usage, flags = new Set() }) {
  const problems = [];
  const seen = new Set();
  const values = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!known.has(token)) {
      problems.push(`不认识的参数：${token}（可用：${[...known].join("、")}）`);
      continue;
    }
    if (seen.has(token)) problems.push(`参数重复：${token}`);
    seen.add(token);
    // 布尔开关（如 --check）不取值：它后面的东西是下一条参数，不是它的值。
    if (flags.has(token)) {
      values.set(token, true);
      continue;
    }
    const value = args[i + 1];
    if (typeof value !== "string" || value.startsWith("--")) {
      problems.push(`${token} 缺值`);
      continue;
    }
    values.set(token, value);
    i += 1;
  }
  if (problems.length > 0) {
    console.error(`${problems.join("\n")}\n\n用法：${usage}`);
    process.exit(2);
  }
  return values;
}
