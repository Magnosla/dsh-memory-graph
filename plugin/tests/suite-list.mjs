// 套件清单：名字唯一出处是 lib/suite-names.mjs（文档 auto:suites 与这里读同一份）；
// 本文件只负责把名字挂到模块上，不再维护第二份名单。
import * as write from "./suites/write-selftest.mjs";
import * as ledger from "./suites/ledger-selftest.mjs";
import * as recall from "./suites/recall-selftest.mjs";
import * as relations from "./suites/relations-selftest.mjs";
import * as areas from "./suites/areas-selftest.mjs";
import * as usage from "./suites/usage-selftest.mjs";
import * as turnkind from "./suites/turnkind-selftest.mjs";
import * as host_boundary from "./suites/host-boundary-selftest.mjs";
import * as diary_write from "./suites/diary-write-selftest.mjs";
import * as tools from "./suites/tools-selftest.mjs";
import * as host_text from "./suites/host-text-selftest.mjs";
import * as status from "./suites/status-selftest.mjs";
import * as host_wiring from "./suites/host-wiring-selftest.mjs";
import * as guards from "./suites/guards-selftest.mjs";
import * as diary_cli from "./suites/diary-cli-selftest.mjs";
import * as write_guard from "./suites/write-guard-selftest.mjs";
import * as static_guards from "./suites/static-guards-selftest.mjs";
import * as messages from "./suites/messages-selftest.mjs";
import * as affected from "./suites/affected-selftest.mjs";
import * as gate from "./suites/gate-selftest.mjs";
import * as entry_surface from "./suites/entry-surface-selftest.mjs";
import * as protection from "./suites/protection-selftest.mjs";
import * as policy from "./suites/policy-selftest.mjs";
import * as recall_gate from "./suites/recall-gate-selftest.mjs";
import * as post_execute from "./suites/post-execute-selftest.mjs";
import * as grep_summary from "./suites/grep-summary-selftest.mjs";
import * as release from "./suites/release-selftest.mjs";
import * as p1 from "./suites/p1-selftest.mjs";
import * as p4 from "./suites/p4-selftest.mjs";
import * as ps from "./suites/ps-selftest.mjs";
import * as sites from "./suites/sites-selftest.mjs";
import * as decl from "./suites/decl-selftest.mjs";
import * as restore from "./suites/restore-selftest.mjs";
import * as ops from "./suites/ops-selftest.mjs";
import * as render from "./suites/render-selftest.mjs";
import { SUITE_NAMES } from "../lib/suite-names.mjs";

// 名字 → 模块。键是名字把连字符换成下划线后的形态（host-boundary → host_boundary）。
const MODULES = {
  write,
  ledger,
  recall,
  relations,
  areas,
  usage,
  turnkind,
  host_boundary,
  diary_write,
  tools,
  host_text,
  status,
  host_wiring,
  guards,
  diary_cli,
  write_guard,
  static_guards,
  messages,
  affected,
  gate,
  entry_surface,
  protection,
  policy,
  recall_gate,
  post_execute,
  grep_summary,
  release,
  p1,
  p4,
  ps,
  sites,
  decl,
  restore,
  ops,
  render,
};

export const SUITES = SUITE_NAMES.map((name) => {
  const key = name.replace(/-/g, "_");
  const module = MODULES[key];
  if (module === undefined) throw new Error(`suite-list 缺少套件模块：${name}`);
  return { name, module };
});

// 反向：模块表里有、名单里没有的键＝死条目（名字拼错或名单删漏）。
const orphans = Object.keys(MODULES).filter((key) => !SUITE_NAMES.includes(key.replace(/_/g, "-")));
if (orphans.length > 0) throw new Error(`suite-list 的模块表多出名单外的套件：${orphans.join("、")}`);
