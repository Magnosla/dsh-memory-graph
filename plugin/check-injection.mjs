// 只读验证：用真实的 inject.json 与静态注入文件组装一次系统提示节，确认搬家后没丢东西。
//
// 2026-11-11：加每个文件的字符数与余量。`注入清单.md` 里那些数字是手抄的，
// 每改一次正文就过期一次（一天过期两次）——以后以这里的输出为准，不手抄。
// 2026-12-09（HS-4）：每条源带**实际读取的绝对路径**——「注入的规则」与「体检的规则」是同一份文件，
// 这件事要在输出里看得见，而不是两处各按自己的 cwd 去读。
// 2026-12-09（HS-3 收口）：上限/总预算畸形（布尔、数组、0、负数…）不再崩成非 JSON、也不再静默通过：
// 输出带 configError，退出码非 0。
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MEMORY_DIR, DIARY_INDEX_PATH, entryPath } from "./lib/paths.mjs";
import { readManifest, readSource, budgetOf } from "./lib/inject-read.mjs";

// 入口按 lib/paths.mjs 的能力函数定位（2026-12-10）：静态 from "./index.js" 会把文件名写在
// paths.mjs 之外。顶层 await 在 .mjs 里合法，位置在 apply 调用之前即可。
const { apply } = await import(pathToFileURL(entryPath()).href);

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

/** 读一条源文件；单文件上限非法时 readSource 会抛（capOf 在读取前校验），
 *  这里收成结构化问题——体检不能崩成非 JSON 的输出。条目 path 已由 readManifest 解析成绝对路径。 */
function sourceOf(entry, label, configErrors) {
  try {
    return readSource(entry, label);
  } catch (error) {
    configErrors.push(`${label}：${String(error?.message ?? error).slice(0, 200)}`);
    return {
      label,
      path: typeof entry?.path === "string" ? entry.path : "",
      raw: "",
      chars: null,
      cap: null,
      overCap: false,
      missing: true,
      configInvalid: true,
    };
  }
}

/** 清单 + 各文件实时字数。读不到文件时 chars 给 null，不冒充 0。与插件共用 lib/inject-read 的读取策略。 */
function budgetReport() {
  const read = readManifest(join(MEMORY_DIR, "inject.json"));
  if (!read.ok) {
    return { error: "读不到 inject.json", files: [], budget: null, total: null, totalHeadroom: null, configError: "" };
  }
  const manifest = read.manifest ?? {};
  const configErrors = [];
  const sources = [];
  if (manifest.protocol) {
    sources.push(sourceOf(manifest.protocol, String(manifest.protocol.label ?? "协议"), configErrors));
  }
  for (const entry of Array.isArray(manifest.authority?.files) ? manifest.authority.files : []) {
    sources.push(sourceOf(entry, String(entry.label ?? entry.path), configErrors));
  }
  const files = sources.map((source) => ({
    label: source.label,
    // HS-4：这是实际读的那一份（绝对路径，基准=inject.json 所在目录），不是配置里的原样字符串。
    path: source.path,
    chars: source.missing ? null : source.chars,
    cap: source.cap,
    headroom: source.missing ? null : source.cap - source.chars,
    overCap: source.overCap,
    ...(source.configInvalid === true ? { configInvalid: true } : {}),
  }));
  const known = files.filter((file) => file.chars !== null);
  const total = known.length === files.length ? known.reduce((sum, file) => sum + file.chars, 0) : null;
  // 2026-12-05（B-2）：与注入器官共用 budgetOf；`?? null` 只把「没配」表示成 null。
  const rawBudget = budgetOf(manifest);
  // HS-3 收口：畸形总预算以前是 budget:null / overBudget:false / exit 0——静默通过。
  if (rawBudget !== undefined && (!Number.isFinite(rawBudget) || rawBudget <= 0)) {
    configErrors.push("注入总预算必须是有限正数（0、负数、布尔、数组、字符串都不是预算；想要默认值就删掉这个字段）。");
  }
  const budget = rawBudget === undefined || !Number.isFinite(rawBudget) ? null : rawBudget;
  return {
    budget,
    total,
    totalHeadroom: budget !== null && total !== null ? budget - total : null,
    overBudget: budget !== null && total !== null && total > budget,
    files,
    configError: configErrors.join("；"),
  };
}

const report = budgetReport();
// 2026-12-05（M-11）：先存对象，打印与退出码判的是同一份。原先退出码判 `report.missing` /
// `report.truncated`——这两个字段根本不在 report 上（在临时拼的对象里），闸门恒 0；还漏了 overBudget。
const payload = {
  length: text.length,
  hasProtocol: text.includes("## 记忆（图：可复用的结论）"),
  hasExperience: text.includes("## 经验层"),
  missing: text.includes("【协议缺失】"),
  truncated: text.includes("截断"),
  ...report,
};
console.log(JSON.stringify(payload, null, 2));

// 2026-12-04：gate --upgrade 拿退出码判定，旧实现恒 0——missing/truncated 等于「检查了但什么都没把住」。
// 2026-12-09（HS-3 收口）：configError 同样按既有约定非 0——畸形配置不能静默通过。
if (
  payload.error ||
  payload.missing ||
  payload.truncated ||
  payload.overBudget ||
  String(payload.configError ?? "") !== ""
) {
  process.exitCode = 1;
}
