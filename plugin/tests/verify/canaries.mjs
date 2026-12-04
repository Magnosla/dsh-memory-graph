// 金丝雀表（2026-11-22）：不属主表、不进变异数；每次跑主表前先验判定器。
// must-kill：把 judge 的命中判定改反 → 必须被判 killed；must-survive：只改注释（行为等价）→ 必须 survived。
// 哈希钉在 tests/self-check.json：这张表被改动而 manifest 没更新时，mutate-check 打「自检代码警告」。
export const CANARIES = [
  {
    name: "C1 金丝雀 must-kill",
    file: "lib/verify/judge.mjs",
    old: "  const hit = failures.some((name) => name === expect);",
    neu: "  const hit = failures.some((name) => name !== expect);",
    expect: "变异判定：只认精确 expect",
    expected: "killed",
  },
  {
    name: "C2 金丝雀 must-survive",
    file: "lib/verify/judge.mjs",
    old: "// 变异判定与金丝雀（2026-11-22）",
    neu: "// 变异判定与金丝雀（2026-11-22，金丝雀）",
    expect: "变异判定：只认精确 expect",
    expected: "survived",
  },
];
