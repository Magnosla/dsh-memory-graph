// ps 工具：替换宿主 pwsh 的模型入口。
//
// 为什么建在 ctx.shell 上：宿主 pwsh 每次是全新进程，但沙箱 confine、输出 spill、
// 超时宽限、取消都在 ctx.shell（pwsh-sandbox）里；裸 spawnSync 会丢掉这些，而且
// 限制宿主 pwsh 后，只有走同一条 ctx.shell 的检测才能证明"这个工具能跑"。
//
// 为什么每条命令都先注册成作业（2026-12-10 用户定）：他要能在作业表里看见命令在跑、
// 必要时中途 job_kill。注册后先原地等一个短窗口（WAIT_WINDOW_MS）：窗口内跑完就按
// 旧版前台返回完整结果（读 gate 输出不多一步）；超窗或 run_in_background 则返回
// { jobId, running: true }，由既有 job_output / job_kill 接管。run_in_background 只跳过
// 等待，不改变「是否可见」——可见性是全员默认，不是参数福利。
// 回收口径（2026-12-10 用户定）：窗口内终局的记录返回结果后立即 remove——模型已经拿到结果，
// 留表只是噪音；只有超窗 / run_in_background 的记录保留，job_list 于是正好是「正在跑的
// + 曾经超过 8 秒的」。记录只由本文件的这一次 remove 与会话结束回收，不用 job_kill 清。
//
// 拥有：参数校验、执行编排（注册作业 → 等窗口 → 投影结果）、模型可见的渲染。
// 不拥有：命令前缀/失败分类/shell 执行/作业适配（lib/ps-shell.mjs）、per-agent 限制
//        （lib/ps-activate.mjs）、作业注册表本身（宿主的 ctx.jobs）。
// 依赖：lib/ps-shell.mjs、lib/shell-workdir.mjs、lib/post-execute.mjs（截断提示的唯一拼接入口）。
// 契约：createPsTool({defineTool,shell,jobs,...}) → 注册用工具定义；
//       execute(args,exec) → 前台结果 { cwd, exitCode, stdout, stderr, channel, ... }
//       或作业指针 { jobId, running: true }。
// 宿主契约（2026-12-12）：`JobRegistry.start` 同步跑完 starter 才返回——见
// `immunity/tables/host-contracts.mjs#HC-2`（所以 start 返回时 hooks.current 已就位）。
// 取消路径仍按惰性取用兜底：宿主若改成异步调度，要落到「命令未启动」，不能 TypeError。
import {
  PsChannelError,
  PsEscalationError,
  approvePsEscalation,
  escalationTargets,
  foregroundPsResult,
  psJobHooks,
  psJobSources,
  resolvePsSpec,
  validateEscalationArgs,
} from "../lib/ps-shell.mjs";
import { flat } from "../lib/format.mjs";
import { resolveWorkdir } from "../lib/shell-workdir.mjs";
import { formatTruncated } from "../lib/post-execute.mjs";

/**
 * 前台等待窗口（毫秒）：注册作业后原地等这么久，窗口内结束就当普通前台调用返回。
 * 为什么是 8000：冷启动一次 pwsh 约 0.6–1.2s，5s 会把常见命令误判成「还在跑」；
 * 10s 又让真正没跑完的调用干等。8s 覆盖绝大多数同步命令，长任务转作业追。
 */
export const WAIT_WINDOW_MS = 8000;

/** 把 CollectedOutput 投影成无损 JSON（不写 undefined；spillPath 只在有时出现）。 */
function outputOf(stream) {
  const text = String(stream?.text ?? "");
  const truncated = stream?.truncated === true;
  return {
    text,
    truncated,
    ...typeof stream?.spillPath === "string" && stream.spillPath !== "" ? { spillPath: stream.spillPath } : {},
  };
}

/** 一段流的模型可见文本：截断时补宿主同款标记与 spill 路径。
 *  标记与拼接形状只由 lib/post-execute.mjs 的 formatTruncated 决定（E-06）——本文件不再手拼。 */
function streamText(stream) {
  const text = String(stream?.text ?? "");
  if (stream?.truncated !== true) return text;
  return formatTruncated(text, stream?.spillPath);
}

/** 错误消息的稳定投影（宿主错误可能没有 message）。 */
function messageOf(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return "无法打印的错误";
  }
}

/**
 * 渲染一次 ps 结果：stdout、[stderr] 段、截断/spill、超时/信号/退出码标记。
 * 非零退出保留宿主原有的 `[exit code: N]` 语义（它不是错误，是命令的结果）。
 * 作业指针（{ jobId, running: true }）没有流可渲染，给一行可追踪的提示。
 * @param {object} value execute 的返回值
 * @returns {string}
 */
export function renderPsResult(value) {
  if (value?.running === true && typeof value?.jobId === "string" && value.jobId !== "") {
    return `[ps: 命令在作业 ${value.jobId} 中运行；用 job_output 读取输出、job_kill 停止]`;
  }
  const stdout = streamText(value?.stdout);
  const stderr = streamText(value?.stderr);
  let body = stdout;
  if (stderr.length > 0) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += `[stderr]\n${stderr}`;
  }
  if (body.length === 0) body = "(no output)";
  const markers = [];
  // 沙箱拒绝：宿主的同款标记 + 同回合提权提示（形状与文案照抄 dsh-sandbox 的
  // sandboxDenialMarker / escalationHintMarker，本工具已 advertise 那两个参数）。
  // 只在结构化 denied 为真时出现——命令的非零退出不是沙箱拒绝，别误报。
  if (value?.sandbox?.denied === true) {
    markers.push(`[sandbox: file access denied under ${flat(value.sandbox.mode)} mode]`);
    markers.push(
      "[sandbox: escalation available — retry this exact command once with sandbox_permissions " +
        "(the narrowest wider mode that suffices) + justification; the approval prompt asks the user]",
    );
  }
  if (value?.channel?.broken === true && value.channel.reason === "decode") markers.push("[ps: output decode failed]");
  if (value?.timedOut === true) markers.push(`[timed out after ${value.timeoutMs}ms]`);
  if (value?.signal !== null && value?.signal !== undefined) markers.push(`[killed by signal: ${value.signal}]`);
  else if (value?.exitCode !== 0) markers.push(`[exit code: ${value.exitCode}]`);
  if (markers.length === 0) return body;
  if (!body.endsWith("\n")) body += "\n";
  return body + markers.join("\n");
}

/** 参数校验：schema 之外的值约束（空命令、非正整数超时、非字符串 workdir、非布尔后台）。 */function validateArgs(args) {
  if (typeof args?.command !== "string" || args.command.trim() === "") {
    throw new Error("ps 需要非空 command：要执行的 PowerShell 命令。");
  }
  if (args.workdir !== undefined && typeof args.workdir !== "string") {
    throw new Error(`ps 的 workdir 必须是字符串；收到 ${JSON.stringify(args.workdir)}。可选；不想用就整个省略，不要传 null。`);
  }
  // 2026-12-12（空值闸对齐）：空串曾被 resolveWorkdir 落到 session cwd，与身份卡的 empty=illegal
  // 相反。workdir 是可选参数：不想指定就整个省略该字段（省略 = session 目录）。
  if (args.workdir !== undefined && args.workdir.trim().length === 0) {
    throw new Error(
      'ps 的 workdir 不能为空字符串；收到 ""。workdir 是可选参数：不想指定就整个省略该字段（省略 = 用 session 目录）。',
    );
  }
  if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new Error(`ps 的 timeoutMs 必须是正整数；收到 ${JSON.stringify(args.timeoutMs)}。可选；不想用就整个省略，不要传 null。`);
  }
  if (args.run_in_background !== undefined && typeof args.run_in_background !== "boolean") {
    throw new Error(`ps 的 run_in_background 必须是布尔；收到 ${JSON.stringify(args.run_in_background)}。可选；不想用就整个省略，不要传 null。`);
  }
  // 配对校验（成对、非空）：schema 表达不了，执行前就拒，绝不静默按窄 mode 跑。
  validateEscalationArgs(args.sandbox_permissions, args.justification);
}

/**
 * 移掉一条窗口内已终局的作业记录：模型已经拿到完整结果，留表只是噪音。
 * 记录已被移走或已不存在不算错误（并发的 remove 不是失败）。
 */
function dropJob(registry, id, owner) {
  try {
    registry.remove(id, owner);
  } catch {
    // 已不存在：这次调用的结果不受影响。
  }
}

/**
 * @param {object} deps
 * @param {Function} deps.defineTool 本插件的参数方言编译器
 * @param {object|Function} deps.shell ctx.shell（pwsh-sandbox 的沙箱执行器）；也可以传一个返回它的
 *   取值函数。宿主按 Promise.all 并发挂载条目，插件 apply 可能早于 shell 服务进入 ACTIVE——
 *   加载期锁下 undefined 会让整个进程都拿不到执行器，所以 index.js 传取值函数，每次执行再取。
 * @param {object|Function} [deps.jobs] 宿主的作业注册表（ctx.jobs）；同 shell 一样传取值函数，
 *   每次执行再取。拿不到就是「jobs 服务不可用，未执行」——不退回裸前台。
 * @param {object|Function} [deps.workingDirectory] 宿主的 workingDirectory 服务（会话 cwd）；也可以传
 *   取值函数。apply 期服务可能还没 ACTIVE（HS-6），index.js 传 `() => hostService(...)`，每次执行再取。
 *   它与守卫票键的 resolveDir 不是同一个字段：这里要 ensure(agent) 的「相对 workdir 解析基准」；
 *   守卫要 get(session) 的 committed 会话目录。
 * @param {object|Function} [deps.shellEnv] 宿主的 shellEnv 服务（DSH_* 变量）；也传取值函数，
 *   每次执行再取（apply 期服务可能还没 ACTIVE；锁成值会让 DSH_* 静默不注入）。
 * @param {object} [deps.sandboxPolicy] 宿主的 sandboxPolicy 服务（按会话解析策略）
 * @param {object|Function} [deps.approval] 宿主的 approval 服务（ctx.approval，提权审批用）；也传取值函数，
 *   每次执行再取。它不在宿主的 inject 名单里，只能 ctx.get——拿不到且确实要提权时明确报错、不执行。
 * @param {(reason:string)=>void} [deps.onChannelFailure] 通道坏回调（状态机计连续次数）
 * @param {()=>void} [deps.onChannelOk] 正常结束回调
 */
export function createPsTool({
  defineTool,
  shell,
  jobs = undefined,
  workingDirectory = undefined,
  shellEnv = undefined,
  sandboxPolicy = undefined,
  approval = undefined,
  onChannelFailure = undefined,
  onChannelOk = undefined,
}) {
  /** 归一结果 → 工具返回值：通道计数 + 无损 JSON 投影（前后台共用同一条）。 */
  const valueOf = (normalized) => {
    if (normalized.channel.broken === true) onChannelFailure?.(normalized.channel.reason);
    else onChannelOk?.();
    return {
      cwd: normalized.cwd,
      exitCode: normalized.exitCode,
      signal: normalized.signal,
      timedOut: normalized.timedOut,
      aborted: normalized.aborted,
      timeoutMs: normalized.timeoutMs,
      stdout: outputOf(normalized.stdout),
      stderr: outputOf(normalized.stderr),
      ...normalized.sandbox !== undefined
        ? {
            sandbox: {
              mode: normalized.sandbox.mode,
              denied: normalized.sandbox.denied === true,
              ...normalized.sandbox.enforcement !== undefined ? { enforcement: normalized.sandbox.enforcement } : {},
              ...normalized.sandbox.runnerFailed !== undefined ? { runnerFailed: normalized.sandbox.runnerFailed === true } : {},
            },
          }
        : {},
      channel: { broken: normalized.channel.broken === true, reason: normalized.channel.reason ?? null },
    };
  };

  return defineTool({
    name: "ps",
    description:
      "Execute a PowerShell command (`pwsh -Command`) and return its stdout/stderr. " +
      "Every call runs as a background job (`job_list` shows it, `job_kill` stops it); the call waits up to " +
      flat(`${WAIT_WINDOW_MS}ms for the command to finish and returns its result, otherwise it returns `) +
      "`{ jobId, running: true }` — follow it with `job_output` and stop it with `job_kill`. " +
      "Pass `run_in_background: true` to return the job id immediately without waiting. " +
      "Each call runs in a fresh pwsh process; pass `workdir` instead of using `cd`. Paths use native Windows form (`C:\\...`); " +
      "read environment variables with `$env:NAME`. The command prefix pins UTF-8 output and UTF-8 file IO for Get-Content/Set-Content/Add-Content. " +
      "Nested shells are rejected: do not call powershell/pwsh/cmd or pass -EncodedCommand. " +
      "Non-zero exits are reported as `[exit code: N]` markers; investigate failures before moving on. " +
      "Long output is truncated to its tail; the full output is saved to a file whose path is reported when available.",
    parameters: {
      command: {
        type: "string",
        required: true,
        description: "The PowerShell command to execute.",
      },
      workdir: {
        type: "string",
        description: "Working directory for this command. Defaults to the session workspace; a relative path is resolved against it. Optional; omit the field entirely instead of passing null.",
      },
      timeoutMs: {
        type: "integer",
        description: "Timeout in milliseconds. The executor applies its configured default and cap, and kills the command on expiry. Optional; omit the field entirely instead of passing null.",
      },
      run_in_background: {
        type: "boolean",
        description: `Return the job id immediately instead of waiting up to ${WAIT_WINDOW_MS}ms for the result. The command still registers as a job in both modes; this only skips the wait (collect with job_output, stop with job_kill). Optional; omit the field entirely instead of passing null.`,
      },
      sandbox_permissions: {
        type: "string",
        enum: escalationTargets(),
        description: "The narrowest wider sandbox mode for a one-shot retry of the exact command the sandbox just denied; the retry asks the user for approval. Optional; omit the field entirely instead of passing null.",
      },
      justification: {
        type: "string",
        description: "Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user's current request. Optional; omit the field entirely instead of passing null.",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: renderPsResult(value) }],
    },
    async execute(args, exec) {
      validateArgs(args);

      let sessionCwd;
      try {
        // 执行时再取服务：apply 期 workingDirectory 可能还没 ACTIVE（HS-6）。
        const workingDirectoryNow = typeof workingDirectory === "function" ? workingDirectory() : workingDirectory;
        if (exec?.agent !== undefined && typeof workingDirectoryNow?.ensure === "function") {
          sessionCwd = await workingDirectoryNow.ensure(exec.agent, exec.signal);
        }
      } catch {
        // 拿不到会话 cwd 就交给执行器的默认目录；不因此让命令失败。
        sessionCwd = undefined;
      }
      const workdir = resolveWorkdir(args.workdir, sessionCwd);

      let policy;
      try {
        // 每次执行现取 sandboxPolicy（apply 期它可能还没 ACTIVE；锁值会让本场提权永远无策略）。
        const policyService = typeof sandboxPolicy === "function" ? sandboxPolicy() : sandboxPolicy;
        if (typeof policyService?.resolve === "function") {
          policy = policyService.resolve(exec?.agent === undefined ? {} : { session: exec.agent.session });
        }
      } catch {
        // 解析失败时交给 ctx.shell 的默认策略（仍然是沙箱），不裸跑。
        policy = undefined;
      }

      let dshEnv;
      try {
        // 执行时现取（2026-12-10）：apply 期 shellEnv 可能还没 ACTIVE；锁成值会让 DSH_* 变量
        // 整场静默缺失——命令本身照跑，所以只有断言能抓住。
        const shellEnvNow = typeof shellEnv === "function" ? shellEnv() : shellEnv;
        if (typeof shellEnvNow?.collect === "function") dshEnv = shellEnvNow.collect(exec);
      } catch {
        dshEnv = undefined;
      }

      // run_in_background 只决定「等不等」，不决定「是否进作业表」：两条路都先注册。
      const background = args.run_in_background === true;
      // 调用已经被取消时不要开一条没人等的作业（前台那条路由 wait 的取消路径照旧处理）。
      if (background && exec?.signal?.aborted === true) {
        throw new Error("ps：调用已取消，未执行命令。");
      }

      let jobsNow;
      try {
        jobsNow = typeof jobs === "function" ? jobs() : jobs;
      } catch {
        jobsNow = undefined;
      }

      try {
        if (jobsNow === null || jobsNow === undefined || typeof jobsNow.start !== "function") {
          throw new Error("ps：jobs 服务不可用，未执行命令（本工具要求每条命令先进入作业表）。");
        }

        // 执行时才取 shell：加载期它可能还没就绪（见文件头依赖说明）。
        const shellNow = typeof shell === "function" ? shell() : shell;
        // 沙箱提权：先判 standing mode，再决定要不要问审批。审批没通过就绝不注册作业、绝不起进程。
        // 批准只改本次请求的这一份 policy（不写回任何 standing 配置）。
        let effectivePolicy = policy;
        if (args.sandbox_permissions !== undefined) {
          if (effectivePolicy === undefined || effectivePolicy === null || typeof effectivePolicy.mode !== "string") {
            throw new PsEscalationError(
              "ps：沙箱提权需要宿主的 sandboxPolicy 与沙箱执行器，但当前组合没有可用策略（SANDBOX_ESCALATION_UNAVAILABLE）；本次未执行。",
              "SANDBOX_ESCALATION_UNAVAILABLE",
            );
          }
          // approval 不在宿主的 inject 名单里：每次执行现取（加载期可能还没 ACTIVE）。
          const approver = typeof approval === "function" ? approval() : approval;
          const approvedMode = await approvePsEscalation({
            requestedMode: args.sandbox_permissions,
            justification: args.justification,
            effectiveMode: effectivePolicy.mode,
            approval: { approver, agent: exec?.agent, callId: exec?.callId, signal: exec?.signal },
            subject: "command",
          });
          effectivePolicy = { ...effectivePolicy, mode: approvedMode };
        }
        // 前台等待那条路不给 onExpiry（执行器默认 kill，行为同旧版）；「不等」那条路没有前台期限，
        // 命令不该被执行器自己的超时杀掉，所以 onExpiry:'none'。
        const spec = resolvePsSpec(
          shellNow,
          {
            command: args.command,
            ...workdir !== undefined ? { workdir } : {},
            ...args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {},
          },
          {
            sandboxPolicy: effectivePolicy,
            dshEnv,
            ...background ? { onExpiry: "none" } : {},
          },
        );

        const hooks = { current: undefined };
        const owner = exec?.agent?.id;
        let jobId;
        try {
          jobId = jobsNow.start({
            kind: "ps",
            label: args.command,
            ...exec?.callId !== undefined
              ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId } }
              : {},
            ...owner !== undefined ? { owner } : {},
            // 输出源先造、进程后起：pump 在注册提交后才读，那时 starter 已经跑过。
            output: psJobSources(() => hooks.current?.execution()),
            run: () => {
              // 进程只在 starter 里起：作业注册没通过（限额、无 controller）就不该有命令在跑。
              hooks.current = psJobHooks(shellNow, spec);
              return {
                done: hooks.current.done,
                cancel: (reason) => hooks.current.cancel(reason),
              };
            },
          });
        } catch (error) {
          // 作业没建起来 = 进程也没起（进程只在 starter 里起）。controller 缺失按「服务不可用」报，
          // 不退回裸前台：那会让命令绕开作业表，用户看不到、也杀不掉。
          if (error?.code === "JOB_CONTROLLER_UNAVAILABLE") {
            throw new Error(`ps：jobs 服务不可用，未执行命令（${flat(messageOf(error))}）。`);
          }
          throw error;
        }
        // 取用做成惰性 getter：宿主契约（文件头）保证 start 返回时 starter 已跑完，
        // 正常路径下每次调用都有值；宿主若改成异步调度，取消路径也只是「命令未启动」，
        // 不会在读 job.done 时抛 TypeError。
        const job = () => hooks.current;

        if (background) return { jobId, running: true };

        let view;
        try {
          view = await jobsNow.wait(jobId, WAIT_WINDOW_MS, owner, exec?.signal);
        } catch {
          // registry.wait 只在调用方取消时 reject（作业已结束时终局投影胜出）。
          // 调用方取消就停作业并等它真的停下来，再照旧版取消路径给出 aborted 结果。
          try {
            jobsNow.kill(jobId, owner, "tool call aborted");
          } catch {
            // 已经结束：没什么可停的。
          }
          await job()?.done;
          // 取消也是窗口内终局：模型拿到结果，记录随这次调用移除。
          dropJob(jobsNow, jobId, owner);
          const stopped = job()?.execution();
          if (stopped === undefined) throw new Error("ps：调用已取消，命令未启动。");
          return valueOf(await foregroundPsResult(stopped, spec));
        }

        if (view?.status === "running" || view?.status === "stopping") {
          // 窗口到期：作业留着继续跑，模型拿 id 去 job_output / job_kill。记录保留。
          return { jobId, running: true };
        }

        const execution = job()?.execution();
        if (execution === undefined) {
          // 窗口内就失败（起进程失败）：模型没拿到 id，按旧版抛同一类通道错误；记录同样移除。
          const failure = job()?.failure();
          dropJob(jobsNow, jobId, owner);
          if (failure !== undefined) throw failure.error;
          throw new PsChannelError("spawn", `ps：起进程失败：${flat(view?.detail ?? "没有拿到进程")}。`);
        }
        const value = valueOf(await foregroundPsResult(execution, spec));
        // 窗口内完成：模型已经拿到完整结果，记录随即移除（2026-12-10 用户定）。
        // 保留的只有「正在跑的 + 曾经超过窗口的」——那才是他要看的批次。
        dropJob(jobsNow, jobId, owner);
        return value;
      } catch (error) {
        if (typeof error?.channelReason === "string") onChannelFailure?.(error.channelReason);
        throw error;
      }
    },
    presentCall: (args) => ({
      card: "terminal",
      // 后台模式也要看见命令原文与 workdir：title 是命令、cwd 是 workdir（TerminalCallView 只有这两个槽）。
      title: String(args?.command ?? "ps"),
      description: args?.run_in_background === true ? "PowerShell command (background job)" : "PowerShell command",
      ...typeof args?.workdir === "string" && args.workdir !== "" ? { cwd: args.workdir } : {},
    }),
  });
}
