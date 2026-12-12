// ps 通道：命令前缀、失败分类、ctx.shell 上的一次执行，以及这次执行的作业适配。
//
// 拥有：
//   ① 命令前缀（无 BOM UTF8 + 静默进度 + 文本 cmdlet 默认 UTF8）——拼进命令串，不依赖 profile；
//   ② 失败分类（spawn = 通道坏；超时、非零退出、输出里的 U+FFFD 都不是）；
//   ③ resolvePsSpec / foregroundPsResult / runPsCommand：一次 resolve → execute → result；
//   ④ 作业适配（psJobHooks / psJobSources / jobOutcomeOf）：进程仍由本侧经 ctx.shell 起，
//      作业只把它的生命周期（done / kill / 两条拉取式输出流）接到宿主的作业注册表上。
//      注册与等待在 tools/ps.mjs——本文件不认作业 id，也不读宿主服务。
// 不拥有：工具 schema 与渲染（tools/ps.mjs）、per-agent 限制（lib/ps-activate.mjs）、
//        命令判据（lib/pwsh-guard.mjs 是唯一一处；本文件不再有拒收规则）。
// 依赖：无（不读文件、不读时钟；不 import 宿主包）。
// 契约：
//   commandWithPrefix(command) → string
//   classifyRun(result) → { broken:boolean, reason:'spawn'|null }
//   validateEscalationArgs(sandboxPermissions, justification) → void（不成对/空理由抛 PsEscalationError）
//   approvePsEscalation(request) → Promise<SandboxMode>（同 mode 直返；不更宽/none/拒绝各有 code）
//   modeRank(mode) / isWider(requested, effective)：宽度阶梯的唯一判断；未知模式抛错
//   escalationTargets()：提权目标值域（每次现取，返回副本）
//   resolvePsSpec(shell, args, options) → ShellExecSpec（失败折成 PsChannelError）
//   foregroundPsResult(execution, spec) → 归一结果（含 channel）
//   runPsCommand(shell, args, options) → { cwd, exitCode, signal, timedOut, aborted,
//     timeoutMs, stdout, stderr, sandbox, channel }
//   psJobHooks(shell, spec) → { execution(), failure(), done, cancel(reason) }
//   psJobSources(executionOf) → JobOutputSource[]（stdout 在前）
//   jobOutcomeOf(execution) → { status, detail }

/**
 * 拼进命令串的编码前缀。为什么不用 profile：宿主每次都是全新 `pwsh -Command <串>`，
 * 没有 profile 会话；`[Console]::OutputEncoding` 管本进程写标准输出的编码，
 * `$OutputEncoding` 管管道里非 ASCII 的传递。`PSDefaultParameterValues` 把
 * Get-Content / Set-Content / Add-Content 的文件 IO 默认压成 UTF8——
 * 这三条只影响 cmdlet 的默认参数，不改写用户显式传的值。
 */
export const ENCODING_PREFIX =
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
  "$ProgressPreference = 'SilentlyContinue'; " +
  "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'; " +
  "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'; " +
  "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'; ";

/** 命令串 = 编码前缀 + 用户命令（前缀以 `; ` 结尾，不会粘到第一条语句上）。 */
export function commandWithPrefix(command) {
  return ENCODING_PREFIX + String(command ?? "");
}

/**
 * 截断的**边界伪影**：宿主契约见 `immunity/tables/host-contracts.mjs#HC-1`（保留尾部、字节级丢头、
 * 保留段整段解码）。切口落在多字节字符中间时，解码器只在**保留段第一个字符**给出一个 U+FFFD——
 * 这是本函数只剥 `text[0]` 的根据；其余位置的 U+FFFD 是内容，不剥、也不判病。
 */
function withoutTruncationArtifact(stream) {
  if (stream?.truncated !== true || typeof stream.text !== "string" || stream.text[0] !== "\uFFFD") return stream;
  return { ...stream, text: stream.text.slice(1) };
}

/**
 * 失败分类：通道坏只有一类——起进程失败。
 * 命令非零退出是命令自己的结果；`timeoutMs` 是调用方给的参数，超时是命令没跑完；
 * 调用方取消也不是；输出里的 U+FFFD 同样不是——它可能是命令自己写出的内容，也可能是截断边界
 * 那一位（后者由 {@link withoutTruncationArtifact} 按位置剥掉）。宿主拿到的是原始字节、按 UTF-8
 * 解码（`output.js` 的 readFrom/finalize），解码后的文本无法区分「非法字节」与「字面 FFFD」，
 * 再判 decode 只会误伤合法输出（2026-12-12 实测：`Select-String | Format-Table` 的截断输出里
 * 出现中段 U+FFFD，曾被误报成 `[ps: output decode failed]`）。
 * @param {object|null} result ShellRunResult 形状；null/非对象按 spawn 处理（调用方没拿到结果）。
 * @returns {{broken:boolean, reason:'spawn'|null}}
 */
export function classifyRun(result) {
  if (result === null || typeof result !== "object") return { broken: true, reason: "spawn" };
  return { broken: false, reason: null };
}

/** 通道坏错误：给工具与状态机一个可识别的 reason，不靠错误文本猜。 */
export class PsChannelError extends Error {
  constructor(reason, message, cause = undefined) {
    super(message);
    this.name = "PsChannelError";
    this.channelReason = reason;
    if (cause !== undefined) this.cause = cause;
  }
}

function messageOf(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return "无法打印的错误";
  }
}

/** 执行器是否具备 resolve/execute（插件侧拿到的就是 ctx.shell 的公开契约）。 */
export function shellAvailable(shell) {
  return shell !== null && typeof shell === "object" && typeof shell.resolve === "function" && typeof shell.execute === "function";
}

/**
 * 宿主 SandboxMode 的宽度顺序（**唯一副本**）：下标越大越宽。
 * 为什么留副本（降级方案）：`@deepseek-ai/dsh-sandbox` 在插件运行期不可达——它只在 app.asar 里，
 * 插件的解析链没有 `@deepseek-ai`；`sandboxPolicy` 的公开面也只有当前 mode（defaultMode / resolve / …），
 * 拿不到「谁比谁宽」的阶梯。上游新增模式或改宽度时，这里必须同步。
 * 唯一信号是 modeRank 的「未知模式」报错——它是响的，不会静默当成最宽或最窄。
 */
const MODE_ORDER = ["read-only", "workspace-write", "danger-full-access"];

/** 提权失败：code 沿用宿主的 SANDBOX_ESCALATION_* 词汇；消息统一以「本次未执行」收尾。 */
export class PsEscalationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "PsEscalationError";
    this.code = code;
  }
}

/** 造一条「没执行」的提权错误：所有提权失败都不许静默按窄 mode 跑。 */
function escalationNotRun(message, code) {
  return new PsEscalationError(`${message}；本次未执行。`, code);
}

/**
 * mode 在宽度阶梯上的下标；未知 mode 直接报错，不猜宽窄——
 * 宿主加了新模式或改了宽度时，这是唯一会响的信号。
 */
export function modeRank(mode) {
  const at = MODE_ORDER.indexOf(mode);
  if (at < 0) {
    throw escalationNotRun(
      `ps：未知沙箱模式 ${JSON.stringify(mode)}：宿主的阶梯可能已变，插件的 MODE_ORDER 需要同步`,
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    );
  }
  return at;
}

/**
 * requested 是否严格宽于 effective——宽度的**唯一**判断（`>` 只写在这里）。
 * 未知 mode 由 modeRank 直接抛错，不允许静默当成最宽或最窄。
 */
export function isWider(requested, effective) {
  return modeRank(requested) > modeRank(effective);
}

/**
 * 沙箱提权的目标值域：阶梯去掉最窄一档（没有「提权到 read-only」）。
 * 需要数组时现取；返回的是副本，调用方原地改它不影响下一次。
 */
export function escalationTargets() {
  return MODE_ORDER.slice(1);
}

/**
 * 参数配对校验（schema 表达不了）：sandbox_permissions 与 justification 必须同时给，
 * 理由必须是非空的一句。违反即 INVALID_ARGUMENT，工具在解析执行请求之前就拒。
 * @param {string|undefined} sandboxPermissions 原始参数
 * @param {string|undefined} justification 原始参数
 */
export function validateEscalationArgs(sandboxPermissions, justification) {
  if (sandboxPermissions !== undefined && justification === undefined) {
    throw escalationNotRun(
      "ps：sandbox_permissions 必须带 justification（给用户看的一句理由，说明这条命令为什么需要更宽权限）",
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    );
  }
  if (justification !== undefined && sandboxPermissions === undefined) {
    throw escalationNotRun(
      "ps：justification 只能和 sandbox_permissions 一起用（没有提权目标时它不驱动任何东西）",
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    );
  }
  // NULL-1（2026-12-12）：先判类型再判空。String(null) = "null" 非空，旧实现会让 null 一路进审批，
  // 话术渲染成「权限：null」；JSON 的 null 不是「没给」，是类型错。
  if (justification !== undefined && typeof justification !== "string") {
    throw escalationNotRun(
      `ps：justification 必须是字符串；收到 ${JSON.stringify(justification)}（null/数字不会渲染成提权理由）。`,
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    );
  }
  if (typeof justification === "string" && justification.trim().length === 0) {
    throw escalationNotRun("ps：justification 必须是一句非空说明", "SANDBOX_ESCALATION_INVALID_ARGUMENT");
  }
}

/**
 * 把一次提权请求判到底：同 mode 直接返回（无需审批）；不更宽就拒；更宽才走审批。
 * 顺序与宿主 approveEscalation 一致，且**批准只影响这一次请求**——返回的 mode 由调用方
 * 折进本次请求的那份 policy，不写回任何 standing 配置。
 * @param {object} request
 * @param {string} request.requestedMode 请求的目标 mode（schema 已限在 escalationTargets()）
 * @param {string} request.justification 模型给的一句理由（原样进审批请求）
 * @param {string} request.effectiveMode 本次调用的 standing mode
 * @param {object} [request.approval] 审批原料：approver / agent / callId / signal
 * @param {string} [request.subject] 行动名词（ps 固定 command）
 * @returns {Promise<string>} 批准（或同 mode）后可用的 mode
 */
export async function approvePsEscalation({ requestedMode, justification, effectiveMode, approval = {}, subject = "command" }) {
  // 先给两侧 mode 定位：未知值立刻响（读不懂宽度就不许动作），再比宽度。
  const from = modeRank(effectiveMode);
  const to = modeRank(requestedMode);
  if (to === from) return effectiveMode;
  if (!isWider(requestedMode, effectiveMode)) {
    throw escalationNotRun(
      `ps：沙箱提权到 "${requestedMode}" 不比本次调用的 "${effectiveMode}" 更宽（SANDBOX_ESCALATION_INVALID_ARGUMENT）`,
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    );
  }
  const approver = approval.approver;
  if (approver === undefined || approver === null || typeof approver.request !== "function") {
    throw escalationNotRun(
      `ps：沙箱提权到 "${requestedMode}" 需要审批，但宿主没有 approval 服务（SANDBOX_ESCALATION_UNAVAILABLE）`,
      "SANDBOX_ESCALATION_UNAVAILABLE",
    );
  }
  if (approval.agent === undefined || approval.agent === null) {
    throw escalationNotRun(
      `ps：沙箱提权到 "${requestedMode}" 需要审批，但这次调用没有 agent 可承载审批（SANDBOX_ESCALATION_UNAVAILABLE）`,
      "SANDBOX_ESCALATION_UNAVAILABLE",
    );
  }
  const outcome = await approver.request({
    agent: approval.agent,
    toolName: "ps",
    callId: approval.callId,
    reason: `escalate sandbox to ${requestedMode}: ${justification}`,
    displayReason: {
      en: `Allow this operation with ${requestedMode} permissions: ${justification}`,
      zh: `允许本次操作使用 ${requestedMode} 权限：${justification}`,
    },
    ...approval.signal !== undefined ? { signal: approval.signal } : {},
  });
  switch (outcome) {
    case "allowed-once":
      return requestedMode;
    case "rejected":
      throw escalationNotRun(
        `ps：沙箱提权到 "${requestedMode}" 被审批拒绝（SANDBOX_ESCALATION_REJECTED）；这条${subject}保持拒绝，不要绕道重试`,
        "SANDBOX_ESCALATION_REJECTED",
      );
    case "cancelled":
      approval.signal?.throwIfAborted?.();
      throw escalationNotRun(`ps：提权到 "${requestedMode}" 的审批未作出决定就被取消（SANDBOX_ESCALATION_CANCELLED）`, "SANDBOX_ESCALATION_CANCELLED");
    case "unavailable":
      throw escalationNotRun(
        `ps：沙箱提权到 "${requestedMode}" 需要审批，但没有可用的审批通道（SANDBOX_ESCALATION_UNAVAILABLE）`,
        "SANDBOX_ESCALATION_UNAVAILABLE",
      );
    default:
      throw escalationNotRun(
        `ps：审批返回无法识别的结果 ${JSON.stringify(outcome)}（SANDBOX_ESCALATION_UNAVAILABLE）`,
        "SANDBOX_ESCALATION_UNAVAILABLE",
      );
  }
}

/**
 * 把一次 ps 调用编成 ctx.shell 的 ShellExecRequest。
 * `onExpiry` 只由调用方显式给：前台等待那条路留空（执行器默认 kill，超时就杀，行为同旧版），
 * 「不等」那条路给 `none`——作业里没有前台期限，命令不该被执行器自己的超时杀掉。
 */
function psRequest(args = {}, options = {}) {
  const request = { command: commandWithPrefix(args.command) };
  if (args.workdir !== undefined) request.workdir = args.workdir;
  if (args.timeoutMs !== undefined) request.timeoutMs = args.timeoutMs;
  if (options.signal !== undefined) request.signal = options.signal;
  if (options.sandboxPolicy !== undefined) request.sandboxPolicy = options.sandboxPolicy;
  if (options.dshEnv !== undefined) request.dshEnv = options.dshEnv;
  if (options.onExpiry !== undefined) request.onExpiry = options.onExpiry;
  return request;
}

/**
 * resolve 一次执行请求。解析失败折成 PsChannelError（reason=spawn）——
 * 工具层据此计入「通道坏」，不把基础设施失败伪装成命令的非零退出。
 * @param {object} shell ctx.shell
 * @param {{command:string, workdir?:string, timeoutMs?:number}} args
 * @param {{signal?:AbortSignal, sandboxPolicy?:object, dshEnv?:object, onExpiry?:'kill'|'none'}} [options]
 * @returns {object} ShellExecSpec
 */
export function resolvePsSpec(shell, args = {}, options = {}) {
  if (!shellAvailable(shell)) {
    throw new PsChannelError("spawn", "ps：shell 服务不可用（宿主没有 shell 执行器），无法执行命令。");
  }
  try {
    return shell.resolve(psRequest(args, options));
  } catch (error) {
    throw new PsChannelError("spawn", `ps：解析执行请求失败：${messageOf(error)}`, error);
  }
}

/** 起进程；起不来折成 PsChannelError（reason=spawn）。 */
async function startPsExecution(shell, spec) {
  try {
    return await shell.execute(spec);
  } catch (error) {
    throw new PsChannelError("spawn", `ps：起进程失败：${messageOf(error)}`, error);
  }
}

/**
 * ShellRunResult → ps 的归一结果。cwd 用已解析的 spec.workdir（工具层不自己猜目录）。
 * @param {string|undefined} cwd
 * @param {object} result
 * @returns {object}
 */
export function psResultOf(cwd, result) {
  return {
    cwd,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    timeoutMs: result.timeoutMs,
    stdout: withoutTruncationArtifact(result.stdout),
    stderr: withoutTruncationArtifact(result.stderr),
    ...result.sandbox !== undefined ? { sandbox: result.sandbox } : {},
    channel: classifyRun(result),
  };
}

/**
 * 等一次执行的前台投影并归一。后台作业在窗口内跑完时也走这里，
 * 所以「窗口内完成」与旧版前台结果逐字段一致。
 * @param {object} execution ShellExecution（来自 startPsExecution）
 * @param {object} spec 已解析的 ShellExecSpec
 * @returns {Promise<object>} 归一结果
 */
export async function foregroundPsResult(execution, spec) {
  let result;
  try {
    result = await execution.result();
  } catch (error) {
    throw new PsChannelError("spawn", `ps：起进程失败：${messageOf(error)}`, error);
  }
  return psResultOf(spec?.workdir, result);
}

/**
 * 通过 ctx.shell 跑一条命令（前台形态：起进程 → 等终局）。
 *
 * 为什么不用裸 spawnSync：ctx.shell 背后是 pwsh-sandbox，带 confine、输出 spill、
 * 超时宽限与取消；绕过它等于丢掉这些，且在限制宿主 pwsh 后无法证明通道可用。
 *
 * @param {{resolve:Function, execute:Function}} shell ctx.shell
 * @param {{command:string, workdir?:string, timeoutMs?:number}} args
 * @param {{signal?:AbortSignal, sandboxPolicy?:object, dshEnv?:object, onExpiry?:'kill'|'none'}} [options]
 * @returns {Promise<object>} 归一结果（含 channel）
 */
export async function runPsCommand(shell, args = {}, options = {}) {
  const spec = resolvePsSpec(shell, args, options);
  const execution = await startPsExecution(shell, spec);
  return foregroundPsResult(execution, spec);
}

/**
 * 把一次提交给宿主的作业映射成 job 的终局词汇（与 wpwsh/bash 的 processOutcome 同口径）：
 * `killed` 保留信号名，其它一律 `completed` + 退出码——非零退出是命令的结果，不是作业失败。
 * 真失败（起进程就抛）走 cancel/done 的 catch 分支，那里给出 `failed` + 原始消息。
 * @param {object} execution 已走完的 ShellExecution
 * @returns {{status:'completed'|'killed'|'failed', detail?:string}}
 */
export function jobOutcomeOf(execution) {
  if (execution?.status === "killed") {
    return { status: "killed", detail: execution.signal !== null && execution.signal !== undefined ? `signal: ${execution.signal}` : "killed before exit" };
  }
  const exitCode = execution?.exitCode ?? 0;
  return { status: "completed", detail: `exit code: ${exitCode}` };
}

/**
 * 作业的两条拉取式输出流（stdout 在前）：读的是 `execution.observed` 的非消耗偏移读，
 * 与模型走 job_output 的消费游标互不干扰。进程还没发布时读到空、偏移不动。
 * @param {() => object|undefined} executionOf 惰性取执行句柄（进程在 starter 里才起来）
 * @returns {Array<{channel:'stdout'|'stderr', read:(fromByte:number)=>object}>}
 */
export function psJobSources(executionOf) {
  const source = (channel) => ({
    channel,
    read: (fromByte) => {
      const live = executionOf();
      return live === undefined
        ? { text: "", nextOffset: fromByte, lossy: false }
        : live.observed[channel].readFrom(fromByte);
    },
  });
  return [source("stdout"), source("stderr")];
}

/**
 * 起一条「能被宿主作业注册表接管」的 ps 执行：
 *   进程在 starter 里经 ctx.shell 起（作业注册通过后才可能起进程），
 *   `done` 等进程真的结束再折成 JobOutcome，`cancel` 先 abort 再 kill（幂等）。
 * 起进程失败的原始错误留在 failure() 里：窗口内失败的工具调用要原样抛出，
 * 窗口外才失败时则如实落进作业的 status/detail（job_output 能看到），不吞。
 * @param {object} shell ctx.shell
 * @param {object} spec 已解析的 ShellExecSpec
 * @returns {{execution:()=>object|undefined, failure:()=>{error:unknown}|undefined, done:Promise<object>, cancel:(reason?:string)=>void}}
 */
export function psJobHooks(shell, spec) {
  const controller = new AbortController();
  let execution;
  let failure;
  const done = (async () => {
    try {
      execution = await startPsExecution(shell, { ...spec, signal: controller.signal });
      // 取消可能赶在进程发布之前：那时 cancel 的 kill 落空，进程一起来就得补停，
      // 否则 done 永远等一个已经没人要的进程（工作与前台取消不一致）。
      if (controller.signal.aborted) execution.kill();
      await execution.done;
      return jobOutcomeOf(execution);
    } catch (error) {
      // 取消发生在进程发布前：这是 killed，不是失败。
      const killed = controller.signal.aborted && execution === undefined;
      if (!killed) failure = { error };
      return { status: killed ? "killed" : "failed", detail: messageOf(error) };
    }
  })();
  return {
    execution: () => execution,
    failure: () => failure,
    done,
    cancel(reason) {
      if (controller.signal.aborted) return;
      controller.abort(reason);
      try {
        execution?.kill();
      } catch {
        // 已经结束：kill 是幂等请求，不是错误。
      }
    },
  };
}

/**
 * 冒烟：走 ps 工具同一条 runPsCommand（同一编码前缀、同一参数校验），只问
 * 「这条通道能不能起进程、能不能拿回可读的输出」。不另起 spawnSync——
 * 那只能证明机器上有 pwsh，证明不了这个工具能跑。
 * @param {object} shell ctx.shell
 * @param {{timeoutMs?:number, workdir?:string}} [options]
 * @returns {Promise<{ok:boolean, stdout:string, channel:object, error?:string}>}
 */
export async function runPsSmoke(shell, options = {}) {
  const timeoutMs = options.timeoutMs ?? 2000;
  try {
    const result = await runPsCommand(
      shell,
      { command: "$PSVersionTable.PSVersion", ...options.workdir !== undefined ? { workdir: options.workdir } : {}, timeoutMs },
      {},
    );
    const stdout = String(result.stdout?.text ?? "");
    const ok = result.exitCode === 0 && result.channel.broken !== true && stdout.trim() !== "";
    return { ok, stdout, channel: result.channel, exitCode: result.exitCode };
  } catch (error) {
    return {
      ok: false,
      stdout: "",
      channel: { broken: true, reason: error?.channelReason ?? "spawn" },
      error: messageOf(error),
    };
  }
}
