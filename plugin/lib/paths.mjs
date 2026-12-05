// 数据目录的唯一出处：改名只改这里，搬迁用 DSH_MEMORY_DATA 覆盖。
// 为什么集中：2026-11-08 之前同一个“数据”散在五处（diary.mjs、graph-stats、graph-report、
// check-authority 的绝对路径、cordis.patch.yml 的绝对路径），改一个名字要改五处，漏一处
// 就在深处抛 ENOENT——报错点离原因很远，正好是那次 show 崩溃的同一种坑。
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonName, canonPath } from "./guard-path.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // plugin/lib
const DEFAULT_DATA = resolve(HERE, "..", "..", "data");

/** 允许用环境变量把整个数据根指到别处（搬迁/多库/临时副本）。 */
/** 2026-12-04 审计：相对路径原先原样使用、按 cwd 解释，报错里也给不出绝对路径——统一 resolve。 */
export function dataDirFrom(raw, fallback) {
  const text = String(raw ?? "").trim();
  if (text === "") return fallback;
  return resolve(text);
}
export const DATA_DIR = dataDirFrom(process.env.DSH_MEMORY_DATA, DEFAULT_DATA);
export const MEMORY_DIR = join(DATA_DIR, "memory");
export const DIARY_DIR = join(DATA_DIR, "diary");
export const DIARY_INDEX_PATH = join(DIARY_DIR, "index.jsonl");

/** profile 的组合文件名：重载脚本与三道守卫都读它（2026-11-30 收口：原来 8 处各写一份）。 */
export const PATCH_FILE = "cordis.patch.yml";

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
