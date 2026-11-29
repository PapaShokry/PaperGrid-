'use strict';
/** Application start. */

// ---------------- start ----------------
function startApp() {
  const lists = document.createElement('div');
  lists.id = 'datalistHost';
  document.body.appendChild(lists);
  boot().catch((err) => {
    const wrap = document.createElement('div');
    wrap.className = 'empty';
    wrap.innerHTML = '<h2>PaperGrid could not load</h2><p>' + esc(err.message) + '</p>';
    document.body.innerHTML = '';
    document.body.appendChild(wrap);
  });
}

window.addEventListener('error', (event) => {
  try { toast('Page error: ' + (event.message || 'unknown'), 'error'); } catch (e) { /* ignore */ }
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startApp);
else startApp();
