// 断言与变异清单的单一可见处（2026-11-22 批 2）：把 selftest 文本解析成断言名与「期望名 → suite」。
//
// 文本格式从这一批起是显式契约：`== <suite>` 开一个套件，断言行是 `  ok  <名字>` 或 `  FAIL  <名字>`，
// 名字之后 ` — ` 起是明细（名字里没有 em dash，所以截掉是安全的）。解析规则只有这一份，
// tests/mutate-check.mjs 的 EXPECT_SUITE 改从这里取，变异才打得到它。
//
// mutations 是**入参**，不是本模块的数据：变异表只有一处出处（tests/mutate-check.mjs），
// 这里只原样带回去并补上套件映射，不另存一份。
export function catalog({ selftestText, mutations }) {
  const assertions = [];
  const expectToSuite = new Map();
  const duplicates = [];
  let currentSuite = null;
  for (const line of String(selftestText ?? "").split(/\r?\n/)) {
    const header = /^== (\S+)/.exec(line);
    if (header) {
      currentSuite = header[1];
      continue;
    }
    const hit = /^\s+(?:FAIL|ok)\s{2,}(.+)$/.exec(line);
    if (!hit || currentSuite === null) continue;
    const name = hit[1].split(" — ")[0].trim();
    assertions.push(name);
    // 2026-12-05（S-0③）：同名断言不能静默后写覆盖——期望名 → 套件的映射会指向最后一个，
    // 变异跑错套件，红/绿都不可信。重复单独点出来，由调用方判红。
    if (expectToSuite.has(name)) {
      duplicates.push(name);
      continue;
    }
    expectToSuite.set(name, currentSuite);
  }
  return { assertions, mutations, expectToSuite, duplicates };
}


