// relations：关系域。连边 / 撤边的校验与扇出收集都住在这里。
//
// 拥有：关系类型语义校验、扇出前先收集后落盘、死纤维判定（另一端是否 active）。
// 不拥有：节点表与写序（ledger）、工具 schema 与渲染（tools/relations.mjs）、落盘（ledger.append/mutate）。
// 依赖：lib/links 的类型与判据、注入的 ledger。
import { isManualLinkType, linkEndpointProblem, linkTypes } from "../lib/links.mjs";

export function createRelations({ ledger }) {
  /** 扇出连边：先收集、最后落一次盘（N 条边不该写 N 次整图）。 */
  async function link(args) {
    return ledger.serial(async () => {
      ledger.requireLoaded();
      const from = String(args.from ?? "").trim();
      const type = String(args.type ?? "").trim();
      // required 不是运行时保证（手册 §3⑤），逐项再校验。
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
      const note = String(args.note ?? "").trim();
      const linked = [];
      const noted = [];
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
        if (existing !== undefined) {
          if (note.length > 0 && !existing.note) {
            ops.push({ t: "link", from, to, type, note });
            noted.push(to);
          } else {
            existed.push(to);
          }
          continue;
        }
        // 新建边必须写理由：关系会跟着每次读取被读到，没理由的边等于噪声。
        // 只对新建边要求——已存在的边重连不必再写（幂等），旧边可以后补说明。
        if (note.length === 0) {
          rejected.push({ id: to, reason: "新建边必须写 note：一句话说明凭什么连（证据、推理或出处）" });
          continue;
        }
        const event = { t: "link", from, to, type };
        if (note.length > 0) event.note = note;
        ops.push(event);
        linked.push(to);
      }
      if (ops.length > 0) await ledger.mutate(ops);
      const status =
        linked.length > 0 ? "linked" : noted.length > 0 ? "noted" : existed.length > 0 ? "exists" : "none";
      return { status, from, type, linked, noted, existed, rejected };
    });
  }

  async function unlink(args) {
    return ledger.serial(async () => {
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
