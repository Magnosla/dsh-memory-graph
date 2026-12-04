// 变异判定与金丝雀（2026-11-22）：验证器的两个结论都在这里，才能被变异钉住。
//
// judgeCapture：一条变异的失败断言里有没有它的 expect。只认精确名字（大小写、内容），
// 写反或放宽都会在这里红——不能让 tests/ 里的自报结论当裁决（2026-11-22 判据讨论）。

export function judgeCapture({ failures, expect }) {
  const hit = failures.some((name) => name === expect);
  const others = failures.filter((name) => name !== expect);
  return { hit, others };
}

// shouldStop：--fail-fast 的停止条件。未命中直接停。
// 2026-11-23：跨变异冲突降为提示之后，「命中但带冲突也停」这条不再成立——只剩未命中这一条。
export function shouldStop({ result }) {
  if (result === undefined || result === null) return false;
  return result.hit === false;
}

// judgeCanary：验证器自己的阳性/阴性对照。must-kill 必须命中，must-survive 必须不命中。
// 它抓的是「判定恒真/恒假」——那种情况下主表会全绿而 gate 照样绿。
export function judgeCanary({ expected, hit }) {
  if (expected === "killed") return { ok: hit === true };
  if (expected === "survived") return { ok: hit === false };
  return { ok: false };
}

// judgeAlive：判定器活性（2026-11-26）。默认链路不跑变异，但判定器还能不能分辨真/假
// 必须被毫秒级核一次——判定恒真/恒假时，主表与金丝雀都会一起假绿。
// 只核两个真伪谓词：精确命中、正反对照。
export function judgeAlive() {
  return (
    judgeCapture({ failures: ["甲"], expect: "甲" }).hit === true &&
    judgeCapture({ failures: ["乙"], expect: "甲" }).hit === false &&
    judgeCanary({ expected: "killed", hit: true }).ok === true &&
    judgeCanary({ expected: "survived", hit: false }).ok === true
  );
}
