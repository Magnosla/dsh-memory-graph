// 结构守卫：导入白名单、schema 形状、空参数必报错、头注释依赖对账。
// 这三条以前只在手册 §3 的散文里；现在由测试盯着，谁回退谁红。
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { check, errorHint, freshRoot, makeHarness, PLUGIN } from "../harness.mjs";
import { isAllowedImport, sanitize } from "../../lib/policy-scan.mjs";
import { GATED_DIRS, libWriteProblems } from "../../lib/layers.mjs";
import { createLedger } from "../../organs/ledger.mjs";
import { createAreas } from "../../organs/areas.mjs";
import { checkContracts, workspaceRootViolations } from "../contracts-check.mjs";
import { callSiteProblems } from "../../lib/call-sites.mjs";
import { AUTHORITIES, KINDS, OUTPUTS, SHAPES } from "../../lib/contracts.mjs";
import { SMOKES } from "../contract-smoke.mjs";
import { profilePatchPath } from "../../lib/paths.mjs";
import { createBackupGuard, NEEDS } from "../../lib/backup-guard.mjs";
import { NEEDS as WRITE_NEEDS } from "../../lib/write-guard.mjs";
import { NEEDS as DOC_NEEDS } from "../../lib/doc-guard.mjs";
import { NEEDS as CHANGELOG_NEEDS } from "../../lib/changelog-guard.mjs";
import { NEEDS as DOCS_NEEDS } from "../../lib/docs-backup.mjs";

// covers-gap 不认 "*"（2026-12-04 已核），新文件必须点名——否则"全树静态检查"只是没分类。
export const covers = ["*", "lib/contracts.mjs", "lib/scope.mjs", "lib/call-sites.mjs"];

function walk(dir, prefix) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full, rel) : [rel];
  });
}

function productionFiles() {
  const files = readdirSync(PLUGIN)
    .filter((name) => /\.(mjs|js)$/.test(name))
    .map((name) => join(PLUGIN, name));
  // 目录清单只从 LAYERS 读：手写清单漏过 domains（2026-11-22 审计发现），扫描面缺一层等于守卫没管它。
  for (const dir of GATED_DIRS) {
    const base = join(PLUGIN, dir);
    for (const rel of walk(base, "")) if (rel.endsWith(".mjs")) files.push(join(base, rel));
  }
  return files;
}

const importSpecs = (source) =>
  [...source.replace(/\/\/.*$/gm, "").matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map(
    (m) => m[1],
  );

// all-text 扫描的共用口径：先剥注释（注释里的旧写法/数字不算生产代码），再按词边界找数字。
// 2026-12-05：改用 policy-scan 的词法状态机——原先的 `/*…*/` 正则会把行注释里的 `/*`
// （index.js 的 "@deepseek-ai/*"）当成块注释开头，把后面几十行整段抹掉，M532 因此永远打不中。
const withoutComments = (source) => sanitize(source, { keepStrings: true, keepRegex: true });
const bareNumberIn = (source, number) =>
  new RegExp(`(?<![\\w.$])${number}(?![\\w.])`).test(withoutComments(source));

// 头注释的「依赖：」行：注释是资产，注释里的方法名却会随器官换代慢慢失真
// （2026-12-01：domains/intake 同时挂着 ledger 的 archived 与 lib/replay）。
// 只认「目标 的 名字/名字」这一段；散文（注入的 incoming 读端口）、node:* 与层目录名不判。
function depClaims(source) {
  const match = String(source).match(/^\/\/ 依赖：(.+)$/m);
  if (match === null) return [];
  const claims = [];
  for (const segment of match[1].replace(/。$/, "").split("、")) {
    const parsed = segment.trim().match(/^(\S+) 的 (.+)$/);
    if (parsed === null) continue;
    const names = parsed[2]
      .split("/")
      .map((item) => item.trim())
      .filter((item) => /^[A-Za-z_$][\w$]*$/.test(item));
    if (names.length > 0) claims.push({ target: parsed[1], names });
  }
  return claims;
}

// 判据只认「名字在目标器官真实返回的面里」。扫源码文本会让状态值冒充方法名：
// intake 的 `archived` 在源码里出现 3 次（都是 status 字符串），恰好是这次误判的来源。
function depProblems(claims, surfaces) {
  const organ = [];
  const lib = [];
  for (const { file, target, names } of claims) {
    if (surfaces[target] !== undefined) {
      const keys = new Set(Object.keys(surfaces[target]));
      for (const name of names) if (!keys.has(name)) organ.push(`${file}: ${target}.${name} 不在实际接口上`);
      continue;
    }
    if (!target.startsWith("lib/")) continue; // node:*、注入端口、层目录名：判不了，不判
    // 两种写法并存：`lib/model`（入口）与 `lib/diary-write.mjs`（带后缀）；补 .mjs 前先归一，
    // 否则会去找 lib/diary-write.mjs.mjs（2026-12-01 首跑即撞上）。
    const path = join(PLUGIN, `${target.replace(/\.mjs$/, "")}.mjs`);
    if (!existsSync(path)) {
      lib.push(`${file}: ${target}.mjs 不存在`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    for (const name of names) if (!text.includes(name)) lib.push(`${file}: ${target}.mjs 里没有 ${name}`);
  }
  return { organ, lib };
}
export async function run() {
  const offenders = productionFiles().flatMap((file) =>
    importSpecs(readFileSync(file, "utf8"))
      .filter((spec) => !isAllowedImport(spec))
      .map((spec) => `${file}: ${spec}`),
  );
  check("生产代码只 import node: 与相对路径", offenders.length === 0, offenders.slice(0, 5).join("；"));
  check(
    "导入白名单能抓住裸包名",
    importSpecs('import "left-pad";').filter((spec) => !isAllowedImport(spec)).length === 1,
    "",
  );

  // R3：lib 只准读。扫描只看 lib/ 下的写盘调用；冻结名单只准减少（2026-11-24）。
  const libFiles = walk(join(PLUGIN, "lib"), "")
    .filter((rel) => rel.endsWith(".mjs"))
    .map((rel) => ({ rel: `lib/${rel}`, src: readFileSync(join(PLUGIN, "lib", rel), "utf8") }));
  const writeProblems = libWriteProblems(libFiles);
  check("lib 里只有冻结名单在写盘（只准减少）", writeProblems.length === 0, writeProblems.join("；"));
  check(
    "lib 写盘扫描能抓住新写点",
    libWriteProblems([{ rel: "lib/new.mjs", src: 'writeText("a", "b");' }]).length === 1,
    "",
  );

  const root = freshRoot("static-guards");
  try {
    const h = makeHarness(root);
    const names = h.names();
    const badSchema = names.filter((name) => {
      const schema = h.schema(name);
      return (
        schema === undefined ||
        schema.type !== "object" ||
        schema.properties === null ||
        typeof schema.properties !== "object" ||
        !Array.isArray(schema.required)
      );
    });
    check(
      "每个工具的 parameters 都是 object schema（含 properties/required）",
      badSchema.length === 0,
      badSchema.join("、"),
    );

    const hints = {
      memory_search: ["query"],
      memory_read: ["id"],
      memory_write: ["kind"],
      memory_area: ["action", "区名"],
      memory_cite: ["id"],
      memory_suggest: ["id"],
      memory_expand: ["id"],
      memory_link: ["from", "targets", "note"],
      memory_unlink: ["from", "id"],
      memory_test: ["id"],
      diary_write: ["hook"],
    };
    const accepted = [];
    const vague = [];
    for (const name of names) {
      let message = "";
      try {
        await h.call(name, {});
        accepted.push(name);
        continue;
      } catch (error) {
        message = String(error?.message ?? error);
      }
      const hint = hints[name];
      if (hint !== undefined && !hint.some((word) => message.includes(word))) {
        vague.push(`${name}: ${message}`);
      }
    }
    check("每个工具空参数都会报错", accepted.length === 0, accepted.join("、"));
    check("空参数错误里带参数名", vague.length === 0, vague.slice(0, 3).join("；"));

    // 崩溃提示：TDZ 只说"不能访问"，不说该改什么；这一层把修法附上。
    check(
      "TDZ 崩溃会指出修法",
      errorHint("Cannot access 'x' before initialization").includes("模块顶层"),
      errorHint("Cannot access 'x' before initialization"),
    );
    check("认不出的崩溃不附会", errorHint("别的错误") === "", errorHint("别的错误"));

    // 头注释依赖对账：注释是资产，失真的注释会让读代码的人（包括评审）按不存在的接口推理。
    // 表面取自真实工厂（与 index.js 的组装同源），不是另抄一份清单——清单也会漂。
    const surfaceLedger = createLedger({ graphPath: join(root, "graph.json") });
    const surfaces = {
      ledger: surfaceLedger,
      areas: createAreas({ seedPath: join(root, "areas.json"), ledger: surfaceLedger }),
    };
    const claims = productionFiles().flatMap((file) => {
      const rel = file.slice(PLUGIN.length + 1).split("\\").join("/");
      return depClaims(readFileSync(file, "utf8")).map((claim) => ({ ...claim, file: rel }));
    });
    const drift = depProblems(claims, surfaces);
    check("头注释依赖的器官方法都在实际接口上", drift.organ.length === 0, drift.organ.slice(0, 5).join("；"));
    check("头注释点名的 lib 文件存在且含该符号", drift.lib.length === 0, drift.lib.slice(0, 5).join("；"));
    // 两条检查自己也要能红：假的依赖必须被点出来，否则「全绿」只是没查。
    check(
      "依赖检查能抓住不存在的器官方法",
      depProblems([{ file: "假文件.mjs", target: "ledger", names: ["archived"] }], surfaces).organ.length === 1,
      "",
    );
    check(
      "依赖检查能抓住不存在的 lib 文件",
      depProblems([{ file: "假文件.mjs", target: "lib/replay", names: ["normKey"] }], surfaces).lib.length === 1,
      "",
    );

    // data 边：声明图在 lib/contracts.mjs；扫描面 = 每行 refs 的文件 + 声明 NEEDS 的五个守卫。
    // 不再手挑第二个清单——refs 就是声明面；调用点与 refs 的对账在 call-sites 里做。
    const sourceOf = (rel) => readFileSync(join(PLUGIN, rel), "utf8");
    const consumers = [
      ["lib/backup-guard.mjs", NEEDS],
      ["lib/write-guard.mjs", WRITE_NEEDS],
      ["lib/doc-guard.mjs", DOC_NEEDS],
      ["lib/changelog-guard.mjs", CHANGELOG_NEEDS],
      ["lib/docs-backup.mjs", DOCS_NEEDS],
    ];
    const allSources = productionFiles().map((abs) => ({
      file: abs.slice(PLUGIN.length + 1).split("\\").join("/"),
      source: readFileSync(abs, "utf8"),
    }));
    // 2026-12-07：forbid 扫全树（声明面 lib/contracts.mjs 除外——表里写着 forbid 的正文，扫它等于自指）；
    // needs/reads 仍只挂在五个守卫上。
    const allModulesByFile = new Map(
      allSources.filter((item) => item.file !== "lib/contracts.mjs").map((item) => [item.file, item]),
    );
    for (const [file, needs] of consumers) {
      const prev = allModulesByFile.get(file) ?? { file, source: sourceOf(file) };
      allModulesByFile.set(file, { ...prev, needs, reads: needs.map((need) => need.key) });
    }
    const allModules = [...allModulesByFile.values()];
    const realModules = allModules;
    // 根 CLI 不在 modules 里：给它们一份 sources，消费者接线在 checkContracts 里核（2026-12-06）。
    const sources = {
      "gate.mjs": sourceOf("gate.mjs"),
      "reload.mjs": sourceOf("reload.mjs"),
      "check-injection.mjs": sourceOf("check-injection.mjs"),
      "index.js": sourceOf("index.js"),
      "graph-stats.mjs": sourceOf("graph-stats.mjs"),
      "diary.mjs": sourceOf("diary.mjs"),
      "lib/gate-steps.mjs": sourceOf("lib/gate-steps.mjs"),
    };
    const base = { outputs: OUTPUTS, modules: allModules, sources, shapes: SHAPES, authorities: AUTHORITIES, kinds: KINDS };
    const baseProblems = checkContracts(base);
    check("契约图：workspace.root 基线绿", baseProblems.length === 0, baseProblems.join("；"));
    check(
      "契约图：forbid 扫全树（声明面除外）",
      allModules.length === productionFiles().length - 1,
      `${allModules.length} vs ${productionFiles().length - 1}`,
    );
    check("契约图：13 行已登记", Object.keys(OUTPUTS).length === 13, String(Object.keys(OUTPUTS).length));
    // 2026-12-07：调用点投影与 refs 对账——漏声明、过期声明都红。
    const callProblems = callSiteProblems(OUTPUTS, allSources);
    check("契约图：调用点都已声明", callProblems.length === 0, callProblems.join("；"));
    const undeclaredCaller = callSiteProblems({ "session.id": { ...OUTPUTS["session.id"], refs: [] } }, allSources);
    check(
      "契约图：未声明的调用点会被点出",
      undeclaredCaller.some((item) => item.includes("未在 refs 声明")),
      undeclaredCaller.join("；"),
    );
    const staleRef = callSiteProblems(
      {
        "session.id": {
          ...OUTPUTS["session.id"],
          refs: [...OUTPUTS["session.id"].refs, { file: "lib/limitless.mjs", what: "过期条目" }],
        },
      },
      allSources,
    );
    check("契约图：过期 refs 会被点出", staleRef.some((item) => item.includes("声明过期")), staleRef.join("；"));
    // 2026-12-06：形状/归属/kind 是白名单（不是黑名单）——表里出现未登记的词汇就该红。
    const vocabProblems = checkContracts({ outputs: OUTPUTS, modules: [], sources, shapes: SHAPES, authorities: AUTHORITIES, kinds: KINDS })
      .filter((item) => item.includes("白名单") || item.includes("KINDS"));
    check("契约图：表里的形状/归属/kind 都在白名单", vocabProblems.length === 0, vocabProblems.join("；"));
    const vocabBogus = checkContracts({
      outputs: { ...OUTPUTS, bogus: { shape: "abs-path/v9", authority: "nobody", kind: "weird", producer: "lib/paths.mjs" } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
      kinds: KINDS,
    }).filter((item) => item.includes("白名单"));
    check("契约图：白名单拦截拼错/未登记", vocabBogus.length === 2, vocabBogus.join("；"));
    const kindBogus = checkContracts({
      outputs: { ...OUTPUTS, "profile.patch": { ...OUTPUTS["profile.patch"], kind: "weird" } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
      kinds: KINDS,
    }).filter((item) => item.includes("KINDS"));
    check("契约图：kind 必须在白名单", kindBogus.length === 1, kindBogus.join("；"));
    check(
      "契约图：五处消费者声明同形",
      consumers.every(([, needs]) => needs.every((need) => OUTPUTS[need.id]?.shape === need.shape)),
      consumers.map(([file]) => file).join("、"),
    );
    // 2026-12-06：登记了 refs 就必须核到「真的接上」；空数组、核不到、没调用都红。
    const consumerProblems = baseProblems.filter(
      (item) => item.includes("consumers") || item.includes("消费者") || item.includes("接上"),
    );
    check("契约图：消费者都真的接上", consumerProblems.length === 0, consumerProblems.join("；"));
    const emptyConsumers = checkContracts({
      outputs: { ...OUTPUTS, "profile.patch": { ...OUTPUTS["profile.patch"], refs: [] } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
      kinds: KINDS,
    });
    check("契约图：空 refs（消费者）被拒", emptyConsumers.some((item) => item.includes("refs")), emptyConsumers.join("；"));
    const missingConsumer = checkContracts({
      outputs: { ...OUTPUTS, "profile.patch": { ...OUTPUTS["profile.patch"], refs: [{ file: "nope.mjs", what: "x" }] } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
    });
    check("契约图：核不到消费者就红", missingConsumer.some((item) => item.includes("核不了接线")), missingConsumer.join("；"));
    // import 不是推导：只 import 常量不算第二生产者；裸用才算（2026-12-06）。
    const importOnly = checkContracts({
      outputs: OUTPUTS,
      modules: [{ file: "lib/other.mjs", source: "import { sessionIdOf } from '../lib/host-text.mjs';\n" }],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
    });
    check("契约图：import 不算自己推导", !importOnly.some((item) => item.includes("自己推导")), importOnly.join("；"));
    const rawUse = checkContracts({
      outputs: OUTPUTS,
      modules: [{ file: "lib/other.mjs", source: "const s = agent?.session?.id;\n" }],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
    });
    check("契约图：裸用仍被抓", rawUse.some((item) => item.includes("自己推导")), rawUse.join("；"));
    check(
      "契约图：profile.patch 的 CLI 生产者返回绝对路径",
      isAbsolute(profilePatchPath({ DSH_PROFILE_DIR: process.cwd() })) && profilePatchPath({}) === "",
      String(profilePatchPath({ DSH_PROFILE_DIR: process.cwd() })),
    );
    // 2026-12-06：契约冒烟——登记的输出必须真的产出那个形状（每行一条 probe）。
    const smokeIds = new Set(SMOKES.map((item) => item.id));
    check(
      "契约冒烟：每行都有 probe",
      SMOKES.length === Object.keys(OUTPUTS).length && Object.keys(OUTPUTS).every((id) => smokeIds.has(id)),
      `${SMOKES.length}/${Object.keys(OUTPUTS).length}`,
    );
    for (const { id, probe } of SMOKES) {
      let ok = false;
      let detail = "";
      try {
        ok = probe() === true;
      } catch (error) {
        detail = String(error?.message ?? error);
      }
      check(`契约冒烟：${id}`, ok, detail);
    }

    // 2026-12-05 收口：契约表只剩 data 边的消费面；这五条是 all-text 侧的唯一性，
    // 扫全部生产文件（不只 realModules），新文件抄一份旧写法也会红。
    const relOf = (file) => file.slice(PLUGIN.length + 1).split("\\").join("/");
    const productionRel = productionFiles().map((file) => ({ file, rel: relOf(file) }));
    const offendersOf = (pattern, except) => {
      const excepts = Array.isArray(except) ? except : [except];
      return productionRel
        .filter(({ rel }) => !excepts.includes(rel))
        .filter(({ file }) => pattern.test(withoutComments(readFileSync(file, "utf8"))))
        .map(({ rel }) => rel);
    };

    // 2026-12-07：数据根提示文件（memory-root.json）只许 lib/paths.mjs 按名读写；别处出现即算第二来源。
    const hintOffenders = offendersOf(/memory-root\.json|ROOT_HINT_FILE/, ["lib/paths.mjs", "lib/contracts.mjs"]);
    check("提示文件只在 paths 一处", hintOffenders.length === 0, hintOffenders.slice(0, 5).join("、"));
    check("提示文件检查能抓住别处读取", /memory-root\.json/.test('const p = "memory-root.json";'), "");

    // 2026-12-06：workspaceRootOf 的调用点白名单——器官绕过宿主根直接调它算自己推导。
    const wsCallers = workspaceRootViolations(
      productionFiles().map((file) => ({ file: relOf(file), source: readFileSync(file, "utf8") })),
    );
    check("契约图：workspaceRootOf 只许两处调用", wsCallers.length === 0, wsCallers.slice(0, 5).join("、"));
    check(
      "契约图：调用点白名单放行定义与 guards",
      workspaceRootViolations([
        { file: "lib/guard-path.mjs", source: "export function workspaceRootOf(p) {}" },
        { file: "organs/guards.mjs", source: "const r = workspaceRootOf(pluginDir);" },
      ]).length === 0,
      "",
    );
    check(
      "契约图：别处调 workspaceRootOf 被点出",
      workspaceRootViolations([{ file: "organs/other.mjs", source: "const r = workspaceRootOf(pluginDir);" }]).length === 1,
      "",
    );

    const pathOffenders = offendersOf(/\.replace\(\/\\\\\/g/, "lib/guard-path.mjs");
    check("路径分隔符归一只有 guard-path 一处", pathOffenders.length === 0, pathOffenders.slice(0, 5).join("、"));
    // contracts.mjs 是声明面，里面就写着这个正则——扫它等于自指，跳过；生产模块才算消费者。
    const keyOffenders = offendersOf(/scope[^\n]{0,40}\\u0000/, ["lib/model.mjs", "lib/contracts.mjs"]);
    check("key 槽只有 model.keyIndex 一处", keyOffenders.length === 0, keyOffenders.slice(0, 5).join("、"));
    const writeOffenders = offendersOf(/writeTextAtomic\(/, "lib/atomic.mjs");
    check("覆盖写只有 atomic 的 checked 入口", writeOffenders.length === 0, writeOffenders.slice(0, 5).join("、"));

    const pageOffenders = ["tools/search.mjs", "domains/recall.mjs", "tools/relations.mjs", "domains/relations.mjs"]
      .flatMap((rel) => [10, 20, 8].filter((n) => bareNumberIn(sourceOf(rel), n)).map((n) => `${rel}:${n}`));
    check("页参数只在 limits 一处（10/20/8）", pageOffenders.length === 0, pageOffenders.join("、"));
    const cacheOffenders = [
      ["organs/usage.mjs", [512]],
      ["organs/turn-kind.mjs", [512, 60000]],
      ["index.js", [512]],
      ["organs/injection.mjs", [60000]],
      ["organs/areas.mjs", [60000]],
      ["organs/diary.mjs", [30000]],
    ].flatMap(([rel, nums]) => nums.filter((n) => bareNumberIn(sourceOf(rel), n)).map((n) => `${rel}:${n}`));
    check("缓存容量只在 limits 一处（512/60000/30000）", cacheOffenders.length === 0, cacheOffenders.join("、"));

    // 工具名清单：tools/*.mjs 各自声明 name（与 TOOL_FACE 双向核对在 guards 套件），
    // 这里钉「别处不得再抄一份数组形态的名单」——index 只 import、不重列。
    const toolNameArrays = productionRel
      .filter(({ rel }) => rel !== "lib/tool-face.mjs" && !rel.startsWith("tools/"))
      .filter(({ file }) => {
        const code = withoutComments(readFileSync(file, "utf8"));
        return [...code.matchAll(/\[[^\]]*\]/g)].some((match) => {
          const names = new Set([...match[0].matchAll(/["']((?:memory|diary)_[a-z_]+)["']/g)].map((m) => m[1]));
          return names.size >= 2;
        });
      })
      .map(({ rel }) => rel);
    check("工具名清单只在 tool-face 一处（数组形态）", toolNameArrays.length === 0, toolNameArrays.slice(0, 5).join("、"));

    // forbid 正则本身要能命中旧写法：只声明不验证，等于把「禁止」写成注释。
    const oldPathStyle = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: 'const rel = relative(a, b).replace(/\\\\/g, "/");' }],
    });
    check(
      "契约图：抓手写路径归一",
      oldPathStyle.some((item) => item.includes("自己推导 path.canon")),
      oldPathStyle.join("；"),
    );
    const oldKeyStyle = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: 'const slot = `${scope}\\u0000${normKey(key)}`;' }],
    });
    check(
      "契约图：抓手拼 key 槽",
      oldKeyStyle.some((item) => item.includes("自己推导 key.normalized")),
      oldKeyStyle.join("；"),
    );
    const plainWrite = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: "writeTextAtomic(path, text);" }],
    });
    check(
      "契约图：抓 plain 覆盖写",
      plainWrite.some((item) => item.includes("自己推导 write.text")),
      plainWrite.join("；"),
    );

    const reads = new Set();
    const proxy = new Proxy(
      {
        markerPath: join(root, ".gate-marker"),
        pluginDir: root,
        backupsDir: join(root, "backups"),
        snapshotFn: () => {},
        workspaceRoot: root,
      },
      {
        get(target, key) {
          if (typeof key === "string") reads.add(key);
          return target[key];
        },
      },
    );
    createBackupGuard(proxy);
    check(
      "契约图：backup-guard 真的读了 workspaceRoot",
      NEEDS.every((need) => reads.has(need.key)),
      [...reads].join(","),
    );

    const raw = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: "const s = agent?.session?.id;" }],
    });
    check("契约图：抓原始推导", raw.some((item) => item.includes("自己推导")), raw.join("；"));

    const needsModule = { file: consumers[0][0], source: sourceOf(consumers[0][0]), needs: consumers[0][1], reads: [] };
    const missing = checkContracts({ ...base, modules: [needsModule] });
    check("契约图：抓漏接", missing.some((item) => item.includes("漏接")), missing.join("；"));

    const bumped = {
      ...OUTPUTS,
      "workspace.root": { ...OUTPUTS["workspace.root"], shape: "abs-path/v2" },
    };
    const shape = checkContracts({ outputs: bumped, modules: realModules });
    check("契约图：抓形状升版", shape.some((item) => item.includes("形状")), shape.join("；"));

    const same = checkContracts({
      outputs: {
        ...OUTPUTS,
        "workspace.base": {
          shape: "abs-path/v1",
          authority: "host",
          producer: "organs/guards.mjs",
          distinct: "",
        },
      },
      modules: realModules,
    });
    check("契约图：抓同形同归属", same.some((item) => item.includes("同形状同归属")), same.join("；"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
