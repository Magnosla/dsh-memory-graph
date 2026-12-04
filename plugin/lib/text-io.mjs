// 文本读写的唯一入口：解码必须能还原，编码必须能还原。
// 2026-11-18 起因：BOM/GBK 只在日记链剥，graph.json 等读点没剥，坏文件被误诊成「读不到」。
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

// UTF-16 单独点名（2026-11-22）：UTF-16 的字节几乎都是合法的 UTF-8（ASCII + NUL），
// 解码不报错、只得到一堆 \0，调用方看到的是「名字对不上」而不是「编码不对」。
// 真实来路：PowerShell 5.1 的 `>` 重定向默认写 UTF-16LE。
function looksUtf16(bytes) {
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return true;
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return true;
  }
  const sample = bytes.subarray(0, Math.min(bytes.length, 64));
  if (sample.length < 8) return false;
  let odd = 0;
  let zeros = 0;
  for (let i = 1; i < sample.length; i += 2) {
    odd += 1;
    if (sample[i] === 0) zeros += 1;
  }
  return zeros / odd > 0.5;
}

export function decodeUtf8(buffer, path = "") {
  let bytes = buffer;
  if (looksUtf16(bytes)) {
    throw new Error(
      `这不是 UTF-8，是 UTF-16（PowerShell 的 > 重定向默认这么写）：${path || "(内存)"}。` +
        "改用 node 写文件，或 PowerShell 的 Out-File -Encoding utf8。",
    );
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3);
  }
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new Error(`不是合法 UTF-8（疑似 GBK 或 ANSI）：${path || "(内存)"}`);
  }
  return text;
}

/** text → bytes：往返不相等说明含孤立代理项（多半是截断在代理对中间），落盘会变成替换字符。 */
export function encodeUtf8(text, path = "") {
  const value = String(text ?? "");
  const roundTrip = Buffer.from(value, "utf8").toString("utf8");
  if (roundTrip !== value) {
    throw new Error(`含孤立代理项，落盘会变成替换字符：${path || "(内存)"}`);
  }
  return value;
}

export function readText(path) {
  return decodeUtf8(readFileSync(path), path);
}

export function readJson(path) {
  return JSON.parse(readText(path));
}

/** 二进制读（只给哈希/逐字节比对用），不经过解码。 */
export function readBytes(path) {
  return readFileSync(path);
}

export function writeText(path, text) {
  writeFileSync(path, encodeUtf8(text, path), "utf8");
}

/** 追加写：日志/清单用；同样过编码往返，不绕过 text-io。 */
export function appendText(path, text) {
  appendFileSync(path, encodeUtf8(text, path), "utf8");
}

/** 读 stdin（不是文件）：同样过解码往返，调用方不必自己碰 fs。 */
export function readStdin() {
  return decodeUtf8(readFileSync(0), "(stdin)");
}
