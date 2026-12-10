// 契约冒烟（2026-12-06）：每个登记输出，生产者必须真的产出那个形状。
// 与 contracts-check 分工：check 核「声明之间一致」，这里核「声明与实现一致」——调一次生产者。
// 由 static-guards 逐条跑；新增契约行时必须同时加一条 probe（行数对不上会红）。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "../lib/fs-kernel.mjs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeTextAtomic } from "../lib/atomic.mjs";
import { inputRuleOf } from "../lib/change-set.mjs";
import { isMemoryDoc } from "../lib/docs-backup.mjs";
import { sessionIdOf } from "../lib/host-text.mjs";
import { pathArg } from "../lib/guard-args.mjs";
import { pathKey, workspaceRootProvider } from "../lib/guard-path.mjs";
import { keyIndex } from "../lib/model.mjs";
import { checkAreaName, normalizeAreaName } from "../lib/area-table.mjs";
import {
  EXPAND_DEPTH_DEFAULT,
  EXPAND_DEPTH_MAX,
  EXPAND_LIMIT_DEFAULT,
  EXPAND_LIMIT_MAX,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SUGGEST_LIMIT_DEFAULT,
  SUGGEST_LIMIT_MAX,
} from "../lib/limits.mjs";
import { profilePatchPath, resolveDataRoot } from "../lib/paths.mjs";
import { scopeKeyOf } from "../lib/scope.mjs";
import { toolFaceNames } from "../lib/tool-face.mjs";

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "memory-smoke-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const SMOKES = [
  {
    id: "workspace.root",
    probe: () => {
      // 2026-12-09（HS-6）：值只来自宿主 workingDirectory 服务，不再是「插件树往上三层」。
      // 静态冒烟没有宿主，只能核取值器的三条语义：传值即用、传空即空（fail-closed，不推树）、
      // 传函数每次现取（惰性，apply 期拿不到也不锁死）。
      const fixed = workspaceRootProvider(PLUGIN);
      let live = "";
      const lazy = workspaceRootProvider(() => live);
      const emptyBefore = lazy() === ""; // 服务还没就绪：空，不是猜出来的树
      live = PLUGIN;
      return fixed() === PLUGIN && emptyBefore && lazy() === PLUGIN && workspaceRootProvider("")() === "";
    },
  },
  {
    id: "data.root",
    probe: () =>
      withTemp((dir) => {
        // 提示文件记的是 memory 根 + 归属的插件树；data 根取它的父目录。
        writeFileSync(
          join(dir, "memory-root.json"),
          `${JSON.stringify({ root: "D:\\data\\memory", plugin: PLUGIN })}\n`,
          "utf8",
        );
        const hinted = resolveDataRoot({ DSH_PROFILE_DIR: dir });
        const fallback = resolveDataRoot({ DSH_PROFILE_DIR: "", DSH_MEMORY_DATA: "D:/env" });
        return hinted === resolve("D:\\data") && fallback === resolve("D:/env");
      }),
  },
  {
    id: "session.id",
    probe: () => sessionIdOf({ session: { id: "s-1" } }) === "s-1" && sessionIdOf(null) === "",
  },
  {
    id: "profile.patch",
    probe: () =>
      isAbsolute(profilePatchPath({ DSH_PROFILE_DIR: process.cwd() })) && profilePatchPath({}) === "",
  },
  {
    id: "path.fileArg",
    probe: () =>
      pathArg({ file_path: "D:/x.md" }) === "D:/x.md" && pathArg({ path: "a.md" }) === "a.md" && pathArg({}) === "",
  },
  {
    id: "path.canon",
    probe: () =>
      pathKey("C:\\A\\b") === pathKey("c:/a/B") && pathKey("\\\\srv\\share\\a") === "\\\\srv\\share\\a",
  },
  {
    id: "key.normalized",
    probe: () => keyIndex("global", "A B") === "global\u0000ab" && keyIndex("global", "") === "",
  },
  {
    id: "scope.shape",
    probe: () => {
      try {
        scopeKeyOf("bad scope");
        return false;
      } catch {
        // 形状不对必须抛；继续查合法形状。
      }
      return scopeKeyOf("global") === "global" && scopeKeyOf("project:x") === "project:x";
    },
  },
  {
    id: "area.field",
    probe: () => {
      // 区名的身份只有一处：NFKC + trim + 长度；空白拒、超长拒、全角折半角。
      const folded = normalizeAreaName(" Ａ ") === "A" && checkAreaName("Ａ") === "A";
      let blank = false;
      let tooLong = false;
      try {
        checkAreaName("   ");
      } catch {
        blank = true;
      }
      try {
        checkAreaName("长".repeat(41));
      } catch {
        tooLong = true;
      }
      return folded && blank && tooLong;
    },
  },
  {
    id: "doc.owned",
    probe: () =>
      isMemoryDoc("D:\\docs", "D:\\docs\\a.md") === true && isMemoryDoc("D:\\docs", "D:\\other\\a.md") === false,
  },
  {
    id: "write.text",
    probe: () =>
      withTemp((dir) => {
        const path = join(dir, "out.txt");
        writeTextAtomic(path, "x", { backup: false });
        return readFileSync(path, "utf8") === "x";
      }),
  },
  {
    id: "limits.page",
    probe: () =>
      Number.isFinite(SEARCH_DEFAULT_LIMIT) &&
      Number.isFinite(SEARCH_MAX_LIMIT) &&
      SEARCH_DEFAULT_LIMIT <= SEARCH_MAX_LIMIT &&
      EXPAND_DEPTH_DEFAULT <= EXPAND_DEPTH_MAX &&
      EXPAND_LIMIT_DEFAULT <= EXPAND_LIMIT_MAX &&
      SUGGEST_LIMIT_DEFAULT <= SUGGEST_LIMIT_MAX,
  },
  {
    id: "registries",
    probe: () => {
      const names = toolFaceNames();
      return names.length > 0 && names.every((name) => name !== "") && new Set(names).size === names.length;
    },
  },
  {
    id: "gate.inputs",
    probe: () =>
      inputRuleOf("cordis.patch.yml").reload === "always" &&
      inputRuleOf("index.js").level === "D" &&
      inputRuleOf("tests/x.mjs").level === "B" &&
      inputRuleOf("导航.md").level === "A",
  },
  {
    id: "fs.capability",
    probe: () => readFileSync(new URL(import.meta.url)) instanceof Buffer,
  },
];
