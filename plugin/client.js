// 日记调用的卡片渲染为空：日记是私记层，不进入用户的对话框。
// 只替换 diary_write 这一个 key；其余工具仍走各自的视图或 generic row。
// 另加一个输入框下方的「本轮类型」徽标：显示机器分类，点开可判错。
// 明文客户端模块（无构建）：写法与 cordis-plugin-development/templates/decoration/client.js 同构。
window.__ModuleLoader__.load({
  id: '@local/dsh-memory-graph',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // 六个选项的颜色（续做/混合不是协议类型，只用于徽标与判错菜单）：都在白底上过 4.5:1。
    const KIND_META = {
      verification: { label: '验证型', color: '#2563eb' },
      decision: { label: '决策型', color: '#b45309' },
      production: { label: '产出型', color: '#15803d' },
      divergence: { label: '发散型', color: '#7c3aed' },
      continuation: { label: '接着上一回合', color: '#0e7490' },
      mixed: { label: '不确定/混合', color: '#64748b' },
      unknown: { label: '未判定', color: '#64748b' },
    };

    const SMALL = {
      padding: '1px 8px',
      borderRadius: 999,
      border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.12))',
      background: 'transparent',
      fontSize: 11,
      lineHeight: '16px',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    };

    // 纯函数：组件与 selftest 共用同一段判断，测试才算真的测到东西。
    function confirmArgs(sessionId, kind) {
      return [sessionId, `/memory-correct-${kind}`, []];
    }
    function badgeLabel(info) {
      const manual = info && info.manual ? info.manual.kind : null;
      // 混合型在投影里 kind 仍是 unknown，靠 mixed 标记换标签（2026-12-07）。
      const machineMeta = info && info.mixed === true ? KIND_META.mixed : KIND_META[info && info.kind];
      const meta = (manual ? KIND_META[manual] : machineMeta) ?? KIND_META.unknown;
      return manual ? `已确认：${meta.label}` : `本轮：${meta.label}`;
    }

    // 纯函数：与 selftest 共用；命令通道的形态与判错按钮一致（sessionId, line, []）。
    function reviewArgs(sessionId) {
      return [sessionId, '/memory-review', []];
    }

    // 命令通道返回 CommandExecution = { commandId, result: CommandResult }（Host Inspect 实证）；
    // undefined 表示没到宿主（admission miss，这一条是契约里明确的，可以判）。
    // 2026-12-07：旧代码判 execution.error / execution.ok 两个不存在的字段，失败会被当成功显示。
    // 2026-12-08：那次改成「认两种形状」后又踩了第三种——按钮实际执行成功（command/done 已
    // success、回顾请求已登记），客户端却判失败、报「命令未执行」。客户端的 remote 层封装没有
    // 可读契约，形状只能实测；所以判据改成**只有显式失败才算失败**，其余形状一律放行
    // （未知形状打到 console，下次能拿到真形状，而不是再猜一次）。
    function commandOutcome(execution) {
      if (execution === undefined || execution === null) {
        return { ok: false, text: '命令未到达宿主' };
      }
      const result = execution.result ?? execution;
      const kind = result && typeof result === 'object' ? result.kind : undefined;
      if (kind === 'error') {
        return { ok: false, text: String(result.text || '命令返回失败') };
      }
      if (kind !== 'success') {
        // 不判失败：报红会把「已执行」说成「没执行」，那正是 12-07 与今天两次事故的样子。
        try {
          console.warn('[memory] 命令返回值形状不认识（按成功处理）', execution);
        } catch {
          // 控制台不可用就算了，不影响按钮。
        }
      }
      return { ok: true, text: String((result && result.text) || '') };
    }

    // 「回顾」按钮：只登记一条请求，不起回合；下一回合开头由回顾子代理处理。
    function ReviewButton(props) {
      const [state, setState] = React.useState(null);
      const sessionId = props?.sessionId;
      const onClick = () => {
        if (!sessionId) {
          setState('没有会话 id');
          return;
        }
        if (typeof remoteApi !== 'function') {
          setState('没有命令通道，改用 /memory-review');
          return;
        }
        remoteApi(...reviewArgs(sessionId), new AbortController().signal)
          .then((execution) => {
            const outcome = commandOutcome(execution);
            if (!outcome.ok) {
              setState(`未登记：${outcome.text}`);
              return;
            }
            setState('已登记：下回合开头审阅');
          })
          .catch((error) => {
            const detail = String((error && error.message) || error || '').slice(0, 80);
            setState(`未登记：${detail || '发送失败'}`);
          });
      };
      const text = state === null ? '回顾' : state;
      return h(
        'button',
        {
          type: 'button',
          title: '为本回合登记一条回顾请求；下回合开头由子代理审阅。不起回合。',
          onClick,
          style: {
            ...SMALL,
            alignSelf: 'flex-start',
            marginTop: 4,
            color: 'var(--dsw-alias-label-secondary, #555)',
          },
        },
        text,
      );
    }

    let remoteApi = null;
    // 点完之后强制刷新投影：徽标只认宿主的 manual，不再用本地乐观状态。
    let refreshProjections = null;

    function Hidden() {
      return null;
    }

    function TurnKindBadge(props) {
      const projection = props?.useProjection?.('memory-turn-kind');
      const [open, setOpen] = React.useState(false);
      const [pending, setPending] = React.useState(null);
      const [failure, setFailure] = React.useState(null);
      const info =
        projection && typeof projection === 'object' && projection.value !== undefined && projection.kind === undefined
          ? projection.value
          : projection;
      if (!info || typeof info.kind !== 'string') return null;

      const sessionId = props?.sessionId;
      const machineKind = String(info.kind ?? 'unknown');
      // 宿主给的 manual 已经按回合过滤过；客户端不再二次比对 turn。
      const hostConfirmed = info.manual ? info.manual.kind : null;
      // 只认宿主：投影里出现 manual 才算确认，本地乐观状态已废掉。
      const confirmed = hostConfirmed;
      const displayKind = confirmed ?? machineKind;
      const meta = KIND_META[displayKind] ?? KIND_META.unknown;

      const tooltip = [
        `机器：${info.label ?? machineKind}`,
        info.budget ? `预算：${info.budget}` : '',
        Array.isArray(info.evidence) && info.evidence.length > 0 ? `依据：${info.evidence.join('、')}` : '',
        confirmed ? `已确认：${(KIND_META[confirmed] ?? KIND_META.unknown).label}` : '',
        '点击判错；判错直接说也行',
      ]
        .filter((part) => part.length > 0)
        .join('；');

      // 菜单点选只落 pending，不发命令：误触不写日志。确认才发。
      // 可用形态只有一种：remote.commands.execute(sessionId, line, [], signal)
      // （3 个业务参数 + 可选 AbortSignal，第一个参数是 SessionId 字符串）。
      const commit = (kind) => {
        setPending(null);
        setOpen(false);
        setFailure(null);
        if (!sessionId) {
          setFailure('没有会话 id');
          return;
        }
        const command = `/memory-correct-${kind}`;
        // client api 层的报错说得很清楚：execute 要 3 个业务参数 + 可选 AbortSignal。
        // 第一个参数直接给 sessionId 字符串（agent 在 wire 上就是 agentId）。
        if (typeof remoteApi !== 'function') {
          setFailure(`请改用 ${command} 提交；没有命令通道`);
          return;
        }
        remoteApi(...confirmArgs(sessionId, kind), new AbortController().signal)
          .then((execution) => {
            // 2026-12-07：按宿主契约判 result.kind；undefined 是「没到宿主」（admission miss）。
            const outcome = commandOutcome(execution);
            if (!outcome.ok) {
              // 走到这里只剩两种真失败：没到宿主、宿主显式失败。不再挂「请改用 X 提交」——
              // 命令是被接收了才跑到这一步的，那句话会把人引去重发一条已经成功的命令。
              setFailure(outcome.text);
              return;
            }
            // 不写本地状态：徽标只认宿主回传的 manual；写完强制刷新投影让它出现。
            if (typeof refreshProjections === 'function') {
              Promise.resolve(refreshProjections(sessionId)).catch(() => undefined);
            }
          })
          .catch((error) => {
            const detail = String((error && error.message) || error || '').slice(0, 120);
            setFailure(`请改用 ${command} 提交；发送失败${detail ? '：' + detail : ''}`);
          });
      };

      const badge = h(
        'button',
        {
          type: 'button',
          title: tooltip,
          onClick: () => {
            setPending(null);
            setOpen((value) => !value);
          },
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            alignSelf: 'flex-start',
            marginTop: 4,
            padding: '1px 9px',
            borderRadius: 999,
            border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.12))',
            background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.03))',
            color: 'var(--dsw-alias-label-secondary, #555)',
            fontSize: 12,
            lineHeight: '18px',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
        },
        h('span', {
          'aria-hidden': true,
          style: { width: 6, height: 6, borderRadius: '50%', background: meta.color, flex: '0 0 auto' },
        }),
        badgeLabel(info),
      );
      const wrapper = { display: 'flex', flexDirection: 'column', alignItems: 'flex-start' };
      // 命令失败要说出来——以前无论成败都显示「已确认」，失败用户看不见。
      const failureLine = failure
        ? h('span', { style: { fontSize: 11, color: '#b91c1c', marginTop: 2 } }, `未记录：${failure}`)
        : null;
      // 鼠标移开就收回菜单（没做选择时）；已经点出一项待确认的，留着那行。
      const box = (children) =>
        h(
          'div',
          { style: wrapper, onMouseLeave: () => { if (pending === null) setOpen(false); } },
          failureLine === null ? children : [...children, failureLine],
        );

      if (pending !== null) {
        const pendingMeta = KIND_META[pending] ?? KIND_META.unknown;
        const strip = h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 } },
          h(
            'span',
            { style: { fontSize: 11, fontWeight: 600, color: pendingMeta.color } },
            `标为${pendingMeta.label}？`,
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => commit(pending),
              style: {
                ...SMALL,
                color: '#ffffff',
                background: '#1d4ed8',
                borderColor: '#1d4ed8',
                fontWeight: 600,
              },
            },
            '确认',
          ),
          h('button', { type: 'button', onClick: () => setPending(null), style: SMALL }, '取消'),
        );
        return box([badge, strip]);
      }
      if (!open) return box([badge]);

      // 2026-12-07：续做与「不确定/混合」都进菜单——判不了要能说得出，而不是被逼着选一个。
      const choices = Object.entries(KIND_META).filter(([kind]) => kind !== 'unknown');
      const menu = h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4, alignSelf: 'flex-start' } },
        ...choices.map(([kind, item]) =>
          h(
            'button',
            {
              type: 'button',
              key: kind,
              title: `标为${item.label}`,
              onClick: () => setPending(kind),
              style: {
                ...SMALL,
                color: item.color,
                borderColor: kind === displayKind ? item.color : 'var(--dsw-alias-border-l1, rgba(0,0,0,0.12))',
                fontWeight: kind === displayKind ? 600 : 400,
                background: kind === displayKind ? 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.04))' : 'transparent',
              },
            },
            item.label,
          ),
        ),
      );
      return box([badge, menu]);
    }

    return {
      inject: ['slots', 'remote.commands'],
      // selftest 用：只暴露两段纯判断，不是新的运行面。
      _test: { confirmArgs, badgeLabel, reviewArgs, commandOutcome },
      apply(ctx) {
        // 在 apply（本插件 ctx，带 remote.commands inject）里取出并绑定 execute；
        // 组件只调这个函数，避免运行期再触碰被守卫的 remote.commands 属性。
        try {
          if (typeof ctx.get === 'function') {
            const remote = ctx.get('remote');
            const commands = ctx.get('remote.commands') ?? (remote ? remote.commands : undefined);
            remoteApi = commands && typeof commands.execute === 'function' ? commands.execute.bind(commands) : null;
          }
        } catch {
          remoteApi = null;
        }
        // 官方派发通道 commandUi 不再使用（它的 args 形状与网关不一致）。
        // 写完强制刷新投影：徽标只认宿主回传的 manual，不用本地乐观状态。
        try {
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
          refreshProjections =
            sessions && typeof sessions.refreshProjections === 'function'
              ? sessions.refreshProjections.bind(sessions)
              : null;
        } catch {
          refreshProjections = null;
        }
        // slot 名漂移时只降级该组件：整段抛出会让 client 插件加载失败，损失更大（2026-12-02 修）。
        try {
          ctx.slots.inject('tool.call.toolview', () => {
            ctx.slots.register({ name: 'tool.call.toolview', key: 'diary_write' }, Hidden);
          });
        } catch {
          // 工具视图不挂就不挂，工具面照常。
        }
        try {
          // 2026-12-05 复核（勿再按「空 props」修）：宿主给槽组件合并 standardProps——client Slots
          // inspect 实证 conversation.composer.dock 的 standardProps 含 useProjection/sessionId/useSession，
          // 下面两个注册不需要 inject 字段（审计 H-3 是误报）。
          ctx.slots.inject('conversation.composer.dock', () => {
            ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'memory-turn-kind', order: 2 },
              TurnKindBadge,
            );
            ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'memory-review', order: 3 },
              ReviewButton,
            );
          });
        } catch {
          // 徽标与回顾按钮一起降级，不影响会话。
        }
      },
    };
  },
});
