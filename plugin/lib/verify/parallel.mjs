// 并行 verify 的聚合（2026-12-13）：各套件子进程的 {name, text, json, status, ms} → 一份文本 + JSON + 退出码。
//
// 只做纯聚合：不 spawn、不读盘、不判套件内容。顺序由调用方给的 runs 决定（verify 按 suite-list 顺序传），
// 这样串行/并行的文本顺序一致。工具坏（JSON 缺失/坏、退出码不是 0/1、超时）归 code 2；内容红归 1。
// 崩溃套件不单独改判：它已在 JSON 里 crashed:true 且有 failures，按断言红（1）走。
export function aggregateParallel(runs) {
  const texts = [];
  const suites = [];
  let toolBad = false;
  let crashed = 0;
  for (const run of Array.isArray(runs) ? runs : []) {
    const text = String(run?.text ?? "").trimEnd();
    if (text !== "") texts.push(text);
    const json = run?.json;
    if (json === null || json === undefined || typeof json !== "object" || !Array.isArray(json.suites)) {
      toolBad = true;
      continue;
    }
    if (!Number.isInteger(run?.status) || run.status < 0 || run.status > 1) toolBad = true;
    for (const suite of json.suites) {
      suites.push(suite);
      if (suite?.crashed === true) crashed += 1;
    }
  }
  const failures = suites.reduce((sum, suite) => sum + (Array.isArray(suite?.failures) ? suite.failures.length : 0), 0);
  const code = toolBad ? 2 : failures > 0 ? 1 : 0;
  const text = texts.length === 0 ? "" : `${texts.join("\n")}\n`;
  return { text, json: { suites }, code, crashed };
}
