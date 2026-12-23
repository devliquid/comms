// Themes: built-in looks, your own colours, font, text size, spacing and roundness, plus your own CSS.
// Everything stays on this device (and in the desktop app's backup of settings).
'use strict';
const Theme = (() => {
  const VARS = [
    ['bg0', 'Window background'], ['bg1', 'Side panels'], ['bg2', 'Message area and boxes'], ['bg3', 'Hover and selected'], ['bg4', 'Scrollbars and borders, strong'],
    ['line', 'Lines'], ['text', 'Text'], ['dim', 'Quiet text'], ['faint', 'Faint text'],
    ['accent', 'Accent'], ['warm', 'Mentions and highlights'], ['danger', 'Warnings'], ['ok', 'Online'],
  ];
  const DARK = { bg0: '#0d1117', bg1: '#121821', bg2: '#18202b', bg3: '#212b38', bg4: '#2b3746', line: '#263140', text: '#e6edf3', dim: '#93a1b1', faint: '#627083', accent: '#1db99a', warm: '#f0b44c', danger: '#e5534b', ok: '#3fb950' };
  const LIGHT = { bg0: '#e9edf2', bg1: '#f3f5f8', bg2: '#ffffff', bg3: '#eef1f5', bg4: '#dde3ea', line: '#d4dbe3', text: '#1b232c', dim: '#56636f', faint: '#8693a0', accent: '#13967c', warm: '#c98a16', danger: '#d1433b', ok: '#2f9e44' };
  // Panel: the Devliquid look (near-black glass, cyan lines, cut corners). The standard look since 0.1.23.
  const PANEL = { bg0: '#060a10', bg1: '#0a111a', bg2: '#070d14', bg3: '#0f1d29', bg4: '#173a4f', line: '#16364a', text: '#cfe9f5', dim: '#7a9db2', faint: '#4f6d80', accent: '#27e1ff', warm: '#ffb347', danger: '#ff3b4e', ok: '#2bff88' };
  const PRESETS = {
    panel: { name: 'Panel', base: 'dark', colors: PANEL },
    dark: { name: 'Dark', base: 'dark', colors: DARK },
    light: { name: 'Light', base: 'light', colors: LIGHT },
    midnight: { name: 'Midnight', base: 'dark', colors: { ...DARK, bg0: '#0b0d1a', bg1: '#10142a', bg2: '#151a35', bg3: '#1f2648', bg4: '#2a3260', line: '#232a4f', dim: '#9aa3c7', faint: '#646d96', accent: '#8b7cf6', warm: '#f5b971' } },
    forest: { name: 'Forest', base: 'dark', colors: { ...DARK, bg0: '#0c130f', bg1: '#111a14', bg2: '#16221a', bg3: '#1f2f24', bg4: '#2a3d30', line: '#22332a', text: '#e4efe6', dim: '#9cb3a2', faint: '#667d6c', accent: '#6cc24a', warm: '#e8c15a' } },
    ember: { name: 'Ember', base: 'dark', colors: { ...DARK, bg0: '#140d0b', bg1: '#1b1210', bg2: '#231815', bg3: '#33221c', bg4: '#442e26', line: '#3a2720', text: '#f3e8e3', dim: '#bfa69b', faint: '#85695e', accent: '#ff7a3d', warm: '#ffcf5c' } },
    paper: { name: 'Paper', base: 'light', colors: { ...LIGHT, bg0: '#ece4d4', bg1: '#f4eee2', bg2: '#fbf8f1', bg3: '#efe7d8', bg4: '#ddd2bd', line: '#dcd0ba', text: '#2b2418', dim: '#6b604c', faint: '#9a8e77', accent: '#b5562d', warm: '#b07d12' } },
    contrast: { name: 'High contrast', base: 'dark', colors: { ...DARK, bg0: '#000000', bg1: '#000000', bg2: '#0a0a0a', bg3: '#262626', bg4: '#5c5c5c', line: '#8a8a8a', text: '#ffffff', dim: '#e0e0e0', faint: '#bdbdbd', accent: '#00e5ff', warm: '#ffd400', danger: '#ff5c5c', ok: '#3dff6a' } },
  };
  const FONTS = {
    system: ['System', ''],
    rounded: ['Rounded', '"Nunito", "Varela Round", "Arial Rounded MT Bold", "Segoe UI", system-ui, sans-serif'],
    serif: ['Serif', 'Georgia, "Iowan Old Style", "Noto Serif", "DejaVu Serif", serif'],
    mono: ['Monospace', '"Cascadia Code", Consolas, "DejaVu Sans Mono", monospace'],
    dyslexic: ['Easy reading', '"OpenDyslexic", "Comic Sans MS", "Verdana", sans-serif'],
  };
  const DEFAULT = { preset: 'panel', base: 'dark', colors: {}, font: 'system', customFont: '', scale: 100, density: 'cozy', radius: 10, css: '' };

  function get() {
    let t = store.get('lookV2', null);
    if (!t) t = store.get('theme') === 'light' ? { ...DEFAULT, preset: 'light', base: 'light' } : { ...DEFAULT };
    // Once: whoever still had the plain old Dark look (nothing of their own in it) gets the new Panel look.
    // Picking Dark again in Appearance keeps Dark from then on.
    else if (!store.get('panelOnce', false)) {
      store.set('panelOnce', true);
      if (t.preset === 'dark' && !Object.keys(t.colors || {}).length && !t.css) { t = { ...t, preset: 'panel' }; store.set('lookV2', t); }
    }
    return { ...DEFAULT, ...t, colors: { ...(t.colors || {}) } };
  }
  function colorsOf(t) { return { ...(PRESETS[t.preset] || PRESETS[t.base] || PRESETS.dark).colors, ...t.colors }; }
  function lum(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return 0.5;
    const n = parseInt(m[1], 16), c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function darker(hex, k) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return hex;
    const n = parseInt(m[1], 16);
    return '#' + [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v * k).toString(16).padStart(2, '0')).join('');
  }
  function apply(t = get()) {
    const root = document.documentElement, c = colorsOf(t);
    root.classList.toggle('light', t.base === 'light');
    root.classList.toggle('look-panel', t.preset === 'panel');
    for (const [k] of VARS) root.style.setProperty('--' + k, c[k]);
    root.style.setProperty('--accent2', darker(c.accent, 0.8));
    root.style.setProperty('--on-accent', lum(c.accent) > 0.35 ? '#05130f' : '#ffffff');
    root.style.setProperty('--radius', (t.preset === 'panel' && +t.radius === 10 ? 3 : (+t.radius || 0)) + 'px'); // the Panel look has small corners unless you moved the slider
    const font = t.font === 'custom' ? t.customFont : (FONTS[t.font] || FONTS.system)[1];
    if (font) root.style.setProperty('--font', font); else root.style.removeProperty('--font');
    root.style.setProperty('color-scheme', t.base === 'light' ? 'light' : 'dark');
    document.body && document.body.classList.toggle('compact', t.density === 'compact');
    root.style.zoom = (+t.scale || 100) === 100 ? '' : String((+t.scale) / 100);
    let st = document.getElementById('user-css');
    if (!st) { st = document.createElement('style'); st.id = 'user-css'; document.head.appendChild(st); }
    st.textContent = t.css || '';
  }
  function save(t) { store.set('panelOnce', true); store.set('lookV2', t); store.set('theme', t.base); apply(t); }
  function exportJson(t = get()) { return JSON.stringify({ comms_theme: 1, base: t.base, preset: t.preset, colors: colorsOf(t), font: t.font, customFont: t.customFont, scale: t.scale, density: t.density, radius: t.radius, css: t.css }, null, 2); }
  function importJson(text) {
    const v = JSON.parse(text);
    if (!v || v.comms_theme !== 1) throw new Error('That is not a comms theme file');
    const colors = {};
    for (const [k] of VARS) if (typeof v.colors?.[k] === 'string' && /^#[0-9a-f]{6}$/i.test(v.colors[k])) colors[k] = v.colors[k];
    return { ...DEFAULT, preset: PRESETS[v.preset] ? v.preset : (v.base === 'light' ? 'light' : 'dark'), base: v.base === 'light' ? 'light' : 'dark', colors, font: FONTS[v.font] || v.font === 'custom' ? v.font : 'system', customFont: String(v.customFont || '').slice(0, 200),
      scale: Math.min(150, Math.max(75, +v.scale || 100)), density: v.density === 'compact' ? 'compact' : 'cozy', radius: Math.min(20, Math.max(0, +v.radius || 0)), css: String(v.css || '').slice(0, 50000) };
  }

  // The Appearance page of Settings.
  function editor(sec) {
    let t = get();
    const c = colorsOf(t);
    sec.innerHTML = `<label>Look</label><div class="presets">${Object.entries(PRESETS).map(([k, p]) => `<button class="preset ${t.preset === k && !Object.keys(t.colors).length ? 'on' : ''}" data-preset="${k}" title="${p.name}"><span style="background:${p.colors.bg1}"><i style="background:${p.colors.accent}"></i><i style="background:${p.colors.text}"></i></span>${p.name}</button>`).join('')}</div>
      <details class="theme-colors" ${Object.keys(t.colors).length ? 'open' : ''}><summary>Your own colours</summary><div class="colors">${VARS.map(([k, label]) => `<label class="color"><input type="color" data-var="${k}" value="${c[k]}"> ${label}</label>`).join('')}</div></details>
      <div class="grid2"><div><label>Font</label><select id="th-font">${Object.entries(FONTS).map(([k, f]) => `<option value="${k}" ${t.font === k ? 'selected' : ''}>${f[0]}</option>`).join('')}<option value="custom" ${t.font === 'custom' ? 'selected' : ''}>Another font…</option></select>
        <input id="th-cfont" placeholder="Font name, as installed on this device" value="${esc(t.customFont)}" style="margin-top:6px;${t.font === 'custom' ? '' : 'display:none'}"></div>
      <div><label>Spacing</label><select id="th-density"><option value="cozy">Comfortable</option><option value="compact" ${t.density === 'compact' ? 'selected' : ''}>Compact</option></select></div>
      <div><label>Size <span class="faint" id="th-scale-v">${t.scale}%</span></label><input type="range" id="th-scale" min="75" max="150" step="5" value="${t.scale}"></div>
      <div><label>Corners <span class="faint" id="th-radius-v">${t.radius}px</span></label><input type="range" id="th-radius" min="0" max="20" value="${t.radius}"></div></div>
      <label>Your own CSS <span class="faint">(applies to this device only; for example <code>.msg .author { color: hotpink }</code>)</span></label>
      <textarea id="th-css" class="mono" rows="6" spellcheck="false" placeholder="/* changes show as you type */">${esc(t.css)}</textarea>
      <div class="row" style="margin-top:10px;gap:6px;flex-wrap:wrap"><button id="th-export">Save theme file</button><button id="th-copy">Copy theme</button><button id="th-import">Load theme file</button><button id="th-paste">Paste theme</button><span class="grow"></span><button class="ghost" id="th-reset">Back to the standard look</button></div>
      <input type="file" id="th-file" accept=".json,application/json" hidden>
      <label class="check" style="margin-top:14px"><input type="checkbox" id="l-n" ${store.get('notify', true) ? 'checked' : ''}> Desktop notifications for private messages and mentions</label>`;
    const upd = (patch) => { t = { ...t, ...patch }; save(t); };
    const redraw = () => editor(sec);
    sec.querySelectorAll('[data-preset]').forEach((b) => (b.onclick = () => { const p = PRESETS[b.dataset.preset]; t = { ...t, preset: b.dataset.preset, base: p.base, colors: {} }; save(t); redraw(); }));
    sec.querySelectorAll('[data-var]').forEach((i) => (i.oninput = () => { t.colors = { ...t.colors, [i.dataset.var]: i.value }; save(t); sec.querySelectorAll('.preset.on').forEach((x) => x.classList.remove('on')); }));
    $('#th-font').onchange = (e) => { $('#th-cfont').style.display = e.target.value === 'custom' ? '' : 'none'; upd({ font: e.target.value }); };
    $('#th-cfont').oninput = (e) => upd({ customFont: e.target.value.replace(/[;{}<>]/g, '') });
    $('#th-density').onchange = (e) => upd({ density: e.target.value });
    $('#th-scale').onchange = (e) => upd({ scale: +e.target.value });
    $('#th-scale').oninput = (e) => ($('#th-scale-v').textContent = e.target.value + '%');
    $('#th-radius').oninput = (e) => { $('#th-radius-v').textContent = e.target.value + 'px'; upd({ radius: +e.target.value }); };
    let tm; $('#th-css').oninput = (e) => { clearTimeout(tm); tm = setTimeout(() => upd({ css: e.target.value }), 200); };
    $('#th-export').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([exportJson(t)], { type: 'application/json' })); a.download = 'comms-theme.json'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
    $('#th-copy').onclick = async () => { try { await navigator.clipboard.writeText(exportJson(t)); toast('Theme copied. Paste it in a message so friends can use it.'); } catch (e) { toast('Could not copy', true); } };
    const load = (text) => { try { t = importJson(text); save(t); redraw(); toast('Theme loaded'); } catch (e) { toast(e.message || 'That is not a comms theme', true); } };
    $('#th-import').onclick = () => $('#th-file').click();
    $('#th-file').onchange = async (e) => { const f = e.target.files[0]; if (f) load(await f.text()); };
    $('#th-paste').onclick = async () => { let text = ''; try { text = await navigator.clipboard.readText(); } catch (e) {} if (!text) { const v = await ask('Paste a theme', [{ id: 't', label: 'Theme text', value: '' }], 'Load'); text = v ? v.t : ''; } if (text) load(text); };
    $('#th-reset').onclick = () => { if (!confirm('Go back to the standard Panel look and remove your own colours and CSS?')) return; t = { ...DEFAULT }; save(t); redraw(); };
    $('#l-n').onchange = (e) => { store.set('notify', e.target.checked); if (e.target.checked && 'Notification' in window) Notification.requestPermission(); };
  }
  return { get, apply, save, editor, exportJson, importJson, PRESETS };
})();
