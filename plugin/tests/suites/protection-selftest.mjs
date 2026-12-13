// 守卫纯逻辑：重载前的脏树检查、pwsh/ps 的命令位置与删除减速带、备份标记。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, PLUGIN } from "../harness.mjs";
import { diffCount, stableTreeHash, treeHash } from "../../lib/change-set.mjs";
import { parseArgs } from "../../lib/guard-args.mjs";
import { createBackupGuard } from "../../lib/backup-guard.mjs";
import { createReloadGuard } from "../../lib/reload-guard.mjs";
import { isUnder } from "../../lib/guard-path.mjs";
import { createPwshGuard, isMutationVerb, lex } from "../../lib/pwsh-guard.mjs";
import { createMutationGuard } from "../../lib/mutation-guard.mjs";
import { createSelftestGuard } from "../../lib/selftest-guard.mjs";
import { isShellCall, shellToolNames } from "../../lib/shell-tools.mjs";
import { createPluginManagerGuard } from "../../lib/plugin-manager-guard.mjs";
import { mutationInFlight } from "../../lib/mutation-lock.mjs";
import { lockPathOf } from "../../lib/state-read.mjs";

export const covers = [
  "lib/change-set.mjs",
  "lib/guard-args.mjs",
  "lib/state-read.mjs",
  "lib/mutation-lock.mjs",
  "lib/backup-guard.mjs",
  "lib/reload-guard.mjs",
  "lib/pwsh-guard.mjs",
  "lib/mutation-guard.mjs",
  "lib/selftest-guard.mjs",
  "lib/shell-tools.mjs",
  "lib/shell-workdir.mjs",
  "lib/plugin-manager-guard.mjs",
  "lib/ticket-dir.mjs",
  "lib/guard-path.mjs",
];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "重载守卫：无关工具放行",
      "重载守卫：停用在干净树上照常放行",
      "重载守卫：树干净时放行",
      "树不干净时拒绝重载",
      "重载守卫：停用不绕过 baseline 检查",
      "稳定树哈希跟着非代码输入变",
      "pwsh 守卫：Get-Process pwsh 放行",
      "pwsh 守卫：Get-Content .\\lib\\pwsh-guard.mjs 放行",
      "pwsh 守卫：node -e 放行（eval 规则退役）",
      "pwsh 守卫：Get-Content x -Encoding utf8 放行",
      "pwsh 守卫：单文件相对删除放行",
      "pwsh 守卫：多目标相对 Move 放行（不属于三种形态）",
      "pwsh 守卫：引号内 -WhatIf 的相对单文件放行",
      "pwsh 守卫：-Recurse 首次警告",
      "pwsh 守卫：-Recurse 二次放行",
      "pwsh 守卫：rm -rf 首次警告",
      "pwsh 守卫：工作区外绝对路径首次警告",
      "pwsh 守卫：~ 开头目标按工作目录外首次警告",
      "pwsh 守卫：~ 目标文案不猜绝对路径",
      "pwsh 守卫：~/ 形态的移动同样警告",
      "pwsh 守卫：裸 ~ 同样警告",
      "pwsh 守卫：-Force 首次警告",
      "pwsh 守卫：通配目标首次警告",
      "pwsh 守卫：变量目标首次警告",
      "pwsh 守卫：末尾 -WhatIf 放行",
      "pwsh 守卫：首拒显示工作目录",
      "pwsh 守卫：首拒显示命令原文",
      "pwsh 守卫：首拒显示递归/强制",
      "pwsh 守卫：首拒显示 -WhatIf：否",
      "pwsh 守卫：首拒说明本次未执行",
      "pwsh 守卫：首拒给重发方式",
      "pwsh 守卫：单目标显示绝对路径",
      "pwsh 守卫：通配目标写「目标无法确定」",
      "pwsh 守卫：变量目标写「目标无法确定」",
      "pwsh 守卫：工作区外绝对目标显示原路径",
      "pwsh 守卫：rm -rf 报递归+强制",
      "pwsh 守卫：-WhatIf:$false 不豁免且文案如实",
      "删除确认：目录 A 首次警告",
      "删除确认：同文不同 workdir 再警告",
      "删除确认：同目录同文第二次放行",
      "删除确认：settle 后同文重来再警告",
      "删除确认：A 首次警告",
      "删除确认：A 二次放行",
      "删除确认：B 的同一条仍要警告",
      "pwsh 守卫：Get-Process pwsh 不是命令位置",
      "pwsh 守卫：Write-Output \"pwsh\" 放行",
      "pwsh 守卫：管道后的 pwsh 拒",
      "pwsh 守卫：命令位置的 pwsh 一律拒",
      "pwsh 守卫：命令位置的 powershell 一律拒",
      "pwsh 守卫：命令位置的 cmd.exe 拒",
      "pwsh 守卫：引号路径的 pwsh.exe 拒",
      "pwsh 守卫：参数位置的 -enc 不触发编码规则",
      "pwsh 守卫：-Encoding 放行",
      "pwsh 守卫：-EncodedCommand 被拒",
      "ps 通道：编码载荷被拒",
      "pwsh 守卫：-enc: 缩写被拒",
      "pwsh 守卫：node -e 双引号载荷放行（退役）",
      "pwsh 守卫：node -p 放行（退役）",
      "pwsh 守卫：python -c 放行（退役）",
      "pwsh 守卫：解释器路径也放行（退役）",
      "pwsh 守卫：注释里的 Remove-Item 不触发确认闸",
      "pwsh 守卫：here-string 后的删除仍警告",
      "pwsh 守卫：here-string 正文里的动词不算命令",
      "pwsh 守卫：可展开 here-string 正文的 $() 会执行",
      "pwsh 守卫：可展开 here-string 的普通正文不算命令",
      "pwsh 守卫：单引号 here-string 正文的 $() 不执行",
      "pwsh 守卫：单引号 here-string 正文含奇数撇号时 $() 仍不执行",
      "pwsh 守卫：@' 正文含撇号时不把后文内联（无害命令只确认一次）",
      "pwsh 守卫：here-string 后的删除只确认一次（第二次放行）",
      "pwsh 守卫：词中引号删除仍警告",
      "pwsh 守卫：模块限定名删除仍警告",
      "pwsh 守卫：含动词字样的文件名参数放行",
      "pwsh 守卫：& 引号名删除仍警告",
      "pwsh 守卫：%{Remove-Item} 仍警告",
      "pwsh 守卫：反引号拆写删除仍警告",
      "pwsh 守卫：赋值位置 Get-Content 放行",
      "pwsh 守卫：[IO.File] 放行（生僻实现不拦）",
      "pwsh 守卫：robocopy /MIR 放行（生僻实现不拦）",
      "pwsh 守卫：isMutationVerb 按折末段剥引号整词判",
      "pwsh 守卫：块内命令位置可见（%{ } 块）",
      "pwsh 守卫：块内命令位置可见（% { } 带空格块）",
      "pwsh 守卫：块内命令位置可见（& { } 块）",
      "pwsh 守卫：块内命令位置可见（if ($true) { } 块）",
      "pwsh 守卫：块内命令位置可见（foreach … { } 块）",
      "pwsh 守卫：块内命令位置可见（$x = { } 赋值位）",
      "pwsh 守卫：块内 -Recurse 会警告",
      "pwsh 守卫：块内变量目标会警告",
      "pwsh 守卫：块内单文件相对删除与顶层同判（都不拦）",
      "pwsh 守卫：${var} 不算块（变量语法不展开）",
      "pwsh 守卫：哈希字面量不误报",
      "pwsh 守卫：注释里的 } 不当块尾（语句无残留 }）",
      "pwsh 守卫：注释块后的删除仍在块内被看见",
      "pwsh 守卫：注释块后的 -Recurse 仍警告",
      "pwsh 守卫：foreach 块注释里的 } 不当块尾",
      "pwsh 守卫：foreach 块注释后的删除仍警告",
      "变异守卫：手跑 --all 首次警告",
      "变异守卫：首拒文案给默认路径与重发方式",
      "变异守卫：同键 5 分钟内重发放行",
      "变异守卫：成功后票被删（再发重新首拒）",
      "变异守卫：删票后的第二次仍放行",
      "变异守卫：--changed 首次警告",
      "变异守卫：--changed 重发放行",
      "变异守卫：失败不清票（退回 pending，重发直接放行）",
      "selftest-guard：无参数全量首次警告",
      "selftest-guard：首拒文案准确（gate 选套件 / --all / 白跑）",
      "selftest-guard：同键 5 分钟内重发放行",
      "selftest-guard：成功后票被删（再发重新首拒）",
      "selftest-guard：--only 放行",
      "selftest-guard：--help 放行",
      "selftest-guard：node gate.mjs 放行",
      "selftest-guard：node gate.mjs --json 放行",
      "selftest-guard：*> 重定向仍判全量（拦）",
      "selftest-guard：2>&1 仍判全量（拦）",
      "selftest-guard：--json 仍判全量（拦）",
      "变异守卫：node gate.mjs 放行",
      "变异守卫：node gate.mjs --mutation 放行",
      "变异守卫：node gate.mjs --changed=… 也放行",
      "变异守卫：--check 直接放行",
      "变异守卫：--check 带其它参数也放行",
      "变异守卫：参数位置的文件名不是调用",
      "变异守卫：node -e 载荷不算脚本",
      "变异守卫：别的工具调用放行",
      "变异守卫：非 shell 名字不处理",
      "变异守卫：反斜杠路径首次警告",
      "变异守卫：引号路径首次警告",
      "变异守卫：node.exe首次警告",
      "变异守卫：node 带选项首次警告",
      "变异守卫：分号后的语句首次警告",
      "变异守卫：管道后的命令首次警告",
      "变异守卫：--resume 形态首次警告",
      "变异确认：目录 A 首次警告",
      "变异确认：同文不同 workdir 再警告",
      "变异确认：同目录同文第二次放行",
      "变异确认：settle 后同文重来再警告",
      "变异确认：A 首次警告",
      "变异确认：A 二次放行",
      "变异确认：B 的同一条仍要警告",
      "shell 集合含 pwsh 与 ps",
      "isShellCall 只认集合内的名字",
      "形状像 shell 但名字不在集合里：不处理",
      "名字在集合里但参数形状不对：不处理",
      "没有锁：不在跑",
      "活 pid 的锁：算在跑",
      "pid 死了的锁不挡",
      "超过 2 小时的锁不挡",
      "坏锁按在跑处理",
      "超龄的坏锁不挡（mtime 兜底）",
      "安全相关的文件都有变异条目（防条目被编辑掉）",
      "插件管理守卫：set_plugin 被拒",
      "插件管理守卫：话术说明是策略",
      "插件管理守卫：话术给出重载办法",
      "插件管理守卫：install_bundle 被拒",
      "插件管理守卫：set_bundle 被拒",
      "插件管理守卫：list_plugins 放行",
      "插件管理守卫：set_version_exemption 放行",
      "插件管理守卫：别的工具放行",
      "备份守卫：无关工具放行",
      "备份守卫：插件树外放行",
      "无标记：自动快照一次后放行",
      "快照后标记已建",
      "有标记：不再快照",
      "相对路径按工作区根解析，也算插件树",
      "快照失败：拒绝且不放行",
      "守卫参数：字符串按 JSON 解析",
      "守卫参数：坏 JSON 视为无效",
      "守卫参数：null/数字视为无效",
      "diffCount 数差异",
      "E-01 rawWorkdirOf 只有一份实现（lib/ticket-dir.mjs）",
      "E-01 resolvedDirOf 只有一份实现（lib/ticket-dir.mjs）",
      "E-01 ticketDirOf 只有一份实现（lib/ticket-dir.mjs）",
      "E-01 commandWords 只有一份实现（lib/ticket-dir.mjs）",
      "E-01 两守卫从 ticket-dir 取名",
    ],
    run: async () => {
      await prologue();
  const dir = mkdtempSync(join(tmpdir(), "memory-guards-"));
  try {
    for (const sub of ["lib", "organs", "tools", "wire", "tests"]) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, "a.mjs"), "export const x = 1;\n", "utf8");
    const baselinePath = join(dir, "baseline.json");
    writeFileSync(baselinePath, JSON.stringify({ version: 1, files: treeHash(dir) }), "utf8");
    const reload = createReloadGuard({ currentTree: () => treeHash(dir), baselinePath });

    check("重载守卫：无关工具放行", reload({ name: "memory_search", arguments: {} }) === undefined, "");
    check(
      "重载守卫：停用在干净树上照常放行",
      reload({ name: "plugin_manager", arguments: { action: "set_plugin", enabled: false } }) === undefined,
      "",
    );
    check(
      "重载守卫：树干净时放行",
      reload({ name: "plugin_manager", arguments: { action: "set_plugin", enabled: true } }) === undefined,
      "",
    );
    writeFileSync(join(dir, "a.mjs"), "export const x = 2;\n", "utf8");
    check(
      "树不干净时拒绝重载",
      typeof reload({ name: "plugin_manager", arguments: { action: "set_plugin", enabled: true } }) === "string",
      "",
    );
    check(
      "重载守卫：停用不绕过 baseline 检查",
      typeof reload({ name: "plugin_manager", arguments: { action: "set_plugin", enabled: false } }) === "string",
      "",
    );

    writeFileSync(join(dir, "params.json"), "{}\n", "utf8");
    const treeBefore = stableTreeHash(dir);
    writeFileSync(join(dir, "params.json"), "{ }\n", "utf8");
    check("稳定树哈希跟着非代码输入变", stableTreeHash(dir) !== treeBefore, "params.json 改了树哈希没变");

    // ---- pwsh/ps 守卫：命令位置 × 删除形态 ----
    const guard = createPwshGuard({ resolveDir: (execution) => execution?.dir ?? "" });
    const call = (command, workdir = "C:\\ws") => guard({ name: "ps", arguments: { command }, dir: workdir });
    const asAgent = (agentId) => (command, workdir = "C:\\ws") =>
      guard({ name: "ps", arguments: { command }, dir: workdir, agent: { id: agentId } });

    // 必须放行：参数里的 pwsh、路径里的 pwsh、eval 退役、普通单文件相对删除。
    check("pwsh 守卫：Get-Process pwsh 放行", call("Get-Process pwsh") === undefined, String(call("Get-Process pwsh")));
    check(
      "pwsh 守卫：Get-Content .\\lib\\pwsh-guard.mjs 放行",
      call("Get-Content .\\lib\\pwsh-guard.mjs") === undefined,
      String(call("Get-Content .\\lib\\pwsh-guard.mjs")),
    );
    check("pwsh 守卫：node -e 放行（eval 规则退役）", call('node -e "console.log(1)"') === undefined);
    check("pwsh 守卫：Get-Content x -Encoding utf8 放行", call("Get-Content x -Encoding utf8") === undefined);
    check("pwsh 守卫：单文件相对删除放行", call("Remove-Item .\\a.txt") === undefined, String(call("Remove-Item .\\a.txt")));
    check("pwsh 守卫：多目标相对 Move 放行（不属于三种形态）", call("Move-Item a.md b.md") === undefined);
    check("pwsh 守卫：引号内 -WhatIf 的相对单文件放行", call("Remove-Item 'old -WhatIf notes.txt'") === undefined);

    // 必须警告：三种删除形态。
    const recursive = call("Remove-Item .\\a -Recurse");
    check("pwsh 守卫：-Recurse 首次警告", typeof recursive === "string", String(recursive));
    check("pwsh 守卫：-Recurse 二次放行", call("Remove-Item .\\a -Recurse") === undefined);
    const forced = call("rm -rf .\\build");
    check("pwsh 守卫：rm -rf 首次警告", typeof forced === "string", String(forced));
    const outside = call("Remove-Item D:\\other\\x");
    check("pwsh 守卫：工作区外绝对路径首次警告", typeof outside === "string", String(outside));
    // 2026-12-12：`~`/`~/`/`~\` 由 shell 展开到用户主目录，永远不在工作目录里——按「工作目录外」处理。
    const home = call("Remove-Item ~\\x");
    check("pwsh 守卫：~ 开头目标按工作目录外首次警告", typeof home === "string", String(home));
    check(
      "pwsh 守卫：~ 目标文案不猜绝对路径",
      typeof home === "string" && home.includes("目标：目标无法确定"),
      String(home),
    );
    check("pwsh 守卫：~/ 形态的移动同样警告", typeof call("Move-Item ~/docs/data") === "string");
    check("pwsh 守卫：裸 ~ 同样警告", typeof call("Remove-Item ~") === "string");
    check("pwsh 守卫：-Force 首次警告", typeof call("Remove-Item .\\a -Force") === "string");
    check("pwsh 守卫：通配目标首次警告", typeof call("Remove-Item .\\a*") === "string");
    check("pwsh 守卫：变量目标首次警告", typeof call("Remove-Item $x") === "string");
    check("pwsh 守卫：末尾 -WhatIf 放行", call("Remove-Item .\\a -Recurse -WhatIf") === undefined);

    // 首拒动态文案：工作目录、命令原文、递归/强制、-WhatIf、本次未执行、重发方式、单目标绝对路径。
    const textGuard = createPwshGuard({ resolveDir: (execution) => execution?.dir ?? "" });
    const textCall = (command, workdir = "C:\\ws") => textGuard({ name: "ps", arguments: { command }, dir: workdir });
    const text = textCall("Remove-Item .\\a -Recurse");
    check("pwsh 守卫：首拒显示工作目录", typeof text === "string" && text.includes("工作目录：C:\\ws"), String(text));
    check("pwsh 守卫：首拒显示命令原文", typeof text === "string" && text.includes("命令：Remove-Item .\\a -Recurse"), String(text));
    check("pwsh 守卫：首拒显示递归/强制", typeof text === "string" && text.includes("递归/强制：递归"), String(text));
    check("pwsh 守卫：首拒显示 -WhatIf：否", typeof text === "string" && text.includes("-WhatIf：否"), String(text));
    check("pwsh 守卫：首拒说明本次未执行", typeof text === "string" && text.includes("本次未执行"), String(text));
    check("pwsh 守卫：首拒给重发方式", typeof text === "string" && text.includes("原样再发一次"), String(text));
    check("pwsh 守卫：单目标显示绝对路径", typeof text === "string" && text.includes("目标：C:\\ws\\a"), String(text));

    const wildcardText = textCall("Remove-Item .\\* -Recurse");
    check("pwsh 守卫：通配目标写「目标无法确定」", typeof wildcardText === "string" && wildcardText.includes("目标：目标无法确定"), String(wildcardText));
    const variableText = textCall("Remove-Item $x -Force");
    check("pwsh 守卫：变量目标写「目标无法确定」", typeof variableText === "string" && variableText.includes("目标：目标无法确定"), String(variableText));
    const outsideText = textCall("Remove-Item D:\\other\\x");
    check(
      "pwsh 守卫：工作区外绝对目标显示原路径",
      typeof outsideText === "string" && outsideText.includes("目标：D:\\other\\x"),
      String(outsideText),
    );
    const rfText = textCall("rm -rf .\\build");
    check("pwsh 守卫：rm -rf 报递归+强制", typeof rfText === "string" && rfText.includes("递归/强制：递归+强制"), String(rfText));
    const whatIfText = textCall("Remove-Item D:\\other\\x -WhatIf:$false");
    check(
      "pwsh 守卫：-WhatIf:$false 不豁免且文案如实",
      typeof whatIfText === "string" && whatIfText.includes("-WhatIf：是"),
      String(whatIfText),
    );

    // 票键 = session + 解析后的目录 + 命令：同文不同 workdir 必须再警告一次。
    const ticketGuard = createPwshGuard({ resolveDir: (execution) => execution?.dir ?? "" });
    const ticket = (workdir) => ticketGuard({ name: "ps", arguments: { command: "Remove-Item .\\a -Recurse" }, dir: workdir });
    check("删除确认：目录 A 首次警告", typeof ticket("C:\\A") === "string");
    check("删除确认：同文不同 workdir 再警告", typeof ticket("C:\\B") === "string");
    check("删除确认：同目录同文第二次放行", ticket("C:\\A") === undefined);
    ticketGuard.settle({ name: "ps", arguments: { command: "Remove-Item .\\a -Recurse" }, dir: "C:\\A" }, true);
    check("删除确认：settle 后同文重来再警告", typeof ticket("C:\\A") === "string");

    const agentA = asAgent("agent-a");
    const agentB = asAgent("agent-b");
    check("删除确认：A 首次警告", typeof agentA("Remove-Item .\\y -Force") === "string");
    check("删除确认：A 二次放行", agentA("Remove-Item .\\y -Force") === undefined);
    check("删除确认：B 的同一条仍要警告", typeof agentB("Remove-Item .\\y -Force") === "string");

    // 命令位置：只有语句首词/分隔符后的首词才算 shell；参数里出现放行。
    check("pwsh 守卫：Get-Process pwsh 不是命令位置", call("Get-Process pwsh") === undefined);
    check("pwsh 守卫：Write-Output \"pwsh\" 放行", call('Write-Output "pwsh"') === undefined);
    check("pwsh 守卫：管道后的 pwsh 拒", typeof call('echo x | pwsh -c "Get-Date"') === "string");
    check("pwsh 守卫：命令位置的 pwsh 一律拒", typeof call("pwsh -NoProfile -Command Get-Date") === "string");
    check("pwsh 守卫：命令位置的 powershell 一律拒", typeof call("powershell -NoProfile -Command Get-Date") === "string");
    check("pwsh 守卫：命令位置的 cmd.exe 拒", typeof call("cmd.exe /c dir") === "string");
    check("pwsh 守卫：引号路径的 pwsh.exe 拒", typeof call('& "C:\\Program Files\\PowerShell\\7\\pwsh.exe"') === "string");
    check("pwsh 守卫：参数位置的 -enc 不触发编码规则", call("Get-ChildItem -enc AAAA") === undefined);
    check("pwsh 守卫：-Encoding 放行", call("Get-ChildItem -Encoding utf8") === undefined);

    const encoded = call("powershell -NoProfile -EncodedCommand ZQBjAGgAbwA=");
    check("pwsh 守卫：-EncodedCommand 被拒", typeof encoded === "string" && encoded.includes("EncodedCommand"), String(encoded));
    check("ps 通道：编码载荷被拒", typeof call("pwsh -e AAAA") === "string");
    check("pwsh 守卫：-enc: 缩写被拒", typeof call("pwsh -enc:AAAA") === "string");

    // eval 规则退役：这些形态现在都放行。
    check("pwsh 守卫：node -e 双引号载荷放行（退役）", call('node -e \'console.log("x")\'') === undefined);
    check("pwsh 守卫：node -p 放行（退役）", call('node -p \'a("b")\'') === undefined);
    check("pwsh 守卫：python -c 放行（退役）", call('python -c \'print("x")\'') === undefined);
    check("pwsh 守卫：解释器路径也放行（退役）", call('.\\node.exe -e \'a("b")\'') === undefined);

    // 旧 lexer 语料：注释、here-string、模块限定名、文件名参数。
    check("pwsh 守卫：注释里的 Remove-Item 不触发确认闸", call("Get-Date # Remove-Item x.md") === undefined);
    check(
      "pwsh 守卫：here-string 后的删除仍警告",
      typeof call("$x = @'\nit's fine\n'@\nRemove-Item z.md -Force") === "string",
    );
    check(
      "pwsh 守卫：here-string 正文里的动词不算命令",
      call("$x = @'\nRemove-Item z.md\n'@\nGet-Date") === undefined,
    );
    // GW-1：可展开 here-string（@"）正文的 $() 会执行；普通正文与 @' 正文不执行。
    const expandable = call('$x = @"\n$(Remove-Item .\\hs-1 -Force)\n"@\nGet-Date');
    check(
      "pwsh 守卫：可展开 here-string 正文的 $() 会执行",
      typeof expandable === "string" && expandable.includes("hs-1"),
      String(expandable),
    );
    check(
      "pwsh 守卫：可展开 here-string 的普通正文不算命令",
      call('$x = @"\nRemove-Item .\\hs-2 -Force\n"@\nGet-Date') === undefined,
    );
    check(
      "pwsh 守卫：单引号 here-string 正文的 $() 不执行",
      call(`$x = @'\n$(Remove-Item .\\hs-3 -Force)\n'@\nGet-Date`) === undefined,
    );
    check(
      "pwsh 守卫：单引号 here-string 正文含奇数撇号时 $() 仍不执行",
      call(`$x = @'\nit's $(Remove-Item .\\hs-4 -Force)\n'@\nGet-Date`) === undefined,
    );
    // GW-3（2026-12-10 审计遗留）：here-string 结束对象是 {before,end}（没有 bodyStart），
    // 起点对象才是 {quote,bodyStart}。拿错对象 = slice 到文本末尾，后文被内联进同一条语句，
    // 无害命令会多出一次确认。这里钉语句形状：正文（含撇号）之后的命令必须是独立语句。
    const hsLex = lex(`$x = @'\nit's fine\n'@\nGet-Date`);
    check(
      "pwsh 守卫：@' 正文含撇号时不把后文内联（无害命令只确认一次）",
      hsLex.statements.length === 2 && !hsLex.statements[0].includes("Get-Date"),
      JSON.stringify(hsLex.statements),
    );
    const hsGate = createPwshGuard({ resolveDir: () => "C:\\ws" });
    const hsCall = (command) => hsGate({ name: "ps", arguments: { command } });
    const hsCommand = `$x = @'\nit's fine\n'@\nRemove-Item .\\z.md -Force`;
    const hsFirst = hsCall(hsCommand);
    const hsSecond = hsCall(hsCommand);
    check(
      "pwsh 守卫：here-string 后的删除只确认一次（第二次放行）",
      typeof hsFirst === "string" && hsFirst.includes("z.md") && hsSecond === undefined,
      JSON.stringify({ first: hsFirst?.split("\n").slice(0, 1)[0] ?? null, second: hsSecond ?? null }),
    );
    // GW-4：PS7 接受词中引号；折末段前剥掉全部引号才能认出删除动词。
    check("pwsh 守卫：词中引号删除仍警告", typeof call('Rem"ove-Item" .\\q -Force') === "string");
    check(
      "pwsh 守卫：模块限定名删除仍警告",
      typeof call("Microsoft.PowerShell.Management\\Remove-Item x.md -Force") === "string",
    );
    check(
      "pwsh 守卫：含动词字样的文件名参数放行",
      call("Copy-Item D:\\a\\remove-item-notes.md D:\\b\\") === undefined,
    );
    check("pwsh 守卫：& 引号名删除仍警告", typeof call("& 'Remove-Item' a.md -Force") === "string");
    check("pwsh 守卫：%{Remove-Item} 仍警告", typeof call("%{Remove-Item q.md -Force}") === "string");
    check("pwsh 守卫：反引号拆写删除仍警告", typeof call("R`emove-Item z.md -Force") === "string");
    check("pwsh 守卫：赋值位置 Get-Content 放行", call("$c = Get-Content a.md") === undefined);
    check("pwsh 守卫：[IO.File] 放行（生僻实现不拦）", call("[IO.File]::Delete('a')") === undefined);
    check("pwsh 守卫：robocopy /MIR 放行（生僻实现不拦）", call("robocopy a b /MIR") === undefined);
    // GW-5（2026-12-10）：动词表收在 pwsh-guard 内部，对外只经 isMutationVerb 判断。
    // 钉行为而不是表：折末段、剥引号后整词比较（文件名参数里含动词字样不算）。
    const verbSamples = ["Remove-Item", "Microsoft.PowerShell.Management\\Remove-Item", "\"Remove-Item\"", "Get-ChildItem", "remove-item-notes.md"];
    check(
      "pwsh 守卫：isMutationVerb 按折末段剥引号整词判",
      JSON.stringify(verbSamples.map((word) => isMutationVerb(word))) === JSON.stringify([true, true, true, false, false]),
      JSON.stringify(verbSamples.map((word) => [word, isMutationVerb(word)])),
    );

    // GW-N1（2026-12-12）：脚本块 `{ … }` 递归后块内命令位置可见；判定口径不变（三形态照旧）。
    const blockVisible = (command) =>
      lex(command).statements.some((s) => isMutationVerb(s.trim().split(/\s+/)[0] ?? ""));
    for (const [label, command] of [
      ["%{ } 块", "%{ Remove-Item .\\x -Recurse }"],
      ["% { } 带空格块", "% { Remove-Item .\\x }"],
      ["& { } 块", "& { Remove-Item .\\x }"],
      ["if ($true) { } 块", "if ($true) { Remove-Item .\\x }"],
      ["foreach … { } 块", "foreach ($i in 1..3) { Remove-Item $i }"],
      ["$x = { } 赋值位", "$x = { Remove-Item .\\x }"],
    ]) {
      check(`pwsh 守卫：块内命令位置可见（${label}）`, blockVisible(command), JSON.stringify(lex(command).statements));
    }
    check("pwsh 守卫：块内 -Recurse 会警告", typeof call("%{ Remove-Item .\\x -Recurse }") === "string");
    check("pwsh 守卫：块内变量目标会警告", typeof call("foreach ($i in 1..3) { Remove-Item $i }") === "string");
    check(
      "pwsh 守卫：块内单文件相对删除与顶层同判（都不拦）",
      call("& { Remove-Item .\\x }") === undefined && call("Remove-Item .\\x") === undefined,
    );
    check("pwsh 守卫：${var} 不算块（变量语法不展开）", call("Get-ChildItem ${env:PATH}") === undefined);
    check("pwsh 守卫：哈希字面量不误报", call("$h = @{ a = 1; b = 'x' }") === undefined);
    // 2026-12-12 补（GW-N1 复查）：注释里的 `}` 不是块尾——matchBrace 跳 `#` 注释，块体不被截断。
    const commentStatements = lex("{ # } 注释里的右括号\n Remove-Item .\\x -Recurse }").statements;
    check(
      "pwsh 守卫：注释里的 } 不当块尾（语句无残留 }）",
      !commentStatements.some((s) => s.includes("}")),
      JSON.stringify(commentStatements),
    );
    check(
      "pwsh 守卫：注释块后的删除仍在块内被看见",
      commentStatements.length === 1 && isMutationVerb(commentStatements[0].split(/\s+/)[0] ?? ""),
      JSON.stringify(commentStatements),
    );
    check("pwsh 守卫：注释块后的 -Recurse 仍警告", typeof call("{ # } 注释里的右括号\n Remove-Item .\\x -Recurse }") === "string");
    const loopStatements = lex("foreach ($i in 1..3) { # } \n Remove-Item $i }").statements;
    check(
      "pwsh 守卫：foreach 块注释里的 } 不当块尾",
      !loopStatements.some((s) => s.includes("}")) && loopStatements.length === 2,
      JSON.stringify(loopStatements),
    );
    check("pwsh 守卫：foreach 块注释后的删除仍警告", typeof call("foreach ($i in 1..3) { # } \n Remove-Item $i }") === "string");

    // ---- 变异守卫：手跑 tests/mutate-check.mjs 的二次确认 ----
    const mutationGuard = createMutationGuard({ resolveDir: (execution) => execution?.dir ?? "" });
    const mutation = (command, workdir = "C:\\ws") =>
      mutationGuard({ name: "ps", arguments: { command }, dir: workdir });

    const allFirst = mutation("node tests/mutate-check.mjs --all");
    check("变异守卫：手跑 --all 首次警告", typeof allFirst === "string", String(allFirst));
    check(
      "变异守卫：首拒文案给默认路径与重发方式",
      typeof allFirst === "string" &&
        allFirst.includes("变异被拦了一次") &&
        allFirst.includes("node gate.mjs") &&
        allFirst.includes("原样再发一次") &&
        allFirst.includes("5 分钟内有效") &&
        allFirst.includes("不是禁止"),
      String(allFirst),
    );
    check("变异守卫：同键 5 分钟内重发放行", mutation("node tests/mutate-check.mjs --all") === undefined);
    mutationGuard.settle(
      { name: "ps", arguments: { command: "node tests/mutate-check.mjs --all" }, dir: "C:\\ws" },
      true,
    );
    check("变异守卫：成功后票被删（再发重新首拒）", typeof mutation("node tests/mutate-check.mjs --all") === "string");
    check("变异守卫：删票后的第二次仍放行", mutation("node tests/mutate-check.mjs --all") === undefined);

    // 失败退回 pending：settle(false) 之后窗口内重发不再警告（与 pwsh/reload 同一套结算语义）。
    check(
      "变异守卫：--changed 首次警告",
      typeof mutation("node tests/mutate-check.mjs --changed=lib/x.mjs") === "string",
    );
    check("变异守卫：--changed 重发放行", mutation("node tests/mutate-check.mjs --changed=lib/x.mjs") === undefined);
    mutationGuard.settle(
      { name: "ps", arguments: { command: "node tests/mutate-check.mjs --changed=lib/x.mjs" }, dir: "C:\\ws" },
      false,
    );
    check(
      "变异守卫：失败不清票（退回 pending，重发直接放行）",
      mutation("node tests/mutate-check.mjs --changed=lib/x.mjs") === undefined,
    );

    // ---- selftest-guard（2026-12-12）：手跑无参数全量 selftest 的二次确认 ----
    const selftestGuard = createSelftestGuard({ resolveDir: (execution) => execution?.dir ?? "" });
    const fullRun = (command, workdir = "C:\\ws") => selftestGuard({ name: "ps", arguments: { command }, dir: workdir });
    const firstFull = fullRun("node tests/selftest.mjs");
    check("selftest-guard：无参数全量首次警告", typeof firstFull === "string", String(firstFull));
    check(
      "selftest-guard：首拒文案准确（gate 选套件 / --all / 白跑）",
      typeof firstFull === "string" &&
        firstFull.includes("默认不手跑全量") &&
        firstFull.includes("node gate.mjs") &&
        firstFull.includes("--all") &&
        firstFull.includes("白跑") &&
        firstFull.includes("原样再发一次") &&
        firstFull.includes("5 分钟内有效"),
      String(firstFull),
    );
    check("selftest-guard：同键 5 分钟内重发放行", fullRun("node tests/selftest.mjs") === undefined);
    selftestGuard.settle({ name: "ps", arguments: { command: "node tests/selftest.mjs" }, dir: "C:\\ws" }, true);
    check("selftest-guard：成功后票被删（再发重新首拒）", typeof fullRun("node tests/selftest.mjs") === "string");
    const selftestExempt = createSelftestGuard({ resolveDir: () => "C:\\ws" });
    const exemptSelftest = (command) => selftestExempt({ name: "ps", arguments: { command } });
    check("selftest-guard：--only 放行", exemptSelftest("node tests/selftest.mjs --only=decl") === undefined);
    check("selftest-guard：--help 放行", exemptSelftest("node tests/selftest.mjs --help") === undefined);
    check("selftest-guard：node gate.mjs 放行", exemptSelftest("node gate.mjs") === undefined);
    check("selftest-guard：node gate.mjs --json 放行", exemptSelftest("node gate.mjs --json") === undefined);
    // 2026-12-12：重定向/`--json` 不再把全量伪装成「有参数」。
    check(
      "selftest-guard：*> 重定向仍判全量（拦）",
      typeof exemptSelftest("node tests/selftest.mjs *> log.txt") === "string",
    );
    check(
      "selftest-guard：2>&1 仍判全量（拦）",
      typeof exemptSelftest("node tests/selftest.mjs 2>&1") === "string",
    );
    check(
      "selftest-guard：--json 仍判全量（拦）",
      typeof exemptSelftest("node tests/selftest.mjs --json") === "string",
    );

    // 不拦：gate 任何参数、--check（纯锚点校验）、参数位置的同名文件。
    const exemptGuard = createMutationGuard({ resolveDir: () => "C:\\ws" });
    const exempt = (command) => exemptGuard({ name: "ps", arguments: { command } });
    check("变异守卫：node gate.mjs 放行", exempt("node gate.mjs") === undefined);
    check("变异守卫：node gate.mjs --mutation 放行", exempt("node gate.mjs --mutation") === undefined);
    check("变异守卫：node gate.mjs --changed=… 也放行", exempt("node gate.mjs --changed=lib/x.mjs") === undefined);
    check("变异守卫：--check 直接放行", exempt("node tests/mutate-check.mjs --check") === undefined);
    check(
      "变异守卫：--check 带其它参数也放行",
      exempt("node tests/mutate-check.mjs --check --baseline=gate.txt") === undefined,
    );
    check("变异守卫：参数位置的文件名不是调用", exempt("Get-Content tests/mutate-check.mjs") === undefined);
    check("变异守卫：node -e 载荷不算脚本", exempt('node -e "console.log(1)"') === undefined);
    check("变异守卫：别的工具调用放行", exemptGuard({ name: "read", arguments: { file_path: "a" } }) === undefined);
    check(
      "变异守卫：非 shell 名字不处理",
      exemptGuard({ name: "something-else", arguments: { command: "node tests/mutate-check.mjs --all" } }) === undefined,
    );

    // 命令位置的各种写法都拦（引号、反斜杠、node.exe、; 与 | 之后）。
    const formGuard = createMutationGuard({ resolveDir: (execution) => execution?.dir ?? "" });
    const form = (command) => formGuard({ name: "ps", arguments: { command }, dir: "C:\\ws" });
    const forms = [
      ["反斜杠路径", "node .\\tests\\mutate-check.mjs --all"],
      ["引号路径", 'node "tests/mutate-check.mjs" --all'],
      ["node.exe", "node.exe tests/mutate-check.mjs --all"],
      ["node 带选项", "node --experimental-modules tests/mutate-check.mjs --all"],
      ["分号后的语句", "Get-Date; node tests/mutate-check.mjs --all"],
      ["管道后的命令", "echo x | node tests/mutate-check.mjs --all"],
      ["--resume 形态", "node tests/mutate-check.mjs --resume=report.json"],
    ];
    for (const [label, command] of forms) {
      const reason = form(command);
      check(`变异守卫：${label}首次警告`, typeof reason === "string", String(reason));
    }

    // 票键 = session + 解析后的目录 + 命令：同文不同 workdir 必须再警告一次。
    const mutationTicketGuard = createMutationGuard({ resolveDir: (execution) => execution?.dir ?? "" });
    const mutationTicket = (workdir) =>
      mutationTicketGuard({ name: "ps", arguments: { command: "node tests/mutate-check.mjs --all" }, dir: workdir });
    check("变异确认：目录 A 首次警告", typeof mutationTicket("C:\\A") === "string");
    check("变异确认：同文不同 workdir 再警告", typeof mutationTicket("C:\\B") === "string");
    check("变异确认：同目录同文第二次放行", mutationTicket("C:\\A") === undefined);
    mutationTicketGuard.settle({ name: "ps", arguments: { command: "node tests/mutate-check.mjs --all" }, dir: "C:\\A" }, true);
    check("变异确认：settle 后同文重来再警告", typeof mutationTicket("C:\\A") === "string");

    const mutationAgentGuard = createMutationGuard({ resolveDir: () => "C:\\ws" });
    const mutationAsAgent = (agentId) =>
      mutationAgentGuard({ name: "ps", arguments: { command: "node tests/mutate-check.mjs --all" }, agent: { id: agentId } });
    check("变异确认：A 首次警告", typeof mutationAsAgent("agent-a") === "string");
    check("变异确认：A 二次放行", mutationAsAgent("agent-a") === undefined);
    check("变异确认：B 的同一条仍要警告", typeof mutationAsAgent("agent-b") === "string");

    // ps 的名字 + 参数形状判据（三处守卫共用同一张 shell 集合）。
    check("shell 集合含 pwsh 与 ps", shellToolNames().includes("pwsh") && shellToolNames().includes("ps"), shellToolNames().join(","));
    check(
      "isShellCall 只认集合内的名字",
      isShellCall({ name: "something-else", arguments: { command: "echo hi" } }) === false &&
        isShellCall({ name: "ps", arguments: { command: "echo hi" } }) === true,
    );
    check(
      "形状像 shell 但名字不在集合里：不处理",
      guard({ name: "something-else", arguments: { command: "Remove-Item keep.md -Force" } }) === undefined,
    );
    check(
      "名字在集合里但参数形状不对：不处理",
      guard({ name: "pwsh", arguments: { file_path: "a.md" } }) === undefined,
    );

    // 变异飞行锁（2026-12-02）：活 pid 的锁算「在跑」；pid 死了 / 超过 2 小时 / 坏 JSON 都不挡。
    const lockDir = mkdtempSync(join(tmpdir(), "memory-lock-"));
    try {
      check("没有锁：不在跑", mutationInFlight(lockDir).active === false, "");
      writeFileSync(lockPathOf(lockDir), `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`, "utf8");
      check("活 pid 的锁：算在跑", mutationInFlight(lockDir).active === true, "");
      writeFileSync(lockPathOf(lockDir), `${JSON.stringify({ pid: 2147483647, startedAt: Date.now() })}\n`, "utf8");
      const dead = mutationInFlight(lockDir);
      check("pid 死了的锁不挡", dead.active === false && dead.stale === true, JSON.stringify(dead));
      writeFileSync(
        lockPathOf(lockDir),
        `${JSON.stringify({ pid: process.pid, startedAt: Date.now() - 3 * 60 * 60 * 1000 })}\n`,
        "utf8",
      );
      check("超过 2 小时的锁不挡", mutationInFlight(lockDir).active === false, "");
      writeFileSync(lockPathOf(lockDir), "{ 坏\n", "utf8");
      check("坏锁按在跑处理", mutationInFlight(lockDir).active === true, JSON.stringify(mutationInFlight(lockDir)));
      const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
      utimesSync(lockPathOf(lockDir), old, old);
      check("超龄的坏锁不挡（mtime 兜底）", mutationInFlight(lockDir).active === false, "");
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }

    // 变异条目在编辑中消失是静默的（2026-12-02：M516 被一次插入覆盖掉，锁的陈旧判定从此没被钉）。
    const tableSrc = readFileSync(join(PLUGIN, "immunity", "tables", "mutations.mjs"), "utf8");
    const required = ["organs/ledger.mjs", "lib/write-guard.mjs", "lib/mutation-lock.mjs", "lib/reload-guard.mjs"];
    const missingMutants = required.filter((file) => !tableSrc.includes(`"file":"${file}"`));
    check("安全相关的文件都有变异条目（防条目被编辑掉）", missingMutants.length === 0, missingMutants.join("、"));

    // 插件管理守卫（2026-11-25）：agent 不许经 plugin_manager 写 profile 配置。
    const pm = createPluginManagerGuard();
    const pmCall = (arguments_) => pm({ name: "plugin_manager", arguments: arguments_ });
    check("插件管理守卫：set_plugin 被拒", typeof pmCall({ action: "set_plugin", target: "include:memory-graph", enabled: false }) === "string");
    check("插件管理守卫：话术说明是策略", (pmCall({ action: "set_plugin" }) ?? "").includes("策略"));
    check("插件管理守卫：话术给出重载办法", (pmCall({ action: "set_plugin" }) ?? "").includes("触发 HMR 重组合"));
    check("插件管理守卫：install_bundle 被拒", typeof pmCall({ action: "install_bundle", target: "x" }) === "string");
    check("插件管理守卫：set_bundle 被拒", typeof pmCall({ action: "set_bundle", target: "x", enabled: false }) === "string");
    check("插件管理守卫：list_plugins 放行", pmCall({ action: "list_plugins" }) === undefined);
    check("插件管理守卫：set_version_exemption 放行", pmCall({ action: "set_version_exemption" }) === undefined);
    check("插件管理守卫：别的工具放行", pm({ name: "pwsh", arguments: { command: "echo hi" } }) === undefined);

    // 备份守卫：插件树内、标记缺失时当场快照；快照失败就不放行（fail-closed）。
    const ws = join(dir, "ws");
    const pluginDir = join(ws, "_AI协作区", "记忆系统", "plugin");
    const backupsDir = join(pluginDir, "backups");
    mkdirSync(pluginDir, { recursive: true });
    const markerPath = join(pluginDir, ".gate-marker");
    const snapshots = [];
    const backup = createBackupGuard({
      markerPath,
      insidePluginTree: (t) => isUnder(pluginDir, t),
      workspaceRoot: ws,
      backupsDir,
      snapshotFn: () => {
        snapshots.push([0, 0]);
        writeFileSync(markerPath, "ok", "utf8");
      },
    });
    check(
      "备份守卫：无关工具放行",
      backup({ name: "read", arguments: { file_path: join(pluginDir, "a.mjs") } }) === undefined,
      "",
    );
    check(
      "备份守卫：插件树外放行",
      backup({ name: "edit", arguments: { file_path: join(ws, "别的.md") } }) === undefined,
      "",
    );
    check(
      "无标记：自动快照一次后放行",
      backup({ name: "edit", arguments: { file_path: join(pluginDir, "a.mjs") } }) === undefined &&
        snapshots.length === 1,
      String(snapshots.length),
    );
    check("快照后标记已建", existsSync(markerPath));
    check(
      "有标记：不再快照",
      backup({ name: "write", arguments: { file_path: join(pluginDir, "b.mjs") } }) === undefined &&
        snapshots.length === 1,
      String(snapshots.length),
    );
    rmSync(markerPath, { force: true });
    check(
      "相对路径按工作区根解析，也算插件树",
      backup({ name: "edit", arguments: { file_path: "_AI协作区/记忆系统/plugin/a.mjs" } }) === undefined &&
        snapshots.length === 2,
      String(snapshots.length),
    );
    rmSync(markerPath, { force: true });
    const failing = createBackupGuard({
      markerPath,
      insidePluginTree: (t) => isUnder(pluginDir, t),
      workspaceRoot: ws,
      backupsDir,
      snapshotFn: () => {
        throw new Error("盘满");
      },
    });
    const refused = failing({ name: "edit", arguments: { file_path: join(pluginDir, "a.mjs") } });
    check("快照失败：拒绝且不放行", typeof refused === "string" && refused.includes("盘满"), String(refused));
    check("守卫参数：字符串按 JSON 解析", parseArgs('{"a":1}')?.a === 1, JSON.stringify(parseArgs('{"a":1}')));
    check("守卫参数：坏 JSON 视为无效", parseArgs("{bad") === undefined, "");
    check("守卫参数：null/数字视为无效", parseArgs(null) === undefined && parseArgs(3) === undefined, "");
    check("diffCount 数差异", diffCount({ a: "1" }, { a: "2", b: "3" }) === 2, "");

    // 2026-12-10（E-01 / 批 5.5）：票键三函数与语句切词各只有一份实现，且都在 lib/ticket-dir.mjs。
    // 红例：把 `function ticketDirOf(execution){…}` 抄回 mutation-guard.mjs（哪怕不调用）→ 计数 2；
    // 删掉 export → 红。不扫「名字出现次数」：import 行本身含名字，那是恒红（判据范围太大）。
    const ticketNames = ["rawWorkdirOf", "resolvedDirOf", "ticketDirOf", "commandWords"];
    const libSources = readdirSync(join(PLUGIN, "lib"))
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => ({ name, src: readFileSync(join(PLUGIN, "lib", name), "utf8") }));
    const ticketDirSource = libSources.find((item) => item.name === "ticket-dir.mjs")?.src ?? "";
    for (const name of ticketNames) {
      const defs = new RegExp(`^(?:export\\s+)?function\\s+${name}\\(`, "m");
      const hits = libSources.filter((item) => defs.test(item.src)).map((item) => item.name);
      check(
        `E-01 ${name} 只有一份实现（lib/ticket-dir.mjs）`,
        hits.length === 1 &&
          hits[0] === "ticket-dir.mjs" &&
          new RegExp(`export\\s+function\\s+${name}\\(`).test(ticketDirSource),
        hits.join(",") || "0 处",
      );
    }
    const mutationGuardSource = libSources.find((item) => item.name === "mutation-guard.mjs")?.src ?? "";
    const pwshGuardSource = libSources.find((item) => item.name === "pwsh-guard.mjs")?.src ?? "";
    check(
      "E-01 两守卫从 ticket-dir 取名",
      mutationGuardSource.includes('from "./ticket-dir.mjs"') &&
        ["commandWords", "ticketDirOf"].every((name) => mutationGuardSource.includes(name)) &&
        pwshGuardSource.includes('from "./ticket-dir.mjs"') &&
        ticketNames.every((name) => pwshGuardSource.includes(name)),
      "",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
