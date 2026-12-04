// verify 的结论分类（2026-11-22 批 4）：把 selftest 的退出码与 JSON 收成 verify 自己的退出码。
//
//   0 绿          没有失败套件
//   1 断言红      有失败/崩溃的套件（JSON 里 failures 非空）
//   2 工具坏      selftest 跑不起来、JSON 缺失/坏、退出码与 JSON 对不上
//
// 分两类是给 gate 用的：红要修断言，工具坏要修工具，两者不能都记成「测试失败」。
export function classifyOutcome({ status, json, jsonError }) {
  if (jsonError !== null && jsonError !== undefined) return broken(jsonError);
  if (json === null || typeof json !== "object" || !Array.isArray(json.suites)) return broken("selftest 没有写出可用的 JSON");
  const failures = json.suites.reduce((sum, suite) => sum + (Array.isArray(suite?.failures) ? suite.failures.length : 0), 0);
  const crashed = json.suites.filter((suite) => suite?.crashed === true).length;
  if (status === 0 && failures === 0) return { code: 0, kind: "green", message: "" };
  if (status === 1 && failures > 0) return { code: 1, kind: "red", message: `verify：断言红 ${failures} 项（崩溃套件 ${crashed}）` };
  return broken(`退出码 ${status} 与 JSON 对不上（失败 ${failures} 项）`);
}

function broken(message) {
  return { code: 2, kind: "broken", message: `verify 工具坏：${message}` };
}

// 机器可读的结论行（2026-11-22）：退出码会被 shell 管道篡改——`| Select-Object -First N` 会掐掉
// node 并记成 -1，node 往 stderr 写过东西时 pwsh 的 $? 也会变 False。文本行不会被篡改。
// 所以判定同时以一行文本出现：读的人只认它；这一行缺失（被截断）＝「没读到结论」，既不能当绿也不能当红。
export function verdictLine({ code, passed, failed } = {}) {
  const kind = code === 0 ? "green" : code === 1 ? "red" : "tool-bad";
  const counts = Number.isFinite(passed) || Number.isFinite(failed) ? ` passed=${passed ?? 0} failed=${failed ?? 0}` : "";
  return `VERDICT=${kind}${counts}`;
}

// mutate-check 的退出码（2026-11-23 对齐 verify 的原义）：0 绿；1 内容错（有变异没命中指定断言、
// 或有未归因的跨变异冲突——该改的是断言或名单）；2 判不了（任务崩了/工具坏）。
// 2 只留给「读不了/算不出」，别让 gate 往断言红方向查。
export function mutationExitCode({ misses, conflicts, crashed = 0 }) {
  if (crashed > 0) return 2;
  if (misses > 0 || conflicts > 0) return 1;
  return 0;
}
