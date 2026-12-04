// 结构守卫：导入白名单、schema 形状、空参数必报错、头注释依赖对账。
// 这三条以前只在手册 §3 的散文里；现在由测试盯着，谁回退谁红。
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { check, errorHint, freshRoot, makeHarness, PLUGIN } from "../harness.mjs";
import { isAllowedImport } from "../../lib/policy-scan.mjs";
import { GATED_DIRS, libWriteProblems } from "../../lib/layers.mjs";
import { createLedger } from "../../organs/ledger.mjs";
import { createAreas } from "../../organs/areas.mjs";

export const covers = ["*"];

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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
