// 只读验证：用真实的 inject.json 与静态注入文件组装一次系统提示节，确认搬家后没丢东西。
//
// 2026-11-11：加每个文件的字符数与余量。`注入清单.md` 里那些数字是手抄的，
// 每改一次正文就过期一次（一天过期两次）——以后以这里的输出为准，不手抄。
import { join } from "node:path";
import { apply } from "./index.js";
import { MEMORY_DIR, DIARY_INDEX_PATH } from "./lib/paths.mjs";
import { readManifest, readSource, budgetOf } from "./lib/inject-read.mjs";

let section = "";
const ctx = {
  tools: { register: () => () => {} },
  systemPrompt: { section: (s) => { section = s.text; return () => {}; }, context: () => () => {} },
  agents: { currentInitiator: () => undefined },
  on: () => () => {},
};

// 不写死路径：与插件共用 lib/paths.mjs（缺省按目录约定算，DSH_MEMORY_DATA 可覆盖）。
// docPath 指到不存在的位置：docSync.plan() 会按 missing 跳过；插件加载本身已只读，体检更不会写。
// 2026-12-05（6.1）：体检实例不写 load-state——它是探针，不是「本插件在运行」的证据。
apply(ctx, {
  root: MEMORY_DIR,
  diaryIndex: DIARY_INDEX_PATH,
  docPath: join(MEMORY_DIR, "__no-doc-sync__.md"),
  loadState: false,
});

const text = typeof section === "function" ? section() : String(section ?? "");

/** 清单 + 各文件实时字数。读不到文件时 chars 给 null，不冒充 0。与插件共用 lib/inject-read 的读取策略。 */
function budgetReport() {
  const read = readManifest(join(MEMORY_DIR, "inject.json"));
  if (!read.ok) {
    return { error: "读不到 inject.json", files: [], budget: null, total: null, totalHeadroom: null };
  }
  const manifest = read.manifest ?? {};
  const sources = [];
  if (manifest.protocol) {
    sources.push(readSource(manifest.protocol, String(manifest.protocol.label ?? "协议")));
  }
  for (const entry of Array.isArray(manifest.authority?.files) ? manifest.authority.files : []) {
    sources.push(readSource(entry, String(entry.label ?? entry.path)));
  }
  const files = sources.map((source) => ({
    label: source.label,
    chars: source.missing ? null : source.chars,
    cap: source.cap,
    headroom: source.missing ? null : source.cap - source.chars,
    overCap: source.overCap,
  }));
  const known = files.filter((file) => file.chars !== null);
  const total = known.length === files.length ? known.reduce((sum, file) => sum + file.chars, 0) : null;
  // 2026-12-05（B-2）：与注入器官共用 budgetOf；`?? null` 只把「没配」表示成 null，0 保持 0。
  const budget = budgetOf(manifest) ?? null;
  return {
    budget,
    total,
    totalHeadroom: budget !== null && total !== null ? budget - total : null,
    overBudget: budget !== null && total !== null && total > budget,
    files,
  };
}

const report = budgetReport();
// 2026-12-05（M-11）：先存对象，打印与退出码判的是同一份。原先退出码判 `report.missing` /
// `report.truncated`——这两个字段根本不在 report 上（在临时拼的对象里），闸门恒 0；还漏了 overBudget。
const payload = {
  length: text.length,
  hasProtocol: text.includes("## 记忆（图：可复用的结论）"),
  hasExperience: text.includes("## 经验层"),
  hasPointer: text.includes("memory_authority"),
  hasAuthority: text.includes("### 权威区（按需）"),
  missing: text.includes("【协议缺失】") || text.includes("【权威区缺失】"),
  truncated: text.includes("截断"),
  ...report,
};
console.log(JSON.stringify(payload, null, 2));

// 2026-12-04：gate --upgrade 拿退出码判定，旧实现恒 0——missing/truncated 等于「检查了但什么都没把住」。
if (payload.error || payload.missing || payload.truncated || payload.overBudget) process.exitCode = 1;
