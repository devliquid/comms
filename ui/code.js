// Code blocks: finds the language, colours the code, and adds line numbers, Copy and (for web
// code) Run. Everything here is local; nothing is fetched.
'use strict';

const Code = (() => {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const words = (s) => new Set(s.split(' '));

  const C_LIKE = 'if else for while do switch case break continue return default goto try catch finally throw new delete this true false null void sizeof typeof static const struct enum union class public private protected virtual override namespace using template typename';
  const LANGS = {
    js: { name: 'JavaScript', line: '//', block: ['/*', '*/'], str: '"\'`', kw: words('const let var function return if else for while do switch case break continue new delete typeof instanceof in of class extends super this true false null undefined try catch finally throw async await yield import export from default static get set void NaN Infinity') },
    ts: { name: 'TypeScript', line: '//', block: ['/*', '*/'], str: '"\'`', kw: words('const let var function return if else for while do switch case break continue new delete typeof instanceof in of class extends super this true false null undefined try catch finally throw async await yield import export from default static get set void interface type enum implements private public protected readonly as keyof declare namespace abstract any string number boolean never unknown') },
    py: { name: 'Python', line: '#', str: '"\'', triple: true, kw: words('def class return if elif else for while in not and or is None True False try except finally raise with as import from pass break continue lambda yield global nonlocal assert del async await self print match case') },
    rs: { name: 'Rust', line: '//', block: ['/*', '*/'], str: '"', kw: words('fn let mut const static struct enum impl trait for in while loop if else match return break continue pub use mod crate self Self super where as ref move async await dyn unsafe extern type true false Some None Ok Err Box Vec String Option Result i8 i16 i32 i64 u8 u16 u32 u64 usize isize f32 f64 bool char str') },
    c: { name: 'C', line: '//', block: ['/*', '*/'], str: '"\'', pre: true, kw: words(C_LIKE + ' int long short char float double unsigned signed bool auto extern register volatile inline') },
    cpp: { name: 'C++', line: '//', block: ['/*', '*/'], str: '"\'', pre: true, kw: words(C_LIKE + ' int long short char float double unsigned signed bool auto extern inline std nullptr constexpr noexcept operator friend explicit mutable template using') },
    cs: { name: 'C#', line: '//', block: ['/*', '*/'], str: '"\'', kw: words(C_LIKE + ' int long short byte char float double decimal bool string object var void readonly sealed abstract interface async await get set value base is as in out ref params foreach lock event delegate internal partial record') },
    java: { name: 'Java', line: '//', block: ['/*', '*/'], str: '"\'', kw: words(C_LIKE + ' int long short byte char float double boolean void final abstract interface extends implements package import instanceof synchronized throws super var record') },
    kt: { name: 'Kotlin', line: '//', block: ['/*', '*/'], str: '"\'', kw: words('fun val var class object interface if else when for while do return break continue in is as null true false this super override open private public internal protected data sealed companion import package try catch finally throw suspend') },
    go: { name: 'Go', line: '//', block: ['/*', '*/'], str: '"\'`', kw: words('func package import var const type struct interface map chan go defer select if else for range switch case default break continue return true false nil make new len cap append string int int64 float64 bool error byte rune') },
    sh: { name: 'Shell', line: '#', str: '"\'', kw: words('if then else elif fi for while do done case esac in function return export local echo exit set unset source cd sudo apt git curl grep sed awk cat ls rm mkdir cp mv chmod') },
    ps: { name: 'PowerShell', line: '#', block: ['<#', '#>'], str: '"\'', ci: true, kw: words('function param if else elseif foreach for while do switch return break continue try catch finally throw begin process end in write-host write-output get-childitem set-location new-item remove-item get-content set-content where-object foreach-object select-object') },
    sql: { name: 'SQL', line: '--', block: ['/*', '*/'], str: '\'"', ci: true, kw: words('select from where and or not insert into values update set delete create table index view drop alter add column primary key foreign references join left right inner outer on group by order having limit offset as distinct null is in like between union all case when then else end count sum avg min max exists integer text real default unique') },
    lua: { name: 'Lua', line: '--', str: '"\'', kw: words('local function end if then else elseif for while do repeat until return break in and or not nil true false') },
    css: { name: 'CSS', block: ['/*', '*/'], str: '"\'', css: true, kw: words('') },
    json: { name: 'JSON', str: '"', json: true, kw: words('true false null') },
    yaml: { name: 'YAML', line: '#', str: '"\'', yaml: true, kw: words('true false null yes no on off') },
    toml: { name: 'TOML', line: '#', str: '"\'', yaml: true, kw: words('true false') },
    html: { name: 'HTML', markup: true },
    xml: { name: 'XML', markup: true },
    diff: { name: 'Diff', diff: true },
    text: { name: 'Text', plain: true },
  };
  const ALIAS = { javascript: 'js', jsx: 'js', mjs: 'js', node: 'js', typescript: 'ts', tsx: 'ts', python: 'py', py3: 'py', rust: 'rs', 'c++': 'cpp', cc: 'cpp', h: 'c', hpp: 'cpp', csharp: 'cs', 'c#': 'cs', kotlin: 'kt', golang: 'go', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', powershell: 'ps', ps1: 'ps', pwsh: 'ps', yml: 'yaml', htm: 'html', svg: 'xml', patch: 'diff', plain: 'text', txt: 'text', gcode: 'text', ini: 'toml' };

  function langOf(tag) { const t = (tag || '').toLowerCase(); return LANGS[t] ? t : ALIAS[t] || ''; }

  /** Guesses the language of code without a tag. */
  function detect(code) {
    const s = code.trim();
    if (!s) return 'text';
    if (/^[{[]/.test(s)) { try { JSON.parse(s); return 'json'; } catch (e) {} }
    if (/^(diff --git|---\s|\+\+\+\s|@@ )/m.test(s) && /^[+-]/m.test(s)) return 'diff';
    if (/^\s*<(!doctype|html|head|body|div|span|p|a|ul|table|svg|script|style)\b/i.test(s) || /<\/[a-z]+>\s*$/i.test(s)) return /<\?xml|xmlns=/.test(s) && !/<html/i.test(s) ? 'xml' : 'html';
    const score = { js: 0, ts: 0, py: 0, rs: 0, c: 0, cpp: 0, cs: 0, java: 0, go: 0, sh: 0, ps: 0, sql: 0, css: 0, yaml: 0, lua: 0, kt: 0 };
    const t = (re, k, n = 1) => { if (re.test(s)) score[k] += n; };
    t(/\b(const|let)\s+\w+\s*=/, 'js', 2); t(/=>/, 'js'); t(/\bfunction\s*\w*\s*\(/, 'js', 2); t(/console\.log|document\.|require\(|module\.exports|import .* from ['"]/, 'js', 3);
    t(/:\s*(string|number|boolean|any)\b|\binterface\s+\w+\s*{|\btype\s+\w+\s*=/, 'ts', 4);
    t(/^\s*def\s+\w+\(.*\)\s*:/m, 'py', 4); t(/^\s*(import|from)\s+\w+/m, 'py'); t(/:\s*$/m, 'py'); t(/\bprint\(|\bself\b|\belif\b|__name__/, 'py', 3);
    t(/\bfn\s+\w+\s*[<(]/, 'rs', 4); t(/\blet\s+mut\b|::|->|println!|\bimpl\b|&str|\bpub\s+fn\b/, 'rs', 2);
    t(/#include\s*</, 'c', 4); t(/\bprintf\(|\bmalloc\(|int\s+main\s*\(/, 'c', 2); t(/std::|cout\s*<<|#include\s*<(iostream|vector|string)>|template\s*</, 'cpp', 5);
    t(/\busing\s+System\b|\bnamespace\s+\w+|Console\.Write|\bpublic\s+(class|static|void|async)\b.*\{?/, 'cs', 3); t(/\bvar\s+\w+\s*=\s*new\b/, 'cs');
    t(/\bpublic\s+static\s+void\s+main|System\.out\.print|\bimport\s+java\./, 'java', 5);
    t(/^package\s+\w+|\bfunc\s+\w*\(|:=|fmt\.Print/m, 'go', 3);
    t(/^#!\/bin\/(ba)?sh|^\s*(sudo|apt|echo|export|cd|git|curl|chmod|ls|cat|grep)\s/m, 'sh', 3); t(/\$\{?\w+\}?|\bfi\b|\bdone\b|\besac\b/, 'sh');
    t(/\$\w+\s*=|\b(Get|Set|New|Remove|Write)-[A-Z]\w+|\bparam\s*\(/, 'ps', 4);
    t(/^\s*(select|insert|update|delete|create|alter|drop)\s/im, 'sql', 4); t(/\bfrom\s+\w+\s+where\b/i, 'sql', 2);
    t(/^[\s.#a-z0-9_:>,*-]+\{\s*$/im, 'css', 2); t(/^\s*[a-z-]+\s*:\s*[^;]+;\s*$/im, 'css', 2); t(/@media|!important/, 'css', 2);
    t(/^[\w-]+:\s*\S.*$/m, 'yaml'); t(/^\s*-\s+\w+/m, 'yaml'); t(/^---\s*$/m, 'yaml');
    t(/\blocal\s+function\b|\bthen\b[\s\S]*\bend\b|~=|\.\.\s*"/, 'lua', 3);
    t(/\bfun\s+\w+\(|\bval\s+\w+\s*[:=]/, 'kt', 4);
    let best = 'text', top = 1;
    for (const [k, v] of Object.entries(score)) if (v > top) { best = k; top = v; }
    return best;
  }

  /** Whether pasted text looks like code (so it should go in a code block). */
  function looksLikeCode(text) {
    const lines = text.split('\n');
    if (lines.length < 3 || text.includes('```')) return '';
    const codey = lines.filter((l) => /[;{}()[\]=<>]|^\s{2,}\S|^\t/.test(l)).length;
    if (codey / lines.length < 0.4) return '';
    const lang = detect(text);
    return lang === 'text' ? '' : lang;
  }

  // Splits code into [class, text] pieces.
  function tokens(code, L) {
    const out = [];
    const push = (cls, t) => { if (t) out.push([cls, t]); };
    if (L.plain) return [['', code]];
    if (L.diff) {
      for (const line of (code.match(/[^\n]*\n|[^\n]+$/g) || [])) push(/^\+(?!\+\+)/.test(line) ? 'add' : /^-(?!--)/.test(line) ? 'del' : /^(@@|diff |index |\+\+\+|---)/.test(line) ? 'meta' : '', line);
      return out;
    }
    if (L.markup) {
      const re = /(<!--[\s\S]*?-->)|(<\/?)([\w:-]+)((?:\s+[\w:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?>)|([^<]+|<)/g;
      let m;
      while ((m = re.exec(code))) {
        if (m[1]) push('com', m[1]);
        else if (m[3]) {
          push('pun', m[2]); push('tag', m[3]);
          const ar = /(\s+)([\w:-]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+))?/g; let a;
          while ((a = ar.exec(m[4]))) { push('', a[1]); push('attr', a[2]); if (a[3]) { push('pun', a[3]); push('str', a[4]); } }
          push('pun', m[5]);
        } else push('', m[6]);
      }
      return out;
    }
    let i = 0, buf = '';
    const flush = () => { if (buf) { word(buf); buf = ''; } };
    const word = (t) => {
      const re = /([A-Za-z_$][\w$]*!?)|(0x[\da-f]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?[a-z]*)|([\s\S])/gi; let m;
      while ((m = re.exec(t))) {
        if (m[1]) {
          const w = m[1], k = L.ci ? w.toLowerCase() : w;
          const next = t.slice(re.lastIndex).match(/^\s*(\(|:)/);
          if (L.kw.has(k)) push('kw', w);
          else if (L.json || L.yaml) push(next && next[1] === ':' ? 'attr' : '', w);
          else if (L.css && next && next[1] === ':') push('attr', w);
          else if (next && next[1] === '(' || /!$/.test(w)) push('fn', w);
          else if (/^[A-Z][a-z0-9]/.test(w)) push('type', w);
          else push('', w);
        } else if (m[2]) push('num', m[2]);
        else push(/[{}()[\];,.]/.test(m[3]) ? 'pun' : /[=+\-*/%<>!&|^~?:]/.test(m[3]) ? 'op' : '', m[3]);
      }
    };
    while (i < code.length) {
      const rest = code.slice(i);
      if (L.pre && /^#\s*\w+/.test(rest) && (i === 0 || code[i - 1] === '\n')) { flush(); const e = rest.indexOf('\n'); const t = e < 0 ? rest : rest.slice(0, e); push('meta', t); i += t.length; continue; }
      if (L.line && rest.startsWith(L.line) && !(L.line === '#' && L.css)) { flush(); const e = rest.indexOf('\n'); const t = e < 0 ? rest : rest.slice(0, e); push('com', t); i += t.length; continue; }
      if (L.block && rest.startsWith(L.block[0])) { flush(); const e = rest.indexOf(L.block[1], L.block[0].length); const t = e < 0 ? rest : rest.slice(0, e + L.block[1].length); push('com', t); i += t.length; continue; }
      if (L.triple && (rest.startsWith('"""') || rest.startsWith("'''"))) { flush(); const q = rest.slice(0, 3); const e = rest.indexOf(q, 3); const t = e < 0 ? rest : rest.slice(0, e + 3); push('str', t); i += t.length; continue; }
      if (L.str && L.str.includes(code[i]) && !(code[i] === "'" && (L.yaml || L === LANGS.rs) && /\w/.test(code[i - 1] || ''))) {
        flush();
        const q = code[i]; let j = i + 1;
        while (j < code.length && code[j] !== q && !(code[j] === '\n' && q !== '`')) j += code[j] === '\\' ? 2 : 1;
        const t = code.slice(i, Math.min(j + 1, code.length));
        const key = (L.json || L.yaml) && /^\s*:/.test(code.slice(i + t.length));
        push(key ? 'attr' : 'str', t); i += t.length; continue;
      }
      if (L.css && code[i] === '#' && /^#[\da-f]{3,8}\b/i.test(rest)) { flush(); const t = rest.match(/^#[\da-f]{3,8}/i)[0]; push('num', t); i += t.length; continue; }
      buf += code[i]; i++;
    }
    flush();
    return out;
  }

  /** Coloured code as HTML lines. */
  function lines(code, lang) {
    const L = LANGS[lang] || LANGS.text;
    const rows = [''];
    for (const [cls, t] of tokens(code, L)) {
      const parts = t.split('\n');
      parts.forEach((p, k) => {
        if (k > 0) rows.push('');
        if (p) rows[rows.length - 1] += cls ? `<span class="tk-${cls}">${esc(p)}</span>` : esc(p);
      });
    }
    return rows;
  }

  /** A code block for a message. */
  function block(code, tag) {
    code = code.replace(/\n$/, '');
    const lang = langOf(tag) || detect(code);
    const L = LANGS[lang] || LANGS.text;
    const rows = lines(code, lang);
    const runnable = ['html', 'js', 'css', 'xml'].includes(lang) && !/<svg/i.test(code) || (lang === 'xml' && /<svg/i.test(code));
    const many = rows.length > 1;
    return `<div class="codeblock" data-lang="${lang}"><div class="code-head"><span class="code-lang">${esc(L.name)}${tag && !langOf(tag) ? ' <span class="faint">(' + esc(tag) + ')</span>' : ''}</span><span class="grow"></span>${runnable ? '<button class="code-btn" data-act="run-code" title="Run it in a sandbox (no internet, no access to comms)">▶ Run</button>' : ''}<button class="code-btn" data-act="copy-code" title="Copy the code">⧉ Copy</button></div><pre class="${many ? 'numbered' : ''}"><code>${rows.map((r) => `<span class="ln">${r || ' '}</span>`).join('\n')}</code></pre></div>`;
  }

  /** The plain code of a block on screen. */
  function textOf(el) { return [...el.querySelectorAll('.ln')].map((l) => l.textContent.replace(/^ $/, '')).join('\n'); }

  /** Runs web code in a sandboxed frame under the block. */
  function run(blockEl) {
    const lang = blockEl.dataset.lang, code = textOf(blockEl);
    let frame = blockEl.querySelector('iframe.code-run');
    if (frame) { frame.remove(); blockEl.querySelector('.code-btn[data-act=run-code]').textContent = '▶ Run'; return; }
    frame = document.createElement('iframe');
    frame.className = 'code-run';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.src = 'sandbox.html';
    frame.onload = () => frame.contentWindow.postMessage({ lang, code }, '*');
    blockEl.appendChild(frame);
    blockEl.querySelector('.code-btn[data-act=run-code]').textContent = '■ Stop';
  }

  return { block, detect, looksLikeCode, langOf, textOf, run, LANGS };
})();
