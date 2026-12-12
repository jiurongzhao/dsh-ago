/**
 * Client half of the DSH AGO "推理模型" (reasoning modes) bundle.
 *
 * Registers one row into the official Settings → General → "聊天体验" group
 * (`settings.general.group.display.item`, declared by
 * `@deepseek-ai/dsh-client-ui-settings-general`) with the official
 * `SegmentedControl` primitive: Instant / Thinking / Pro / Deep Research
 * (即时 / 思考 / 专业 / 深度研究).
 *
 * The tier is a *control-granularity* choice, deliberately separate from the
 * official reasoning effort: each tier shows the effort it recommends, but
 * selecting a tier never writes the official effort — the user keeps
 * Off / Low / High / Max (no Ultra) exactly as the stock build ships it.
 *
 * Persistence goes through the same-origin `start.js` route `/__dshago/mode`
 * (GET reads, POST writes `{tier}`), which stores `control/profile.json` for
 * `control/hook.mjs` and the deep-control launchers. When the route is absent
 * (a bare `dsh web` instance without the reverse proxy) the row still renders
 * and is still selectable, but reports that the choice will not be saved.
 */
window.__ModuleLoader__.load({
  id: '@dshago/dshago-reasoning-modes',
  factory(require) {
    const React = require('react');
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const { useCallback, useEffect, useRef, useState } = React;
    const h = React.createElement;

    /** Locale namespace of this row's copy (dictionaries below, mirrored in locale/*.json). */
    const NS = 'dshago.reasoningModes';
    /** Official child list of the `display` group declared by ui-settings-general. */
    const SLOT = 'settings.general.group.display.item';
    /** Same-origin tier route served by server/start.js (see MODE_ROUTE there). */
    const MODE_PATH = '/__dshago/mode';
    /** The tier used when nothing has been stored yet; matches the Host default. */
    const DEFAULT_TIER = 'thinking';
    /**
     * The four tiers and the reasoning effort each one recommends. This is a
     * hint only. `server/start.js` keeps the same table (MODE_TIERS) as the
     * authoritative source for `recommendedEffort`; keep the two in sync.
     */
    const TIERS = [
      { id: 'instant', effort: 'low' },
      { id: 'thinking', effort: 'high' },
      { id: 'pro', effort: 'max' },
      { id: 'deep-research', effort: 'max' },
    ];
    const TIER_IDS = TIERS.map((tier) => tier.id);

    const LOCALE = {
      zh: {
        title: '推理模型',
        recommendedHint: '推荐推理等级：{effort}（仅提示，不自动改写官方推理等级）',
        recommended: '推荐 {effort}',
        saved: '已保存：{name}',
        saveFailed: '保存失败',
        unavailable: '持久化服务未就绪（/__dshago/mode 不可用），本次选择不会保存。',
        noticeDefault: '首次使用，默认「思考」档。',
        'tier.instant.name': '即时',
        'tier.instant.control': '仅审计（D0）：记录参数、路径与网络访问，不拦截。',
        'tier.thinking.name': '思考',
        'tier.thinking.control': '参数级 + 路径规则（D0）：审计，命中规则时拒绝。',
        'tier.pro.name': '专业',
        'tier.pro.control': '进程级深控（D1/D2）：Node 权限模型 fs 白名单 + LD_PRELOAD 路径/host 绑定。',
        'tier.deep-research.name': '深度研究',
        'tier.deep-research.control': '内核级深控（D3）：cgroup/rlimit 资源限制 + seccomp + ptrace/FUSE。',
      },
      en: {
        title: 'Reasoning model',
        recommendedHint: 'Recommended reasoning effort: {effort} (a hint only; the official effort is never changed)',
        recommended: 'Recommended {effort}',
        saved: 'Saved: {name}',
        saveFailed: 'Could not save',
        unavailable: 'Persistence service not ready (/__dshago/mode unavailable); this choice will not be saved.',
        noticeDefault: 'First run: defaulting to Thinking.',
        'tier.instant.name': 'Instant',
        'tier.instant.control': 'Audit only (D0): records arguments, paths and network access; nothing is blocked.',
        'tier.thinking.name': 'Thinking',
        'tier.thinking.control': 'Argument- and path-level rules (D0): audit, and deny when a rule matches.',
        'tier.pro.name': 'Pro',
        'tier.pro.control': 'Process-level control (D1/D2): Node Permission Model fs allowlist + LD_PRELOAD path/host binding.',
        'tier.deep-research.name': 'Deep Research',
        'tier.deep-research.control': 'Kernel-level control (D3): cgroup/rlimit limits + seccomp + ptrace/FUSE.',
      },
    };

    // Same tokens/spacing as the official General rows (see
    // DesktopChannelRow / DeveloperToolsRow): card row padding 16px 0 with the
    // hairline `--dsw-alias-border-l2` separator, title 14/22 primary label,
    // description 12/18 tertiary label.
    const CSS = [
      '.dshago-rm-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);flex-wrap:nowrap}',
      '.dshago-rm-text{display:flex;flex-direction:column;flex:1 1 auto;gap:4px;min-width:0}',
      '.dshago-rm-title{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}',
      '.dshago-rm-description{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:400;line-height:18px}',
      '.dshago-rm-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;line-height:18px}',
      '.dshago-rm-notice{font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '.dshago-rm-notice-info{color:var(--dsw-alias-label-secondary)}',
      '.dshago-rm-notice-success{color:var(--dsw-alias-state-success-primary)}',
      '.dshago-rm-notice-error{color:var(--dsw-alias-state-error-primary)}',
      '.dshago-rm-control{display:flex;align-items:center;flex:0 1 auto;min-width:0;justify-content:flex-end;overflow-x:auto;scrollbar-width:none}',
      '.dshago-rm-control>*{max-width:100%;overflow-x:auto;scrollbar-width:none}',
      '.dshago-rm-control>*::-webkit-scrollbar{display:none}',
      '@media (max-width:640px){.dshago-rm-row{gap:12px;padding:14px 0}.dshago-rm-control{max-width:66%}}',
    ].join('');

    /** The tier entry for an id, falling back to the default tier. */
    function tierOf(id) {
      return TIERS.find((tier) => tier.id === id) ?? TIERS.find((tier) => tier.id === DEFAULT_TIER);
    }

    /** One validated `/__dshago/mode` payload, or a thrown Error. */
    async function parseModeResponse(response) {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error('invalid payload');
      }
      if (payload === null || typeof payload !== 'object' || !TIER_IDS.includes(payload.tier)) {
        throw new Error('invalid payload');
      }
      return payload;
    }

    /**
     * 控制面票据：App 启动时把 `?ctrl=<票据>` 注入 WebView URL，反代用它对
     * `/__dshago/*` 做鉴权（区分页面与同机其它进程）。没有票据时返回空对象，
     * 反代侧门禁未启用时也不受影响。
     */
    function ctrlHeaders() {
      try {
        const ticket = new URLSearchParams(window.location.search).get('ctrl');
        return ticket ? { 'x-dshago-ctrl': ticket } : {};
      } catch (error) {
        return {};
      }
    }

    /** Read the stored tier (GET /__dshago/mode). */
    async function readMode() {
      return parseModeResponse(await fetch(MODE_PATH, { cache: 'no-store', credentials: 'omit', headers: ctrlHeaders() }));
    }

    /** Store a tier (POST /__dshago/mode) and return the persisted row. */
    async function writeMode(tier) {
      return parseModeResponse(await fetch(MODE_PATH, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        headers: { 'content-type': 'application/json', ...ctrlHeaders() },
        body: JSON.stringify({ tier }),
      }));
    }

    /**
     * The 「推理模型」row inside the official "聊天体验" group.
     * @param props.t - framework translate seat of `NS` (registration declares `locale`).
     */
    function ReasoningModesRow({ t }) {
      const [tier, setTier] = useState(DEFAULT_TIER);
      /** 'loading' | 'ready' | 'unavailable' — `unavailable` = route missing/unusable. */
      const [phase, setPhase] = useState('loading');
      const [pending, setPending] = useState(false);
      const [notice, setNotice] = useState(null);
      const alive = useRef(true);

      // One mount-time read. The route is read-only here; a write only ever
      // happens after the user clicks a segment.
      useEffect(() => {
        alive.current = true;
        let disposed = false;
        (async () => {
          try {
            const payload = await readMode();
            if (disposed || !alive.current) return;
            setTier(payload.tier);
            setPhase('ready');
            if (payload.exists === false) setNotice({ tone: 'info', text: t('noticeDefault') });
          } catch {
            if (disposed || !alive.current) return;
            setPhase('unavailable');
            setNotice({ tone: 'error', text: t('unavailable') });
          }
        })();
        return () => {
          disposed = true;
          alive.current = false;
        };
      }, [t]);

      const onChange = useCallback((next) => {
        if (next === tier || pending) return;
        const previous = tier;
        // Optimistic: the official control is fully controlled, so paint the
        // click immediately and roll back if the write fails.
        setTier(next);
        setPending(true);
        setNotice(null);
        (async () => {
          try {
            const payload = await writeMode(next);
            if (!alive.current) return;
            setTier(payload.tier);
            setPhase('ready');
            setNotice({ tone: 'success', text: t('saved', { name: t(`tier.${payload.tier}.name`) }) });
          } catch (error) {
            if (!alive.current) return;
            setTier(previous);
            setNotice({
              tone: 'error',
              text: `${t('saveFailed')}：${error instanceof Error ? error.message : String(error)}`,
            });
          } finally {
            if (alive.current) setPending(false);
          }
        })();
      }, [pending, t, tier]);

      const current = tierOf(tier);
      const options = TIERS.map((entry) => ({
        value: entry.id,
        label: t(`tier.${entry.id}.name`),
        // Hover text: control granularity plus the recommended official effort.
        title: `${t(`tier.${entry.id}.control`)} · ${t('recommended', { effort: entry.effort.toUpperCase() })}`,
      }));

      const noticeNode = notice === null ? null : h('div', {
        className: `dshago-rm-notice dshago-rm-notice-${notice.tone}`,
        role: notice.tone === 'error' ? 'alert' : 'status',
        'aria-live': notice.tone === 'error' ? undefined : 'polite',
      }, notice.text);

      return h(React.Fragment, null,
        h('style', { key: 'css' }, CSS),
        h('div', { key: 'row', className: 'dshago-rm-row', role: 'group', 'aria-label': t('title') }, [
          h('div', { key: 'text', className: 'dshago-rm-text' }, [
            h('div', { key: 'title', className: 'dshago-rm-title' }, t('title')),
            h('div', { key: 'description', className: 'dshago-rm-description' }, t(`tier.${current.id}.control`)),
            h('div', { key: 'hint', className: 'dshago-rm-hint' }, t('recommendedHint', {
              effort: current.effort.toUpperCase(),
            })),
            phase === 'loading' ? null : noticeNode,
          ]),
          h('div', { key: 'control', className: 'dshago-rm-control' },
            h(primitives.SegmentedControl, {
              id: 'dshago-reasoning-modes',
              value: tier,
              options,
              onChange,
              label: t('title'),
              disabled: pending || phase === 'loading',
              className: 'dshago-rm-segments',
            })),
        ]));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, LOCALE),
          'dshago-reasoning-modes: settings row dictionaries',
        );
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'dshago-reasoning-modes',
          order: 5,
          locale: NS,
        }, ReasoningModesRow));
      },
    };
  },
});
