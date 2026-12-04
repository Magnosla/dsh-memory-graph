// 变异收尾摘要：只有 0 条时容易说错话——用「全部命中」回答一个没人问的问题。
// 单独成模块：既给 mutate-check 用，也能被套件直接断言（不用 spawn 整个 CLI）。
export function mutationSummary(selected) {
  return selected === 0
    ? "本轮没有可跑的变异（改动未落到任何变异目标）。"
    : `${selected} 个变异全部命中各自指定的断言。`;
}

/**
 * 覆盖统计的口径：只认套件断言。
 * 工具自己的自检（mutate-check 里的 check）跑红了也不算覆盖——混进来会让分母失真，
 * 而且同一函数里多条 check 无法按行区分，会退化成「文件:1」这种假定位。
 * @param {{ failures?: string[], baselineNames?: string[] }} input
 */
export function splitCoverage({ failures = [], baselineNames = [] } = {}) {
  const known = new Set(baselineNames);
  const covered = [];
  const stray = [];
  for (const name of failures) {
    if (known.has(name)) covered.push(name);
    else stray.push(name);
  }
  return { covered, stray };
}
