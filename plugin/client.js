// 日记调用的卡片渲染为空：日记是私记层，不进入用户的对话框。
// 只替换 diary_write 这一个 key；其余工具仍走各自的视图或 generic row。
// 另加一个输入框下方的「本轮类型」徽标：显示机器分类，点开可判错。
// 明文客户端模块（无构建）：写法与 cordis-plugin-development/templates/decoration/client.js 同构。
window.__ModuleLoader__.load({
  id: '@local/dsh-memory-graph',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // 渲染通道 #3（C22 扩面）：浏览器侧自插值同样守「单行」——宿主侧 lib/format.mjs 的 flat 是
    // 渲染面约定；这里无构建、跨不了模块边界，内联同一规则（非字符串先转字符串，空白折成单空格）。
    const flat = (value) => String(value ?? '').replace(/\s+/g, ' ');

    // 颜色留客户端（口味）：按 kind id 查调色板。中文标签一律由宿主下发（投影里的 info.kinds），
    // 这里一个标签都不写——2026-12-10（M-06）把原来那张带 label 的表删掉了。
    // 七个 id 在「白底上过 4.5:1」；mixed 与 unknown 同色。
    const KIND_COLORS = {
      verification: '#2563eb',
      decision: '#b45309',
      production: '#15803d',
      divergence: '#7c3aed',
      continuation: '#0e7490',
      mixed: '#64748b',
      unknown: '#64748b',
    };
    const FALLBACK_COLOR = '#64748b';

    // 词表来自宿主：info.kinds = [{id,label}]。缺这个字段就显示 kind id，不自己编标签（同 M-06）。
    function kindLabelOf(info, kind) {
      const id = String(kind ?? 'unknown');
      const kinds = info && Array.isArray(info.kinds) ? info.kinds : [];
      const hit = kinds.find((entry) => entry && String(entry.id) === id);
      return hit && typeof hit.label === 'string' && hit.label.length > 0 ? hit.label : id;
    }
    function colorOf(kind) {
      return KIND_COLORS[String(kind ?? 'unknown')] ?? FALLBACK_COLOR;
    }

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

    // 判错命令 = "/" + 宿主下发的前缀 + kind。前缀来自投影（info.correctionPrefix，与 info.kinds
    // 同一次下发）：client 不持前缀字面量（E-07，2026-12-10）。缺字段或 kind 为空时给空串，
    // 由调用方拒绝发送——不自己编前缀。
    function correctionPrefixOf(info) {
      return info && typeof info.correctionPrefix === 'string' ? info.correctionPrefix : '';
    }
    function correctionCommandOf(info, kind) {
      const prefix = correctionPrefixOf(info);
      const id = kind === undefined || kind === null ? '' : String(kind);
      return prefix.length > 0 && id.length > 0 ? `/${prefix}${id}` : '';
    }

    // 纯函数：组件与 selftest 共用同一段判断，测试才算真的测到东西。
    function confirmArgs(sessionId, kind, info) {
      return [sessionId, correctionCommandOf(info, kind), []];
    }
    function badgeLabel(info) {
      const manual = info && info.manual ? info.manual.kind : null;
      // mixed 在投影里 kind 仍是 unknown，靠 mixed 标记换成 'mixed' 这个 id（2026-12-07）；
      // 显示的文字仍然来自宿主下发的词表。
      const machineKind = info && info.mixed === true ? 'mixed' : info && info.kind;
      const kind = manual ?? (machineKind ?? 'unknown');
      const label = kindLabelOf(info, kind);
      return manual ? `已确认：${flat(label)}` : `本轮：${flat(label)}`;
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
        const remoteApi = remoteApiOf(clientCtx);
        if (typeof remoteApi !== 'function') {
          setState('没有命令通道，改用 /memory-review');
          return;
        }
        remoteApi(...reviewArgs(sessionId), new AbortController().signal)
          .then((execution) => {
            const outcome = commandOutcome(execution);
            if (!outcome.ok) {
              setState(`未登记：${flat(outcome.text)}`);
              return;
            }
            setState('已登记：下回合开头审阅');
          })
          .catch((error) => {
            const detail = String((error && error.message) || error || '').slice(0, 80);
            setState(`未登记：${flat(detail || '发送失败')}`);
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

    // HS-N2（2026-12-11）：服务只在用时现取，不在 apply 期锁成变量。
    // 宿主同一棵树上的条目并发挂载，apply 时 ctx.get('remote.commands') / ctx.get('sessions')
    // 可能还没 ACTIVE；锁值会让它整场都是 null（index 侧的 P2 家族已全部惰性化）。
    let clientCtx = null;

    // 每次调用都现取：ctx.get 自身可能抛（服务没就绪 / 被守卫），按「还没有」处理。
    function serviceOf(ctx, name) {
      try {
        return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined;
      } catch {
        return undefined;
      }
    }

    // remote 层封装没有可读契约，形状沿用原实现：优先 remote.commands，其次 remote.commands 属性。
    function remoteApiOf(ctx) {
      try {
        const remote = serviceOf(ctx, 'remote');
        const commands = serviceOf(ctx, 'remote.commands') ?? (remote ? remote.commands : undefined);
        return commands && typeof commands.execute === 'function'
          ? (...args) => commands.execute(...args)
          : null;
      } catch {
        return null;
      }
    }

    // 点完之后强制刷新投影：徽标只认宿主的 manual，不再用本地乐观状态。
    // 刷新器同样用时现取：sessions 晚就绪也能用上。
    function refreshProjectionsOf(ctx) {
      try {
        const sessions = serviceOf(ctx, 'sessions');
        if (sessions && typeof sessions.refreshProjections === 'function') {
          return (sessionId) => sessions.refreshProjections(sessionId);
        }
      } catch {
        // 服务暂不可用：这次不刷新，下次点再取。
      }
      return null;
    }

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
      const badgeColor = colorOf(displayKind);

      const tooltip = [
        `机器：${flat(info.label ?? machineKind)}`,
        info.budget ? `预算：${flat(info.budget)}` : '',
        Array.isArray(info.evidence) && info.evidence.length > 0 ? `依据：${flat(info.evidence.join('、'))}` : '',
        confirmed ? `已确认：${flat(kindLabelOf(info, confirmed))}` : '',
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
        const command = correctionCommandOf(info, kind);
        // 缺下发前缀 = 拼不出命令：不发、不编，明确说一句（fail-closed）。
        if (command === '') {
          setFailure('宿主未下发命令前缀（correctionPrefix），未发送');
          return;
        }
        // client api 层的报错说得很清楚：execute 要 3 个业务参数 + 可选 AbortSignal。
        // 第一个参数直接给 sessionId 字符串（agent 在 wire 上就是 agentId）。
        const remoteApi = remoteApiOf(clientCtx);
        if (typeof remoteApi !== 'function') {
          setFailure(`请改用 ${flat(command)} 提交；没有命令通道`);
          return;
        }
        remoteApi(...confirmArgs(sessionId, kind, info), new AbortController().signal)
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
            // HS-N2：刷新器用时现取——apply 时 sessions 可能还没就绪。
            const refreshProjections = refreshProjectionsOf(clientCtx);
            if (typeof refreshProjections === 'function') {
              Promise.resolve(refreshProjections(sessionId)).catch(() => undefined);
            }
          })
          .catch((error) => {
            const detail = String((error && error.message) || error || '').slice(0, 120);
            setFailure(`请改用 ${flat(command)} 提交；发送失败${flat(detail ? '：' + detail : '')}`);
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
          style: { width: 6, height: 6, borderRadius: '50%', background: badgeColor, flex: '0 0 auto' },
        }),
        badgeLabel(info),
      );
      const wrapper = { display: 'flex', flexDirection: 'column', alignItems: 'flex-start' };
      // 命令失败要说出来——以前无论成败都显示「已确认」，失败用户看不见。
      const failureLine = failure
        ? h('span', { style: { fontSize: 11, color: '#b91c1c', marginTop: 2 } }, `未记录：${flat(failure)}`)
        : null;
      // 鼠标移开就收回菜单（没做选择时）；已经点出一项待确认的，留着那行。
      const box = (children) =>
        h(
          'div',
          { style: wrapper, onMouseLeave: () => { if (pending === null) setOpen(false); } },
          failureLine === null ? children : [...children, failureLine],
        );

      if (pending !== null) {
        const pendingLabel = kindLabelOf(info, pending);
        const pendingColor = colorOf(pending);
        const strip = h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 } },
          h(
            'span',
            { style: { fontSize: 11, fontWeight: 600, color: pendingColor } },
            `标为${flat(pendingLabel)}？`,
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

      // 2026-12-07：续做与「判不了」都进菜单——判不了要能说得出，而不是被逼着选一个。
      // 2026-12-10（M-06）：选项与文字全部来自宿主下发的 info.kinds；没有这个字段就不给菜单
      // （此时只有 kind id 可显示，不自己编一套标签）。
      // 2026-12-10（E-07）：没有下发 correctionPrefix 就拼不出命令，菜单同样不给——不自己编前缀。
      if (correctionPrefixOf(info).length === 0) return box([badge]);
      const kindTable = Array.isArray(info.kinds) ? info.kinds : [];
      const choiceIds = kindTable
        .map((entry) => (entry && entry.id ? String(entry.id) : ''))
        .filter((kind) => kind.length > 0 && kind !== 'unknown');
      const choices = choiceIds.map((kind) => ({ kind, label: kindLabelOf(info, kind), color: colorOf(kind) }));
      if (choices.length === 0) return box([badge]);
      const menu = h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4, alignSelf: 'flex-start' } },
        ...choices.map((item) =>
          h(
            'button',
            {
              type: 'button',
              key: item.kind,
              title: `标为${flat(item.label)}`,
              onClick: () => setPending(item.kind),
              style: {
                ...SMALL,
                color: item.color,
                borderColor: item.kind === displayKind ? item.color : 'var(--dsw-alias-border-l1, rgba(0,0,0,0.12))',
                fontWeight: item.kind === displayKind ? 600 : 400,
                background: item.kind === displayKind ? 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.04))' : 'transparent',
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
        // HS-N2（2026-12-11）：不再在 apply 期把服务取出来锁成变量。宿主同树的条目并发挂载，
        // 取到 undefined 后锁值会让命令通道 / 投影刷新整场为 null。这里只留 ctx，
        // 每次用时由 serviceOf 现取（remoteApiOf / refreshProjectionsOf）。
        clientCtx = ctx;
        // 官方派发通道 commandUi 不再使用（它的 args 形状与网关不一致）。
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
