// relations：关系域。连边 / 撤边的校验与扇出收集都住在这里。
//
// 拥有：关系类型语义校验、扇出前先收集后落盘、死纤维判定（另一端是否 active）。
// 不拥有：节点表与写序（ledger）、工具 schema 与渲染（tools/relations.mjs）、落盘（ledger.append/mutate）。
// 依赖：lib/links 的类型与判据、注入的 ledger。
import { isManualLinkType, isPlanDrop, isPlanKeep, isPlanUpdate, linkEndpointProblem, linkTypes, planEdgeChange } from "../lib/links.mjs";
import { assertOneLine } from "../lib/field-rules.mjs";

export function createRelations({ ledger }) {
  /** 扇出连边：先收集、最后落一次盘（N 条边不该写 N 次整图）。 */
  async function link(args) {
    return ledger.serial(async () => {
      // required 不是运行时保证（手册 §3⑤）：先校验参数，再加载图；非字符串不能先被 String() 折叠成"查无此条"。
      if (args.from === undefined) {
        throw new Error("缺少 from 参数；收到 undefined。");
      }
      if (typeof args.from !== "string") {
        throw new Error(`from 必须是字符串；收到 ${JSON.stringify(args.from)}。`);
      }
      if (args.type === undefined) {
        throw new Error("缺少 type 参数；收到 undefined。");
      }
      if (typeof args.type !== "string") {
        throw new Error(`type 必须是字符串；收到 ${JSON.stringify(args.type)}。`);
      }
      ledger.requireLoaded();
      const from = String(args.from ?? "").trim();
      const type = String(args.type ?? "").trim();
      const fromNode = from.length === 0 ? undefined : ledger.get(from);
      if (fromNode === undefined) throw new Error(`from 不存在：${from || "(空)"}`);
      if (!isManualLinkType(type)) {
        throw new Error(
          `未知的关系类型：${type || "(空)"}。可用：${linkTypes().join(" | ")}（supersedes 由 memory_write 自动产生，不手工连）。`,
        );
      }
      const fromProblem = linkEndpointProblem(fromNode);
      if (fromProblem !== null) {
        throw new Error(`${from} 当前不是 active（${fromProblem}）：关系只接在活结论之间。`);
      }
      if (!Array.isArray(args.targets)) {
        throw new Error(`targets 必须是字符串数组；收到 ${JSON.stringify(args.targets)}。`);
      }
      if (args.targets.some((x) => typeof x !== "string")) {
        throw new Error("targets 里每一项都必须是字符串 id。");
      }
      const list = args.targets.map((x) => x.trim());
      if (list.length === 0) throw new Error("targets 至少给一个 id（只连一条也传数组）。");
      // 2026-12-12（W 表）：note 是可选参数，但非字符串不能先进 String() 折成字面说明再落盘。
      if (args.note !== undefined && typeof args.note !== "string") {
        throw new Error(
          `memory_link 的 note 必须是字符串；收到 ${JSON.stringify(args.note)}。note 是可选参数：不想写说明就整个省略该字段，不要传 null。`,
        );
      }
      // 2026-12-12（空值闸对齐）：空 note 曾被 String(...).trim() 折成「没给」——已有边 keep、
      // 新建边 drop，两种含义都说不出口。可选参数不想写说明就整个省略该字段。
      if (typeof args.note === "string" && args.note.trim().length === 0) {
        throw new Error(
          'memory_link 的 note 不能为空字符串；收到 ""。note 是可选参数：不想写说明就整个省略该字段（已存在的边省略 note = 保留原说明）。',
        );
      }
      const note = String(args.note ?? "").trim();
      // 2026-12-12（A13）：note 是一行字段——换行会把一条边说明拆成两行；走统一控制字符闸。
      assertOneLine(args.note ?? "", "memory_link 的 note");
      const linked = [];
      const noted = [];
      const updated = [];
      const existed = [];
      const rejected = [];
      const ops = [];
      for (const to of [...new Set(list)]) {
        // 统一走 ledger.get：压实后的归档块不是"不存在"，要说清是被归档了。
        const target = to.length === 0 ? undefined : ledger.get(to);
        if (target === undefined) {
          rejected.push({ id: to || "(空)", reason: "不存在" });
          continue;
        }
        if (to === from) {
          rejected.push({ id: to, reason: "不能连自己" });
          continue;
        }
        // 关系只接在活结论之间：连到已归档＝立刻死纤维；连到被取代＝连了个过时的结论。
        // 判据只有一份（lib/links.mjs）：器官提交层（含 STALE 重放）跑的是同一个函数。
        const targetProblem = linkEndpointProblem(target);
        if (targetProblem !== null) {
          rejected.push({ id: to, reason: targetProblem });
          continue;
        }
        const source = fromNode;
        const existing = (Array.isArray(source.edges) ? source.edges : []).find(
          (edge) => edge?.to === to && edge?.type === type,
        );
        // 已有边 / 新边 × 带不带 note 的定夺只有一份（lib/links.mjs 的 planEdgeChange）。
        const plan = planEdgeChange(existing, note);
        if (isPlanKeep(plan.kind)) {
          existed.push(to);
          continue;
        }
        if (isPlanUpdate(plan.kind)) {
          ops.push({ t: "link", from, to, type, note: plan.note });
          // 展示分类（不改判据）：原来没说明＝补上说明；原来有说明＝更新说明。
          (existing.note ? updated : noted).push(to);
          continue;
        }
        if (isPlanDrop(plan.kind)) {
          // 新建边必须写理由：关系会跟着每次读取被读到，没理由的边等于噪声。
          rejected.push({ id: to, reason: "新建边必须写 note：一句话说明凭什么连（证据、推理或出处）" });
          continue;
        }
        ops.push({ t: "link", from, to, type, note: plan.note });
        linked.push(to);
      }
      if (ops.length > 0) await ledger.mutate(ops);
      const status =
        linked.length > 0
          ? "linked"
          : updated.length > 0
            ? "updated"
            : noted.length > 0
              ? "noted"
              : existed.length > 0
                ? "exists"
                : "none";
      return { status, from, type, linked, noted, updated, existed, rejected };
    });
  }

  async function unlink(args) {
    return ledger.serial(async () => {
      // 同 link：先判类型，别让 String() 把 null/数字折叠成空串或字面 id，报成"本来就没有这条关系"。
      if (args.from === undefined) {
        throw new Error("缺少 from 参数；收到 undefined。");
      }
      if (typeof args.from !== "string") {
        throw new Error(`from 必须是字符串；收到 ${JSON.stringify(args.from)}。`);
      }
      if (args.to === undefined) {
        throw new Error("缺少 to 参数；收到 undefined。");
      }
      if (typeof args.to !== "string") {
        throw new Error(`to 必须是字符串；收到 ${JSON.stringify(args.to)}。`);
      }
      // 2026-12-12（空值闸对齐）：required 的 to 收到空串曾静默走 removed:false。
      if (args.to.trim().length === 0) {
        throw new Error(`to 不能为空字符串；收到 ${JSON.stringify(args.to)}。`);
      }
      if (args.type === undefined) {
        throw new Error("缺少 type 参数；收到 undefined。");
      }
      if (typeof args.type !== "string") {
        throw new Error(`type 必须是字符串；收到 ${JSON.stringify(args.type)}。`);
      }
      ledger.requireLoaded();
      const from = String(args.from ?? "").trim();
      const to = String(args.to ?? "").trim();
      const type = String(args.type ?? "").trim();
      if (!ledger.has(from)) {
        throw new Error(`from 不存在：${from || "(空)"}`);
      }
      if (!isManualLinkType(type)) {
        throw new Error(`未知的关系类型：${type || "(空)"}。可用：${linkTypes().join(" | ")}。`);
      }
      const source = ledger.live(from);
      const has = (Array.isArray(source.edges) ? source.edges : []).some(
        (edge) => edge?.to === to && edge?.type === type,
      );
      if (!has) return { removed: false, from, to, type };
      await ledger.append({ t: "unlink", from, to, type });
      return { removed: true, from, to, type };
    });
  }

  return { link, unlink };
}
