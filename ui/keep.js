// Keeps what the page saves (accounts, sign-in details, settings). In the desktop app the
// window's storage belongs to the app's local address, so a copy also goes to the app's folder:
// if the page ever starts with nothing saved, that copy is put back before anything reads it.
'use strict';
(() => {
  const mine = (k) => typeof k === 'string' && k.startsWith('comms.');
  const has = () => { for (let i = 0; i < localStorage.length; i++) if (mine(localStorage.key(i))) return true; return false; };
  let app = false;
  if (location.protocol === 'http:' && /^127\.0\.0\.1:\d+$/.test(location.host)) try {
    const x = new XMLHttpRequest();
    x.open('GET', '/local/store', false); // before the other scripts read their settings
    x.send();
    app = x.status === 204 || (x.status === 200 && /json/.test(x.getResponseHeader('Content-Type') || ''));
    if (app && x.status === 200 && !has()) {
      const saved = JSON.parse(x.responseText);
      for (const [k, v] of Object.entries(saved)) if (mine(k) && typeof v === 'string') localStorage.setItem(k, v);
    }
  } catch (e) {}
  if (!app) return; // only the desktop app has a folder to copy to
  let timer = null;
  const backup = () => {
    timer = null;
    const all = {};
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (mine(k)) all[k] = localStorage.getItem(k); }
    fetch('/local/store', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(all), keepalive: true }).catch(() => {});
  };
  const later = (k) => { if (mine(k) && !timer) timer = setTimeout(backup, 400); };
  const set = Storage.prototype.setItem, del = Storage.prototype.removeItem;
  Storage.prototype.setItem = function (k, v) { set.call(this, k, v); if (this === localStorage) later(k); };
  Storage.prototype.removeItem = function (k) { del.call(this, k); if (this === localStorage) later(k); };
  addEventListener('pagehide', () => { if (timer) { clearTimeout(timer); backup(); } });
})();
