// 套件名双射（2026-12-13，双向缺口批 2）：SUITE_NAMES ↔ tests/suites/*.mjs 磁盘文件。
//
// 为什么需要：tests/suite-list.mjs 只把「名单里的名字」挂到模块上（缺模块 → throw），
// 但磁盘新增一个 *-selftest.mjs 而名单没登记时，没人扫目录 → 该套件静默不跑。
// 与 tests/suites/decl-selftest.mjs 的 declPointDrift 同构（那边是 DECL_POINTS ↔ tests/decl/）。
//
//   no-decl（盘上有、名单无）：新套件文件未登记 → 静默不跑 → 红。
//   no-live（名单有、盘上无）：登记了不存在的套件 → 红。
export function suiteNameDrift({ names, files }) {
  const declared = new Set(Array.isArray(names) ? names : []);
  const actual = new Set(
    (Array.isArray(files) ? files : [])
      .filter((file) => file.endsWith(".mjs"))
      .map((file) => file.slice(0, -".mjs".length).replace(/-selftest$/, "")),
  );
  return {
    noDecl: [...actual].filter((name) => !declared.has(name)).sort(),
    noLive: [...declared].filter((name) => !actual.has(name)).sort(),
  };
}
