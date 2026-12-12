/** Client half: 官方设置页「Linux 环境」状态行（同源 /__dshago/linux）。 */
window.__ModuleLoader__.load({
  id: '@dshago/dshago-linux',
  factory(require) {
    const React = require('react');
    const { useEffect, useState } = React;
    const h = React.createElement;
    const SLOT = 'settings.general.group.display.item';
    const PATH = '/__dshago/linux';
    /** 控制面票据：App 注入的 `?ctrl=`，用于反代的 /__dshago/* 鉴权。 */
    const ctrlHeaders = () => {
      try {
        const ticket = new URLSearchParams(window.location.search).get('ctrl');
        return ticket ? { 'x-dshago-ctrl': ticket } : {};
      } catch (error) {
        return {};
      }
    };
    const CSS = [
      '.dshago-lx-row{display:flex;align-items:center;gap:16px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.dshago-lx-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0}',
      '.dshago-lx-title{color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}',
      '.dshago-lx-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.dshago-lx-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}',
      '.dshago-lx-btn{flex:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 12px;font-size:13px}',
    ].join('');

    function LinuxRow() {
      const [st, setSt] = useState(null);
      const [msg, setMsg] = useState(null);
      useEffect(() => {
        let alive = true;
        fetch(PATH, { headers: ctrlHeaders() }).then((r) => r.json()).then((d) => { if (alive) setSt(d); }).catch(() => { if (alive) setSt({ ok: false }); });
        return () => { alive = false; };
      }, []);
      const reset = () => {
        fetch(PATH, { method: 'POST', headers: ctrlHeaders() }).then((r) => r.json()).then(() => setMsg('已重置，下次启动 App 会重新解压')).catch(() => setMsg('重置失败'));
      };
      const desc = st === null ? '读取中…' : st.ready ? `已就绪（payload v${st.version || '?'}）` : '未就绪（启动 App 会自动解压）';
      return h(React.Fragment, null,
        h('style', { key: 'css' }, CSS),
        h('div', { key: 'row', className: 'dshago-lx-row', role: 'group', 'aria-label': 'Linux 环境' }, [
          h('div', { key: 'text', className: 'dshago-lx-text' }, [
            h('div', { key: 'title', className: 'dshago-lx-title' }, 'Linux 环境'),
            h('div', { key: 'desc', className: 'dshago-lx-desc' }, desc),
            msg === null ? null : h('div', { key: 'hint', className: 'dshago-lx-hint' }, msg),
          ]),
          h('button', { key: 'btn', className: 'dshago-lx-btn', onClick: reset }, '重置'),
        ]));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: 'dshago-linux', order: 6 }, LinuxRow));
      },
    };
  },
});
