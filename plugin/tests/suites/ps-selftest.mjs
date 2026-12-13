// ps 工具自检：真实进程（起得来、中文/emoji、超时）、拒收规则、失败分类、
// per-agent 限制（存在/新建/释放/幂等/失败）、通道健康。
//
// 不碰真实 profile、不碰真实 agent：agents / restrictOf / onEvent / currentAgent 全部注入假实现，
// 因此断言不会在宿主上挂任何东西。
// 依赖：../harness.mjs、lib/ps-shell.mjs、lib/ps-activate.mjs、tools/ps.mjs、node 内建。
// 契约：run() 内用 check/skip 记断言；covers 声明被测生产文件。
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { check, freshRoot, PLUGIN, runEach, skip } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import {
  ENCODING_PREFIX,
  approvePsEscalation,
  classifyRun,
  commandWithPrefix,
  escalationTargets,
  isWider,
  modeRank,
  psResultOf,
  runPsCommand,
  runPsSmoke,
} from "../../lib/ps-shell.mjs";
import { createPsActivation, DENIED_TOOL } from "../../lib/ps-activate.mjs";
import { createPwshGuard } from "../../lib/pwsh-guard.mjs";
import { resolveWorkdir } from "../../lib/shell-workdir.mjs";
import { defineTool } from "../../lib/define-tool.mjs";
import { createPsTool, renderPsResult, WAIT_WINDOW_MS } from "../../tools/ps.mjs";
import { formatTruncated } from "../../lib/post-execute.mjs";

// 2026-12-10（E-06 / 批 5.5）：截断标记与拼接形状只有 lib/post-execute.mjs 的 formatTruncated 一处；
// ps 只调它，不手拼。红例：把 streamText 改回手拼 → 第一条红；把 formatTruncated 的结尾改成 `]]`
// （或删掉 (unavailable) 兜底）→ 后两条红（证明 ps 真的调它，不是同值复制）。
function testPsTruncationSource() {
  const source = readFileSync(join(PLUGIN, "tools", "ps.mjs"), "utf8");
  check(
    "E-06 ps.mjs 不再手拼截断标记",
    !source.includes("[output truncated; full output: ") && source.includes("formatTruncated"),
    "",
  );
  const a = renderPsResult({
    exitCode: 0,
    stdout: { text: "t", truncated: true, spillPath: "p" },
    stderr: { text: "", truncated: false },
  });
  check("E-06 渲染 = formatTruncated", a === formatTruncated("t", "p"), a);
  const b = renderPsResult({
    exitCode: 0,
    stdout: { text: "t", truncated: true },
    stderr: { text: "", truncated: false },
  });
  check(
    "E-06 spill 缺失同形（(unavailable) 兜底）",
    b === formatTruncated("t", undefined) && b.includes("(unavailable)"),
    b,
  );
}

function hasPwsh() {
  try {
    const out = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"], {
      encoding: "utf8",
      timeout: 8000,
    });
    return out.error === undefined && out.status === 0 ? (out.stdout ?? "").trim() : "";
  } catch {
    return "";
  }
}

/**
 * 测试用 ctx.shell：形状与真实 ShellExecutor 对齐（resolve → execute → result），
 * 内部真的 spawn 一个 pwsh，用同一编码前缀。只用于证明"这条路径能起进程"。
 */
function createPwshTestShell({ failSpawn = false } = {}) {
  return {
    resolve(request) {
      if (typeof request?.command !== "string") throw new Error("测试 shell：command 必须是字符串");
      return {
        command: request.command,
        workdir: request.workdir ?? process.cwd(),
        timeoutMs: request.timeoutMs ?? 120_000,
        onExpiry: request.onExpiry ?? "kill",
        stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      };
    },
    async execute(spec) {
      if (failSpawn) throw new Error("测试 shell：拒绝 spawn");
      return spawnExecution(spec);
    },
  };
}

function spawnExecution(spec) {
  let proc;
  let exitCode = null;
  let signal = null;
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  const done = new Promise((resolve) => {
    try {
      proc = spawn("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", spec.command], {
        cwd: spec.workdir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      stderr = String(error);
      exitCode = null;
      resolve();
      return;
    }
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => { stdout += chunk; });
    proc.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch { /* 已经退出 */ }
    }, spec.timeoutMs);
    proc.on("error", (error) => { stderr += String(error); });
    proc.on("close", (code, sig) => {
      clearTimeout(timer);
      exitCode = code;
      signal = sig;
      resolve();
    });
  });
  return {
    status: "running",
    get exitCode() { return exitCode; },
    get signal() { return signal; },
    done,
    kill() {
      try { proc?.kill(); } catch { /* 已经退出 */ }
      return true;
    },
    readOutput() {
      return { delta: "", lossy: false };
    },
    observed: {
      stdout: { readFrom: () => ({ text: stdout, lossy: false, nextOffset: stdout.length }) },
      stderr: { readFrom: () => ({ text: stderr, lossy: false, nextOffset: stderr.length }) },
    },
    async result() {
      await done;
      return {
        exitCode,
        signal,
        timedOut,
        aborted: false,
        timeoutMs: spec.timeoutMs,
        stdout: { text: stdout, truncated: false },
        stderr: { text: stderr, truncated: false },
      };
    },
  };
}

/** 激活器测试用 shell：只满足 shellAvailable，不真的起进程（smoke 由测试注入）。 */
function fakeShell() {
  return { resolve: () => ({}), execute: () => ({}) };
}

/** 记录请求 workdir 的假 shell：用于验证 ps 工具把解析后的目录交给执行器。 */
function fakeShellRecordingCwd() {
  return {
    resolve(request) {
      return {
        command: request.command,
        workdir: request.workdir,
        timeoutMs: request.timeoutMs ?? 120_000,
        onExpiry: "kill",
        stdoutMaxBytes: 64_000,
      };
    },
    async execute(spec) {
      return {
        async result() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: "ok", truncated: false },
            stderr: { text: "", truncated: false },
          };
        },
      };
    },
  };
}

function makeAgent(id) {
  return { id, session: { id } };
}

/**
 * 测试用「可接作业」的 shell：resolve 记录请求，execute 返回给定的执行句柄（或抛错）。
 * 假执行句柄只实现作业适配要用到的公开面（status/done/kill/observed/result），不起真实进程。
 */
function fakeShellRecordingExecution(execution, { failSpawn = false } = {}) {
  const requests = [];
  const specs = [];
  let calls = 0;
  return {
    requests,
    specs,
    executeCalls: () => calls,
    resolve(request) {
      requests.push(request);
      return {
        command: request.command,
        workdir: request.workdir ?? "C:\\ws",
        timeoutMs: request.timeoutMs ?? 120_000,
        onExpiry: request.onExpiry ?? "kill",
        stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
        ...request.sandboxPolicy !== undefined ? { sandboxPolicy: request.sandboxPolicy } : {},
      };
    },
    async execute(spec) {
      calls += 1;
      specs.push(spec);
      if (failSpawn) throw new Error("测试 shell：拒绝 spawn");
      return execution;
    },
  };
}

/** 立刻完成的一次执行（窗口内完成的样本）。 */
function createImmediateExecution({ exitCode = 0, stdout = "ok\n", stderr = "" } = {}) {
  const stdoutStream = { text: stdout, truncated: false };
  const stderrStream = { text: stderr, truncated: false };
  return {
    status: "completed",
    exitCode,
    signal: null,
    done: Promise.resolve(),
    kill() {
      return true;
    },
    readOutput() {
      return { delta: "", lossy: false };
    },
    observed: {
      stdout: { readFrom: (from) => ({ text: stdout.slice(from), nextOffset: stdout.length, lossy: false }) },
      stderr: { readFrom: (from) => ({ text: stderr.slice(from), nextOffset: stderr.length, lossy: false }) },
    },
    async result() {
      return { exitCode, signal: null, timedOut: false, aborted: false, timeoutMs: 1000, stdout: { ...stdoutStream }, stderr: { ...stderrStream } };
    },
  };
}

/** 永远不结束的一次执行（窗口到期的样本）：悬着的 promise 不挂事件循环，测试不会等它。 */
function createPendingExecution() {
  const never = new Promise(() => {});
  return {
    status: "running",
    exitCode: null,
    signal: null,
    done: never,
    kill() {
      return true;
    },
    readOutput() {
      return { delta: "", lossy: false };
    },
    observed: {
      stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
      stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
    },
    result() {
      return never;
    },
  };
}

/** 被 kill 才结束的一次执行（调用方取消的样本）。 */
function createKillableExecution() {
  let release;
  const done = new Promise((resolve) => {
    release = resolve;
  });
  let status = "running";
  const read = () => {
    const readFrom = (from) => ({ text: "", nextOffset: from, lossy: false });
    return { stdout: { readFrom }, stderr: { readFrom } };
  };
  return {
    get status() {
      return status;
    },
    exitCode: null,
    signal: "SIGTERM",
    done,
    kill() {
      status = "killed";
      release();
      return true;
    },
    readOutput() {
      return { delta: "", lossy: false };
    },
    get observed() {
      return read();
    },
    async result() {
      await done;
      return {
        exitCode: null,
        signal: "SIGTERM",
        timedOut: false,
        aborted: true,
        timeoutMs: 1000,
        stdout: { text: "", truncated: false },
        stderr: { text: "", truncated: false },
      };
    },
  };
}

/**
 * 测试用作业注册表：只实现 ps 用到的 start / wait / kill / remove。
 * 「等待窗」由 mode 直接决定，等于是假时钟：settle=窗口内终局、running=窗口到期、abort=调用方取消。
 * 不 sleep、不 pump（输出流有专测，这里只钉接线）。
 */
function createFakeJobs({ mode = "settle", failStart = undefined } = {}) {
  const record = { starts: [], waits: [], kills: [], removes: [], hooks: undefined, status: "running", alive: false };
  const jobs = {
    start(spec) {
      if (failStart !== undefined) throw failStart;
      record.starts.push(spec);
      record.alive = true;
      record.hooks = spec.run({ id: "ps-fakejob", append() {}, updateProgress() {} });
      return "ps-fakejob";
    },
    async wait(id, timeoutMs, caller) {
      record.waits.push({ id, timeoutMs, caller });
      if (mode === "running") return { id, status: "running" };
      if (mode === "abort") {
        const error = new Error("wait aborted");
        error.name = "AbortError";
        throw error;
      }
      const outcome = await record.hooks.done;
      record.status = outcome.status;
      return { id, status: outcome.status, detail: outcome.detail };
    },
    kill(id, caller, reason) {
      record.kills.push({ id, caller, reason });
      record.status = "killed";
      record.hooks?.cancel(reason);
      return "requested";
    },
    // 作业表读数：窗口内终局的记录必须已被 remove（查不到），超窗/不等那条路必须还能查到。
    list() {
      return record.alive ? record.starts.map((spec) => ({ id: "ps-fakejob", label: spec.label, status: record.status })) : [];
    },
    remove(id, caller) {
      record.removes.push({ id, caller });
      record.alive = false;
    },
  };
  return { jobs, record };
}

/** 假 approval 服务：只记请求、给固定 outcome；不弹窗、不等人。 */
function createFakeApproval(outcome = "allowed-once") {
  const calls = [];
  return {
    calls,
    service: {
      async request(request) {
        calls.push(request);
        return outcome;
      },
    },
  };
}

/** 假 sandboxPolicy：standing mode 固定；提权测试只关心 effective mode 与透传的那份 policy。 */
function fakeSandboxPolicy(mode) {
  return { resolve: () => ({ mode }) };
}


function createFakeAgents(initial = []) {
  const agents = [...initial];
  return {
    list: () => [...agents],
    add(agent) { agents.push(agent); },
    remove(agent) {
      const at = agents.indexOf(agent);
      if (at >= 0) agents.splice(at, 1);
    },
  };
}

function createFakeEvents() {
  const handlers = new Map();
  return {
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    fire(name, payload) {
      const handler = handlers.get(name);
      if (handler !== undefined) handler(payload);
    },
    has(name) {
      return handlers.has(name);
    },
  };
}

function createFakeRestrict({ active, calls, throwOn = "" } = {}) {
  return (agent, filter) => {
    calls.push({ id: agent.id, filter });
    if (throwOn !== "") throw new Error(throwOn);
    if (active.has(agent.id)) throw new Error(`double restrict: ${agent.id}`);
    active.add(agent.id);
    return () => {
      active.delete(agent.id);
    };
  };
}

async function testProcess() {
  const version = hasPwsh();
  if (version === "") {
    skip("ps：真实 pwsh 进程", "环境里没有 pwsh");
    return;
  }
  const shell = createPwshTestShell();
  const smoke = await runPsSmoke(shell, { timeoutMs: 5000 });
  check("ps：进程能起（冒烟拿到 PSVersion）", smoke.ok === true && String(smoke.stdout).trim().length > 0, JSON.stringify(smoke).slice(0, 160));

  const chinese = await runPsCommand(shell, { command: "Write-Output '中文🙂'", timeoutMs: 5000 });
  check("ps：中文/emoji 不乱", chinese.stdout.text.includes("中文🙂"), JSON.stringify(chinese.stdout.text));

  const zero = await runPsCommand(shell, { command: "exit 7", timeoutMs: 5000 });
  check("ps：非零退出不是通道坏", zero.exitCode === 7 && zero.channel.broken === false, JSON.stringify(zero.channel));
  check("ps：真实非零退出渲染 [exit code: 7]", renderPsResult(zero).includes("[exit code: 7]"), renderPsResult(zero));

  const timed = await runPsCommand(shell, { command: "Start-Sleep -Seconds 5", timeoutMs: 200 });
  check("ps：超时不算通道坏", timed.timedOut === true && timed.channel.broken === false, JSON.stringify(timed.channel));
}

function testPrefix() {
  check(
    "ps：命令串带编码前缀与文本 IO 默认值",
    commandWithPrefix("Get-Date").startsWith(ENCODING_PREFIX) &&
      ENCODING_PREFIX.includes("[Console]::OutputEncoding") &&
      ENCODING_PREFIX.includes("$OutputEncoding") &&
      ENCODING_PREFIX.includes("$ProgressPreference = 'SilentlyContinue'") &&
      ENCODING_PREFIX.includes("Get-Content:Encoding") &&
      ENCODING_PREFIX.includes("Set-Content:Encoding") &&
      ENCODING_PREFIX.includes("Add-Content:Encoding"),
    ENCODING_PREFIX,
  );
}

function testGuardSeesPs() {
  // 判断只剩守卫一处：ps 工具自己不再拒收，必须证明 ps 的名字/参数形状会进 pwsh 守卫。
  const guard = createPwshGuard({ resolveDir: () => "C:\\ws" });
  const first = guard({ name: "ps", arguments: { command: "Remove-Item .\\a -Recurse" } });
  check("ps：调用会被 pwsh 守卫看到", typeof first === "string" && first.includes("本次未执行"), String(first));
  const nested = guard({ name: "ps", arguments: { command: 'echo x | pwsh -c "Get-Date"' } });
  check("ps：嵌套 shell 走同一条守卫", typeof nested === "string", String(nested));
  check("shell-workdir：相对路径按 session cwd 解析", resolveWorkdir(".\\a.txt", "C:\\ws") === "C:\\ws\\a.txt", String(resolveWorkdir(".\\a.txt", "C:\\ws")));
  check("shell-workdir：绝对路径原样", resolveWorkdir("D:\\x", "C:\\ws") === "D:\\x", String(resolveWorkdir("D:\\x", "C:\\ws")));
}

async function testGuardResolveDirService() {
  // 用假 workingDirectory 服务走真实的 index resolveDir：不是假 resolveDir。
  const root = freshRoot("ps-guard-dir");
  try {
    const sessionDir = "D:\\DocumentWorkSpace";
    const agent = { id: "s-dir", session: { id: "s-dir" } };
    const workingDirectory = {
      defaultDirectory: sessionDir,
      get(session) {
        return session?.id === "s-dir" ? sessionDir : "";
      },
    };
    const h = makeHarness(root, agent, { withHost: true, workingDirectory });
    const call = (command, workdir) => h.guard({ name: "ps", arguments: { command, workdir }, agent });

    const relative = call("Remove-Item .\\a -Recurse", "_AI协作区\\记忆系统\\plugin");
    check(
      "守卫：模型 workdir 相对路径按 session 目录合成",
      typeof relative === "string" &&
        relative.includes("工作目录：D:\\DocumentWorkSpace\\_AI协作区\\记忆系统\\plugin") &&
        relative.includes("目标：D:\\DocumentWorkSpace\\_AI协作区\\记忆系统\\plugin\\a"),
      String(relative),
    );
    const absolute = call("Remove-Item .\\b -Recurse", "D:\\DocumentWorkSpace\\_AI协作区\\记忆系统\\plugin");
    check(
      "守卫：模型 workdir 绝对路径原样进文案",
      typeof absolute === "string" && absolute.includes("工作目录：D:\\DocumentWorkSpace\\_AI协作区\\记忆系统\\plugin"),
      String(absolute),
    );

    const ticket = (workdir) => call("Remove-Item .\\t -Recurse", workdir);
    // 票键断言要走到 pwsh-guard 的「第二次放行」：先过一次召回门，免得 recall-gate 在
    // pwsh-guard 放行之后又返回自己的提示（那不是票键失败）。
    await h.call("memory_search", { query: "ticket" }, { agent });
    check(
      "守卫：同一命令不同 workdir 得到不同票",
      typeof ticket("D:\\A") === "string" && typeof ticket("D:\\B") === "string" && ticket("D:\\A") === undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function testFailureClass() {
  check("ps：非零退出不算通道坏（分类）", classifyRun({ timedOut: false, exitCode: 7, stdout: { text: "x" }, stderr: { text: "" } }).broken === false);
  check("ps：超时按命令失败（不算通道坏）", classifyRun({ timedOut: true, stdout: { text: "" }, stderr: { text: "" } }).broken === false);
  // 2026-12-12（FFFD 判据改口径）：只有截断保留段的**首字符**可能是半个 UTF-8 字符
  // （宿主 dsh-subprocess-local/lib/output.js:129-131 字节级切头、189-199/230-237 整段解码），
  // 剥掉；其余位置的 U+FFFD 是内容，不判 decode（旧口径会把合法输出判成 [ps: output decode failed]）。
  const fffdResult = (stdout, options = {}) =>
    psResultOf("C:\\ws", {
      exitCode: options.exitCode ?? 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 1000,
      stdout,
      stderr: options.stderr ?? { text: "", truncated: false },
    });
  const headArtifact = fffdResult({ text: "\uFFFDok", truncated: true });
  check(
    "ps：截断首字节伪影被剥掉且不算通道坏",
    headArtifact.stdout.text === "ok" && headArtifact.channel.broken === false,
    JSON.stringify({ text: headArtifact.stdout.text, channel: headArtifact.channel }),
  );
  const midFffd = fffdResult({ text: "ok\uFFFD", truncated: false });
  check(
    "ps：未截断的中段 FFFD 原样保留、不算通道坏",
    midFffd.stdout.text === "ok\uFFFD" && midFffd.channel.broken === false,
    JSON.stringify({ text: midFffd.stdout.text, channel: midFffd.channel }),
  );
  const notTruncatedHead = fffdResult({ text: "\uFFFDx", truncated: false });
  check(
    "ps：未截断的首字节 FFFD 也不剥（是内容）",
    notTruncatedHead.stdout.text === "\uFFFDx" && notTruncatedHead.channel.broken === false,
    JSON.stringify(notTruncatedHead.stdout),
  );
  const bothFffd = fffdResult({ text: "\uFFFDok\uFFFD", truncated: true });
  check(
    "ps：截断只剥第一位，中段 FFFD 保留",
    bothFffd.stdout.text === "ok\uFFFD" && bothFffd.channel.broken === false,
    JSON.stringify(bothFffd.stdout),
  );
  const failedExit = fffdResult({ text: "e\uFFFD", truncated: false }, { exitCode: 7 });
  check(
    "ps：非零退出 + FFFD 不算通道坏、仍按退出码失败",
    failedExit.channel.broken === false && failedExit.exitCode === 7 && !renderPsResult(failedExit).includes("decode failed"),
    JSON.stringify({ channel: failedExit.channel, exitCode: failedExit.exitCode }),
  );
  const stderrArtifact = fffdResult({ text: "", truncated: false }, { stderr: { text: "\uFFFDerr", truncated: true } });
  check(
    "ps：stderr 截断首字节也剥掉且不算通道坏",
    stderrArtifact.stderr.text === "err" && stderrArtifact.channel.broken === false,
    JSON.stringify(stderrArtifact.stderr),
  );
  check("ps：拿不到结果按起进程失败", classifyRun(null).reason === "spawn");
}

async function testSpawnFailure() {
  let reason = "";
  try {
    await runPsCommand(createPwshTestShell({ failSpawn: true }), { command: "Get-Date" });
  } catch (error) {
    reason = String(error?.channelReason ?? "");
  }
  check("ps：起进程失败是通道坏（spawn）", reason === "spawn", reason);
}

async function testRestrictionExisting() {
  const first = makeAgent("a1");
  const second = makeAgent("a2");
  const agents = createFakeAgents([first, second]);
  const events = createFakeEvents();
  const calls = [];
  const active = new Set();
  let current = first;
  const activation = createPsActivation({
    agents,
    restrictOf: createFakeRestrict({ active, calls }),
    onEvent: events.on,
    currentAgent: () => current,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await activation.start();
  check(
    "ps：已存在的 agent 都挂上限制",
    calls.length === 2 && active.size === 2 && activation.restrictedIds().sort().join(",") === "a1,a2",
    JSON.stringify({ calls, active: [...active], ids: activation.restrictedIds() }),
  );
  check(
    "ps：限制 filter 是 deny:['pwsh']",
    calls.every((call) => JSON.stringify(call.filter) === JSON.stringify({ deny: [DENIED_TOOL] })),
    JSON.stringify(calls),
  );
  check(
    "ps：宿主 pwsh 已按设计限制",
    activation.stateOf(first) === "restricted" && activation.line().includes("宿主 pwsh 已按设计限制"),
    activation.line(),
  );
}

async function testRestrictionCreated() {
  const agents = createFakeAgents([]);
  const events = createFakeEvents();
  const calls = [];
  const active = new Set();
  let current;
  const activation = createPsActivation({
    agents,
    restrictOf: createFakeRestrict({ active, calls }),
    onEvent: events.on,
    currentAgent: () => current,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await activation.start();
  check(
    "ps：agent/created 与 agent/disposed 已订阅",
    events.has("agent/created") === true && events.has("agent/disposed") === true,
    JSON.stringify([...["agent/created", "agent/disposed"].filter((name) => events.has(name))]),
  );

  const agent = makeAgent("new");
  agents.add(agent);
  current = agent;
  events.fire("agent/created", { agent });
  check(
    "ps：新 agent 在 agent/created 后挂上限制",
    calls.length === 1 && active.has("new") && activation.stateOf(agent) === "restricted",
    JSON.stringify({ calls, active: [...active], state: activation.stateOf(agent) }),
  );
  check("ps：新 agent 状态行说宿主 pwsh 已限制", activation.line().includes("宿主 pwsh 已按设计限制"), activation.line());

  events.fire("agent/disposed", { agent });
  check(
    "ps：agent/disposed 释放限制",
    !active.has("new") && activation.stateOf(agent) === "none",
    JSON.stringify({ active: [...active], state: activation.stateOf(agent) }),
  );
  check("ps：释放后状态行说未限制", activation.line().includes("宿主 pwsh 未限制"), activation.line());
}

async function testRestrictionIdempotent() {
  const agent = makeAgent("idem");
  const agents = createFakeAgents([agent]);
  const calls = [];
  const active = new Set();
  const restrictOf = createFakeRestrict({ active, calls });
  const activation = createPsActivation({
    agents,
    restrictOf,
    onEvent: createFakeEvents().on,
    currentAgent: () => agent,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await activation.start();
  activation.attach(agent); // 重复事件 / 重复 apply
  check(
    "ps：重复 attach 不抛且只留一条",
    active.size === 1 && calls.length === 2 && activation.stateOf(agent) === "restricted",
    JSON.stringify({ active: [...active], calls: calls.length }),
  );

  // 模拟插件重载：新实例从 agent 上的 Symbol.for 标记撤旧限制，再挂当前这一条。
  const reloaded = createPsActivation({
    agents,
    restrictOf,
    onEvent: createFakeEvents().on,
    currentAgent: () => agent,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await reloaded.start();
  check(
    "ps：插件重载后撤旧再挂，不留双重",
    active.size === 1 && calls.length === 3 && reloaded.stateOf(agent) === "restricted",
    JSON.stringify({ active: [...active], calls: calls.length }),
  );
}

async function testRestrictionFailure() {
  const agent = makeAgent("bad");
  const events = createFakeEvents();
  const failing = createPsActivation({
    agents: createFakeAgents([agent]),
    restrictOf: () => {
      throw new Error("restrict boom");
    },
    onEvent: events.on,
    currentAgent: () => agent,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await failing.start();
  check(
    "ps：restrict 抛错时状态行如实",
    failing.stateOf(agent) === "failed" && failing.line().includes("宿主 pwsh 未限制") && failing.line().includes("restrict boom"),
    failing.line(),
  );

  const noAgents = createPsActivation({
    agents: undefined,
    restrictOf: () => () => {},
    onEvent: events.on,
    currentAgent: () => agent,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await noAgents.start();
  check("ps：agents 服务不可用时状态行说明", noAgents.line().includes("agents 服务不可用"), noAgents.line());

  const noRestrict = createPsActivation({
    agents: createFakeAgents([agent]),
    restrictOf: undefined,
    onEvent: events.on,
    currentAgent: () => agent,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await noRestrict.start();
  check("ps：tools.restrict 不可用时状态行说明", noRestrict.line().includes("tools.restrict 不可用"), noRestrict.line());

  const noEvents = createPsActivation({
    agents: createFakeAgents([]),
    restrictOf: () => () => {},
    onEvent: undefined,
    currentAgent: () => agent,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await noEvents.start();
  check("ps：agent/created 订阅不可用时状态行说明", noEvents.line().includes("agent/created 订阅不可用"), noEvents.line());
}

async function testChannelHealth() {
  const noShell = createPsActivation({ agents: undefined, shell: undefined, smoke: async () => ({ ok: true }) });
  await noShell.start();
  check("ps：shell 不可用时状态行说通道不可用", noShell.line().includes("ps 通道不可用：shell 服务不可用"), noShell.line());

  const late = createPsActivation({ agents: undefined, shell: () => undefined, smoke: async () => ({ ok: true }) });
  await late.start();
  check("ps：shell 未就绪时通道不可用", late.line().includes("ps 通道不可用"), late.line());
  await late.setShell(fakeShell());
  check("ps：shell 就绪后补检测，通道转可用", late.channel().state === "ok" && late.line().includes("ps 通道可用"), late.line());

  const good = createPsActivation({ agents: undefined, shell: fakeShell(), smoke: async () => ({ ok: true }) });
  await good.start();
  check("ps：通道检测通过后说可用", good.channel().state === "ok" && good.line().includes("ps 通道可用"), good.line());

  const bad = createPsActivation({
    agents: undefined,
    shell: fakeShell(),
    smoke: async () => ({ ok: false, channel: { broken: true, reason: "decode" } }),
  });
  await bad.start();
  check("ps：检测解码失败时如实说不可用", bad.line().includes("ps 通道不可用：输出解码失败"), bad.line());

  good.noteChannelFailure("timeout");
  check("ps：超时不改通道健康", good.channel().state === "ok" && good.failures() === 0, JSON.stringify(good.channel()));
  good.noteChannelFailure("spawn");
  check("ps：spawn 失败后状态行说起进程失败", good.channel().state === "bad" && good.line().includes("起进程失败"), good.line());
  good.noteChannelOk();
  check("ps：一次成功恢复通道可用", good.channel().state === "ok" && good.line().includes("ps 通道可用"), good.line());
}

async function testStatusCombined() {
  const agent = makeAgent("status");
  const active = new Set();
  const activation = createPsActivation({
    agents: createFakeAgents([agent]),
    restrictOf: createFakeRestrict({ active, calls: [] }),
    onEvent: createFakeEvents().on,
    currentAgent: () => agent,
    shell: fakeShell(),
    smoke: async () => ({ ok: true }),
  });
  await activation.start();
  const line = activation.line();
  check(
    "ps：状态行同时表达通道与限制",
    line.includes("ps 通道") && line.includes("宿主 pwsh"),
    line,
  );
  check("ps：状态行不出现隐藏/回退字样", !line.includes("隐藏") && !line.includes("回退"), line);
}

async function testWorkingDirectoryLate() {
  // HS-6：workingDirectory 在 apply 期可能是 undefined；ps 必须每次执行时再取。
  let service;
  const { jobs } = createFakeJobs({ mode: "settle" });
  const tool = createPsTool({
    defineTool,
    shell: fakeShellRecordingCwd(),
    jobs: () => jobs,
    workingDirectory: () => service,
  });
  const exec = { agent: { session: { id: "s-late" } } };
  const first = await tool.execute({ command: "Get-Date", workdir: ".\\sub" }, exec);
  service = { ensure: async () => "D:\\late" };
  const second = await tool.execute({ command: "Get-Date", workdir: ".\\sub" }, exec);
  check(
    "ps：workingDirectory 晚就绪后下一次执行用 session 目录",
    first.cwd === ".\\sub" && second.cwd === "D:\\late\\sub",
    JSON.stringify({ first: first.cwd, second: second.cwd }),
  );
}

function testToolDefinition() {
  const tool = createPsTool({ defineTool, shell: fakeShell() });
  check("ps：工具名是 ps（不占用宿主 pwsh）", tool.name === "ps");
  check("ps：output.schema 是 {type:'object'}", tool.output?.schema?.type === "object" && typeof tool.output?.render === "function");
  check(
    "ps：参数面是 command / workdir / timeoutMs / run_in_background / sandbox_permissions / justification",
    JSON.stringify(Object.keys(tool.parameters.properties)) ===
      JSON.stringify(["command", "workdir", "timeoutMs", "run_in_background", "sandbox_permissions", "justification"]) &&
      tool.parameters.required.includes("command") &&
      tool.parameters.properties.timeoutMs.type === "integer" &&
      tool.parameters.properties.run_in_background.type === "boolean" &&
      JSON.stringify(tool.parameters.properties.sandbox_permissions.enum) === JSON.stringify(["workspace-write", "danger-full-access"]) &&
      tool.parameters.properties.justification.type === "string",
    JSON.stringify(tool.parameters),
  );

  // 后台模式仍要把命令原文与 workdir 带进卡里：用户要能看见哪条命令在跑。
  const backgroundCard = tool.presentCall({ command: "Get-Process", workdir: "C:\\ws", run_in_background: true });
  check(
    "ps：后台卡带命令原文与 workdir",
    backgroundCard.card === "terminal" &&
      backgroundCard.title === "Get-Process" &&
      backgroundCard.cwd === "C:\\ws" &&
      backgroundCard.description.includes("background"),
    JSON.stringify(backgroundCard),
  );

  const value = {
    cwd: "C:\\tmp",
    exitCode: 7,
    signal: null,
    timedOut: false,
    timeoutMs: 1000,
    stdout: { text: "out", truncated: false },
    stderr: { text: "err", truncated: false },
    channel: { broken: false, reason: null },
  };
  const rendered = renderPsResult(value);
  check("ps：渲染保留非零退出 [exit code: N]", rendered.includes("[stderr]\nerr") && rendered.includes("[exit code: 7]"), rendered);

  const timed = renderPsResult({ ...value, exitCode: null, timedOut: true, channel: { broken: false, reason: null } });
  check("ps：渲染超时标记", timed.includes("[timed out after 1000ms]"), timed);

  const spilled = renderPsResult({
    ...value,
    stdout: { text: "tail", truncated: true, spillPath: "C:\\tmp\\spill.log" },
  });
  check("ps：渲染截断与 spill 路径", spilled.includes("[output truncated; full output: C:\\tmp\\spill.log]"), spilled);
}

// 2026-12-12（空值闸对齐）：workdir 是可选参数，空串曾被 resolveWorkdir 折成 session cwd，
// 与身份卡的 empty=illegal 相反。现在空串是类型错，不想用就整个省略。
async function testEmptyWorkdirGate() {
  const tool = createPsTool({ defineTool, shell: fakeShell() });
  let error = "";
  try {
    await tool.execute({ command: "Get-Date", workdir: "" }, {});
  } catch (thrown) {
    error = String(thrown?.message ?? thrown);
  }
  check(
    "ps：workdir 空串被拒（不落 session cwd）",
    error.includes("workdir 不能为空字符串") && error.includes("整个省略该字段"),
    error || "没有报错",
  );
  // 2026-12-12：四个字段统一 trim 判空——纯空白与空串同口径；省略仍可用（空不是省略）。
  error = "";
  try {
    await tool.execute({ command: "Get-Date", workdir: "   " }, {});
  } catch (thrown) {
    error = String(thrown?.message ?? thrown);
  }
  check(
    "ps：workdir 纯空白被拒（与空串同口径）",
    error.includes("workdir 不能为空字符串"),
    error || "没有报错",
  );
}

async function testToolExecute() {
  const version = hasPwsh();
  if (version === "") {
    skip("ps：工具真实执行", "环境里没有 pwsh");
    return;
  }
  const { jobs } = createFakeJobs({ mode: "settle" });
  const tool = createPsTool({ defineTool, shell: createPwshTestShell(), jobs: () => jobs });
  const result = await tool.execute({ command: "Write-Output 'ok'" }, {});
  check("ps：工具执行返回 exitCode 与 stdout", result.exitCode === 0 && result.stdout.text.includes("ok") && result.channel.broken === false, JSON.stringify(result));
}

// 2026-12-10：旧断言只钉「参数面存在」和「前台结果格式」，没有反例证明命令真的进了作业表——
// 静默退回裸前台、窗口失效直接等到底，都会全绿。下面用假 jobs 服务把四件事变成可失败的断言：
// 注册次数、等待窗值、超窗返回 jobId、窗口内回收记录。时间由假 wait 决定（假时钟），不 sleep、不起长进程。
async function testJobDefaultPath() {
  const shell = fakeShellRecordingExecution(createImmediateExecution({ exitCode: 7, stdout: "ok\n", stderr: "warn\n" }));
  const { jobs, record } = createFakeJobs({ mode: "settle" });
  let okCalls = 0;
  const tool = createPsTool({ defineTool, shell, jobs: () => jobs, onChannelOk: () => { okCalls += 1; } });
  const value = await tool.execute({ command: "exit 7", workdir: "C:\\ws" }, {});

  check(
    "ps：默认路径先注册作业（kind/label/两条输出流）",
    record.starts.length === 1 &&
      record.starts[0].kind === "ps" &&
      record.starts[0].label === "exit 7" &&
      record.starts[0].output.length === 2 &&
      record.starts[0].output[0].channel === "stdout" &&
      record.starts[0].output[1].channel === "stderr",
    JSON.stringify(record.starts.map((spec) => ({ kind: spec.kind, label: spec.label }))),
  );
  check(
    "ps：窗口内完成返回完整结果（前台格式不变）",
    value.jobId === undefined &&
      value.exitCode === 7 &&
      value.stdout.text === "ok\n" &&
      value.stderr.text === "warn\n" &&
      value.channel.broken === false &&
      okCalls === 1,
    JSON.stringify(value),
  );
  check(
    "ps：等待窗是 8000ms",
    WAIT_WINDOW_MS === 8000 && record.waits.length === 1 && record.waits[0].timeoutMs === WAIT_WINDOW_MS,
    JSON.stringify({ window: WAIT_WINDOW_MS, waits: record.waits }),
  );
  check("ps：窗口内完成的作业从作业表移除（不占表）", record.removes.length === 1 && jobs.list().length === 0, JSON.stringify({ removes: record.removes, list: jobs.list() }));
  check("ps：前台等待那条路不给执行器期限（默认 kill）", shell.requests[0].onExpiry === undefined, JSON.stringify(shell.requests[0]?.onExpiry));
  check(
    "ps：窗口内渲染仍是前台格式",
    renderPsResult(value).includes("[stderr]\nwarn") && renderPsResult(value).includes("[exit code: 7]"),
    renderPsResult(value),
  );
}

async function testJobOverWindow() {
  const shell = fakeShellRecordingExecution(createPendingExecution());
  const { jobs, record } = createFakeJobs({ mode: "running" });
  const tool = createPsTool({ defineTool, shell, jobs: () => jobs });
  const value = await tool.execute({ command: "Start-Sleep -Seconds 30" }, {});
  check(
    "ps：超窗返回 jobId 且不阻塞",
    value.jobId === "ps-fakejob" && value.running === true && record.removes.length === 0 && jobs.list().length === 1,
    JSON.stringify({ value, removes: record.removes.length }),
  );
  check("ps：超窗渲染带 jobId（可被 job_output 追）", renderPsResult(value).includes("ps-fakejob"), renderPsResult(value));
}

async function testJobLateFailure() {
  // 超窗之后才失败（起进程拒绝）：作业终局要如实带 status/detail，job_output 里能看出来。
  const shell = fakeShellRecordingExecution(createPendingExecution(), { failSpawn: true });
  const { jobs, record } = createFakeJobs({ mode: "running" });
  const tool = createPsTool({ defineTool, shell, jobs: () => jobs });
  const value = await tool.execute({ command: "Get-Date" }, {});
  const outcome = await record.hooks.done;
  check(
    "ps：超窗后起进程失败如实进作业终局",
    value.running === true &&
      outcome.status === "failed" &&
      String(outcome.detail).includes("拒绝 spawn"),
    JSON.stringify({ value, outcome }),
  );
}

async function testJobNoWait() {
  const shell = fakeShellRecordingExecution(createPendingExecution());
  const { jobs, record } = createFakeJobs({ mode: "running" });
  const tool = createPsTool({ defineTool, shell, jobs: () => jobs });
  const value = await tool.execute({ command: "Get-Date", run_in_background: true }, {});
  check(
    "ps：run_in_background 仍注册作业、只是不等",
    record.starts.length === 1 && record.waits.length === 0 && value.jobId === "ps-fakejob" && value.running === true,
    JSON.stringify({ starts: record.starts.length, waits: record.waits.length, value }),
  );
  check("ps：不等那条路不设执行器期限", shell.requests[0].onExpiry === "none", JSON.stringify(shell.requests[0]?.onExpiry));
}

async function testJobUnavailable() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  let message = "";
  try {
    await createPsTool({ defineTool, shell }).execute({ command: "Get-Date" }, {});
  } catch (error) {
    message = String(error?.message ?? error);
  }
  check(
    "ps：jobs 服务不可用时不执行命令",
    message.includes("jobs 服务不可用") && message.includes("未执行") && shell.executeCalls() === 0,
    JSON.stringify({ message, calls: shell.executeCalls() }),
  );

  // controller 缺失：宿主 start 抛 JOB_CONTROLLER_UNAVAILABLE，同样明确报错、不执行。
  const noController = new Error("background jobs unavailable: no job controller serves this agent");
  noController.code = "JOB_CONTROLLER_UNAVAILABLE";
  const { jobs } = createFakeJobs({ failStart: noController });
  let controllerMessage = "";
  try {
    await createPsTool({ defineTool, shell, jobs: () => jobs }).execute({ command: "Get-Date" }, {});
  } catch (error) {
    controllerMessage = String(error?.message ?? error);
  }
  check(
    "ps：controller 缺失也报 jobs 服务不可用",
    controllerMessage.includes("jobs 服务不可用") && controllerMessage.includes("未执行") && shell.executeCalls() === 0,
    JSON.stringify({ controllerMessage, calls: shell.executeCalls() }),
  );
}

async function testJobCancel() {
  const shell = fakeShellRecordingExecution(createKillableExecution());
  const { jobs, record } = createFakeJobs({ mode: "abort" });
  const tool = createPsTool({ defineTool, shell, jobs: () => jobs });
  const value = await tool.execute({ command: "Start-Sleep -Seconds 30" }, { signal: AbortSignal.abort() });
  check(
    "ps：调用方取消时停作业并给出 aborted 结果",
    record.kills.length === 1 && record.kills[0].reason === "tool call aborted" && value.aborted === true && record.removes.length === 1 && jobs.list().length === 0,
    JSON.stringify({ kills: record.kills, value }),
  );
}

async function testJobArgs() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs, record } = createFakeJobs({ mode: "settle" });
  const tool = createPsTool({ defineTool, shell, jobs: () => jobs });
  let message = "";
  try {
    await tool.execute({ command: "Get-Date", run_in_background: "yes" }, {});
  } catch (error) {
    message = String(error?.message ?? error);
  }
  check("ps：run_in_background 非布尔被拒", message.includes("必须是布尔") && shell.executeCalls() === 0, message);

  // 已取消的调用不该再开一条没人等的作业。
  let abortedMessage = "";
  try {
    await tool.execute({ command: "Get-Date", run_in_background: true }, { signal: AbortSignal.abort() });
  } catch (error) {
    abortedMessage = String(error?.message ?? error);
  }
  check(
    "ps：已取消的调用不开后台作业",
    abortedMessage.includes("已取消") && record.starts.length === 0 && shell.executeCalls() === 0,
    JSON.stringify({ abortedMessage, starts: record.starts.length }),
  );
}

// 2026-12-10：沙箱提权。审批用假 approval 服务（只记请求、返回固定 outcome），不弹窗；
// 每条断言都钉两件事：审批调了几次、命令到底有没有执行（executeCalls）。
async function testEscalateSameMode() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  const approval = createFakeApproval("rejected");
  const tool = createPsTool({
    defineTool,
    shell,
    jobs: () => jobs,
    sandboxPolicy: fakeSandboxPolicy("workspace-write"),
    approval: () => approval.service,
  });
  const value = await tool.execute(
    { command: "Get-Date", sandbox_permissions: "workspace-write", justification: "确认同一 mode 是否放行" },
    { agent: makeAgent("s-esc"), callId: "c-same" },
  );
  check(
    "ps：同 mode 不提权、不调审批、直接执行",
    approval.calls.length === 0 && shell.executeCalls() === 1 && value.exitCode === 0 && shell.requests[0].sandboxPolicy.mode === "workspace-write",
    JSON.stringify({ calls: approval.calls.length, value }),
  );
}

async function testEscalateWider() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  const approval = createFakeApproval("allowed-once");
  const tool = createPsTool({
    defineTool,
    shell,
    jobs: () => jobs,
    sandboxPolicy: fakeSandboxPolicy("workspace-write"),
    approval: () => approval.service,
  });
  const value = await tool.execute(
    { command: "Remove-Item D:\\tmp\\x -Recurse", sandbox_permissions: "danger-full-access", justification: "要在工作区外删除临时目录" },
    { agent: makeAgent("s-esc"), callId: "c-wider" },
  );
  check(
    "ps：更宽 mode 调一次审批并用批准 mode 执行",
    approval.calls.length === 1 &&
      approval.calls[0].toolName === "ps" &&
      approval.calls[0].callId === "c-wider" &&
      String(approval.calls[0].reason).includes("danger-full-access") &&
      approval.calls[0].displayReason.zh.includes("danger-full-access") &&
      shell.executeCalls() === 1 &&
      shell.requests[0].sandboxPolicy.mode === "danger-full-access" &&
      value.exitCode === 0,
    JSON.stringify({ request: approval.calls[0], mode: shell.requests[0]?.sandboxPolicy }),
  );
}

async function testEscalateRejected() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  const approval = createFakeApproval("rejected");
  const tool = createPsTool({
    defineTool,
    shell,
    jobs: () => jobs,
    sandboxPolicy: fakeSandboxPolicy("workspace-write"),
    approval: () => approval.service,
  });
  let error;
  try {
    await tool.execute(
      { command: "Remove-Item D:\\tmp\\x -Recurse", sandbox_permissions: "danger-full-access", justification: "要在工作区外删除临时目录" },
      { agent: makeAgent("s-esc"), callId: "c-rej" },
    );
  } catch (caught) {
    error = caught;
  }
  check(
    "ps：审批被拒抛 REJECTED 且未执行",
    error?.code === "SANDBOX_ESCALATION_REJECTED" && String(error.message).includes("本次未执行") && approval.calls.length === 1 && shell.executeCalls() === 0,
    JSON.stringify({ code: error?.code, message: error?.message }),
  );
}

async function testEscalateUnavailable() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  // 没有 approval 依赖：组合里没有审批通道。
  const tool = createPsTool({
    defineTool,
    shell,
    jobs: () => jobs,
    sandboxPolicy: fakeSandboxPolicy("workspace-write"),
  });
  let error;
  try {
    await tool.execute(
      { command: "Remove-Item D:\\tmp\\x -Recurse", sandbox_permissions: "danger-full-access", justification: "要在工作区外删除临时目录" },
      { agent: makeAgent("s-esc"), callId: "c-noappr" },
    );
  } catch (caught) {
    error = caught;
  }
  check(
    "ps：无 approval 服务时报 UNAVAILABLE 且未执行",
    error?.code === "SANDBOX_ESCALATION_UNAVAILABLE" && String(error.message).includes("本次未执行") && shell.executeCalls() === 0,
    JSON.stringify({ code: error?.code, message: error?.message }),
  );
}

async function testEscalateNotWider() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  const approval = createFakeApproval("allowed-once");
  const tool = createPsTool({
    defineTool,
    shell,
    jobs: () => jobs,
    sandboxPolicy: fakeSandboxPolicy("danger-full-access"),
    approval: () => approval.service,
  });
  let error;
  try {
    await tool.execute(
      { command: "Get-Date", sandbox_permissions: "workspace-write", justification: "试图缩回更窄" },
      { agent: makeAgent("s-esc"), callId: "c-narrow" },
    );
  } catch (caught) {
    error = caught;
  }
  check(
    "ps：不严格更宽的 mode 被拒且未执行",
    error?.code === "SANDBOX_ESCALATION_INVALID_ARGUMENT" && String(error.message).includes("更宽") && approval.calls.length === 0 && shell.executeCalls() === 0,
    JSON.stringify({ code: error?.code, message: error?.message }),
  );
}

async function testEscalatePairing() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  const tool = createPsTool({ defineTool, shell, jobs: () => jobs, sandboxPolicy: fakeSandboxPolicy("workspace-write"), approval: () => createFakeApproval().service });
  let onlyPermissions = "";
  try {
    await tool.execute({ command: "Get-Date", sandbox_permissions: "danger-full-access" }, { agent: makeAgent("s-esc") });
  } catch (caught) {
    onlyPermissions = String(caught?.code ?? "");
  }
  let onlyJustification = "";
  try {
    await tool.execute({ command: "Get-Date", justification: "只有理由" }, { agent: makeAgent("s-esc") });
  } catch (caught) {
    onlyJustification = String(caught?.code ?? "");
  }
  // NULL-1（2026-12-12）：String(null) = "null" 非空 → 旧实现放行，审批话术会渲染成「权限：null」。
  let nullJustification = "";
  try {
    await tool.execute(
      { command: "Get-Date", sandbox_permissions: "workspace-write", justification: null },
      { agent: makeAgent("s-esc-null") },
    );
  } catch (caught) {
    nullJustification = String(caught?.code ?? "");
  }
  check(
    "NULL-1：justification: null 被类型闸拒绝（不是当成空串）",
    nullJustification === "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    JSON.stringify({ nullJustification }),
  );
  check(
    "ps：提权参数必须成对（只给一个就拒）",
    onlyPermissions === "SANDBOX_ESCALATION_INVALID_ARGUMENT" &&
      onlyJustification === "SANDBOX_ESCALATION_INVALID_ARGUMENT" &&
      shell.executeCalls() === 0,
    JSON.stringify({ onlyPermissions, onlyJustification }),
  );
}

// 2026-12-10：沙箱拒绝标记与提权提示。形状照抄宿主（denied=true 才出现），
// 非零退出但没被沙箱拒绝时不能冒这条提示——那会把命令失败误报成权限问题。
function testSandboxDeniedRender() {
  const base = {
    cwd: "C:\\ws",
    exitCode: 1,
    signal: null,
    timedOut: false,
    timeoutMs: 1000,
    stdout: { text: "", truncated: false },
    stderr: { text: "", truncated: false },
    sandbox: { mode: "read-only", denied: true },
    channel: { broken: false, reason: null },
  };
  const denied = renderPsResult(base);
  check(
    "ps：沙箱拒绝渲染拒绝标记与提权提示",
    denied.includes("[sandbox: file access denied under read-only mode]") &&
      denied.includes("escalation available") &&
      denied.includes("sandbox_permissions") &&
      denied.includes("justification") &&
      denied.includes("retry this exact command"),
    denied,
  );

  const plainFailure = renderPsResult({ ...base, sandbox: { mode: "read-only", denied: false } });
  check(
    "ps：非零退出但未被沙箱拒绝时不冒提权提示",
    !plainFailure.includes("[sandbox:") && plainFailure.includes("[exit code: 1]"),
    plainFailure,
  );
}

async function testSandboxPolicyLate() {
  // 与 workingDirectory / approval 同口径：sandboxPolicy 也在每次执行时现取。
  let service;
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  const approval = createFakeApproval("allowed-once");
  const tool = createPsTool({
    defineTool,
    shell,
    jobs: () => jobs,
    sandboxPolicy: () => service,
    approval: () => approval.service,
  });
  const exec = { agent: makeAgent("s-policy-late"), callId: "c-late-1" };
  const first = await tool.execute({ command: "Get-Date" }, exec);
  service = fakeSandboxPolicy("workspace-write");
  const second = await tool.execute(
    { command: "Remove-Item D:\\tmp\\x -Recurse", sandbox_permissions: "danger-full-access", justification: "工作区外删除临时目录" },
    { ...exec, callId: "c-late-2" },
  );
  check(
    "ps：sandboxPolicy 晚就绪后提权可用（直接注入）",
    first.exitCode === 0 &&
      approval.calls.length === 1 &&
      shell.requests[1]?.sandboxPolicy?.mode === "danger-full-access" &&
      second.exitCode === 0,
    JSON.stringify({ calls: approval.calls.length, mode: shell.requests[1]?.sandboxPolicy?.mode }),
  );
}

async function testSandboxPolicyWiring() {
  // M827 的接线断言：不直接给 createPsTool 传 lambda，而是走 index.js 的真实注入形状
  // （ctx.get("sandboxPolicy") 先 undefined、后就绪）。把注入写成「值」时这条必须红。
  const root = freshRoot("ps-policy-wiring");
  try {
    const shell = fakeShellRecordingExecution(createImmediateExecution());
    const { jobs } = createFakeJobs({ mode: "settle" });
    const approval = createFakeApproval("allowed-once");
    let policyService;
    const services = { shell, jobs, approval: approval.service };
    const agent = makeAgent("s-policy-wiring");
    const h = makeHarness(root, agent, {
      withHost: true,
      hostService: (name) => (name === "sandboxPolicy" ? policyService : services[name]),
    });
    const first = await h.call("ps", { command: "Get-Date" }, { agent, callId: "c-wire-1" });
    policyService = fakeSandboxPolicy("workspace-write");
    // 抛错也要落成**这条命名的断言**（不能让它变成 testSandboxPolicyWiring 崩溃）：
    // 变异判定只认 expect 名字出现在失败里，崩溃名对不上就等于没抓到。
    let second;
    let secondError;
    try {
      second = await h.call(
        "ps",
        {
          command: "Remove-Item D:\\tmp\\x -Recurse",
          sandbox_permissions: "danger-full-access",
          justification: "工作区外删除临时目录",
        },
        { agent, callId: "c-wire-2" },
      );
    } catch (error) {
      secondError = error;
    }
    check(
      "ps：sandboxPolicy 晚就绪后提权可用",
      secondError === undefined &&
        first.exitCode === 0 &&
        approval.calls.length === 1 &&
        shell.requests.some((request) => request.sandboxPolicy?.mode === "danger-full-access") &&
        second?.exitCode === 0,
      JSON.stringify({
        error: secondError === undefined ? undefined : String(secondError?.message ?? secondError),
        approvals: approval.calls.length,
        modes: shell.requests.map((request) => request.sandboxPolicy?.mode),
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 2026-12-10：阶梯是降级方案（宿主沙箱包在运行期不可达、sandboxPolicy 没有阶梯）。
// 对外给的是能力不是常量表：这里钉三件事——宽度判定只经 isWider、未知 mode 必须响、
// 提权目标值域现取且是副本（不靠断言数组本身）。
function testCapabilityExports() {
  const wider = [
    ["workspace-write", "read-only"],
    ["danger-full-access", "read-only"],
    ["danger-full-access", "workspace-write"],
  ];
  const notWider = [
    ["read-only", "read-only"],
    ["workspace-write", "workspace-write"],
    ["danger-full-access", "danger-full-access"],
    ["read-only", "workspace-write"],
    ["workspace-write", "danger-full-access"],
  ];
  const widerProblems = wider.filter(([requested, effective]) => isWider(requested, effective) !== true);
  const notWiderProblems = notWider.filter(([requested, effective]) => isWider(requested, effective) !== false);
  check(
    "ps：isWider 只在严格更宽时为真",
    widerProblems.length === 0 && notWiderProblems.length === 0,
    JSON.stringify({ widerProblems, notWiderProblems }),
  );

  let unknownCode = "";
  try {
    modeRank("hyper-mode");
  } catch (error) {
    unknownCode = String(error?.code ?? "");
  }
  check("ps：modeRank 遇未知模式抛错", unknownCode === "SANDBOX_ESCALATION_INVALID_ARGUMENT", unknownCode);

  const expected = ["workspace-write", "danger-full-access"];
  const targets = escalationTargets();
  const before = JSON.stringify(targets);
  targets.push("hyper-mode");
  const after = JSON.stringify(escalationTargets());
  check(
    "ps：提权目标值域现取且返回副本",
    before === JSON.stringify(expected) && after === JSON.stringify(expected),
    JSON.stringify({ before, after }),
  );
}

async function testModeLadder() {
  const cases = [
    ["read-only", "workspace-write", true],
    ["read-only", "danger-full-access", true],
    ["workspace-write", "danger-full-access", true],
    ["read-only", "read-only", false],
    ["workspace-write", "workspace-write", false],
    ["danger-full-access", "danger-full-access", false],
  ];
  const problems = [];
  for (const [effectiveMode, requestedMode, wider] of cases) {
    const calls = [];
    const approver = {
      async request(request) {
        calls.push(request);
        return "allowed-once";
      },
    };
    const got = await approvePsEscalation({
      requestedMode,
      justification: "测试阶梯",
      effectiveMode,
      approval: { approver, agent: { id: "a" }, callId: "c" },
    });
    if (got !== requestedMode || (wider ? calls.length !== 1 : calls.length !== 0)) {
      problems.push(`${effectiveMode}->${requestedMode}: got=${got} approvals=${calls.length}`);
    }
  }
  check("ps：三档宽度判定正确（同 mode 不问、更宽问一次）", problems.length === 0, problems.join("；"));

  const narrowProblems = [];
  for (const [effectiveMode, requestedMode] of [
    ["workspace-write", "read-only"],
    ["danger-full-access", "workspace-write"],
    ["danger-full-access", "read-only"],
  ]) {
    const calls = [];
    let code = "";
    try {
      await approvePsEscalation({
        requestedMode,
        justification: "测试缩窄",
        effectiveMode,
        approval: { approver: { async request(request) { calls.push(request); return "allowed-once"; } }, agent: { id: "a" }, callId: "c" },
      });
    } catch (error) {
      code = String(error?.code ?? "");
    }
    if (code !== "SANDBOX_ESCALATION_INVALID_ARGUMENT" || calls.length !== 0) narrowProblems.push(`${effectiveMode}->${requestedMode}: ${code}/${calls.length}`);
  }
  check("ps：不更宽的 mode 一律拒绝（零审批）", narrowProblems.length === 0, narrowProblems.join("；"));
}

async function testUnknownSandboxMode() {
  const problems = [];
  for (const [effectiveMode, requestedMode, label] of [
    ["read-only", "hyper-mode", "请求侧"],
    ["hyper-mode", "workspace-write", "当前侧"],
  ]) {
    let message = "";
    let code = "";
    try {
      await approvePsEscalation({
        requestedMode,
        justification: "测试未知模式",
        effectiveMode,
        approval: { approver: { async request() { return "allowed-once"; } }, agent: { id: "a" }, callId: "c" },
      });
    } catch (error) {
      message = String(error?.message ?? "");
      code = String(error?.code ?? "");
    }
    if (code !== "SANDBOX_ESCALATION_INVALID_ARGUMENT" || !message.includes("未知沙箱模式") || !message.includes("MODE_ORDER")) {
      problems.push(`${label}: ${code} ${message}`);
    }
  }
  check("ps：未知沙箱模式报错且不猜宽窄", problems.length === 0, problems.join("；"));
}

// 2026-12-10（接线端口）：shellEnv 此前全仓零断言，且 index.js 把它锁成 apply 期的值。
// 两条：纯单元证明 collect 结果真的进执行请求；接线证明服务晚就绪后执行时还能取到。
async function testShellEnvPassthrough() {
  const shell = fakeShellRecordingExecution(createImmediateExecution());
  const { jobs } = createFakeJobs({ mode: "settle" });
  const seen = [];
  const env = { DSH_TEST: "1" };
  const tool = createPsTool({
    defineTool,
    shell,
    jobs: () => jobs,
    shellEnv: {
      collect(exec) {
        seen.push(exec);
        return env;
      },
    },
  });
  const exec = { agent: makeAgent("s-env"), callId: "c-env" };
  const result = await tool.execute({ command: "Get-Date" }, exec);
  check(
    "ps：shellEnv 的 collect 结果进执行请求",
    result.exitCode === 0 && seen.length === 1 && seen[0] === exec && shell.requests[0]?.dshEnv === env,
    JSON.stringify({ calls: seen.length, dshEnv: shell.requests[0]?.dshEnv }),
  );
}

async function testShellEnvWiring() {
  // 接线断言：走 index.js 的真实注入形状（ctx.get("shellEnv") 先 undefined、后就绪）。
  // 把注入改回「值」时这条必须红——M830 就钉在这里。
  const root = freshRoot("ps-shellenv-wiring");
  try {
    const shell = fakeShellRecordingExecution(createImmediateExecution());
    const { jobs } = createFakeJobs({ mode: "settle" });
    let envService;
    const agent = makeAgent("s-env-wiring");
    const h = makeHarness(root, agent, {
      withHost: true,
      hostService: (name) =>
        name === "shellEnv" ? envService : name === "shell" ? shell : name === "jobs" ? jobs : undefined,
    });
    const exec = { agent, callId: "c-env-wire" };
    envService = { collect: () => ({ DSH_WIRED: "1" }) };
    const result = await h.call("ps", { command: "Get-Date" }, exec);
    // 激活器在 apply 末尾做过一次通道冒烟（同一 shell），所以按「有一条请求带上了环境」判，不按序号。
    check(
      "ps：shellEnv 晚就绪后执行时透传 DSH 环境",
      result.exitCode === 0 && shell.requests.some((request) => request.dshEnv?.DSH_WIRED === "1"),
      JSON.stringify({ dshEnv: shell.requests.map((request) => request.dshEnv), exitCode: result.exitCode }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 防回退：shell / jobs / workingDirectory / approval 已经是取值函数。服务先 undefined、
// apply 之后就绪时必须可用——改回值注入时至少有一条会红。
async function testLateWiringPorts() {
  const root = freshRoot("ps-late-ports");
  try {
    const shell = fakeShellRecordingExecution(createImmediateExecution());
    const { jobs, record } = createFakeJobs({ mode: "settle" });
    const approval = createFakeApproval("allowed-once");
    const policy = fakeSandboxPolicy("workspace-write");
    let shellService;
    let jobsService;
    let wdService;
    let approvalService;
    const agent = makeAgent("s-late-ports");
    const h = makeHarness(root, agent, {
      withHost: true,
      hostService: (name) =>
        ({
          shell: shellService,
          jobs: jobsService,
          workingDirectory: wdService,
          approval: approvalService,
          sandboxPolicy: policy,
        })[name],
    });
    // apply 期这四个都还是 undefined；就绪之后才执行。
    shellService = shell;
    jobsService = jobs;
    wdService = { ensure: async () => "D:\\late-ws" };
    approvalService = approval.service;
    let plain;
    let plainError;
    try {
      plain = await h.call("ps", { command: "Get-Date", workdir: ".\\sub" }, { agent, callId: "c-late-plain" });
    } catch (error) {
      plainError = error;
    }
    // 端口被改回值注入时这里会抛（服务不可用）；同一条错误喂给三条断言，落成命名失败，
    // 别变成崩溃——变异判定只认 expect 名字出现在失败里。
    const plainDetail = JSON.stringify({
      error: plainError === undefined ? undefined : String(plainError?.message ?? plainError),
      requests: shell.requests.length,
      starts: record.starts.length,
      cwd: plain?.cwd,
    });
    check(
      "ps：shell 晚就绪后仍能执行",
      plainError === undefined && plain?.exitCode === 0 && shell.requests.length === 1,
      plainDetail,
    );
    check("ps：jobs 晚就绪后仍能执行", plainError === undefined && record.starts.length === 1, plainDetail);
    check(
      "ps：workingDirectory 晚就绪后相对 workdir 用会话目录",
      plainError === undefined && plain?.cwd === "D:\\late-ws\\sub",
      plainDetail,
    );
    let escalated;
    let escalateError;
    try {
      escalated = await h.call(
        "ps",
        {
          command: "Remove-Item D:\\tmp\\x -Recurse",
          sandbox_permissions: "danger-full-access",
          justification: "工作区外删除临时目录",
        },
        { agent, callId: "c-late-escalate" },
      );
    } catch (error) {
      escalateError = error;
    }
    check(
      "ps：approval 晚就绪后提权可用",
      escalateError === undefined && approval.calls.length === 1 && escalated?.exitCode === 0,
      JSON.stringify({
        error: escalateError === undefined ? undefined : String(escalateError?.message ?? escalateError),
        approvals: approval.calls.length,
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = [
  "tools/ps.mjs",
  "lib/ps-shell.mjs",
  "lib/ps-activate.mjs",
  "lib/pwsh-guard.mjs",
  "lib/shell-workdir.mjs",
  "index.js",
  "lib/define-tool.mjs",
  "lib/post-execute.mjs",
];


// ps 的共享前置都在模块级（注入假实现、helpers、covers）；这里的 prologue 只保持契约形状。
async function prologue() {}

export const blocks = [
  {
    name: "testPrefix",
    asserts: [
      "ps：命令串带编码前缀与文本 IO 默认值",
    ],
    run: async () => {
      await prologue();
      await testPrefix();
    },
  },
  {
    name: "testGuardSeesPs",
    asserts: [
      "ps：调用会被 pwsh 守卫看到",
      "ps：嵌套 shell 走同一条守卫",
      "shell-workdir：相对路径按 session cwd 解析",
      "shell-workdir：绝对路径原样",
    ],
    run: async () => {
      await prologue();
      await testGuardSeesPs();
    },
  },
  {
    name: "testGuardResolveDirService",
    asserts: [
      "守卫：模型 workdir 相对路径按 session 目录合成",
      "守卫：模型 workdir 绝对路径原样进文案",
      "守卫：同一命令不同 workdir 得到不同票",
    ],
    run: async () => {
      await prologue();
      await testGuardResolveDirService();
    },
  },
  {
    name: "testFailureClass",
    asserts: [
      "ps：非零退出不算通道坏（分类）",
      "ps：超时按命令失败（不算通道坏）",
      "ps：截断首字节伪影被剥掉且不算通道坏",
      "ps：未截断的中段 FFFD 原样保留、不算通道坏",
      "ps：未截断的首字节 FFFD 也不剥（是内容）",
      "ps：截断只剥第一位，中段 FFFD 保留",
      "ps：非零退出 + FFFD 不算通道坏、仍按退出码失败",
      "ps：stderr 截断首字节也剥掉且不算通道坏",
      "ps：拿不到结果按起进程失败",
    ],
    run: async () => {
      await prologue();
      await testFailureClass();
    },
  },
  {
    name: "testSpawnFailure",
    asserts: [
      "ps：起进程失败是通道坏（spawn）",
    ],
    run: async () => {
      await prologue();
      await testSpawnFailure();
    },
  },
  {
    name: "testRestrictionExisting",
    asserts: [
      "ps：已存在的 agent 都挂上限制",
      "ps：限制 filter 是 deny:['pwsh']",
      "ps：宿主 pwsh 已按设计限制",
    ],
    run: async () => {
      await prologue();
      await testRestrictionExisting();
    },
  },
  {
    name: "testRestrictionCreated",
    asserts: [
      "ps：agent/created 与 agent/disposed 已订阅",
      "ps：新 agent 在 agent/created 后挂上限制",
      "ps：新 agent 状态行说宿主 pwsh 已限制",
      "ps：agent/disposed 释放限制",
      "ps：释放后状态行说未限制",
    ],
    run: async () => {
      await prologue();
      await testRestrictionCreated();
    },
  },
  {
    name: "testRestrictionIdempotent",
    asserts: [
      "ps：重复 attach 不抛且只留一条",
      "ps：插件重载后撤旧再挂，不留双重",
    ],
    run: async () => {
      await prologue();
      await testRestrictionIdempotent();
    },
  },
  {
    name: "testRestrictionFailure",
    asserts: [
      "ps：restrict 抛错时状态行如实",
      "ps：agents 服务不可用时状态行说明",
      "ps：tools.restrict 不可用时状态行说明",
      "ps：agent/created 订阅不可用时状态行说明",
    ],
    run: async () => {
      await prologue();
      await testRestrictionFailure();
    },
  },
  {
    name: "testChannelHealth",
    asserts: [
      "ps：shell 不可用时状态行说通道不可用",
      "ps：shell 未就绪时通道不可用",
      "ps：shell 就绪后补检测，通道转可用",
      "ps：通道检测通过后说可用",
      "ps：检测解码失败时如实说不可用",
      "ps：超时不改通道健康",
      "ps：spawn 失败后状态行说起进程失败",
      "ps：一次成功恢复通道可用",
    ],
    run: async () => {
      await prologue();
      await testChannelHealth();
    },
  },
  {
    name: "testStatusCombined",
    asserts: [
      "ps：状态行同时表达通道与限制",
      "ps：状态行不出现隐藏/回退字样",
    ],
    run: async () => {
      await prologue();
      await testStatusCombined();
    },
  },
  {
    name: "testWorkingDirectoryLate",
    asserts: [
      "ps：workingDirectory 晚就绪后下一次执行用 session 目录",
    ],
    run: async () => {
      await prologue();
      await testWorkingDirectoryLate();
    },
  },
  {
    name: "testToolDefinition",
    asserts: [
      "ps：工具名是 ps（不占用宿主 pwsh）",
      "ps：output.schema 是 {type:'object'}",
      "ps：参数面是 command / workdir / timeoutMs / run_in_background / sandbox_permissions / justification",
      "ps：后台卡带命令原文与 workdir",
      "ps：渲染保留非零退出 [exit code: N]",
      "ps：渲染超时标记",
      "ps：渲染截断与 spill 路径",
    ],
    run: async () => {
      await prologue();
      await testToolDefinition();
    },
  },
  {
    name: "testEmptyWorkdirGate",
    asserts: [
      "ps：workdir 空串被拒（不落 session cwd）",
      "ps：workdir 纯空白被拒（与空串同口径）",
    ],
    run: async () => {
      await prologue();
      await testEmptyWorkdirGate();
    },
  },
  {
    name: "testJobDefaultPath",
    asserts: [
      "ps：默认路径先注册作业（kind/label/两条输出流）",
      "ps：窗口内完成返回完整结果（前台格式不变）",
      "ps：等待窗是 8000ms",
      "ps：窗口内完成的作业从作业表移除（不占表）",
      "ps：前台等待那条路不给执行器期限（默认 kill）",
      "ps：窗口内渲染仍是前台格式",
    ],
    run: async () => {
      await prologue();
      await testJobDefaultPath();
    },
  },
  {
    name: "testJobOverWindow",
    asserts: [
      "ps：超窗返回 jobId 且不阻塞",
      "ps：超窗渲染带 jobId（可被 job_output 追）",
    ],
    run: async () => {
      await prologue();
      await testJobOverWindow();
    },
  },
  {
    name: "testJobLateFailure",
    asserts: [
      "ps：超窗后起进程失败如实进作业终局",
    ],
    run: async () => {
      await prologue();
      await testJobLateFailure();
    },
  },
  {
    name: "testJobNoWait",
    asserts: [
      "ps：run_in_background 仍注册作业、只是不等",
      "ps：不等那条路不设执行器期限",
    ],
    run: async () => {
      await prologue();
      await testJobNoWait();
    },
  },
  {
    name: "testJobUnavailable",
    asserts: [
      "ps：jobs 服务不可用时不执行命令",
      "ps：controller 缺失也报 jobs 服务不可用",
    ],
    run: async () => {
      await prologue();
      await testJobUnavailable();
    },
  },
  {
    name: "testJobCancel",
    asserts: [
      "ps：调用方取消时停作业并给出 aborted 结果",
    ],
    run: async () => {
      await prologue();
      await testJobCancel();
    },
  },
  {
    name: "testJobArgs",
    asserts: [
      "ps：run_in_background 非布尔被拒",
      "ps：已取消的调用不开后台作业",
    ],
    run: async () => {
      await prologue();
      await testJobArgs();
    },
  },
  {
    name: "testEscalateSameMode",
    asserts: [
      "ps：同 mode 不提权、不调审批、直接执行",
    ],
    run: async () => {
      await prologue();
      await testEscalateSameMode();
    },
  },
  {
    name: "testEscalateWider",
    asserts: [
      "ps：更宽 mode 调一次审批并用批准 mode 执行",
    ],
    run: async () => {
      await prologue();
      await testEscalateWider();
    },
  },
  {
    name: "testEscalateRejected",
    asserts: [
      "ps：审批被拒抛 REJECTED 且未执行",
    ],
    run: async () => {
      await prologue();
      await testEscalateRejected();
    },
  },
  {
    name: "testEscalateUnavailable",
    asserts: [
      "ps：无 approval 服务时报 UNAVAILABLE 且未执行",
    ],
    run: async () => {
      await prologue();
      await testEscalateUnavailable();
    },
  },
  {
    name: "testEscalateNotWider",
    asserts: [
      "ps：不严格更宽的 mode 被拒且未执行",
    ],
    run: async () => {
      await prologue();
      await testEscalateNotWider();
    },
  },
  {
    name: "testEscalatePairing",
    asserts: [
      "NULL-1：justification: null 被类型闸拒绝（不是当成空串）",
      "ps：提权参数必须成对（只给一个就拒）",
    ],
    run: async () => {
      await prologue();
      await testEscalatePairing();
    },
  },
  {
    name: "testSandboxDeniedRender",
    asserts: [
      "ps：沙箱拒绝渲染拒绝标记与提权提示",
      "ps：非零退出但未被沙箱拒绝时不冒提权提示",
    ],
    run: async () => {
      await prologue();
      await testSandboxDeniedRender();
    },
  },
  {
    name: "testSandboxPolicyLate",
    asserts: [
      "ps：sandboxPolicy 晚就绪后提权可用（直接注入）",
    ],
    run: async () => {
      await prologue();
      await testSandboxPolicyLate();
    },
  },
  {
    name: "testPsTruncationSource",
    asserts: [
      "E-06 ps.mjs 不再手拼截断标记",
      "E-06 渲染 = formatTruncated",
      "E-06 spill 缺失同形（(unavailable) 兜底）",
    ],
    run: async () => {
      await prologue();
      await testPsTruncationSource();
    },
  },
  {
    name: "testSandboxPolicyWiring",
    asserts: [
      "ps：sandboxPolicy 晚就绪后提权可用",
    ],
    run: async () => {
      await prologue();
      await testSandboxPolicyWiring();
    },
  },
  {
    name: "testShellEnvPassthrough",
    asserts: [
      "ps：shellEnv 的 collect 结果进执行请求",
    ],
    run: async () => {
      await prologue();
      await testShellEnvPassthrough();
    },
  },
  {
    name: "testShellEnvWiring",
    asserts: [
      "ps：shellEnv 晚就绪后执行时透传 DSH 环境",
    ],
    run: async () => {
      await prologue();
      await testShellEnvWiring();
    },
  },
  {
    name: "testLateWiringPorts",
    asserts: [
      "ps：shell 晚就绪后仍能执行",
      "ps：jobs 晚就绪后仍能执行",
      "ps：workingDirectory 晚就绪后相对 workdir 用会话目录",
      "ps：approval 晚就绪后提权可用",
    ],
    run: async () => {
      await prologue();
      await testLateWiringPorts();
    },
  },
  {
    name: "testModeLadder",
    asserts: [
      "ps：三档宽度判定正确（同 mode 不问、更宽问一次）",
      "ps：不更宽的 mode 一律拒绝（零审批）",
    ],
    run: async () => {
      await prologue();
      await testModeLadder();
    },
  },
  {
    name: "testUnknownSandboxMode",
    asserts: [
      "ps：未知沙箱模式报错且不猜宽窄",
    ],
    run: async () => {
      await prologue();
      await testUnknownSandboxMode();
    },
  },
  {
    name: "testCapabilityExports",
    asserts: [
      "ps：isWider 只在严格更宽时为真",
      "ps：modeRank 遇未知模式抛错",
      "ps：提权目标值域现取且返回副本",
    ],
    run: async () => {
      await prologue();
      await testCapabilityExports();
    },
  },
  {
    name: "testProcess",
    asserts: [
      "ps：进程能起（冒烟拿到 PSVersion）",
      "ps：中文/emoji 不乱",
      "ps：非零退出不是通道坏",
      "ps：真实非零退出渲染 [exit code: 7]",
      "ps：超时不算通道坏",
    ],
    run: async () => {
      await prologue();
      await testProcess();
    },
  },
  {
    name: "testToolExecute",
    asserts: [
      "ps：工具执行返回 exitCode 与 stdout",
    ],
    run: async () => {
      await prologue();
      await testToolExecute();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
