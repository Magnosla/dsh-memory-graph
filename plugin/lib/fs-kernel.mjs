// node:fs 的唯一进口层（2026-12-08 批 2a）。
//
// 为什么要有它：插件的落盘路径散在十几个文件里，各自 import node:fs 时，「用哪种读、取不取 sha、
// 失败怎么算」这些决定会各写一遍——P1（sha 取在 readText 之后）就是这类重复的产物。
// 判据：除本文件外，活树源码里不该再出现 `from "node:fs"`（tests/ 夹具豁免，它们直接造环境）。
//
// 这一版只收「原语」：更高层的读码/写码/原子写仍在上面的 lib/text-io.mjs、lib/atomic.mjs，
// 它们改为从这里拿原语（门面不变，调用方零改动）。
export {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
