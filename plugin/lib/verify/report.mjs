// selftest 的结构化双写（2026-11-22 批 3）：把每个套件的运行结果汇总成 JSON。
//
// 文本输出不变；--json=<path> 只是把同一批结果另存一份，供 verify 接管后的归因读取。
// 崩溃的套件也要落条目：crashed:true——缺了它，JSON 会把「崩了」和「没跑」混成同一种缺席。
// 汇总必须忠实：passed/failures 原样带出，不在这里做判定（判定留给调用方）。
export function summarizeSuites(runs) {
  return {
    suites: runs.map((run) => ({
      name: run.name,
      passed: run.passed,
      failures: [...run.failures],
      crashed: run.crashed === true,
      ms: typeof run.ms === "number" ? run.ms : 0,
    })),
  };
}
