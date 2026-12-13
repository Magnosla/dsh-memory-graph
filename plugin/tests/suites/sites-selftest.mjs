// 站点锁（决断二第 3 块，2026-12-10）：唯一生产者决定的「谁在消费」进 immunity/tables/locks/sites-lock.json，
// 与实况调用点双向对账。把「同一个决定长出第二个消费者」从靠审计发现，变成提交即红。
//
// 红不是坏：它说明有人新增/删掉了消费者，需要你确认这是不是同一个决定的第二个出处。
// 加一条合法消费者：在 immunity/tables/locks/sites-lock.json 对应 sites 项的 consumers 里加 {file, why}，
// why 写「为什么它合法地共用这个决定」；不认可就把调用方改成调生产者（参数化），别自己再推一遍。
//
// 局限：只认「名字 + (」的直接调用（methodCalls:false 只排掉 `x.flat(` 这类方法调用）；
// 别名 import（`{ flat as f }`）、把函数当值传、动态属性、以及「不调生产者、自己把实现重写一遍」
// 都扫不到——这条锁挡的是「新增调用点没人看」，不是「第二个实现」（后者归 lib/contracts.mjs 的 forbid）。
// tests/ 下的 consumers 是验证消费者：不参与生产调用点对账，但要求文件存在且真的调用生产者（声明不能空挂）。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, PLUGIN } from "../harness.mjs";
import { callersOf } from "../../lib/call-sites.mjs";
import { sanitize } from "../../lib/policy-scan.mjs";
import { RUNTIME_DIRS } from "../../lib/tree.mjs";

// "*" 在这里是实话：本套件读整棵生产树来算调用点（只是 covers-gap 不认这个通配）。
export const covers = [
  "*",
  "lib/call-sites.mjs",
  "immunity/tables/locks/sites-lock.json",
  "lib/policy-scan.mjs",
  "lib/tree.mjs",
];

const LOCK_PATH = join(PLUGIN, "immunity", "tables", "locks", "sites-lock.json");

// 判定面：根 *.mjs/*.js + RUNTIME_DIRS 下的 .mjs。与 static-guards 的 productionFiles 同口径，
// 但不 import 它（它没导出）：扫描面就是锁表的判定面，改面必须是一次显式改动。
// 2026-12-13（批5）：immunity/ 是验证工作台（数据与表），**不算消费者**——变异表 old/neu 里的
// 源码片段会被 callersOf 当成真调用（实测 flat/assertKeyShape 各一条假红）。所以这里用 RUNTIME_DIRS，
// 不是 GATED_DIRS；要加数据面消费者，先确认它不是「代码里的调用点」。
function productionSources() {
  const out = [];
  for (const name of readdirSync(PLUGIN)) {
    if (/\.(mjs|js)$/.test(name)) out.push({ file: name, source: readFileSync(join(PLUGIN, name), "utf8") });
  }
  for (const dir of RUNTIME_DIRS) {
    const walk = (rel) => {
      const base = join(PLUGIN, dir, rel);
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(next);
        else if (next.endsWith(".mjs")) out.push({ file: `${dir}/${next}`, source: readFileSync(join(base, entry.name), "utf8") });
      }
    };
    walk("");
  }
  return out;
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 生产者文件里是否还有这个导出（改名/搬走后锁表该跟着改，不是静默通过）。 */
const definedIn = (source, name) =>
  new RegExp(`^export\\s+(?:async\\s+)?(?:function|const|let|class)\\s+${escapeRe(name)}\\b`, "m").test(source);

/**
 * 对账（纯函数，自检也用它）：三向。
 * - added：实况里有调用、锁表没登记 → 第二个出处没人确认；
 * - stale：锁表登记了、实况里没人调 → 表漂了（文件删了/改名了/改走别处了）；
 * - gone：生产者文件里连这个函数都没有了 → 锁的对象消失了。
 */
function siteProblems(lock, sources) {
  const added = [];
  const stale = [];
  const gone = [];
  for (const [name, site] of Object.entries(lock?.sites ?? {})) {
    const producer = String(site?.producer ?? "");
    const source = sources.find((item) => item.file === producer)?.source;
    if (source === undefined || !definedIn(source, name)) {
      gone.push(`${name}（声明生产者 ${producer || "?"}）`);
      continue;
    }
    const hits = callersOf(name, sources, { methodCalls: false }).filter((hit) => hit.file !== producer);
    const actual = [...new Set(hits.map((hit) => hit.file))].sort();
    const firstLine = (file) => Math.min(...hits.filter((hit) => hit.file === file).map((hit) => hit.line));
    const consumers = Array.isArray(site?.consumers) ? site.consumers : [];
    const declared = consumers.map((item) => String(item?.file ?? "")).filter((file) => file !== "");
    const verification = declared.filter((file) => file.startsWith("tests/"));
    const productionDeclared = declared.filter((file) => !file.startsWith("tests/"));
    for (const file of actual) if (!productionDeclared.includes(file)) added.push(`${name} ← ${file}:${firstLine(file)}`);
    for (const file of productionDeclared) if (!actual.includes(file)) stale.push(`${name} ← ${file}`);
    // 验证消费者：文件必须存在且真的调用生产者；不参与生产调用点对账（tests/ 不在判定面）。
    for (const file of verification) {
      let source = null;
      try {
        source = readFileSync(join(PLUGIN, file), "utf8");
      } catch {
        source = null;
      }
      if (source === null) {
        stale.push(`${name} ← ${file}（验证消费者文件不存在）`);
        continue;
      }
      const called = callersOf(name, [{ file, source }], { methodCalls: false }).some((hit) => hit.file === file);
      if (!called) stale.push(`${name} ← ${file}（验证消费者没有调用生产者）`);
    }
  }
  return { added, stale, gone };
}

/** 锁表自身的形状：坏 JSON 不能静默变成空表——空表会让「一条都没登记」看起来全绿。 */
function lockProblems(lock) {
  if (lock === null || typeof lock !== "object" || Array.isArray(lock)) return ["锁表不是对象"];
  if (lock.sites === null || typeof lock.sites !== "object" || Array.isArray(lock.sites)) return ["锁表缺 sites 对象"];
  const problems = [];
  for (const [name, site] of Object.entries(lock.sites)) {
    const producer = String(site?.producer ?? "");
    if (producer === "") problems.push(`${name}: 缺 producer`);
    if (typeof site?.decision !== "string" || site.decision.trim() === "") {
      problems.push(`${name}: 缺 decision（它唯一生产的是哪个判断）`);
    }
    if (!Array.isArray(site?.consumers)) {
      problems.push(`${name}: consumers 必须是数组`);
      continue;
    }
    const seen = new Set();
    for (const item of site.consumers) {
      const file = String(item?.file ?? "");
      if (file === "") {
        problems.push(`${name}: 有 consumer 缺 file`);
        continue;
      }
      if (file === producer) problems.push(`${name}: 生产者不该把自己登记成消费者`);
      if (seen.has(file)) problems.push(`${name}: 消费者重复 ${file}`);
      seen.add(file);
      if (typeof item?.why !== "string" || item.why.trim() === "") {
        problems.push(`${name}: ${file} 缺 why（为什么它合法地共用这个决定）`);
      }
    }
  }
  return problems;
}

/** 深拷贝一份锁表用于自检（不碰现场文件）。 */
const cloneLock = (lock) => JSON.parse(JSON.stringify(lock));

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "站点锁：锁表可读且形状合法",
      "站点锁：实况消费者都已登记（新增未登记＝红）",
      "站点锁：登记的消费者都还在调（过期＝红）",
      "站点锁：登记的函数都还在生产者里",
      "站点锁：cli-params 的调用方不手写 argv（未知参数不再被静默忽略）",
      "站点锁：手写 indexOf 会被抓（自检）",
      "站点锁：手写 includes 会被抓（自检）",
      "站点锁：正常的 parseParams 调用不误报（自检）",
      "站点锁：加一个未登记的调用点会红（自检）",
      "站点锁：登记的消费者不再调用也会红（自检）",
    ],
    run: async () => {
      await prologue();
      await suiteRun();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}

async function suiteRun() {
  let lock = null;
  let parseError = "";
  try {
    lock = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
  } catch (error) {
    parseError = `读不出来（${String(error?.message ?? error).slice(0, 120)}）`;
  }
  const shape = parseError === "" ? lockProblems(lock) : [];
  check("站点锁：锁表可读且形状合法", parseError === "" && shape.length === 0, parseError || shape.join("；"));

  const sources = productionSources();
  const result = siteProblems(lock, sources);
  check(
    "站点锁：实况消费者都已登记（新增未登记＝红）",
    result.added.length === 0,
    `${result.added.join("；")}。这也可能是合法的——合法化＝在 immunity/tables/locks/sites-lock.json 对应 consumers 里加 {file, why}（why 写为什么它该共用这个决定）；不认可就改调用方去调生产者。`,
  );
  check(
    "站点锁：登记的消费者都还在调（过期＝红）",
    result.stale.length === 0,
    `${result.stale.join("；")}。文件删了/改名了/改走别处了就把这条从锁表删掉，别让表漂——漂了的表只剩清单，没有判断。`,
  );
  check(
    "站点锁：登记的函数都还在生产者里",
    result.gone.length === 0,
    `${result.gone.join("；")}。函数改名/搬走时锁表要跟着改：先确认新名字还是不是同一个决定，再改 producer/函数名。`,
  );

  // 2026-12-10（M-10/M-11）：parseParams 的调用方不得再手写 argv。
  // 手写 indexOf/includes 会让拼错的参数静默落默认——`backup prune --rrot X` 删的是默认根，
  // `diary migrate --dryrun` 会真迁移。判据只认「拿 argv/args 去查一个 -- 开头的字面量」；
  // 面 = 锁表里 parseParams 的消费者（生产者自己不判，它就是在实现这套解析）。
  const HANDWRITTEN_ARGV = /(?:argv|args)\.(?:indexOf|includes|findIndex)\(\s*["'`]--/;
  // 注释里回顾旧写法（「原先手写 --check 判断」）不是第二入口：先剥注释、保留字符串再判。
  const handwritten = (file, source) => {
    const code = sanitize(String(source), { keepStrings: true });
    const hit = code.match(HANDWRITTEN_ARGV);
    return hit === null ? [] : [`${file}: ${String(hit[0]).trim()}`];
  };
  const parseConsumerFiles = (lock?.sites?.parseParams?.consumers ?? []).map((item) => String(item?.file ?? ""));
  const consumerOffenders = parseConsumerFiles.flatMap((file) =>
    handwritten(file, sources.find((item) => item.file === file)?.source ?? ""),
  );
  check(
    "站点锁：cli-params 的调用方不手写 argv（未知参数不再被静默忽略）",
    consumerOffenders.length === 0,
    `${consumerOffenders.join("；")}。手写 indexOf/includes 会让拼错的参数静默落默认（M-10/M-11）；把参数并进 parseParams 的 known/flags。`,
  );
  // 自检：两条旧写法必须被看见；正当的 parseParams 调用不能误报。
  const redIndexOf = handwritten("canary/fake.mjs", 'const i = args.indexOf("--dry-run");');
  check("站点锁：手写 indexOf 会被抓（自检）", redIndexOf.length === 1, redIndexOf.join("") || "正则没看见假写法");
  const redIncludes = handwritten("canary/fake.mjs", 'const apply = argv.includes("--apply");');
  check(
    "站点锁：手写 includes 会被抓（自检）",
    redIncludes.length === 1,
    redIncludes.join("") || "只抓 indexOf，漏了 includes",
  );
  const greenParams = handwritten("canary/ok.mjs", 'const params = parseParams(argv, { known: new Set(["--check"]) });');
  check("站点锁：正常的 parseParams 调用不误报（自检）", greenParams.length === 0, greenParams.join(""));

  // 自检：证明上面两条真的能红（喂假源码，不改现场）。
  const fakeSource = "canary/new-consumer.mjs";
  const withFake = [...sources, { file: fakeSource, source: "const dir = dataDirFrom(raw, fallback);" }];
  const redNew = siteProblems(lock, withFake);
  check(
    "站点锁：加一个未登记的调用点会红（自检）",
    redNew.added.some((item) => item.startsWith(`dataDirFrom ← ${fakeSource}`)),
    redNew.added.join("；") || "对账函数没看见假调用点——锁表与实况一致时这条也必须红",
  );
  const withStale = cloneLock(lock);
  const firstSite = Object.values(withStale.sites ?? {})[0];
  if (firstSite !== undefined && Array.isArray(firstSite.consumers)) {
    firstSite.consumers.push({ file: "canary/nobody.mjs", why: "自检用：这个文件不调用" });
  }
  const redGone = siteProblems(withStale, sources);
  check(
    "站点锁：登记的消费者不再调用也会红（自检）",
    redGone.stale.some((item) => item.endsWith("← canary/nobody.mjs")),
    redGone.stale.join("；") || "对账函数没看见过期的登记——防漂那一条是空的",
  );
}
