/**
 * Client half of the DSH AGO Android update bundle.
 *
 * Registers one row into the official Settings → General → "Version & updates"
 * list (`settings.general.group.updates.item`, declared by
 * `@deepseek-ai/dsh-client-ui-settings-general`). The row shows the Android
 * runtime/kernel versions and offers a single user-initiated action:
 *
 *   idle → 检查更新     POST /check, then poll /status every second
 *        → 更新            (runtime or kernel update available)
 *        → idle            (nothing to update: button returns to 检查更新)
 *   update             POST /apply {targets:['runtime','kernel']}, then poll
 *        → idle            (everything applied: button returns to 检查更新)
 *
 * Update traffic never originates on its own: mounting the row only reads the
 * bridge descriptor and `/status`; every write is a click. Without a control
 * service (`/__dshago/bridge.json` absent or invalid) the row renders
 * "控制服务未就绪" instead of throwing.
 */
window.__ModuleLoader__.load({
  id: '@dshago/dshago-updates',
  factory(require) {
    const React = require('react');
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const { useCallback, useEffect, useRef, useState } = React;
    const h = React.createElement;

    /** Locale namespace of this row's copy (dictionaries below, mirrored in locale/*.json). */
    const NS = 'dshago.updates';
    /** Official child list of the `updates` group declared by ui-settings-general. */
    const SLOT = 'settings.general.group.updates.item';
    /** Same-origin descriptor published by the DSH AGO App: { port, token }. */
    const BRIDGE_PATH = '/__dshago/bridge.json';
    /** Update targets requested from the control service. */
    const TARGETS = ['runtime', 'kernel'];
    const POLL_INTERVAL_MS = 1000;
    /** Give up on a runaway operation after this long. */
    const POLL_TIMEOUT_MS = 15 * 60 * 1000;
    /**
     * Idle polls tolerated before an operation is treated as finished when no
     * `busy` frame was ever observed (the App may enqueue the job asynchronously).
     * A status frame already at 100% with `busy=false` settles at once: the
     * operation completed between the POST and the first poll.
     */
    const NO_BUSY_GRACE_TICKS = 3;

    const LOCALE = {
      zh: {
        title: 'DSH AGO（Android）',
        subtitle: '运行环境 {runtime} · 内核 {kernel}',
        unavailable: '控制服务未就绪',
        unavailableHint: '控制服务未就绪，请确认 DSH AGO 已启动。',
        loading: '正在读取版本…',
        check: '检查更新',
        checking: '正在检查更新…',
        apply: '更新',
        applying: '正在更新…',
        working: '处理中…',
        progress: '{stage} · {percent}%',
        applyDone: '更新完成',
        refreshHint: '运行环境已更新，请刷新页面。',
        timeout: '更新超时，请稍后重试。',
        tooltipCheck: '检查运行环境与内核是否有更新',
        tooltipApply: '更新运行环境与内核',
        tooltipUnavailable: '控制服务未就绪，点击重试',
      },
      en: {
        title: 'DSH AGO (Android)',
        subtitle: 'Runtime {runtime} · Kernel {kernel}',
        unavailable: 'Control service not ready',
        unavailableHint: 'The control service is not ready; make sure DSH AGO is running.',
        loading: 'Reading versions…',
        check: 'Check for updates',
        checking: 'Checking for updates…',
        apply: 'Update',
        applying: 'Updating…',
        working: 'Working…',
        progress: '{stage} · {percent}%',
        applyDone: 'Update finished',
        refreshHint: 'Runtime updated. Refresh the page.',
        timeout: 'The update timed out; try again later.',
        tooltipCheck: 'Check the runtime and kernel for updates',
        tooltipApply: 'Update the runtime and kernel',
        tooltipUnavailable: 'Control service not ready; click to retry',
      },
    };

    const CSS = [
      '.dshago-au-row{display:flex;align-items:center;gap:8px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.dshago-au-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0;padding-right:48px}',
      '.dshago-au-title{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}',
      '.dshago-au-subtitle{color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;line-height:18px}',
      '.dshago-au-progress{display:flex;flex-direction:column;gap:4px}',
      '.dshago-au-progress-text{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}',
      '.dshago-au-track{height:4px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}',
      '.dshago-au-fill{height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transition:width var(--ds-transition-duration) var(--ds-ease-in-out)}',
      '.dshago-au-notice{font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '.dshago-au-notice-info{color:var(--dsw-alias-label-secondary)}',
      '.dshago-au-notice-success{color:var(--dsw-alias-state-success-primary)}',
      '.dshago-au-notice-error{color:var(--dsw-alias-state-error-primary)}',
      '.dshago-au-control{display:inline-flex;align-items:center;gap:8px;flex:none}',
    ].join('');

    /**
     * Read the same-origin bridge descriptor.
     * @returns `{ port, token }`, or `null` while the control service is absent.
     * The endpoint can answer with the SPA document (HTTP 200 non-JSON), so both
     * the HTTP status and the payload shape are checked; nothing throws.
     */
    async function readBridge() {
      let payload;
      try {
        const response = await fetch(BRIDGE_PATH, { cache: 'no-store', credentials: 'omit' });
        if (!response.ok) return null;
        payload = await response.json();
      } catch {
        return null;
      }
      if (payload === null || typeof payload !== 'object') return null;
      const port = Number(payload.port);
      const token = typeof payload.token === 'string' ? payload.token.trim() : '';
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || token === '') return null;
      return { port, token };
    }

    /** One authenticated control-service request (cross-port CORS; the App allows it). */
    function controlFetch(bridge, path, init) {
      const hasBody = init !== undefined && init.body !== undefined;
      const headers = { 'X-DSHAGO-TOKEN': bridge.token };
      if (hasBody) headers['content-type'] = 'application/json';
      return fetch(`http://127.0.0.1:${bridge.port}${path}`, {
        cache: 'no-store',
        credentials: 'omit',
        ...init,
        headers,
      });
    }

    /** Read `/status`; a non-200 is an operational error, not "service absent". */
    async function readStatus(bridge) {
      const response = await controlFetch(bridge, '/status');
      if (!response.ok) throw new Error(`status HTTP ${response.status}`);
      const snapshot = await response.json();
      if (snapshot === null || typeof snapshot !== 'object') throw new Error('status: invalid payload');
      return snapshot;
    }

    /** Ask the control service to run one command (202 accepted). */
    async function sendCommand(bridge, path) {
      const response = await controlFetch(bridge, path, {
        method: 'POST',
        body: JSON.stringify({ targets: TARGETS }),
      });
      if (!response.ok) throw new Error(`${path} HTTP ${response.status}`);
      try {
        return await response.json();
      } catch {
        return { accepted: true };
      }
    }

    /** True when either the runtime or the kernel reports an available update. */
    function updatesAvailable(snapshot) {
      return snapshot !== null
        && (snapshot.runtimeUpdateAvailable === true || snapshot.kernelUpdateAvailable === true);
    }

    /** Non-empty display text or `undefined`. */
    function textOf(value) {
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
    }

    /**
     * The "DSH AGO (Android)" row inside the official updates group.
     * @param props.t - framework translate seat of `NS` (registration declares `locale`).
     */
    function AndroidUpdatesRow({ t }) {
      /** `undefined` = probing, `null` = control service absent, else `{ port, token }`. */
      const [bridge, setBridge] = useState(undefined);
      const [snapshot, setSnapshot] = useState(null);
      /** 'idle' | 'checking' | 'applying' */
      const [phase, setPhase] = useState('idle');
      /** A check finished, so the primary button now offers update / up to date. */
      const [checked, setChecked] = useState(false);
      const [notice, setNotice] = useState(null);

      const alive = useRef(true);
      const timer = useRef(null);

      const stopPolling = useCallback(() => {
        if (timer.current !== null) {
          clearInterval(timer.current);
          timer.current = null;
        }
      }, []);

      // One mount-time read only: the descriptor plus a single `/status`. No
      // operation is ever started from here.
      useEffect(() => {
        alive.current = true;
        let disposed = false;
        (async () => {
          const found = await readBridge();
          if (disposed || !alive.current) return;
          if (found === null) {
            setBridge(null);
            return;
          }
          setBridge(found);
          try {
            const first = await readStatus(found);
            if (disposed || !alive.current) return;
            setSnapshot(first);
            // A failure recorded by the control service (e.g. the previous
            // update attempt) is worth showing as soon as the row appears.
            const lastFailure = textOf(first.error);
            if (lastFailure !== undefined) setNotice({ tone: 'error', text: lastFailure });
          } catch {
            // Descriptor present but unusable: treat as not-ready rather than failing the row.
            if (!disposed && alive.current) setBridge(null);
          }
        })();
        return () => {
          disposed = true;
          alive.current = false;
          stopPolling();
        };
      }, [stopPolling]);

      /**
       * Poll `/status` every second until the operation settles, then swap the
       * button and render the result. The interval is owned by `timer` so the
       * unmount cleanup can always clear it.
       * @param activeBridge - resolved bridge descriptor.
       * @param mode - 'check' or 'apply'.
       * @param runtimeBefore - runtime version captured before an apply.
       */
      const pollUntilSettled = useCallback((activeBridge, mode, runtimeBefore) => {
        stopPolling();
        const startedAt = Date.now();
        let sawBusy = false;
        let idleTicks = 0;
        let ticking = false;

        const settle = (outcome, detail, next) => {
          if (timer.current !== null) {
            clearInterval(timer.current);
            timer.current = null;
          }
          if (!alive.current) return;
          setPhase('idle');
          if (outcome === 'error') {
            setNotice({ tone: 'error', text: detail });
            return;
          }
          if (outcome === 'timeout') {
            setNotice({ tone: 'error', text: t('timeout') });
            return;
          }
          if (outcome === 'restart') {
            // An apply whose control service stopped answering: the node restart
            // already happened, so point at the refresh rather than at the error.
            setNotice({ tone: 'info', text: `${t('refreshHint')}${detail === undefined ? '' : ` ${detail}`}` });
            return;
          }
          // A finished check with nothing to update is the resting state: the
          // row goes back to idle (button 检查更新) instead of showing a custom
          // "up to date" label.
          if (mode === 'check') {
            const hasUpdate = updatesAvailable(next);
            setChecked(hasUpdate);
            if (hasUpdate) setNotice(null);
            return;
          }
          setChecked(updatesAvailable(next));
          const runtimeChanged = runtimeBefore !== undefined
            && next !== null
            && textOf(next.runtime) !== undefined
            && textOf(next.runtime) !== runtimeBefore;
          setNotice({
            tone: 'success',
            text: runtimeChanged ? `${t('applyDone')} ${t('refreshHint')}` : t('applyDone'),
          });
        };

        const tick = async () => {
          if (!alive.current) {
            stopPolling();
            return;
          }
          if (ticking) return;
          ticking = true;
          let next;
          try {
            next = await readStatus(activeBridge);
          } catch (error) {
            if (mode === 'apply') {
              settle('restart', error instanceof Error ? error.message : undefined);
            } else {
              settle('error', error instanceof Error ? error.message : String(error));
            }
            return;
          } finally {
            ticking = false;
          }
          if (!alive.current) return;
          setSnapshot(next);
          if (textOf(next.error) !== undefined) {
            settle('error', textOf(next.error));
            return;
          }
          if (next.busy === true) {
            sawBusy = true;
            idleTicks = 0;
          } else {
            idleTicks += 1;
          }
          // `percent === 100 && !busy` without ever seeing a busy frame means the
          // operation already finished between the POST and this first poll.
          const alreadyFinished = next.busy !== true && next.percent === 100;
          const settled = sawBusy
            ? idleTicks >= 1
            : alreadyFinished || idleTicks >= NO_BUSY_GRACE_TICKS;
          if (settled) {
            settle('done', undefined, next);
            return;
          }
          if (Date.now() - startedAt > POLL_TIMEOUT_MS) settle('timeout');
        };

        timer.current = setInterval(tick, POLL_INTERVAL_MS);
      }, [stopPolling, t]);

      const runCheck = useCallback(async (activeBridge) => {
        setPhase('checking');
        setNotice(null);
        try {
          await sendCommand(activeBridge, '/check');
        } catch (error) {
          if (!alive.current) return;
          setPhase('idle');
          setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
          return;
        }
        if (!alive.current) return;
        pollUntilSettled(activeBridge, 'check', undefined);
      }, [pollUntilSettled]);

      const runApply = useCallback(async (activeBridge) => {
        const runtimeBefore = snapshot !== null ? textOf(snapshot.runtime) : undefined;
        setPhase('applying');
        setNotice(null);
        try {
          await sendCommand(activeBridge, '/apply');
        } catch (error) {
          if (!alive.current) return;
          setPhase('idle');
          setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
          return;
        }
        if (!alive.current) return;
        pollUntilSettled(activeBridge, 'apply', runtimeBefore);
      }, [pollUntilSettled, snapshot]);

      const busy = phase !== 'idle';
      const available = updatesAvailable(snapshot);
      const ready = bridge !== undefined && bridge !== null;

      /** The single primary action; a click is the only way an operation starts. */
      const onPrimaryClick = useCallback(async () => {
        if (busy) return;
        let activeBridge = bridge;
        if (activeBridge === undefined || activeBridge === null) {
          activeBridge = await readBridge();
          if (!alive.current) return;
          setBridge(activeBridge);
          if (activeBridge === null) {
            setNotice({ tone: 'error', text: t('unavailableHint') });
            return;
          }
          try {
            const first = await readStatus(activeBridge);
            if (alive.current) setSnapshot(first);
          } catch {
            // Keep going: the command call below reports the real failure.
          }
          if (!alive.current) return;
        }
        if (checked && available) await runApply(activeBridge);
        else await runCheck(activeBridge);
      }, [available, bridge, busy, checked, runApply, runCheck, t]);

      const label = phase === 'checking'
        ? t('checking')
        : phase === 'applying'
          ? t('applying')
          : checked && available ? t('apply') : t('check');
      const variant = checked && available ? 'primary' : 'outline';
      const tooltip = !ready
        ? t('tooltipUnavailable')
        : checked && available ? t('tooltipApply') : t('tooltipCheck');

      let subtitle;
      if (!ready) subtitle = t('unavailable');
      else if (snapshot === null) subtitle = t('loading');
      else {
        subtitle = t('subtitle', {
          runtime: textOf(snapshot.runtime) ?? '—',
          kernel: textOf(snapshot.kernel) ?? '—',
        });
      }

      // `idle` is the resting stage, so it reads as "no stage yet" until the
      // first poll after a click reports the real one.
      const stage = snapshot !== null ? textOf(snapshot.stage) : undefined;
      // Only a live `busy` frame describes work in progress; the stage text a
      // finished operation leaves behind (检查完成 / 已是最新（…）) must not
      // surface as progress.
      const activeStage = snapshot !== null && snapshot.busy === true
        && stage !== undefined && stage !== 'idle' ? stage : undefined;
      const percent = snapshot !== null
        && typeof snapshot.percent === 'number'
        && Number.isFinite(snapshot.percent)
        ? Math.max(0, Math.min(100, Math.round(snapshot.percent)))
        : null;
      const progressText = activeStage !== undefined
        ? t('progress', { stage: activeStage, percent: percent === null ? 0 : percent })
        : t('working');
      const progress = busy ? h('div', { className: 'dshago-au-progress', role: 'status', 'aria-live': 'polite' }, [
        h('div', { key: 'text', className: 'dshago-au-progress-text' }, progressText),
        h('div', { key: 'track', className: 'dshago-au-track' },
          h('div', { className: 'dshago-au-fill', style: { width: `${percent === null ? 0 : percent}%` } })),
      ]) : null;

      const noticeNode = notice === null ? null : h('div', {
        className: `dshago-au-notice dshago-au-notice-${notice.tone}`,
        role: notice.tone === 'error' ? 'alert' : 'status',
        'aria-live': notice.tone === 'error' ? undefined : 'polite',
      }, notice.text);

      return h(React.Fragment, null,
        h('style', { key: 'css' }, CSS),
        h('div', { key: 'row', className: 'dshago-au-row' }, [
          h('div', { key: 'text', className: 'dshago-au-text' }, [
            h('div', { key: 'title', className: 'dshago-au-title' }, t('title')),
            h('div', { key: 'subtitle', className: 'dshago-au-subtitle' }, subtitle),
            progress,
            noticeNode,
          ]),
          h('div', { key: 'control', className: 'dshago-au-control' },
            h(primitives.Tooltip, { label: tooltip },
              h(primitives.Button, {
                variant,
                size: 'md',
                disabled: busy,
                onClick: onPrimaryClick,
              }, label))),
        ]));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, LOCALE),
          'dshago-updates: settings row dictionaries',
        );
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'dshago-android',
          order: 50,
          locale: NS,
        }, AndroidUpdatesRow));
      },
    };
  },
});
