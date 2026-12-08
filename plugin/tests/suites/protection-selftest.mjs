// 两个守卫的纯逻辑：备份标记、重载前的脏树检查。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, PLUGIN } from "../harness.mjs";
import { diffCount, stableTreeHash, treeHash } from "../../lib/change-set.mjs";
import { parseArgs } from "../../lib/guard-args.mjs";
import { createBackupGuard } from "../../lib/backup-guard.mjs";
import { createReloadGuard } from "../../lib/reload-guard.mjs";
import { isUnder } from "../../lib/guard-path.mjs";
import { createPwshGuard } from "../../lib/pwsh-guard.mjs";
import { createPluginManagerGuard } from "../../lib/plugin-manager-guard.mjs";
import { mutationInFlight } from "../../lib/mutation-lock.mjs";
import { lockPathOf } from "../../lib/state-read.mjs";

export const covers = ["lib/change-set.mjs", "lib/guard-args.mjs", "lib/state-read.mjs", "lib/mutation-lock.mjs", "lib/backup-guard.mjs", "lib/reload-guard.mjs", "lib/pwsh-guard.mjs", "lib/plugin-manager-guard.mjs"];

export async function run() {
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
    // 停用不再豁免（2026-12-02）：逃生口交给宿主 UI；agent 侧的 set_plugin 本来就由
    // plugin-manager-guard 全拒，这里留一条旧分支只会让人以为"停用能过"。
    check(
      "重载守卫：停用不绕过 baseline 检查",
      typeof reload({ name: "plugin_manager", arguments: { action: "set_plugin", enabled: false } }) === "string",
      "",
    );

    // 稳定树哈希（2026-11-23）：gatedFiles 只认代码树，但一次变异还读 params.json / locale 等；
    // 不覆盖它们，「同树」就只是「代码同树」——报表会被拿去当另一套输入的证据。
    writeFileSync(join(dir, "params.json"), "{}\n", "utf8");
    const treeBefore = stableTreeHash(dir);
    writeFileSync(join(dir, "params.json"), "{ }\n", "utf8");
    check("稳定树哈希跟着非代码输入变", stableTreeHash(dir) !== treeBefore, "params.json 改了树哈希没变");

    // pwsh 守卫：命令位置才拦；字符串/参数里出现不算。
    const pwsh = createPwshGuard();
    const pwshCall = (command) => pwsh({ name: "pwsh", arguments: { command } });
    // 2026-12-08：通道切到 PS7（Default=UTF-8），文本 IO 与 `>` 重定向两族退役。
    // 这些断言从「必拦」翻成「必放」——它们仍是语料：守卫若把闸请回来，这里会红。
    check("pwsh 守卫：Get-Content 放行（PS7 后无理由拦）", pwshCall("Get-Content a.md") === undefined, String(pwshCall("Get-Content a.md")));
    check("pwsh 守卫：管道里的 Set-Content 放行", pwshCall("echo x | Set-Content b.txt") === undefined, String(pwshCall("echo x | Set-Content b.txt")));
    check(
      "pwsh 守卫：字符串里出现不算调用",
      pwshCall(`node -e "console.log('Get-Content')"`) === undefined,
    );
    check("pwsh 守卫：Get-Help 查帮助放行", pwshCall("Get-Help Get-Content") === undefined);
    // 2026-12-02 退回文本 IO 黑名单：无害命令不再被允许集挡住。
    check("pwsh 守卫：Copy-Item 放行", pwshCall("Copy-Item a.md b.md") === undefined);
    check("pwsh 守卫：Get-Date 放行", pwshCall("Get-Date") === undefined);
    check("pwsh 守卫：> 重定向放行（PS7 写 UTF-8）", pwshCall("node x.mjs > out.txt") === undefined, String(pwshCall("node x.mjs > out.txt")));
    // 2026-12-02：`=>` 是 JS 箭头，曾被当成重定向（node -e 统计脚本被误拒）。
    check("pwsh 守卫：箭头函数不算重定向", pwshCall('node -p "(x)=>x"') === undefined);
    // 2026-12-02：`2>&1` 是流合并（fd 到 fd），不落盘、不涉及编码，曾被当成重定向拒了。
    check("pwsh 守卫：2>&1 流合并不算重定向", pwshCall("node x.mjs 2>&1") === undefined);
    check("pwsh 守卫：2>&1 后接管道仍放行", pwshCall("node x.mjs 2>&1 | Select-Object -First 5") === undefined);
    check("pwsh 守卫：2> 写文件也放行", pwshCall("node x.mjs 2> out.txt") === undefined, String(pwshCall("node x.mjs 2> out.txt")));
    // 2026-12-02 审计：`[IO.File]` 整族撤销——.NET 默认 UTF-8，不按 GBK 解码也不写 UTF-16。
    check("pwsh 守卫：[IO.File] 不再拦（.NET 默认 UTF-8）", pwshCall("[IO.File]::WriteAllText('a','b')") === undefined);
    check("pwsh 守卫：[IO.File]::Exists 放行", pwshCall("[IO.File]::Exists('a.txt')") === undefined);
    // 2026-12-02 审计：剪贴板不是文件，Unicode 通道，移出文本 IO 名单。
    check("pwsh 守卫：Get-Clipboard 放行", pwshCall("Get-Clipboard") === undefined);
    check("pwsh 守卫：Set-Clipboard 放行", pwshCall("Set-Clipboard 'hi'") === undefined);
    // 2026-12-02 审计：注释里的 `>` 不是重定向（与 =>、2>&1 同一类误报）。
    check("pwsh 守卫：注释里的 > 不算重定向", pwshCall("Get-Date # a > b") === undefined);
    // 2026-11-27：删除/移动从「一律拒」改成「首次警告、同一条再来一次放行」，且不再只管 .md。
    check("pwsh 守卫：删除首次只警告", typeof pwshCall("Remove-Item x.md") === "string");
    check("pwsh 守卫：同一条删除第二次放行", pwshCall("Remove-Item x.md") === undefined);
    check("pwsh 守卫：非文档同样首次警告", typeof pwshCall("Remove-Item x.txt") === "string");
    check("pwsh 守卫：非文档第二次放行", pwshCall("Remove-Item x.txt") === undefined);
    check("pwsh 守卫：Move-Item 首次警告", typeof pwshCall("Move-Item a.md b.md") === "string");
    check("pwsh 守卫：Move-Item 第二次放行", pwshCall("Move-Item a.md b.md") === undefined);
    check("pwsh 守卫：mv 首次警告", typeof pwshCall("mv a.md b.md") === "string");
    check("pwsh 守卫：mv 第二次放行", pwshCall("mv a.md b.md") === undefined);
    check("pwsh 守卫：改过字样的命令重新警告", typeof pwshCall("Remove-Item x.md -Force") === "string");
    // 2026-12-07：-WhatIf 只认语句末尾；引号里的文件名与 -WhatIf:$false 都不豁免。
    check("pwsh 守卫：末尾 -WhatIf 放行", pwshCall("Remove-Item x.md -WhatIf") === undefined);
    check(
      "pwsh 守卫：引号内 -WhatIf 不豁免",
      typeof pwshCall("Remove-Item 'old -WhatIf notes.txt'") === "string",
    );
    check("pwsh 守卫：-WhatIf:$false 不豁免", typeof pwshCall("Remove-Item x.md -WhatIf:$false") === "string");
    // 2026-12-07：双引号里的 $() 会执行。2026-12-08 起它的用途只剩「删除动词要能被看见」；
    // 文本 IO / 重定向已退役，这两条改为必放（钉住「别再请回来」）。
    check(
      "pwsh 守卫：双引号内 $() 里的 Get-Content 放行",
      pwshCall('Write-Output "$(Get-Content a.md)"') === undefined,
      String(pwshCall('Write-Output "$(Get-Content a.md)"')),
    );
    check(
      "pwsh 守卫：双引号内 $() 的重定向放行",
      pwshCall('"$(node x.mjs > out.txt)"') === undefined,
      String(pwshCall('"$(node x.mjs > out.txt)"')),
    );
    // 2026-12-04 审计：二次确认键带 agent 维度——A 确认过的删除不能替 B 也确认。
    const asAgent = (agentId) => (command) => pwsh({ name: "pwsh", arguments: { command }, agent: { id: agentId } });
    const agentA = asAgent("agent-a");
    const agentB = asAgent("agent-b");
    check("删除确认：A 首次警告", typeof agentA("Remove-Item y.md") === "string");
    check("删除确认：A 二次放行", agentA("Remove-Item y.md") === undefined);
    check("删除确认：B 的同一条仍要警告", typeof agentB("Remove-Item y.md") === "string");
    // 2026-12-02：命令位置补「赋值号」；硬规则先于删除确认（混合命令不再有逃生口）。
    // 2026-12-08：文本 IO 退役后，赋值位置的两条改为必放。
    check("pwsh 守卫：赋值位置也放行 Get-Content", pwshCall("$c = Get-Content a.md") === undefined, String(pwshCall("$c = Get-Content a.md")));
    check(
      "pwsh 守卫：赋值位置也放行 Set-Content",
      pwshCall("$null = Set-Content -Path b.txt -Value 'x'") === undefined,
      String(pwshCall("$null = Set-Content -Path b.txt -Value 'x'")),
    );
    check("pwsh 守卫：字符串赋值不误判", pwshCall(`$x = "Get-Content"`) === undefined);
    const mixed = "Remove-Item .\\a.txt; Set-Content .\\b.txt 'x'";
    // 2026-12-02（G-4）：5.1 的别名漏登记 = 名单自述「能列完」是假的。
    check("pwsh 守卫：clc（Clear-Content 别名）放行", pwshCall("clc a.md") === undefined, String(pwshCall("clc a.md")));
    check("pwsh 守卫：ipcsv 放行", pwshCall("ipcsv a.csv") === undefined, String(pwshCall("ipcsv a.csv")));
    // 2026-12-04 审计：`fc` 在 5.1 是 Format-Custom 的别名（格式化输出，不是文件 IO），撤出 TEXT_IO。
    check("pwsh 守卫：fc（Format-Custom 别名）放行", pwshCall("fc a.md") === undefined);
    // 2026-12-02（G-5）：`& '命令名'` 带引号时，两道闸都不要漏。
    check("pwsh 守卫：引号名 Get-Content 放行", pwshCall("& 'Get-Content' a.md") === undefined, String(pwshCall("& 'Get-Content' a.md")));
    check("pwsh 守卫：引号名 Remove-Item 首次警告", typeof pwshCall("& 'Remove-Item' a.md") === "string");
    // D-1（2026-12-05）：`%{Remove-Item x}` —— 前缀集漏了 `{`，删除确认闸被绕过。
    check("pwsh 守卫：%{Remove-Item} 首次警告", typeof pwshCall("%{Remove-Item q.md}") === "string");
    // D-5（2026-12-05）：解释器路径不带引号（.\node.exe）也要拦。
    check("pwsh 守卫：未加引号的 node 路径也拦", typeof pwshCall(`.\\node.exe -e 'a("b")'`) === "string");
    check("pwsh 守卫：删除+写文件的混合命令首次警告", typeof pwshCall(mixed) === "string");
    // 2026-12-08：文本 IO 退役后，混合命令只剩删除确认这一道——第二次原样再发就放行。
    // （旧断言「同一条再发仍拒」靠的是硬规则先于删除确认，那道规则已经不存在了。）
    check("pwsh 守卫：混合命令同一条再发放行（只剩删除确认）", pwshCall(mixed) === undefined, String(pwshCall(mixed)));
    check(
      "pwsh 守卫：解释器路径带引号也拦",
      typeof pwshCall(`& "C:\\Program Files\\nodejs\\node.exe" -e 'a("b")'`) === "string",
    );
    check("pwsh 守卫：别的工具放行", pwsh({ name: "read", arguments: { file_path: "a.md" } }) === undefined);
    // node -e/-p 的引号（2026-11-25）：内层双引号必坏，只含单引号放行。
    check("pwsh 守卫：node -e 带内层双引号被拒", typeof pwshCall(`node -e 'console.log("x")'`) === "string");
    check("pwsh 守卫：node -e 的转义双引号被拒", typeof pwshCall('node -e "console.log(\\"x\\")"') === "string");
    check("pwsh 守卫：node -e 只含单引号放行", pwshCall(`node -e "console.log('x')"`) === undefined);
    check("pwsh 守卫：node -p 带内层双引号被拒", typeof pwshCall(`node -p 'a("b")'`) === "string");
    check("pwsh 守卫：node 跑脚本文件放行", pwshCall("node tests/run.mjs") === undefined);
    check("pwsh 守卫：字符串里的 node -e 不算命令", pwshCall(`echo "node -e 'a(\\"b\\")'"`) === undefined);
    // 2026-11-26：同一条判据扩到别的解释器（python -c 曾漏网，实际吃掉过引号）。
    check("pwsh 守卫：python -c 带内层双引号被拒", typeof pwshCall(`python -c 'print("x")'`) === "string");
    check("pwsh 守卫：python -c 外层双引号无内层双引号放行", pwshCall(`python -c "import sys; print(sys.version)"`) === undefined);
    check("pwsh 守卫：python 跑脚本文件放行", pwshCall("python tests/run.py") === undefined);
    check("pwsh 守卫：python -m 模块放行", pwshCall("python -m pip install x") === undefined);

    // 2026-12-05（H-1）：反引号转义下一个字符且不改引号态——被转义的引号不结束字符串，
    // 否则 `"a`"b"` 之后的 `>` 会被当成字符串内容而放行。
    // 2026-12-08：`>` 退役后这条只剩「不误报」的意义——两句都放行。
    check(
      "pwsh 守卫：反引号转义的双引号不结束字符串（也不再拦 >）",
      pwshCall('Write-Output "a`"b"; Get-Date > out.txt') === undefined,
      String(pwshCall('Write-Output "a`"b"; Get-Date > out.txt')),
    );
    check("pwsh 守卫：反引号转义本身不误报", pwshCall('Write-Output "a`"b"') === undefined);
    // 2026-12-05（M-4）：命令名/动词里可以插反引号，折回后必须仍被认出。
    check("pwsh 守卫：反引号拆写的 Set-Content 放行", pwshCall("S`et-Content b.txt -Value 'x'") === undefined, String(pwshCall("S`et-Content b.txt -Value 'x'")));
    check("pwsh 守卫：反引号拆写的 Remove-Item 首次警告", typeof pwshCall("R`emove-Item z.md") === "string");
    // 2026-12-05（低1）：注释里的删除动词不是命令，不该触发确认闸。
    check("pwsh 守卫：注释里的 Remove-Item 不触发确认闸", pwshCall("Get-Date # Remove-Item x.md") === undefined);

    // 2026-12-08（批 0 / G2）：模块限定名删除——动词前是反斜杠，旧正则前缀类看不见。
    check(
      "pwsh 守卫：模块限定名 Remove-Item 首次警告",
      typeof pwshCall("Microsoft.PowerShell.Management\\Remove-Item x.md") === "string",
      String(pwshCall("Microsoft.PowerShell.Management\\Remove-Item x.md")),
    );
    check(
      "pwsh 守卫：模块限定名的非删除命令放行",
      pwshCall("Microsoft.PowerShell.Management\\Copy-Item a.md b.md") === undefined,
    );
    // G2 的反面：折末段只能发生在命令词上，含动词字样的**文件名参数**必须放行。
    check(
      "pwsh 守卫：含动词字样的文件名参数放行",
      pwshCall("Copy-Item D:\\a\\remove-item-notes.md D:\\b\\") === undefined,
      String(pwshCall("Copy-Item D:\\a\\remove-item-notes.md D:\\b\\")),
    );
    // 2026-12-08（批 0 / G3）：here-string 正文含奇数撇号，其后的删除仍必须可见。
    check(
      "pwsh 守卫：here-string 后的删除仍警告",
      typeof pwshCall("$x = @'\nit's fine\n'@\nRemove-Item z.md") === "string",
      String(pwshCall("$x = @'\nit's fine\n'@\nRemove-Item z.md")),
    );
    check(
      "pwsh 守卫：here-string 正文里的动词不算命令",
      pwshCall("$x = @'\nRemove-Item z.md\n'@\nGet-Date") === undefined,
      String(pwshCall("$x = @'\nRemove-Item z.md\n'@\nGet-Date")),
    );
    // 2026-12-08（批 0）：编码载荷不可见——新建的拒收规则（旧清单把它误记成既有闸）。
    check(
      "pwsh 守卫：-EncodedCommand 被拒",
      typeof pwshCall("pwsh -NoProfile -EncodedCommand ZQBjAGgAbwA=") === "string",
      String(pwshCall("pwsh -NoProfile -EncodedCommand ZQBjAGgAbwA=")),
    );
    check(
      "pwsh 守卫：嵌套 shell 不带编码放行",
      pwshCall("pwsh -NoProfile -Command Get-Date") === undefined,
      String(pwshCall("pwsh -NoProfile -Command Get-Date")),
    );

    // 变异飞行锁（2026-12-02）：活 pid 的锁算「在跑」；pid 死了 / 超过 2 小时 / 坏 JSON 都不挡。
    // 它挡的是「变异跑到一半改源码」——那次全表作废重跑，就是靠记性没守住。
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
      // D-4（2026-12-05）：坏锁不再当「没在跑」——半写/手改的锁正是失效窗口。
      check("坏锁按在跑处理", mutationInFlight(lockDir).active === true, JSON.stringify(mutationInFlight(lockDir)));
      const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
      utimesSync(lockPathOf(lockDir), old, old);
      check("超龄的坏锁不挡（mtime 兜底）", mutationInFlight(lockDir).active === false, "");
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }

    // 变异条目在编辑中消失是静默的（2026-12-02：M516 被一次插入覆盖掉，锁的陈旧判定从此没被钉）。
    // 只钉少数「安全相关」的文件，不要求所有文件都有变异——那条路 38 个文件都走不通。
    const tableSrc = readFileSync(join(PLUGIN, "tests", "mutate-check.mjs"), "utf8");
    const required = ["organs/ledger.mjs", "lib/write-guard.mjs", "lib/mutation-lock.mjs", "lib/reload-guard.mjs"];
    const missingMutants = required.filter((file) => !tableSrc.includes(`"file":"${file}"`));
    check("安全相关的文件都有变异条目（防条目被编辑掉）", missingMutants.length === 0, missingMutants.join("、"));

    // 插件管理守卫（2026-11-25）：agent 不许经 plugin_manager 写 profile 配置。
    const pm = createPluginManagerGuard();
    const pmCall = (arguments_) => pm({ name: "plugin_manager", arguments: arguments_ });
    check("插件管理守卫：set_plugin 被拒", typeof pmCall({ action: "set_plugin", target: "include:memory-graph", enabled: false }) === "string");
    check(
      "插件管理守卫：话术说明是策略",
      (pmCall({ action: "set_plugin" }) ?? "").includes("策略"),
    );
    check(
      "插件管理守卫：话术给出重载办法",
      (pmCall({ action: "set_plugin" }) ?? "").includes("触发 HMR 重组合"),
    );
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
