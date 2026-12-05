// 守卫的路径归一：一个解析基准、一个比较键。
//
// 为什么单独成模块（2026-12-01）：宿主传给守卫的是**原始参数**，绝对路径与相对路径都可能
// 出现，而相对路径由宿主按**工作区根**解析。之前每个守卫各自 `isAbsolute` 判断、各自拼
// 基准，于是出现「同一份 write 参数，write-guard 检查了、doc-guard / changelog-guard /
// docs-backup 静默跳过」——备份不留、策略不跑，写入照常放行。判据只有一条：
// 先归一到绝对，再折算成规范键；比较只用规范键，不用原始字符串。
//
// 两个概念必须分开：
//   - 解析基准（workspaceRoot）：相对路径对齐谁。宿主口径 = 工作区根 = 插件树往上三层。
//   - 归属根（docsRoot 之类）：这份文件归哪套策略管。它用 `relative(归属根, 绝对路径)` 判。
// 把两者塞进一个变量，就会出现「备份目录落在归属根下、相对路径按归属根解析」这类分裂。
// 2026-12-05：分隔符的**文本归一**也只留这里（posixPath / relPosix）——凡是把路径写成
// posix 字符串的地方都调它们；canonPath / pathKey / isUnder 的比较语义不变。
import { isAbsolute, relative, resolve, sep } from "node:path";
/** 工作区根：相对路径的解析基准（插件树往上三层），也是唯一有意义的比较基准。 */
export function workspaceRootOf(pluginDir) {
  return pluginDir === "" ? "" : resolve(pluginDir, "..", "..", "..");
}

/**
 * 路径文本 → posix 形态：分隔符归一只有这一处（2026-12-05 收口）。
 * 只替换反斜杠，不解析、不折叠 `..`、不碰大小写；任何模块再手写
 * `.replace(/\\/g, "/")` 都算第二生产者（contracts 的 path.canon）。
 */
export function posixPath(value) {
  return String(value ?? "").replace(/\\/g, "/");
}

/**
 * base → target 的 posix 相对路径。跨盘时 node:path 的 relative 返回目标绝对路径，
 * 这里原样保留那种形态（`..` 同理）——是否在 base 之内由调用方判，不在这里猜。
 */
export function relPosix(base, target) {
  return posixPath(relative(base, target));
}

/** Windows 的扩展路径前缀：闭合集，不是「已知坏形」清单。 */
const EXT_PREFIXES = ["\\\\?\\unc\\", "\\\\?\\", "\\\\.\\", "\\??\\"];

/**
 * 规范路径：剥扩展前缀 → 折叠分隔符 → 逐段去尾点/尾空格（Windows 上它们不是文件名的一部分）。
 * **不做 fs 调用，也不做大小写折叠**（后者是 pathKey 的事）。
 * 2026-12-02：这条注释曾声称「文件存在时用 realpath 消掉 8.3 短名」——实现从来没有。
 * realpath 在 2026-12-02 试过又撤：目标存在、基准不存在时两侧归一方向不一致（一次红 12 条）。
 * 所以 8.3 短名与 junction/subst 别名拼写**能绕过 pathKey 的等值比较**，这是已知边界，
 * 重启条件见 待办 §二「canonPath 不消 8.3 短名」。
 * 2026-12-05 复核（勿当新发现重复上报）：C 盘短名实测存在（CORDIS~1.YML 等）。影响面写全：
 * profile 的 cordis.patch.yml / cordis.yml / package.json / pnpm-lock.yaml 四类都能被 agent
 * 以短名形态**无备份改写**（PROFILE_RE 与 isUnder 都只做文本归一，消不掉短名）。
 * 维持已知边界，不引入 realpath（理由同上：2026-12-02 试过，一次红 12 条）。重启条件与
 * 待办 §二「canonPath 不消 8.3 短名」同步：只有**真实绕过案例**才算触发，2026-12-05 的短名
 * 存在性探针不算；届时把 realpath 放进独立的 canonical 模块，不建立在「比较两侧都存在」的假设上。
 */
export function canonPath(target) {
  const raw = String(target ?? "");
  if (process.platform !== "win32") return raw;
  let text = raw;
  const lower = text.toLowerCase();
  const prefix = EXT_PREFIXES.find((candidate) => lower.startsWith(candidate));
  if (prefix !== undefined) text = prefix === "\\\\?\\unc\\" ? `\\\\${text.slice(8)}` : text.slice(4);
  // 折叠分隔符，但保留 UNC 开头的两个反斜杠（`\\srv\share` 不能变成 `\srv\share`）。
  const unified = text.replace(/\//g, "\\");
  const keepLeading = unified.startsWith("\\\\") ? 2 : 0;
  const parts = unified.split("\\");
  const cleaned = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i].replace(/[. ]+$/, "");
    if (part === "" && i >= keepLeading) continue;
    cleaned.push(part);
  }
  // D-3（2026-12-05）：NTFS 的默认数据流写法 `file::$DATA` 指的就是文件本身，
  // 不归一的话 `cordis.yml::$DATA` 与 `cordis.yml` 是两个键，NEVER_EDIT 被绕开。
  if (cleaned.length > 0) cleaned[cleaned.length - 1] = cleaned[cleaned.length - 1].replace(/::\$DATA$/i, "");
  return cleaned.join("\\");
}

/** 文件名的规范比较键：Windows 折大小写，别处原样。 */
export function canonName(name) {
  return process.platform === "win32" ? String(name ?? "").toLowerCase() : String(name ?? "");
}

/**
 * 比较键：canonPath 之后再折大小写（Windows 不分大小写）。
 * 非 Windows 保持原样，否则会把两个不同文件并成一个。
 */
export function pathKey(target) {
  const canon = canonPath(target);
  return process.platform === "win32" ? canon.toLowerCase() : canon;
}

/**
 * 原始 file_path → 绝对路径。
 * 绝对路径直接用；相对路径**只按 workspaceRoot** 解析。拿不到基准就返回 null，调用方按
 * 「不归我管」处理——不再退回 pluginRoot 去猜：猜错方向会把 `记忆系统\x.md` 解析进插件树里，
 * 于是「同一份参数，一个守卫检查了、另一个静默跳过」（2026-12-02 收窄）。
 */
export function resolveTarget(raw, { workspaceRoot = "" } = {}) {
  const value = String(raw ?? "").trim();
  if (value === "") return null;
  if (isAbsolute(value)) return resolve(value);
  if (workspaceRoot !== "") return resolve(workspaceRoot, value);
  return null;
}

/**
 * target 是否落在 root 之内（含 root 本身）。两侧都过 pathKey 再比。
 *
 * 2026-12-02 审计：write-guard 与 backup-guard 各抄了一份 `key === keyRoot || key.startsWith(keyRoot + sep)`，
 * 同一判据两份实现，改一处漏一处；这里收成唯一出处，调用方传**原始路径**即可。
 * 注意它只解决「比较写错了」这一类：8.3 短名两类都消不掉（见待办 §二 canonPath 条目），
 * 所以短名形态仍能绕——那是有意保留的已知边界，不是这里漏了。
 */
export function isUnder(root, target) {
  if (root === "" || target === "") return false;
  // 统一成「正斜杠、无尾斜杠」再比：canonPath 在 win32 只用反斜杠，非 win32 原样返回，
  // 直接拼 `sep` 会两边不一致；而 `pathKey(sep)` 更糟——canonPath 会把单独一个分隔符折成空串，
  // 于是前缀比较退化成 startsWith("C:\a")，"C:\ab" 被误判成在 "C:\a" 里（2026-12-02 实测）。
  const norm = (value) => pathKey(value).replace(/\\/g, "/").replace(/\/+$/, "");
  const rootKey = norm(root);
  if (rootKey === "") return false;
  const targetKey = norm(target);
  return targetKey === rootKey || targetKey.startsWith(`${rootKey}/`);
}
