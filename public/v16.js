// PaperGrid 1.6: theme picker (Ember / Paper / Slate Pro). Choice is saved in settings and kept in localStorage for instant paint.
(function () {
  'use strict';
  var SKINS = [
    { id: 'ember', name: 'Ember', d: 'Dark or light glass with a red accent. The default.' },
    { id: 'paper', name: 'Paper', d: 'Warm cream with serif headings. Easy on the eyes.' },
    { id: 'slate', name: 'Slate Pro', d: 'Flat blue, navy sidebar, denser rows.' }
  ];
  var root = document.documentElement;
  function get() { try { return localStorage.getItem('pg_skin'); } catch (e) { return null; } }
  function apply(id, save) {
    if (!SKINS.some(function (s) { return s.id === id; })) id = 'ember';
    root.dataset.skin = id;
    if (id !== 'ember') root.dataset.theme = 'light';
    try { localStorage.setItem('pg_skin', id); } catch (e) { /* ignore */ }
    if (save) {
      fetch('/api/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(id === 'ember' ? { skin: id } : { skin: id, theme: 'light' }) }).catch(function () {});
    }
  }
  var q = new URLSearchParams(location.search).get('skin');
  apply(q || get() || 'ember', false);

  function openPicker() {
    var rootEl = document.getElementById('modalRoot');
    if (!rootEl) return;
    var cur = root.dataset.skin || 'ember';
    rootEl.innerHTML = '<div class="modal-backdrop" id="skinBackdrop"><div class="modal" role="dialog" aria-label="Appearance"><div class="modal-head"><h3>Appearance</h3><button class="icon-btn" id="skinClose" aria-label="Close">&times;</button></div><div class="modal-body"><div class="skin-grid">' +
      SKINS.map(function (s) {
        return '<button class="skin-card' + (s.id === cur ? ' on' : '') + '" data-skin="' + s.id + '" aria-pressed="' + (s.id === cur) + '"><div class="skin-prev ' + s.id + '"><i></i><i><u style="width:70%"></u><u style="width:90%"></u><u style="width:55%"></u></i></div><b>' + s.name + '</b><span class="d">' + s.d + '</span></button>';
      }).join('') + '</div><div class="skin-note">Ember also has a light and dark mode (moon button). Paper and Slate Pro are light looks.</div></div></div></div>';
    function close() { rootEl.innerHTML = ''; document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    rootEl.querySelector('#skinClose').addEventListener('click', close);
    rootEl.querySelector('#skinBackdrop').addEventListener('mousedown', function (e) { if (e.target.id === 'skinBackdrop') close(); });
    rootEl.querySelectorAll('.skin-card').forEach(function (b) {
      b.addEventListener('click', function () { apply(b.dataset.skin, true); close(); openPicker(); });
    });
  }

  function mount() {
    var foot = document.querySelector('.side-foot');
    if (foot && !document.getElementById('skinBtn')) {
      var b = document.createElement('button');
      b.className = 'icon-btn'; b.id = 'skinBtn'; b.title = 'Appearance'; b.setAttribute('aria-label', 'Appearance');
      b.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.4 0 2-.9 2-1.8 0-1.3-1.2-1.5-1.2-2.7 0-1 .8-1.7 1.9-1.7H17a3.5 3.5 0 0 0 3.5-3.5C20.5 6.7 16.7 3.5 12 3.5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><circle cx="8" cy="11" r="1.1" fill="currentColor"/><circle cx="11" cy="7.8" r="1.1" fill="currentColor"/><circle cx="15" cy="8.6" r="1.1" fill="currentColor"/></svg>';
      b.addEventListener('click', openPicker);
      foot.appendChild(b);
    }
  }
  // Once settings load: first run of 1.6 adopts Ember dark, later runs follow the saved skin.
  function sync() {
    fetch('/api/bootstrap').then(function (r) { return r.json(); }).then(function (bt) {
      var st = (bt && bt.settings) || {};
      if (!q && !get() && st.skin) apply(st.skin, false);
      var seen = false; try { seen = localStorage.getItem('pg_ui16') === '1'; } catch (e) { /* ignore */ }
      if (!seen) {
        try { localStorage.setItem('pg_ui16', '1'); } catch (e) { /* ignore */ }
        if (!q && (root.dataset.skin || 'ember') === 'ember') { root.dataset.theme = 'dark'; fetch('/api/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme: 'dark', skin: 'ember' }) }).catch(function () {}); }
      }
    }).catch(function () {});
  }
  function go() { mount(); sync(); if (new URLSearchParams(location.search).get('picker')) { root.dataset.still = '1'; setTimeout(openPicker, 300); } }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();
