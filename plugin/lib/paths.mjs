// 数据目录的唯一出处：改名只改这里，搬迁用 DSH_MEMORY_DATA 覆盖。
// 为什么集中：2026-11-08 之前同一个“数据”散在五处（diary.mjs、graph-stats、graph-report、
// check-authority 的绝对路径、cordis.patch.yml 的绝对路径），改一个名字要改五处，漏一处
// 就在深处抛 ENOENT——报错点离原因很远，正好是那次 show 崩溃的同一种坑。
//
// 2026-12-06（C）：宿主把解析后的根写到 <profile>/memory-root.json，CLI 读同一份——
// 「config.root（宿主）」与「DSH_MEMORY_DATA/默认（CLI）」不再各推一次。
// 优先级：DSH_MEMORY_DATA > profile 的 root 提示 > 默认（实现见 resolveDataRoot，2026-12-07 校正此注释）。
import { existsSync } from "./fs-kernel.mjs";
import { readText } from "./text-io.mjs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonName, canonPath, pathKey } from "./guard-path.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // plugin/lib
/** 插件根：提示文件要记「这是哪棵树的根」，副本（测试/变异）不能拿真树的提示。 */
const PLUGIN_ROOT = resolve(HERE, "..");
const DEFAULT_DATA = resolve(HERE, "..", "..", "data");

/** 允许用环境变量把整个数据根指到别处（搬迁/多库/临时副本）。 */
/** 2026-12-04 审计：相对路径原先原样使用、按 cwd 解释，报错里也给不出绝对路径——统一 resolve。 */
export function dataDirFrom(raw, fallback) {
  const text = String(raw ?? "").trim();
  if (text === "") return fallback;
  return resolve(text);
}

/** profile 的组合文件名：重载脚本与三道守卫都读它（2026-11-30 收口：原来 8 处各写一份）。 */
export const PATCH_FILE = "cordis.patch.yml";

/** 数据根的提示文件：runtime 写、CLI 读（2026-12-06 C）。 */
export const ROOT_HINT_FILE = "memory-root.json";

/**
 * profile 组合文件的绝对路径（CLI 面）：宿主运行期直接给 `profileContext.patchPath`，
 * 命令行脚本（gate/reload）只能自己推——这里是唯一的推算口，调用方别再 join(DSH_PROFILE_DIR, PATCH_FILE)。
 * 没有 DSH_PROFILE_DIR 时返回空串，调用方按「没有 patch」处理。
 */
export function profilePatchPath(env = null) {
  // env 可注入（测试）：注入后就不再回退到进程环境，否则"空环境"测不出来；
  // `process.env.DSH_PROFILE_DIR` 保持字面量——switches.json 的对账扫的就是这个形态（2026-12-06 踩过）。
  const raw = env === null ? process.env.DSH_PROFILE_DIR : env.DSH_PROFILE_DIR;
  const dir = String(raw ?? "").trim();
  return dir === "" ? "" : join(dir, PATCH_FILE);
}

/** 数据根提示文件的路径；没有 profile patch 时给空串。 */
export function rootHintPath(profilePatch) {
  const patch = String(profilePatch ?? "");
  return patch === "" ? "" : join(dirname(patch), ROOT_HINT_FILE);
}

/** 读 profile 旁的 memory 根提示；不存在 / 坏 JSON / 非绝对路径都当「没有」。 */
function rootHintMemory(env = null) {
  const hintPath = rootHintPath(profilePatchPath(env));
  if (hintPath === "") return "";
  try {
    const parsed = JSON.parse(readText(hintPath));
    // 归属校验：提示只对写它的那棵插件树有效；副本（测试/变异/临时拷贝）不许拿真树的根。
    const owner = typeof parsed?.plugin === "string" ? parsed.plugin.trim() : "";
    if (owner === "" || pathKey(resolve(owner)) !== pathKey(PLUGIN_ROOT)) return "";
    const root = typeof parsed?.root === "string" ? parsed.root.trim() : "";
    return root !== "" && isAbsolute(root) ? root : "";
  } catch {
    return "";
  }
}

/** 解析数据根：DSH_MEMORY_DATA（显式覆盖）> 提示文件（记 memory 根，data 根取父目录）> 默认（2026-12-06 C）。 */
export function resolveDataRoot(env = null) {
  const raw = env === null ? process.env.DSH_MEMORY_DATA : env.DSH_MEMORY_DATA;
  const fromEnv = String(raw ?? "").trim();
  if (fromEnv !== "") return resolve(fromEnv);
  const memory = rootHintMemory(env);
  if (memory !== "") return dirname(memory);
  return DEFAULT_DATA;
}

const ENV_DATA = dataDirFrom(process.env.DSH_MEMORY_DATA, DEFAULT_DATA);
const ENV_SET = String(process.env.DSH_MEMORY_DATA ?? "").trim() !== "";
const HINTED_MEMORY = ENV_SET ? "" : rootHintMemory();
export const DATA_DIR = HINTED_MEMORY !== "" ? dirname(HINTED_MEMORY) : ENV_DATA;
export const MEMORY_DIR = HINTED_MEMORY !== "" ? HINTED_MEMORY : join(ENV_DATA, "memory");
export const DIARY_DIR = join(DATA_DIR, "diary");
export const DIARY_INDEX_PATH = join(DIARY_DIR, "index.jsonl");

// profile 目录：不按当前 profile 收窄——守卫该更严，不是更窄（2026-12-02 定）。
const PROFILE_RE = /[\\/]\.dsh[\\/]profiles[\\/]/i;

/** “这是不是 profile 里的文件”：write-guard / reload-guard 共用的一份判据。 */
export function isProfilePath(value) {
  return PROFILE_RE.test(canonPath(String(value ?? "")));
}

/** “这是不是 profile 的组合文件”：基名必须是 PATCH_FILE（大小写/尾点由 canon 消掉）。 */
export function isProfilePatch(value) {
  const canonical = canonPath(String(value ?? ""));
  if (!PROFILE_RE.test(canonical)) return false;
  return canonName(canonical.split(/[\\/]/).pop() ?? "") === PATCH_FILE;
}

/**
 * 命令行脚本启动时调一次：目录不在就直说，别让 readFileSync 在深处抛 ENOENT。
 * 插件**不调**它——插件读不到时要降级（loadError + 状态行报警），不能 import 期就炸。
 */
export function requireDataDir() {
  if (existsSync(DATA_DIR)) return DATA_DIR;
  throw new Error(
    `数据目录不存在：${DATA_DIR}。改过目录名就把 DSH_MEMORY_DATA 指过去（例：$env:DSH_MEMORY_DATA="…\\data"），否则见手册 §2 的文件地图。`,
  );
}
