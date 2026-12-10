// 分区域：memory_area（建区/移区）+ memory_restore / memory_set_area / memory_retitle（维护工具）。
//
// 规矩与前两个域相同：只经 store 取状态，不持有索引。
// 这一个域特殊在**会改结构**：移除区要级联归档、建区/移区会改变区表。
// 区表缓存由 areas 订阅 ledger.append 自动失效（P2），工具不再手动作废——
// 手工 invalidate 正是"第二份状态"最容易长出来的地方。

import { checkAreaDesc, checkAreaName } from "../lib/area-table.mjs";
import { flat } from "../lib/format.mjs";
import { KEY_MAX } from "../lib/limits.mjs";
import { assertShape } from "../lib/validate.mjs";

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
          text: `已还原：${flat(value.id)}「${flat(value.key)}」回到 active${(value.warnings ?? []).length > 0 ? `\n注意：${value.warnings.join("；")}` : ""}`,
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
        if (node.kind === "area") {
          throw new Error(`${id} 是区定义节点，不是记忆：要恢复被移除的区，用 memory_area { action:"create", id: 区名 }。`);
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
        // 2026-12-10（M-12）：判定收进 ledger.activeClash（与 byKeyOf 同源：排除区定义、只认 active）。
        // 原先这里自抄一份全表扫描且不排除 kind=area：建区 + 同名记忆归档后，还原会被区节点假冲突拦死。
        const clash = ledger.activeClash(node.scope, node.key);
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
            `已改区：${flat(value.id)}「${flat(value.key)}」 ` +
            `${value.from.length > 0 ? value.from.map(flat).join("、") : "(未分区)"} → ` +
            `${value.to.length > 0 ? value.to.map(flat).join("、") : "(未分区)"}`,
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
        if (node.kind === "area") {
          throw new Error(`${id} 是区定义节点，不是记忆：区不挂区，改定义用 memory_area。`);
        }
        // 2026-12-08（T1+T5）：空白区名与 write 同口径拒；每个名字过 NFKC+trim 归一，
        // 否则 `Ａ` 与 `A` 会写成两个区，而检索侧只认其中一个。
        const wanted = [...new Set(args.area.map((entry) => checkAreaName(entry, "memory_set_area 的区名")))];
        const table = areas.table();
        const bad = wanted.filter((x) => !table.byId.has(x));
        if (bad.length > 0) {
          throw new Error(`未知的区：${bad.join("、")}。可用：${[...table.byId.keys()].join(" | ") || "（还没有区定义）"}。`);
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
      "管理分区：create 立区（写 kind=area 节点；recallable:true 默认参与召回）/ update 改 desc·recallable / remove 移区（破坏性，级联归档）",
    parameters: {
      action: { type: "string", required: true, enum: ["create", "update", "remove"] },
      id: { type: "string", required: true, description: "区名，如 生物" },
      recallable: { type: "boolean", description: "默认 false；true = 这个区的条目默认参与召回（显式 area 点名不受限）；update 时与 desc 至少给一项" },
      desc: { type: "string", description: "一句话：这个区放什么" },
      force: { type: "boolean", description: "近名冲突时仍然新建" },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => {
        const label = (flag) => (flag === true ? "默认可召回" : "默认不召回");
        if (value.status === "removed") {
          const archived = value.archived ?? [];
          const detached = value.detached ?? [];
          return [
            {
              type: "text",
              text:
                `已移除区：${flat(value.id)}（定义节点已归档，成员不再挂这个区）。` +
                `随区归档 ${archived.length} 块${archived.length > 0 ? `（${archived.map(flat).join("、")}；维护模式下可 memory_restore 放回）` : ""}；` +
                `摘出但仍活着 ${detached.length} 块${detached.length > 0 ? `（${detached.map(flat).join("、")}）` : ""}。` +
                `关系不用动：另一端已归档的纤维自动失效。`,
            },
          ];
        }
        if (value.status === "updated") {
          return [
            {
              type: "text",
              text: `已改区：${flat(value.id)} ${label(value.from.recallable)}→${label(value.to.recallable)}${value.to.desc ? `——${flat(value.to.desc)}` : ""}`,
            },
          ];
        }
        if (value.status === "exists") {
          return [
            {
              type: "text",
              text: `区已存在：${flat(value.id)}（${label(value.recallable)}）${value.desc ? `——${flat(value.desc)}` : ""}${value.warning ? `\n注意：${value.warning}` : ""}`,
            },
          ];
        }
        if (value.status === "near") {
          return [
            {
              type: "text",
              text: `没有新建：已有近名区 ${value.existing.map(flat).join("、")}。要合并就用已有区名；确实不同就给 force:true。`,
            },
          ];
        }
        return [
          {
            type: "text",
            text: `已建区：${flat(value.id)}（${label(value.recallable)}）${value.desc ? `——${flat(value.desc)}` : ""}。立即生效：检索、分拣与写入校验按 recallable 与 keywords 走，不需要任何后续动作。`,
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
        // recallable 是闭合布尔：字符串/数字一律拒，别让它一路滑成「默认可召回」（2026-12-09 投影模型）。
        if (args.recallable !== undefined && typeof args.recallable !== "boolean") {
          throw new Error(`memory_area 的 recallable 必须是布尔；收到 ${JSON.stringify(args.recallable)}。`);
        }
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
            recallable: { type: "boolean" },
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
            `memory_area 需要 action：\"create\"（立区）| \"update\"（改区的 desc/recallable）| \"remove\"（移除，活块随区归档）。收到 ${JSON.stringify(args.action)}。`,
          );
        }
        const table = areas.table();
        if (action === "update") {
          const def = table.byId.get(id);
          if (def === undefined) throw new Error(`没有这个区：${id}。`);
          if (args.recallable === undefined && args.desc === undefined) {
            throw new Error("memory_area update 需要至少一项：recallable 或 desc。");
          }
          const nextRecallable = args.recallable === undefined ? def.recallable : args.recallable;
          const nextDesc = args.desc === undefined ? def.desc : checkAreaDesc(args.desc, "memory_area 的 desc");
          if (nextRecallable === def.recallable && nextDesc === def.desc) {
            return { status: "exists", id, recallable: def.recallable, desc: def.desc };
          }
          // keywords 不在 update 参数里：工具改的是可见性与说明，不是自动分拣词。
          await ledger.append({ t: "areaDef", id, recallable: nextRecallable, desc: nextDesc, keywords: def.keywords });
          return {
            status: "updated",
            id,
            from: { recallable: def.recallable, desc: def.desc },
            to: { recallable: nextRecallable, desc: nextDesc },
          };
        }
        if (action === "remove") {
          if (!table.byId.has(id)) throw new Error(`没有这个区：${id}。`);
          const archived = [];
          const detached = [];
          const ops = [];
          // 先取快照：批量里节点状态在提交前不变；区表用现在这一刻的。
          const targets = ledger.all();
          for (const node of targets) {
            // 区定义节点自己不挂区；只处理成员。
            if (node.kind === "area") continue;
            const held = areas.of(node);
            if (!held.includes(id)) continue;
            const remaining = held.filter((other) => other !== id && table.byId.has(other));
            if (remaining.length > 0) {
              // 块还在别的区里：只把它从这个区摘出去，不动它的死活（迁移到剩余区）。
              ops.push({ t: "area", id: String(node.id), area: remaining });
              // 2026-12-05（E-4）：只有 active 才算「摘出但仍活着」——归档/被取代的块不在召回池。
              if (node.status === "active") detached.push(String(node.id));
              continue;
            }
            if (node.status === "active") {
              // 只属于这个区的活块：随区归档（不是删除，可 memory_restore 放回）。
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
        // create：已存在的区只如实回，不改它的字段（改走 update）。
        const existing = table.byId.get(id);
        if (existing !== undefined) {
          const requestedDesc = args.desc === undefined ? undefined : checkAreaDesc(args.desc, "memory_area 的 desc");
          const ignored = [];
          if (args.recallable !== undefined && args.recallable !== existing.recallable) ignored.push("recallable");
          if (requestedDesc !== undefined && requestedDesc !== existing.desc) ignored.push("desc");
          return {
            status: "exists",
            id,
            recallable: existing.recallable,
            desc: existing.desc,
            ...(ignored.length > 0
              ? { warning: `请求的 ${ignored.join("/")} 未生效：改已有区用 action:"update"` }
              : {}),
          };
        }
        const norm = (s) => String(s).replace(/[《》〈〉\s（）()【】[\]·\-—_、，,。]/g, "");
        const near = [...table.byId.keys()].filter((key) => {
          const a = norm(key);
          const b = norm(id);
          return a.length > 0 && b.length > 0 && (a === b || a.includes(b) || b.includes(a));
        });
        if (near.length > 0 && args.force !== true) {
          return { status: "near", id, existing: near };
        }
        const recallable = args.recallable === true;
        const desc = args.desc === undefined ? "" : checkAreaDesc(args.desc, "memory_area 的 desc");
        await ledger.append({ t: "areaDef", id, recallable, desc, keywords: [] });
        return { status: "created", id, recallable, desc };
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
          text: `已改标题：${flat(value.id)}「${flat(value.from) || "(无标题)"}」→「${flat(value.to)}」`,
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
        if (ledger.live(args.id.trim())?.kind === "area") {
          throw new Error(`${args.id.trim()} 是区定义节点，不是记忆：区名用 memory_area 改。`);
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
