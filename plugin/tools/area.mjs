// 分区域：memory_area（建区/移区）+ memory_restore / memory_set_area / memory_retitle（维护工具）。
//
// 规矩与前两个域相同：只经 store 取状态，不持有索引。
// 这一个域特殊在**会改结构**：移除区要级联归档、建区/移区会改变区表。
// 区表缓存由 areas 订阅 ledger.append 自动失效（P2），工具不再手动作废——
// 手工 invalidate 正是"第二份状态"最容易长出来的地方。

import { normKey } from "../lib/model.mjs";
import { checkAreaName } from "../lib/area-table.mjs";
import { KEY_MAX } from "../lib/limits.mjs";
import { assertIn, assertShape } from "../lib/validate.mjs";

export function createAreaTools({ defineTool, ledger, areas, write }) {
  const restore = defineTool({
    name: "memory_restore",
    description:
      "把一块已归档的记忆放回视图（status 改回 active），它原有的关系随之复活。只对 archived 有效：被取代（superseded）的不能还原——它的位置已经被新版本占了，要改就写新版本。",
    parameters: {
      id: { type: "string", required: true, description: "要还原的节点 id。" },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          text: `已还原：${value.id}「${value.key}」回到 active${(value.warnings ?? []).length > 0 ? `\n注意：${value.warnings.join("；")}` : ""}`,
        },
      ],
    },
    async execute(args) {
      return ledger.serial(async () => {
        ledger.requireLoaded();
        if (args.id !== undefined && typeof args.id !== "string") {
          throw new Error(`memory_restore 的 id 必须是字符串；收到 ${JSON.stringify(args.id)}。`);
        }
        const id = String(args.id ?? "").trim();
        // 2026-12-08（T4）：空 id 与「id 不存在」要分开说——前者是缺参，后者才该去查库。
        if (id === "") throw new Error("memory_restore 需要 id：先用 memory_search 取准确 id。");
        const node = ledger.live(id);
        if (node === undefined) {
          throw new Error(`没有这个 id：${id}`);
        }
        if (node.status !== "archived") {
          throw new Error(
            `只有已归档的块能还原；${id} 当前是 ${node.status}。` +
              (node.status === "superseded"
                ? "被取代的不能还原——它的位置已被新版本占了，要改就写新版本。"
                : "它本来就活着，不需要还原。"),
          );
        }
        // 冲突只认 active：superseded 的替身不会因为这次还原变成活块
        // （A 写 → S 被 A 取代 → A 归档，是「最新版进了归档」的常见形态，S 不该拦住它）。
        const clash = ledger.all().find(
          (other) =>
            other.id !== id &&
            other.scope === node.scope &&
            normKey(other.key) === normKey(node.key) &&
            other.status === "active",
        );
        if (clash !== undefined) {
          throw new Error(
            `同 scope、同 key 已有活着的记忆：${clash.id}「${clash.key}」（${clash.status}）。先处理它，否则会出现两条同名活记忆。`,
          );
        }
        const warnings = [];
        const brokenTest =
          Array.isArray(node.stats?.tests) && node.stats.tests.some((test) => test?.verdict === "broken");
        // broken 现在也会置 tested=true（2026-11-27），所以判据只看「有没有被推翻的记录」。
        if (node.kind === "lesson" && brokenTest) {
          warnings.push("它是作为「被推翻的教训」归档的，还原后仍算未经检验");
        }
        await ledger.append({ t: "status", id, status: "active" });
        return {
          status: "restored",
          id,
          key: String(node.key ?? ""),
          warnings,
        };
      });
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Restore memory",
      kind: "other",
      rawInput: args,
    }),
  });

  const setArea = defineTool({
    name: "memory_set_area",
    description:
      "维护工具：改一块已有记忆的分区（追加一条 area 事件）。补区/摘区用；新写入请在 memory_write 的 area 参数里给。空数组＝摘成未分区。",
    parameters: {
      id: { type: "string", required: true, description: "要改区的节点 id。" },
      area: {
        type: "array",
        items: { type: "string" },
        required: true,
        description: "新的分区列表；空数组表示摘成未分区。",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          text:
            `已改区：${value.id}「${value.key}」 ` +
            `${value.from.length > 0 ? value.from.join("、") : "(未分区)"} → ` +
            `${value.to.length > 0 ? value.to.join("、") : "(未分区)"}`,
        },
      ],
    },
    async execute(args) {
      return ledger.serial(async () => {
        ledger.requireLoaded();
        if (args.id !== undefined && typeof args.id !== "string") {
          throw new Error(`memory_set_area 的 id 必须是字符串；收到 ${JSON.stringify(args.id)}。`);
        }
        if (!Array.isArray(args.area) || args.area.some((id) => typeof id !== "string")) {
          throw new Error(`memory_set_area 的 area 必须是字符串数组；收到 ${JSON.stringify(args.area)}。`);
        }
        const id = String(args.id ?? "").trim();
        // 2026-12-08（T4）：缺参与查无此条分开报（与 memory_restore 同口径）。
        if (id === "") throw new Error("memory_set_area 需要 id：先用 memory_search 取准确 id。");
        const node = ledger.live(id);
        if (node === undefined) {
          throw new Error(`没有这个 id：${id}`);
        }
        // 2026-12-08（T1+T5）：空白区名与 write 同口径拒；每个名字过 NFKC+trim 归一，
        // 否则 `Ａ` 与 `A` 会写成两个区，而检索侧只认其中一个。
        const wanted = [...new Set(args.area.map((entry) => checkAreaName(entry, "memory_set_area 的区名")))];
        const table = areas.table();
        // 种子读不到时区名无从校验（与 classify 同一条降级），状态行已有告警。
        if (table.seedReadable) {
          const bad = wanted.filter((x) => !table.byId.has(x));
          if (bad.length > 0) {
            throw new Error(`未知的区：${bad.join("、")}。可用：${[...table.byId.keys()].join(" | ")}。`);
          }
        }
        const from = areas.of(node);
        await ledger.append({ t: "area", id, area: wanted });
        return { status: "moved", id, key: String(node.key ?? ""), from, to: wanted };
      });
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Set area: ${args.id ?? ""}`,
      kind: "other",
      rawInput: args,
    }),
  });

  const area = defineTool({
    name: "memory_area",
    description:
      "管理分区（区＝结构模块）。三种动作差别很大，必须用 action 显式选，不设默认值。create＝立区（安全、可撤）：区名应与项目目录同名，layer=public 的区默认参与召回、special 要 area 点名；立区即生效（写一条 areaDef），不需要改 areas.json，也没有后续「定」这一步。update＝改生长区的 layer/desc（种子区由 areas.json 决定，工具拒绝）。remove＝移除（破坏性）：只属于这个区的活块随之归档（维护模式下可 memory_restore 放回），还有别的区的块只摘掉这个区；块从不物理删除，种子里的公共区不许移除。",
    parameters: {
      action: {
        type: "string",
        required: true,
        enum: ["create", "update", "remove"],
        description: "显式三选一：create=立区（安全、可撤）；update=改生长区的 layer/desc；remove=移除（活块会随区归档）。",
      },
      id: { type: "string", required: true, description: "区名，如 生物。" },
      layer: {
        type: "string",
        enum: ["public", "special"],
        description: "默认 special；public 表示默认可见的公共区。create 可省略（缺省 special）；update 时给 layer 或 desc 至少一项。",
      },
      desc: { type: "string", description: "一句话：这个区放什么。create 时写；update 时改它（与 layer 至少给一项）。" },
      force: { type: "boolean", description: "近名冲突时仍然新建。只在 create 时用。" },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => {
        if (value.status === "removed") {
          const archived = value.archived ?? [];
          const detached = value.detached ?? [];
          return [
            {
              type: "text",
              text:
                `已移除区：${value.id}。` +
                `随区归档 ${archived.length} 块${archived.length > 0 ? `（${archived.join("、")}；维护模式下可 memory_restore 放回）` : ""}；` +
                `摘出但仍活着 ${detached.length} 块${detached.length > 0 ? `（${detached.join("、")}）` : ""}。` +
                `关系不用动：另一端已归档的纤维自动失效。` +
                `注意 areas.json 里若还列着这个区，请删掉那一行（事件已经压过它）。`,
            },
          ];
        }
        if (value.status === "updated") {
          return [
            {
              type: "text",
              text: `已改区：${value.id} ${value.from.layer}→${value.to.layer}${value.to.desc ? `——${value.to.desc}` : ""}`,
            },
          ];
        }
        if (value.status === "exists") {
          return [
            {
              type: "text",
              text: `区已存在：${value.id}（${value.layer}）${value.desc ? `——${value.desc}` : ""}${value.warning ? `\n注意：${value.warning}` : ""}`,
            },
          ];
        }
        if (value.status === "near") {
          return [
            {
              type: "text",
              text: `没有新建：已有近名区 ${value.existing.join("、")}。要合并就用已有区名；确实不同就给 force:true。`,
            },
          ];
        }
        return [
          {
            type: "text",
            text: `已建区：${value.id}（${value.layer}）${value.desc ? `——${value.desc}` : ""}。立即生效：检索、分拣与写入校验按 layer 走，不需要任何后续动作。`,
          },
        ];
      },
    },
    async execute(args) {
      return ledger.serial(async () => {
        ledger.requireLoaded();
        // 2026-12-08（T5）：区名走唯一归一（NFKC + trim + 长度）。create/update/remove 共用这一行——
        // 归一化之后「Ａ」与「A」是同一个 id，所以删的也是同一个区（不能只统一建区那一侧）。
        const id = checkAreaName(args.id, "memory_area 的区名");
        // layer 是闭合两值：落在集合外就拒，别让它一路滑到 ledger 里被当成 special（2026-12-02）。
        if (args.layer !== undefined) assertIn(["public", "special"], args.layer, "memory_area 的 layer");
        // 旧形状（remove:true）必须显式拒绝，不能只删参数：删掉之后多余参数会被忽略，
        // 于是「移除」会静默变成「建区」——错在不可逆的那一侧的反面，但同样没人会发现。
        if (args.remove !== undefined) {
          throw new Error('memory_area 的 remove 参数已取消：改用 action:"remove"。留着它会被当成建区处理。');
        }
        // 参数表闭合（2026-12-02）：旧 remove 只是「已知坏键」之一，换名字的同一条路还开着。
        assertShape(
          {
            action: { type: "string" },
            id: { type: "string" },
            layer: { type: "string" },
            desc: { type: "string" },
            force: { type: "boolean" },
          },
          args,
          "memory_area",
        );
        // action 没有默认值：两个动作的可逆性差一个数量级，默认任何一边都是替调用方做决定。
        const action = String(args.action ?? "").trim();
        if (action !== "create" && action !== "update" && action !== "remove") {
          throw new Error(
            `memory_area 需要 action：\"create\"（立区）| \"update\"（改生长区的 layer/desc）| \"remove\"（移除，活块随区归档）。收到 ${JSON.stringify(args.action)}。`,
          );
        }
        const table = areas.table();
        // 种子区的定义只在 areas.json：create/update 都不能改它（2026-12-03，R-3 硬拒）。
        const isSeed = (areaId) => table.seedIds.has(areaId);
        if (action === "update") {
          if (!table.byId.has(id)) throw new Error(`没有这个区：${id}。`);
          if (isSeed(id)) {
            throw new Error(
              `「${id}」是种子区：layer/desc 由 areas.json 决定；改它请改文件（区表有 60 秒缓存，或重载插件后生效）。`,
            );
          }
          if (args.layer === undefined && args.desc === undefined) {
            throw new Error("memory_area update 需要至少一项：layer 或 desc。");
          }
          const def = table.byId.get(id);
          const layer = args.layer === undefined ? def.layer : args.layer;
          // 下面这行是 M34 的锚点：改层必须真的落进 areaDef。
          const desc = args.desc === undefined ? def.desc : String(args.desc).trim();
          if (layer === def.layer && desc === def.desc) {
            return { status: "exists", id, layer, desc };
          }
          await ledger.append({ t: "areaDef", id, layer, desc });
          return { status: "updated", id, from: { layer: def.layer, desc: def.desc }, to: { layer, desc } };
        }
        if (action === "remove") {
          if (!table.byId.has(id)) throw new Error(`没有这个区：${id}。`);
          // 2026-12-02（R-1）：分区表读不到的窗口里，table.byId 只有生长区——下面按 byId 判「别的区」
          // 会把种子区名整片滤掉，同属种子区的活块因此被当成「只属于此区」归档，区归属不可逆地丢失。
          // remove 是唯一不可逆的动作，这个窗口里宁可不让删。
          // 2026-12-05（A-1）：单条种子非法现在也会把 seedReadable 置 false（rejected 非空），同一道闸在这里生效。
          if (table.seedReadable === false) {
            const rejected = table.rejected ?? [];
            const why = rejected.length > 0
              ? `分区表有 ${rejected.length} 条种子非法（${rejected.map((row) => row.id || "(空 id)").join("、")}）`
              : "分区表读不到";
            throw new Error(`${why}（降级窗口）：此时删区会误判块的归属，先修好 areas.json 再删。`);
          }
          if (isSeed(id) && table.publicIds.includes(id)) {
            throw new Error(
              `「${id}」是种子里的公共区：移除它会改变全局可见性，那是规则层的事，请在 areas.json 里改。`,
            );
          }
          const archived = [];
          const detached = [];
          const ops = [];
          // 先取快照：批量里节点状态在提交前不变；区表用现在这一刻的。
          const targets = ledger.all();
          for (const node of targets) {
            const held = areas.of(node);
            if (!held.includes(id)) continue;
            const remaining = held.filter((other) => other !== id && table.byId.has(other));
            if (remaining.length > 0) {
              // 块还在别的模块里：只把它从这个模块摘出去，不动它的死活。
              ops.push({ t: "area", id: String(node.id), area: remaining });
              // 2026-12-05（E-4）：只有 active 才算「摘出但仍活着」——归档/被取代的块不在召回池。
              if (node.status === "active") detached.push(String(node.id));
              continue;
            }
            if (node.status === "active") {
              // 只属于这个模块的活块：随区归档（不是删除，可 memory_restore 放回）。
              // 同时摘成未分区：否则归档块会挂着已删区的 id，restore 回来就是悬空区。
              ops.push({ t: "status", id: String(node.id), status: "archived" });
              ops.push({ t: "area", id: String(node.id), area: [] });
              archived.push(String(node.id));
              continue;
            }
            // archived / superseded：不在召回池里，也摘成未分区——
            // 否则 archived 块会挂着已删区的 id；dangling 只看 active/superseded，归档期间不报，
            // 日后 restore 时才冒出来。趁整模块移除一起清掉。
            ops.push({ t: "area", id: String(node.id), area: [] });
          }
          ops.push({ t: "areaUndef", id });
          try {
            // 整批一次落盘、失败整批回滚：不会留下「部分归档、部分摘区」的中间态。
            await ledger.mutate(ops);
          } catch (error) {
            throw new Error(
              `移除「${id}」失败：本次未应用任何改动（整批回滚）。原因：${error?.message ?? error}`,
            );
          }
          // 关系一个都不用动：另一端被归档后，纤维自动失效（活性是算出来的，不是记出来的）。
          return { status: "removed", id, archived, detached };
        }
        if (isSeed(id)) {
          // 硬拒（2026-12-03，R-3）：写了也会被种子/移除标记压过，所以一个字都不写，只如实回。
          // E-5（2026-12-05）：种子区被 areaUndef 移除后 byId 里没有了，定义要从 seedById 取——
          // 否则这里回的是空 layer/desc。
          const def = table.byId.get(id) ?? table.seedById?.get(id);
          return {
            status: "exists",
            id,
            layer: def?.layer ?? "",
            desc: def?.desc ?? "",
            warning:
              "种子区：layer/desc 由 areas.json 决定，create 不会改变它。被移除的种子区要恢复：先删 areas.json 里那行种子，再 create（areaDef 会把 graph.json 的 areas.removed 里同 id 一并清掉）；只改 areas.json 不删 removal 标记不够。",
          };
        }
        if (table.byId.has(id)) {
          const def = table.byId.get(id);
          const requestedDesc = args.desc === undefined ? undefined : String(args.desc).trim();
          const ignored = [];
          if (args.layer !== undefined && args.layer !== def.layer) ignored.push("layer");
          if (requestedDesc !== undefined && requestedDesc !== def.desc) ignored.push("desc");
          return {
            status: "exists",
            id,
            layer: def.layer,
            desc: def.desc,
            ...(ignored.length > 0
              ? { warning: `请求的 ${ignored.join("/")} 未生效：改生长区用 action:"update"，种子区改 areas.json` }
              : {}),
          };
        }
        const norm = (s) => String(s).replace(/[《》〈〉\s（）()【】[\]·\-—_、，,。]/g, "");
        // 2026-12-05（§五②）：删掉 R-3「暂缓」旧注释——硬拒已在上面落地，留着只会让人以为还没做。
        const near = [...table.byId.keys()].filter((key) => {
          const a = norm(key);
          const b = norm(id);
          return a.length > 0 && b.length > 0 && (a === b || a.includes(b) || b.includes(a));
        });
        if (near.length > 0 && args.force !== true) {
          return { status: "near", id, existing: near };
        }
        const layer = args.layer === "public" ? "public" : "special";
        const desc = String(args.desc ?? "").trim();
        await ledger.append({ t: "areaDef", id, layer, desc });
        return { status: "created", id, layer, desc };
      });
    },
    presentCall: (args) => ({
      card: "generic",
      // 2026-12-05（低14）：三值映射——update 不该显示成 create。
      title: `Area ${args.action === "remove" ? "remove" : args.action === "update" ? "update" : "create"}: ${args.id ?? ""}`,
      kind: "other",
      rawInput: args,
    }),
  });

  const retitle = defineTool({
    name: "memory_retitle",
    description:
      "维护工具：改一块 active 记忆的 key（标题）。同 scope 下已有活着的同 key 会被拒；不改正文、标签、关系与取代链。",
    parameters: {
      id: { type: "string", required: true, description: "要改标题的节点 id。" },
      key: { type: "string", required: true, description: `新的短标题（≤${KEY_MAX} 字）。` },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          text: `已改标题：${value.id}「${value.from || "(无标题)"}」→「${value.to}」`,
        },
      ],
    },
    async execute(args) {
      return ledger.serial(async () => {
        ledger.requireLoaded();
        if (typeof args.id !== "string" || args.id.trim().length === 0) {
          throw new Error("memory_retitle 需要非空的 id。");
        }
        if (typeof args.key !== "string" || args.key.trim().length === 0) {
          throw new Error("memory_retitle 需要非空的 key。");
        }
        return write.retitle(args);
      });
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Retitle memory: ${args.key ?? ""}`,
      kind: "other",
      rawInput: args,
    }),
  });

  // 名字只留在各 defineTool 与 lib/tool-face.mjs：这里返回工具对象本身，index 按 tool.name 建映射，
  // 不再手抄公共名（2026-12-05 去重；否则 index 是第二份维护工具名字清单）。
  return { resident: area, maintenance: [restore, setArea, retitle] };
}
