// shell 工具的工作目录解析：ps 工具与 pwsh 守卫共用这一份。
//
// 拥有：model 传入的 workdir 如何落到执行目录——相对路径按 session cwd 解析，绝对路径原样；
//       model 没给 workdir 时返回 session cwd（也可能 undefined）。
// 不拥有：session cwd 从哪来（tools/ps.mjs 用 host 的 workingDirectory.ensure；守卫用同步 get）。
// 依赖：node:path。
// 契约：resolveWorkdir(modelWorkdir, sessionCwd) → string|undefined。
import { isAbsolute, resolve } from "node:path";

/**
 * @param {string|undefined} modelWorkdir 调用方显式给的 workdir
 * @param {string|undefined} sessionCwd 会话当前目录（绝对路径）
 * @returns {string|undefined} 执行目录；没有 session cwd 且 workdir 是相对路径时保留原值
 */
export function resolveWorkdir(modelWorkdir, sessionCwd) {
  if (modelWorkdir === undefined) return sessionCwd;
  if (sessionCwd !== undefined && !isAbsolute(modelWorkdir)) return resolve(sessionCwd, modelWorkdir);
  return modelWorkdir;
}
