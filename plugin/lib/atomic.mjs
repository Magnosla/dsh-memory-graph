// 原子写的唯一实现：同目录临时文件 → `.bak` 备份 → rename 覆盖。
// 注意前提：rename 原子只保证「要么旧、要么新」，不保证落盘——掉电时最后一次写可能没落盘，
// `.bak` 是上一次写的内容；「从 .bak 恢复」解决的是崩溃/半截文件，不是掉电。
// 为什么单独成模块：日记索引（lib/diary-write.mjs）与 diary.mjs 的索引/分数都要写盘；
// 两份各写一遍时，错误话术与「临时文件保留」的约定会先分叉——这正是 diary-write.mjs
// 顶部反对的那种重复。
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "./fs-kernel.mjs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { decodeUtf8, readBytes, writeText } from "./text-io.mjs";

/** 读校验指纹的品牌（2026-12-08 批 2a）：区分「读出来的一份」与随手拼的 sha 字符串。 */
export const CHECKED = Symbol("fs.checked");

/**
 * 读一次文件，同时给出 sha 与解码文本（2026-12-08 批 2a / P1）。
 * 为什么必须一次读：先 readText 再 fileSha 是两次读，中间的窗口里别人写一次，
 * 代际校验就会拿「旧文本」对「新 sha」比——恒过，然后把别人的行整份覆盖掉。
 * `missing: true` 表示 ENOENT（读不到 ≠ 没有内容）；其余错误照抛，别静默当空。
 */
export function readChecked(path) {
  let bytes;
  try {
    bytes = readBytes(path);
  } catch (error) {
    if (error?.code === "ENOENT") return { [CHECKED]: true, sha: "absent", text: "", missing: true };
    throw error;
  }
  const sha = bytesSha(bytes);
  return { [CHECKED]: true, sha, text: decodeUtf8(bytes, path), missing: false };
}

/** 一段字节的 sha256：fileSha 与「读入那一份」的唯一可比口径（2026-12-05）。 */
export function bytesSha(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 文件当前内容的 sha256；读不到时区分「不存在」与「读不了」，别把两者混成一句。 */
export function fileSha(path) {
  try {
    return bytesSha(readBytes(path));
  } catch (error) {
    return error?.code === "ENOENT" ? "absent" : "unreadable";
  }
}

/** 一段文本的 sha256，与 fileSha 同基准（用来验证「写下去的」与「读回来的」是同一份）。 */
export function textSha(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

/**
 * 带「读入后未被改过」校验的原子写（2026-11-27，跨进程写的第一步）：
 * 调用方在**读入时**取一次 sha，写之前再比一次；不一致说明另一个进程改过，
 * 拒绝覆盖并要求重跑。它不做互斥，只挡住「拿旧内容覆盖新内容」这一种。
 */
export function writeTextAtomicChecked(path, text, expectedSha, { backup = true, bakPath = "" } = {}) {
  // 2026-12-04 审计（批 5）：expectedSha 缺失（undefined/null/非字符串）原先在 expectedSha.slice 上抛
  // TypeError；现在是「代际校验做不了」——与 unreadable 同一条 fail-closed 路径，按 STALE_FILE 报。
  if (typeof expectedSha !== "string" || expectedSha === "") {
    const error = new Error(
      `没给代际基准 sha（expectedSha=${JSON.stringify(expectedSha)}）：判断不了读入后有没有被改过，拒绝覆盖：${path}。`,
    );
    error.code = "STALE_FILE";
    throw error;
  }
  const now = fileSha(path);
  // 2026-12-02（N-6）：「读不了」是哨兵值，两侧同哨兵会让相等判断放行——最该 fail-closed 的时刻
  // 反而静默失效（AV/索引器短暂独占就是这么来的）。读不了就按「算不出」处理，拒绝写。
  if (now === "unreadable" || expectedSha === "unreadable") {
    const error = new Error(`文件读不了（unreadable），代际校验做不了：${path}。确认没被其它进程占着再重试。`);
    error.code = "STALE_FILE";
    throw error;
  }
  // 2026-12-08（E6）：两个哨兵值都不能当 sha 打印。目标不存在时「基准 = absent」是合法组合
  // （只在不存在时创建），但把它显示成「读到时 absent」会让人以为文件内容真是这个词。
  if (now === "absent" && expectedSha !== "absent") {
    const error = new Error(`目标不存在（${path}）：要创建请显式给 absent 基准，要覆盖先确认文件在。`);
    error.code = "STALE_FILE";
    throw error;
  }
  if (now !== expectedSha) {
    const error = new Error(
      `文件在你读入之后变过（读到时 ${expectedSha.slice(0, 12)}，现在 ${now.slice(0, 12)}）：${path}。重跑一次，别用旧内容覆盖。`,
    );
    // 调用方要能区分「只是别人改过」和「写不进去」：前者可以重载后重做，后者只能报错。
    error.code = "STALE_FILE";
    throw error;
  }
  writeTextAtomic(path, text, { backup, bakPath });
}

/**
 * 整份替换（2026-12-08 / 2a-3）：新内容**不依赖旧内容**时用它（例：「显示最后一次」的状态上报，
 * 覆盖谁都无所谓）。**不要拿它替代带代际校验的写**——那类必须带凭据走 `writeTextAtomicChecked`。
 * PS-7（2026-12-10）：派生文件（锁/标记/baseline/状态上报/self-check 等）的整份替换**只许走这里**。
 * 在调用点拼 `writeTextAtomicChecked(path, text, fileSha(path))` 不是代际校验：两处 sha 取自同一刻，
 * 恒过，只是把「整份替换」伪装成 checked——那是同一语义的第二份实现（政策套件扫描禁止）。
 * 单独成函数的原因：`writeTextAtomic` 被契约与静态守卫双重禁止在 atomic 之外调用（覆盖写唯一入口）。
 */
export function replaceText(path, text, { backup = true, bakPath = "" } = {}) {
  writeTextAtomic(path, text, { backup, bakPath });
}

/**
 * 把 text 原子写进 path。
 * - 先写同目录临时文件，避免半截文件顶替正本；
 * - 原文件存在时先复制成 `<path>.bak`；
 * - 最后 `rename` 覆盖，失败不降级为直接写。
 * - `backup: false` 给两类写：① 内容整份派生、`.bak` 没有价值（锁/标记/baseline/状态上报/self-check 等）；
 *   ② 从 `.bak` 修回主文件：此刻主文件是坏的，备份它会毁掉唯一好副本。
 * 任一失败都抛错，并**清掉这次写的临时文件**（E-8：失败残留的 .tmp-* 会一直攒在目录里）；
 * 失败之后是退出（CLI）还是回滚（`addDiaryEntry`）由调用方决定。
 * `write` 只为测试注入「写到一半失败」（ENOSPC/EIO 造不出来）；生产调用不传。
 */
export function writeTextAtomic(path, text, { backup = true, bakPath = "", write = writeText } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    write(tmp, text);
  } catch (error) {
    // PS-5（2026-12-10）：写临时文件本身失败（ENOSPC/EIO）也会留下半截 .tmp-*。
    // 与下面备份/rename 失败同一条清理口径，注释说的「清掉这次写的临时文件」才对得上实现。
    rmSync(tmp, { force: true });
    throw new Error(`写入失败：${tmp}（${error?.code ?? error?.message}）；原文件未动。`);
  }
  const bak = bakPath !== "" ? bakPath : `${path}.bak`;
  if (backup && existsSync(path)) {
    try {
      mkdirSync(dirname(bak), { recursive: true });
      copyFileSync(path, bak);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw new Error(
        `备份失败（${bak}）：${error?.code ?? error?.message}；未覆盖原文件。`,
      );
    }
  }
  try {
    renameSync(tmp, path);
  } catch (error) {
    // 不降级为直接覆盖：半截文件比没有更糟。这次写的临时文件也清掉，别留垃圾。
    rmSync(tmp, { force: true });
    throw new Error(
      `写入失败：rename ${tmp} -> ${path}（${error?.code ?? error?.message}）；原文件未动。`,
    );
  }
}
