/* dsh-shield client: settings section 「回收站」 */
window.__ModuleLoader__.load({ id: 'dsh-shield', factory: (require) => {
  var module = { exports: {} };
  var exports = module.exports;
  (function (exports, module) {
    'use strict';

    var react = require('react');
    var h = react.createElement;

    var CSS = [
      '.shield-section{display:flex;flex-direction:column;gap:12px;padding:4px 2px;font-size:13px;}',
      '.shield-card{border:1px solid rgba(140,190,245,.25);border-radius:12px;padding:12px;}',
      '.shield-card h4{margin:0 0 8px;font-size:13px;font-weight:600;}',
      '.shield-table{width:100%;border-collapse:collapse;font-size:12px;}',
      '.shield-table th{text-align:left;padding:5px 8px;border-bottom:1px solid rgba(140,190,245,.2);opacity:.75;}',
      '.shield-table td{padding:5px 8px;border-bottom:1px solid rgba(140,190,245,.12);word-break:break-all;}',
      '.shield-btn{border:1px solid rgba(140,190,245,.4);background:rgba(255,255,255,.08);color:inherit;border-radius:8px;padding:4px 10px;cursor:pointer;font-size:12px;margin-right:6px;}',
      '.shield-btn:hover{background:rgba(255,255,255,.16);}',
      '.shield-btn.warn{background:rgba(224,80,90,.75);border-color:transparent;color:#fff;}',
      '.shield-btn.primary{background:#3b82f6;border-color:transparent;color:#fff;}',
      '.shield-empty{opacity:.55;font-size:12px;}',
      '@media (max-width:700px){.shield-table{display:block;overflow-x:auto;}}',
    ].join('');

    function json(url, opts) {
      return fetch(url, Object.assign({ headers: { accept: 'application/json' } }, opts || {})).then(function (r) { return r.json(); });
    }

    function TrashSection() {
      var en = react.useState([]); var entries = en[0], setEntries = en[1];
      var bs = react.useState(false); var busy = bs[0], setBusy = bs[1];
      var ms = react.useState(''); var msg = ms[0], setMsg = ms[1];

      var refresh = function () {
        json('/api/dsh-shield/trash').then(function (j) { setEntries((j && j.entries) || []); }).catch(function () { setEntries([]); });
      };
      react.useEffect(function () { refresh(); }, []);

      var act = function (a, id) {
        if (busy) return;
        if (a === 'purge' && !window.confirm('永久删除该条目？不可恢复。')) return;
        if (a === 'empty' && !window.confirm('清空整个回收站？不可恢复。')) return;
        setBusy(true); setMsg('');
        json('/api/dsh-shield/trash/' + a, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: id || null }) })
          .then(function (j) {
            setBusy(false);
            if (j && j.ok) { setMsg(a === 'restore' ? '已恢复到原位置' : '完成'); refresh(); }
            else setMsg((j && j.error) || '失败');
          })
          .catch(function (e) { setBusy(false); setMsg(String(e && e.message || e)); });
      };

      return h('div', { className: 'shield-section' },
        h('div', { className: 'shield-card' },
          h('h4', null, '回收站（删除的目录都在这，可恢复）'),
          entries.length === 0
            ? h('div', { className: 'shield-empty' }, '回收站是空的')
            : h('table', { className: 'shield-table' },
                h('thead', null, h('tr', null, h('th', null, '名称'), h('th', null, '入站时间'), h('th', null, '原路径'), h('th', null, ''))),
                h('tbody', null, entries.map(function (e) {
                  return h('tr', { key: e.id },
                    h('td', null, e.id),
                    h('td', null, String(e.movedAt).slice(0, 19).replace('T', ' ')),
                    h('td', null, e.original || '—'),
                    h('td', null,
                      h('button', { type: 'button', className: 'shield-btn', onClick: function () { act('restore', e.id); } }, '恢复'),
                      h('button', { type: 'button', className: 'shield-btn warn', onClick: function () { act('purge', e.id); } }, '删除')));
                }))),
          entries.length > 0 ? h('button', { type: 'button', className: 'shield-btn warn', disabled: busy, onClick: function () { act('empty'); } }, '清空回收站') : null,
          msg ? h('span', { className: 'shield-empty', style: { marginLeft: 8 } }, msg) : null));
    }

    exports.name = 'dsh-shield';
    exports.inject = ['slots'];

    exports.apply = function (ctx) {
      try {
        ctx.effect(function () {
          var style = document.createElement('style');
          style.textContent = CSS;
          document.head.append(style);
          return function () { style.remove(); };
        }, 'dsh-shield: section css');
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'dsh-shield',
            order: 95,
            label: function () { return '回收站'; },
            inject: function () { return {}; },
          }, function () { return h(TrashSection, null); });
        });
      } catch (e) {
        if (typeof console !== 'undefined' && console.error) console.error('[dsh-shield client]', e);
      }
    };
  })(module.exports, module);
  return module.exports;
}});
