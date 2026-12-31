// A small 3D viewer for STL, OBJ and 3MF files in chat: drag to turn, wheel or pinch to zoom,
// right-drag or two fingers to move, double-click to reset. Plain WebGL, no libraries.
'use strict';
const View3D = (() => {
  const EXT = /\.(stl|obj|3mf)$/i;
  const can = (name) => EXT.test(name || '');
  const live = new Map(); // file url -> mounted viewer, kept while messages are redrawn

  // ---------- parsers: each returns { pos: Float32Array (xyz per vertex, 3 per triangle), col: Float32Array|null, zUp } ----------
  function parseStl(buf) {
    const dv = new DataView(buf);
    const n = buf.byteLength >= 84 ? dv.getUint32(80, true) : 0;
    if (n && 84 + n * 50 === buf.byteLength) {
      const pos = new Float32Array(n * 9);
      for (let i = 0; i < n; i++) { const o = 84 + i * 50 + 12; for (let k = 0; k < 9; k++) pos[i * 9 + k] = dv.getFloat32(o + k * 4, true); }
      return { pos, col: null, zUp: true };
    }
    const text = new TextDecoder().decode(buf);
    const v = [], re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g; let m;
    while ((m = re.exec(text))) v.push(+m[1], +m[2], +m[3]);
    if (!v.length) throw new Error('This STL file has no triangles');
    return { pos: new Float32Array(v.length - (v.length % 9)).map((_, i) => v[i]), col: null, zUp: true };
  }
  function parseObj(buf) {
    const text = new TextDecoder().decode(buf);
    const verts = [], out = [];
    for (const line of text.split('\n')) {
      const p = line.trim().split(/\s+/);
      if (p[0] === 'v') verts.push(+p[1], +p[2], +p[3]);
      else if (p[0] === 'f') {
        const idx = p.slice(1).map((s) => { const i = parseInt(s, 10); return i < 0 ? verts.length / 3 + i : i - 1; });
        for (let k = 1; k + 1 < idx.length; k++) for (const j of [idx[0], idx[k], idx[k + 1]]) out.push(verts[j * 3], verts[j * 3 + 1], verts[j * 3 + 2]);
      }
    }
    if (!out.length) throw new Error('This OBJ file has no faces');
    return { pos: new Float32Array(out), col: null, zUp: false };
  }
  // 3MF is a zip file with the model in XML. Zip64 archives (some slicers write them) are read too.
  async function unzip(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf), files = new Map();
    const big = (o) => Number(dv.getBigUint64(o, true));
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('This 3MF file is damaged');
    let p = dv.getUint32(eocd + 16, true), count = dv.getUint16(eocd + 10, true);
    if ((p === 0xffffffff || count === 0xffff) && eocd >= 20 && dv.getUint32(eocd - 20, true) === 0x07064b50) {
      const z = big(eocd - 12);
      if (dv.getUint32(z, true) === 0x06064b50) { count = big(z + 32); p = big(z + 48); }
    }
    for (let k = 0; k < count && p + 46 <= buf.byteLength; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      let csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true), off = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
      // zip64: the real sizes and offset are in an extra field, for each one marked 0xffffffff
      for (let x = p + 46 + nlen, end = x + xlen; x + 4 <= end;) {
        const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
        if (id === 1) { let q = x + 4; if (usize === 0xffffffff) { usize = big(q); q += 8; } if (csize === 0xffffffff) { csize = big(q); q += 8; } if (off === 0xffffffff) off = big(q); }
        x += 4 + len;
      }
      files.set(name.replace(/^\//, '').toLowerCase(), { method, csize, usize, off });
      p += 46 + nlen + xlen + clen;
    }
    const bytes = async (name) => {
      const e = files.get(name.replace(/^\//, '').toLowerCase()); if (!e) return null;
      const start = e.off + 30 + dv.getUint16(e.off + 26, true) + dv.getUint16(e.off + 28, true);
      const data = u8.subarray(start, start + e.csize);
      if (e.method === 0) return data;
      if (e.method !== 8) throw new Error('This 3MF file uses a compression comms can\'t read');
      if (typeof DecompressionStream === 'undefined') return inflate(data, e.usize); // Macs before macOS 13
      const s = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(s).arrayBuffer());
    };
    const text = async (name) => { const b = await bytes(name); return b && new TextDecoder().decode(b); };
    return { text, bytes, names: () => [...files.keys()] };
  }
  // Unpacks "deflate" data (RFC 1951) where the browser has no DecompressionStream.
  function inflate(src, size) {
    let out = new Uint8Array(size || src.length * 4), n = 0, p = 0, hold = 0, have = 0;
    const room = (k) => { if (n + k > out.length) { const b = new Uint8Array(Math.max(out.length * 2, n + k)); b.set(out.subarray(0, n)); out = b; } };
    const bits = (k) => { while (have < k) { if (p >= src.length) throw new Error('This 3MF file is damaged'); hold |= src[p++] << have; have += 8; } const v = hold & ((1 << k) - 1); hold >>>= k; have -= k; return v; };
    const tree = (lens) => { const count = new Uint16Array(16), at = new Uint16Array(16), sym = new Uint16Array(lens.length); for (const l of lens) count[l]++; count[0] = 0; for (let i = 1; i < 16; i++) at[i] = at[i - 1] + count[i - 1]; lens.forEach((l, i) => { if (l) sym[at[l]++] = i; }); return { count, sym }; };
    const read = (t) => { let code = 0, first = 0, i = 0; for (let l = 1; l < 16; l++) { code |= bits(1); const c = t.count[l]; if (code - first < c) return t.sym[i + code - first]; i += c; first = (first + c) << 1; code <<= 1; } throw new Error('This 3MF file is damaged'); };
    const LB = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258], LX = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DB = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577], DX = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    for (let last = 0; !last;) {
      last = bits(1); const kind = bits(2);
      if (kind === 0) { hold = have = 0; const l = src[p] | (src[p + 1] << 8); p += 4; room(l); out.set(src.subarray(p, p + l), n); p += l; n += l; continue; }
      if (kind === 3) throw new Error('This 3MF file is damaged');
      let lit, dist;
      if (kind === 1) { lit = tree(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8))); dist = tree(Array(30).fill(5)); } else {
        const nl = bits(5) + 257, nd = bits(5) + 1, nc = bits(4) + 4, cl = Array(19).fill(0);
        for (let i = 0; i < nc; i++) cl[[16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15][i]] = bits(3);
        const ct = tree(cl), lens = [];
        while (lens.length < nl + nd) { const s = read(ct); if (s < 16) lens.push(s); else { const v = s === 16 ? lens[lens.length - 1] : 0; for (let k = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7); k--;) lens.push(v); } }
        lit = tree(lens.slice(0, nl)); dist = tree(lens.slice(nl, nl + nd));
      }
      for (;;) {
        const s = read(lit); if (s === 256) break;
        if (s < 256) { room(1); out[n++] = s; continue; }
        const l = LB[s - 257] + bits(LX[s - 257]), d = read(dist), back = DB[d] + bits(DX[d]);
        room(l); for (let k = 0; k < l; k++, n++) out[n] = out[n - back];
      }
    }
    return out.subarray(0, n);
  }
  const hex = (s) => { const m = /^#?([0-9a-f]{6})/i.exec(s || ''); if (!m) return null; const n = parseInt(m[1], 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
  const attr = (a, name) => { const m = new RegExp('(?:^|\\s)(?:\\w+:)?' + name + '="([^"]*)"').exec(a); return m ? m[1] : null; };
  // One .model file, read with a quick tag scanner (slicer files can hold millions of vertices).
  function scanModel(xml) {
    const objects = new Map(), items = [], mats = new Map();
    let cur = null, group = null;
    const re = /<(\/?)(?:\w+:)?(\w+)([^>]*?)(\/?)>/g; let m;
    while ((m = re.exec(xml))) {
      const [, close, tag, a] = m;
      if (tag === 'vertex' && cur) { const v = /x="([^"]*)"[^]*?y="([^"]*)"[^]*?z="([^"]*)"/.exec(a); if (v) cur.verts.push(+v[1], +v[2], +v[3]); else cur.verts.push(+attr(a, 'x'), +attr(a, 'y'), +attr(a, 'z')); }
      else if (tag === 'triangle' && cur) cur.tris.push(+attr(a, 'v1'), +attr(a, 'v2'), +attr(a, 'v3'), attr(a, 'pid'), attr(a, 'p1'));
      else if (tag === 'object') {
        if (close) { if (cur) objects.set(cur.id, cur); cur = null; }
        else { cur = { id: attr(a, 'id'), pid: attr(a, 'pid'), pindex: +(attr(a, 'pindex') || 0), verts: [], tris: [], comps: [] }; if (m[4]) { objects.set(cur.id, cur); cur = null; } }
      } else if (tag === 'component' && cur) cur.comps.push({ id: attr(a, 'objectid'), path: attr(a, 'path'), transform: attr(a, 'transform') });
      else if (tag === 'item' && !close) items.push({ id: attr(a, 'objectid'), path: attr(a, 'path'), transform: attr(a, 'transform') });
      else if (tag === 'basematerials' || tag === 'colorgroup') { if (close) { if (group) mats.set(group.id, group.list); group = null; } else group = { id: attr(a, 'id'), list: [] }; }
      else if (tag === 'base' && group) group.list.push(hex(attr(a, 'displaycolor')));
      else if (tag === 'color' && group) group.list.push(hex(attr(a, 'color')));
    }
    return { objects, items, mats };
  }
  async function parse3mf(buf, plateNo) {
    const zip = await unzip(buf);
    // Bambu Studio and OrcaSlicer projects list which parts are on which plate
    let plates = null;
    const cfg = await zip.text('Metadata/model_settings.config').catch(() => null);
    if (cfg) {
      plates = [...cfg.matchAll(/<plate>([^]*?)<\/plate>/g)].map((m) => [...m[1].matchAll(/key="object_id" value="([^"]+)"/g)].map((x) => x[1])).filter((l) => l.length);
      if (plates.length < 2) plates = null;
    }
    let root = '3D/3dmodel.model';
    const rels = await zip.text('_rels/.rels');
    if (rels) { const m = /Target="([^"]+\.model)"/i.exec(rels); if (m) root = m[1]; }
    const docs = new Map();
    const doc = async (path) => {
      const key = path.replace(/^\//, '').toLowerCase();
      if (!docs.has(key)) { const xml = await zip.text(key); docs.set(key, xml ? scanModel(xml) : null); }
      return docs.get(key);
    };
    const mat = (t) => { const a = (t || '').trim().split(/\s+/).map(Number); return a.length === 12 ? a : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]; };
    const mul = (a, b) => { // 3MF matrices are 4x3 row-major: x' = x*m0 + y*m3 + z*m6 + m9
      const r = []; for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) r.push((i < 3 ? 0 : b[9 + j]) + a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]);
      return r;
    };
    const pos = [], col = [];
    let hasColor = false;
    // an object, in the file `d`, placed with matrix `m`; components may live in other files of the 3MF
    const emit = async (d, id, m, depth) => {
      const o = d && d.objects.get(id);
      if (!o || depth > 8) return;
      for (const c of o.comps) await emit(c.path ? await doc(c.path) : d, c.id, mul(mat(c.transform), m), depth + 1);
      const vs = o.verts, ts = o.tris;
      for (let t = 0; t < ts.length; t += 5) {
        const pid = ts[t + 3] || o.pid, pi = ts[t + 4] != null ? +ts[t + 4] : o.pindex;
        const c = (pid && d.mats.get(pid) && d.mats.get(pid)[pi]) || null;
        if (c) hasColor = true;
        for (let k = 0; k < 3; k++) {
          const v = ts[t + k] * 3; if (!(v >= 0 && v + 2 < vs.length)) continue;
          const x = vs[v], y = vs[v + 1], z = vs[v + 2];
          pos.push(x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11]);
          if (c) col.push(c[0], c[1], c[2]); else col.push(-1, -1, -1);
        }
      }
    };
    const main = await doc(root);
    // with no plate asked for, open the plate with the most in it
    const count = async (d, id, depth) => { const o = d && d.objects.get(id); if (!o || depth > 8) return 0; let n = o.tris.length / 5; for (const c of o.comps) n += await count(c.path ? await doc(c.path) : d, c.id, depth + 1); return n; };
    if (plates && main && !plateNo) {
      let best = 0;
      for (let k = 0; k < plates.length; k++) { let n = 0; for (const id of plates[k]) n += await count(main, id, 0); if (n > best) { best = n; plateNo = k + 1; } }
    }
    plateNo = plates ? Math.min(Math.max(1, plateNo || 1), plates.length) : 1;
    const onPlate = plates ? new Set(plates[plateNo - 1]) : null;
    if (main) {
      if (main.items.length) {
        for (const it of main.items) if (!onPlate || onPlate.has(it.id)) await emit(it.path ? await doc(it.path) : main, it.id, mat(it.transform), 0);
      } else {
        for (const id of main.objects.keys()) await emit(main, id, mat(''), 0);
      }
    }
    if (!pos.length) {
      // a sliced print file (.gcode.3mf) has no model, only the plates' pictures
      const plates = zip.names().filter((n) => /^metadata\/plate_\d+\.png$/.test(n)).sort((a, b) => parseInt(a.slice(15), 10) - parseInt(b.slice(15), 10));
      if (plates.length) {
        const err = new Error(zip.names().some((n) => n.endsWith('.gcode')) ? 'A sliced print file: it holds the print, not the model. These are its plates.' : 'No model in this 3MF file. These are its plates.');
        err.pictures = await Promise.all(plates.slice(0, 8).map(async (n) => URL.createObjectURL(new Blob([await zip.bytes(n)], { type: 'image/png' }))));
        throw err;
      }
      throw new Error(main ? 'This 3MF file has no triangles' : 'No model found in this 3MF file');
    }
    return { pos: new Float32Array(pos), col: hasColor ? new Float32Array(col) : null, zUp: true, plates: plates ? plates.length : 0, plate: plateNo };
  }
  async function parse(buf, name, plate) {
    const ext = (EXT.exec(name || '') || [])[1]?.toLowerCase();
    if (ext === 'stl') return parseStl(buf);
    if (ext === 'obj') return parseObj(buf);
    if (ext === '3mf') return parse3mf(buf, plate);
    throw new Error('Not a 3D model');
  }

  // ---------- drawing ----------
  const VS = `attribute vec3 p; attribute vec3 n; attribute vec3 c; uniform mat4 mvp; uniform mat3 nm; varying vec3 vn; varying vec3 vc;
    void main() { gl_Position = mvp * vec4(p, 1.0); vn = nm * n; vc = c; }`;
  const FS = `precision mediump float; varying vec3 vn; varying vec3 vc; uniform vec3 base; uniform float lines;
    void main() { if (lines > 0.5) { gl_FragColor = vec4(vc, 1.0); return; }
      vec3 N = normalize(vn); vec3 col = vc.r < 0.0 ? base : vc;
      float d = max(dot(N, normalize(vec3(0.4, 0.5, 0.75))), 0.0) * 0.75 + max(dot(N, normalize(vec3(-0.6, -0.3, -0.2))), 0.0) * 0.25 + 0.22;
      gl_FragColor = vec4(col * d, 1.0); }`;
  function mat4mul(a, b) { const r = new Float32Array(16); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; r[i * 4 + j] = s; } return r; }
  function persp(fov, asp, near, far) { const f = 1 / Math.tan(fov / 2), nf = 1 / (near - far); return new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]); }

  function mount(host, model, opts = {}) {
    const canvas = document.createElement('canvas');
    canvas.className = 'v3d-canvas';
    host.appendChild(canvas);
    const gl = canvas.getContext('webgl', { antialias: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error('3D drawing is not available on this device');
    gl.getExtension('OES_element_index_uint');
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
    const prog = gl.createProgram(); gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog); gl.useProgram(prog);
    // Models made for printing stand on Z; turn them so Y is up for drawing.
    const P = model.pos, n = P.length / 3;
    const pos = new Float32Array(P.length);
    for (let i = 0; i < n; i++) { const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2]; if (model.zUp) { pos[i * 3] = x; pos[i * 3 + 1] = z; pos[i * 3 + 2] = -y; } else { pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z; } }
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i++) { const k = i % 3; if (pos[i] < min[k]) min[k] = pos[i]; if (pos[i] > max[k]) max[k] = pos[i]; }
    const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const radius = Math.max(1e-6, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
    const nor = new Float32Array(pos.length);
    for (let t = 0; t < n / 3; t++) {
      const o = t * 9, ax = pos[o + 3] - pos[o], ay = pos[o + 4] - pos[o + 1], az = pos[o + 5] - pos[o + 2], bx = pos[o + 6] - pos[o], by = pos[o + 7] - pos[o + 1], bz = pos[o + 8] - pos[o + 2];
      let x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx; const l = Math.hypot(x, y, z) || 1; x /= l; y /= l; z /= l;
      for (let k = 0; k < 3; k++) { nor[o + k * 3] = x; nor[o + k * 3 + 1] = y; nor[o + k * 3 + 2] = z; }
    }
    const col = model.col || new Float32Array(pos.length).fill(-1);
    // a floor grid under the model
    const g = [], gs = radius * 1.6, step = Math.pow(10, Math.floor(Math.log10(gs / 2))) || 1, gy = min[1];
    for (let v = -Math.ceil(gs / step) * step; v <= gs; v += step) g.push(center[0] + v, gy, center[2] - gs, center[0] + v, gy, center[2] + gs, center[0] - gs, gy, center[2] + v, center[0] + gs, gy, center[2] + v);
    const grid = new Float32Array(g);
    const buf = (data) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); return b; };
    const bPos = buf(pos), bNor = buf(nor), bCol = buf(col), bGrid = buf(grid), bGridN = buf(new Float32Array(grid.length)), bGridC = buf(new Float32Array(grid.length).fill(0.45));
    const loc = { p: gl.getAttribLocation(prog, 'p'), n: gl.getAttribLocation(prog, 'n'), c: gl.getAttribLocation(prog, 'c'), mvp: gl.getUniformLocation(prog, 'mvp'), nm: gl.getUniformLocation(prog, 'nm'), base: gl.getUniformLocation(prog, 'base'), lines: gl.getUniformLocation(prog, 'lines') };
    const attr = (l, b) => { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 3, gl.FLOAT, false, 0, 0); };
    const accent = (getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#1db99a').replace('#', '');
    const an = parseInt(accent.length === 6 ? accent : '1db99a', 16);
    const baseCol = opts.color || [((an >> 16) & 255) / 255 * 0.85 + 0.1, ((an >> 8) & 255) / 255 * 0.85 + 0.1, (an & 255) / 255 * 0.85 + 0.1];
    const start = { yaw: -0.6, pitch: 0.45, dist: radius * 2.6, pan: [0, 0] };
    const cam = { ...start, pan: [0, 0] };
    let raf = 0, spin = opts.spin !== false, dead = false;
    function draw() {
      raf = 0; if (dead) return;
      const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(2, devicePixelRatio || 1);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
      gl.viewport(0, 0, canvas.width, canvas.height);
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg0').trim();
      const bn = parseInt((bg || '#0d1117').replace('#', ''), 16) || 0;
      gl.clearColor(((bn >> 16) & 255) / 255, ((bn >> 8) & 255) / 255, (bn & 255) / 255, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST);
      const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
      // view = translate(pan, -dist) * rotX(pitch) * rotY(yaw) * translate(-center)
      const rot = new Float32Array([cy, sy * sp, -sy * cp, 0, 0, cp, sp, 0, sy, -cy * sp, cy * cp, 0, 0, 0, 0, 1]);
      const tc = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -center[0], -center[1], -center[2], 1]);
      const tv = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, cam.pan[0], cam.pan[1], -cam.dist, 1]);
      const view = mat4mul(tv, mat4mul(rot, tc));
      const mvp = mat4mul(persp(0.7, w / Math.max(1, h), cam.dist / 100, cam.dist + radius * 4), view);
      gl.uniformMatrix4fv(loc.mvp, false, mvp);
      gl.uniformMatrix3fv(loc.nm, false, new Float32Array([rot[0], rot[1], rot[2], rot[4], rot[5], rot[6], rot[8], rot[9], rot[10]]));
      gl.uniform3fv(loc.base, baseCol);
      gl.uniform1f(loc.lines, 1); attr(loc.p, bGrid); attr(loc.n, bGridN); attr(loc.c, bGridC); gl.drawArrays(gl.LINES, 0, grid.length / 3);
      gl.uniform1f(loc.lines, 0); attr(loc.p, bPos); attr(loc.n, bNor); attr(loc.c, bCol); gl.drawArrays(gl.TRIANGLES, 0, n);
      if (spin && !document.hidden && canvas.isConnected) { cam.yaw += 0.006; ask(); }
      viewer.frames++;
    }
    const ask = () => { if (!raf && !dead) raf = requestAnimationFrame(draw); };
    // tells opts.onCam when this person turns, moves or zooms the view (3D together follows it)
    const moved = () => { if (opts.onCam) opts.onCam(viewer.getCam()); };
    const ptrs = new Map(); let pinch = 0;
    canvas.addEventListener('pointerdown', (e) => { spin = false; try { canvas.setPointerCapture(e.pointerId); } catch (err) {} ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, b: e.button }); if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); } });
    canvas.addEventListener('pointermove', (e) => {
      const p = ptrs.get(e.pointerId); if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
      if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y); if (pinch) cam.dist = Math.min(radius * 20, Math.max(radius * 0.3, cam.dist * pinch / d)); pinch = d; const k = cam.dist / canvas.clientHeight; cam.pan[0] += dx * k / 2; cam.pan[1] -= dy * k / 2; }
      else if (p.b === 2 || e.shiftKey) { const k = cam.dist / canvas.clientHeight; cam.pan[0] += dx * k; cam.pan[1] -= dy * k; }
      else { cam.yaw += dx * 0.01; cam.pitch = Math.max(-1.55, Math.min(1.55, cam.pitch + dy * 0.01)); }
      ask(); moved();
    });
    const up = (e) => { ptrs.delete(e.pointerId); pinch = 0; };
    canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('wheel', (e) => { e.preventDefault(); spin = false; cam.dist = Math.min(radius * 20, Math.max(radius * 0.3, cam.dist * Math.exp(e.deltaY * 0.0012))); ask(); moved(); }, { passive: false });
    canvas.addEventListener('dblclick', () => { Object.assign(cam, start, { pan: [0, 0] }); ask(); moved(); });
    const ro = new ResizeObserver(ask); ro.observe(canvas);
    const size = model.zUp ? [max[0] - min[0], max[2] - min[2], max[1] - min[1]] : [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const viewer = { canvas, triangles: n / 3, size, frames: 0, redraw: ask,
      // the view, in sizes of the model (so it means the same on every screen)
      getCam: () => ({ yaw: +cam.yaw.toFixed(4), pitch: +cam.pitch.toFixed(4), dist: +(cam.dist / radius).toFixed(4), pan: [+(cam.pan[0] / radius).toFixed(4), +(cam.pan[1] / radius).toFixed(4)] }),
      setCam(c) { if (!c) return; spin = false; cam.yaw = +c.yaw || 0; cam.pitch = Math.max(-1.55, Math.min(1.55, +c.pitch || 0)); cam.dist = Math.min(radius * 20, Math.max(radius * 0.3, (+c.dist || 2.6) * radius)); cam.pan = [(+(c.pan || [])[0] || 0) * radius, (+(c.pan || [])[1] || 0) * radius]; ask(); },
      destroy() { dead = true; ro.disconnect(); cancelAnimationFrame(raf); const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); canvas.remove(); } };
    ask();
    return viewer;
  }

  // ---------- in chat ----------
  function card(f, enc) {
    return `<div class="model3d" data-url="${esc(f.url)}" data-name="${esc(f.name)}" data-size="${f.size || 0}" ${enc}><div class="v3d-view"><button class="v3d-load" data-act="v3d-load">🧊 View in 3D</button></div>
      <div class="v3d-bar"><span class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">🧊 ${esc(f.name)} <span class="faint small v3d-info">${fmtSize(f.size)}</span></span><button class="icon" data-act="v3d-big" title="Bigger">⤢</button><button class="icon" data-act="download" data-url="${esc(f.url)}" data-name="${esc(f.name)}" data-type="${esc(f.type || '')}" ${enc} title="Download">⬇</button></div></div>`;
  }
  async function bytesOf(el) {
    if (el.dataset.key) { const u = await decryptedBlob(el.dataset.url, el.dataset.key, el.dataset.iv, 'application/octet-stream'); return (await fetch(u)).arrayBuffer(); }
    const r = await fetch(el.dataset.url); if (!r.ok) throw new Error('Could not download the model');
    return r.arrayBuffer();
  }
  const fmt = (v) => String(+v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2));
  // Browsers allow only about 16 live 3D views; past that the oldest go blank. So at most MAX views
  // are live: the rest become a still picture of their last view, and come back when scrolled to.
  const MAX = 8, active = [];
  const seen = new IntersectionObserver((list) => {
    for (const o of list) { const e = o.target._entry; if (!e) continue; e.visible = o.isIntersecting; if (e.visible && !e.viewer && e.model) activate(e); }
  });
  function freeze(e) {
    const i = active.indexOf(e); if (i >= 0) active.splice(i, 1);
    if (!e.viewer) return;
    let still = ''; try { still = e.viewer.canvas.toDataURL('image/png'); } catch (err) {}
    e.viewer.destroy(); e.viewer = null;
    for (const c of [...e.wrap.querySelectorAll('canvas')]) c.remove();
    if (still) e.wrap.insertAdjacentHTML('afterbegin', `<img class="v3d-still" src="${still}" alt="">`);
  }
  function activate(e) {
    if (e.viewer) { active.splice(active.indexOf(e), 1); active.push(e); return; }
    while (active.length >= MAX) freeze(active.find((x) => !x.visible) || active[0]);
    e.wrap.querySelector('.v3d-still')?.remove();
    e.viewer = mount(e.wrap, e.model);
    e.wrap.prepend(e.viewer.canvas);
    e.stats = { triangles: e.viewer.triangles, size: e.viewer.size };
    active.push(e);
  }
  function plateBar(e, el) {
    e.wrap.querySelector('.v3d-plate')?.remove();
    if (!(e.model && e.model.plates > 1)) return;
    const n = e.model.plates, k = e.model.plate;
    const bar = document.createElement('div'); bar.className = 'v3d-plate';
    bar.innerHTML = `<button title="Previous plate" ${k <= 1 ? 'disabled' : ''}>◀</button><span>Plate ${k} of ${n}</span><button title="Next plate" ${k >= n ? 'disabled' : ''}>▶</button>`;
    const [prev, next] = bar.querySelectorAll('button');
    prev.onclick = (ev) => { ev.stopPropagation(); showPlate(e, el, k - 1); };
    next.onclick = (ev) => { ev.stopPropagation(); showPlate(e, el, k + 1); };
    e.wrap.appendChild(bar);
  }
  async function showPlate(e, el, k) {
    try {
      e.model = await parse(e.bytes, el.dataset.name, k);
      freeze(e); e.wrap.querySelector('.v3d-still')?.remove();
      activate(e); plateBar(e, el);
      for (const card of document.querySelectorAll('.model3d')) if (card.dataset.url === el.dataset.url) info(card, e);
    } catch (err) { toast(err.message, true); }
  }
  async function load(el) {
    const url = el.dataset.url, view = el.querySelector('.v3d-view');
    if (live.has(url)) { const v = live.get(url); if (v.wrap && v.wrap.parentNode !== view) { view.innerHTML = ''; view.appendChild(v.wrap); v.viewer?.redraw(); } info(el, v); return; }
    const entry = { wrap: document.createElement('div'), viewer: null, error: null, visible: true };
    entry.wrap.className = 'v3d-wrap';
    entry.wrap._entry = entry;
    entry.wrap.innerHTML = '<div class="v3d-msg">Opening the model…</div>';
    live.set(url, entry);
    view.innerHTML = ''; view.appendChild(entry.wrap);
    try {
      const bytes = await bytesOf(el);
      const model = await parse(bytes, el.dataset.name);
      entry.model = model;
      if (model.plates > 1) entry.bytes = bytes;
      entry.wrap.innerHTML = '';
      activate(entry);
      plateBar(entry, el);
      seen.observe(entry.wrap);
    } catch (e) {
      entry.error = e.message || 'Could not show this model';
      entry.wrap.innerHTML = e.pictures
        ? `<div class="v3d-plates">${e.pictures.map((u, i) => `<img src="${u}" alt="Plate ${i + 1}" title="Plate ${i + 1}">`).join('')}</div><div class="v3d-msg small">${esc(entry.error)}</div>`
        : `<div class="v3d-msg">${esc(entry.error)}</div>`;
    }
    for (const card of document.querySelectorAll('.model3d')) if (card.dataset.url === url) info(card, entry);
  }
  function info(el, entry) {
    const i = el.querySelector('.v3d-info'), st = entry.stats; if (!i || !st) return;
    const s = st.size;
    i.textContent = `${fmtSize(+el.dataset.size)} · ${st.triangles.toLocaleString()} triangles · ${fmt(s[0])} × ${fmt(s[1])} × ${fmt(s[2])}${entry.model && entry.model.plates > 1 ? ' · plate ' + entry.model.plate : ''}`;
    i.title = 'Width × depth × height, in the file\'s units (usually millimetres)';
  }
  // After messages are drawn: keep models that were open, and open small ones by themselves.
  function hydrate(box) {
    for (const el of box.querySelectorAll('.model3d')) {
      const size = +el.dataset.size || 0;
      if (live.has(el.dataset.url) || (size && size < 15 * 1048576 && store.get('auto3d', true))) load(el);
    }
  }
  function big(el) {
    const m = modal(`<div class="row"><b class="grow">🧊 ${esc(el.dataset.name)}</b><span class="faint small">Drag to turn · right-drag to move · scroll to zoom · double-click to reset</span><button class="icon" data-x="c">✕</button></div><div class="v3d-big"></div>`, 'wide v3d-modal');
    m.querySelector('[data-x=c]').onclick = closeModal;
    const run = async () => {
      let e = live.get(el.dataset.url);
      if (!e || !e.model) { await load(el); e = live.get(el.dataset.url); }
      if (!e || !e.model) return;
      const v = mount(m.querySelector('.v3d-big'), e.model, { spin: false });
      $('#modal-layer')._cleanup = () => v.destroy();
    };
    run().catch((err) => toast(err.message, true));
  }
  // The big player: the whole model in `host`, with plates; returns a function that frees it.
  async function show(host, f, infoEl, alive = () => true, opts = {}) {
    const el = { dataset: { url: f.url, key: f.key || '', iv: f.iv || '' } };
    if (!f.key) delete el.dataset.key;
    const bytes = await bytesOf(el);
    let viewer = null, model = await parse(bytes, f.name);
    if (!alive()) return () => {};
    const put = () => {
      if (viewer) viewer.destroy();
      host.innerHTML = '';
      viewer = mount(host, model, { spin: false, ...opts });
      if (!viewer.canvas.isConnected) host.prepend(viewer.canvas);
      host._viewer = viewer; host._model = model;
      const s = viewer.size;
      if (infoEl) { infoEl.textContent = `${fmtSize(f.size)} · ${viewer.triangles.toLocaleString()} triangles · ${fmt(s[0])} × ${fmt(s[1])} × ${fmt(s[2])}`; infoEl.title = 'Width × depth × height, in the file\'s units (usually millimetres)'; }
      if (model.plates > 1) {
        const bar = document.createElement('div'); bar.className = 'v3d-plate';
        bar.innerHTML = `<button title="Previous plate" ${model.plate <= 1 ? 'disabled' : ''}>◀</button><span>Plate ${model.plate} of ${model.plates}</span><button title="Next plate" ${model.plate >= model.plates ? 'disabled' : ''}>▶</button>`;
        const [prev, next] = bar.querySelectorAll('button');
        const go = async (k) => { try { model = await parse(bytes, f.name, k); put(); } catch (err) { toast(err.message, true); } };
        prev.onclick = () => go(model.plate - 1); next.onclick = () => go(model.plate + 1);
        host.appendChild(bar);
      }
    };
    if (!host.isConnected) return () => {};
    put();
    return () => { if (viewer) viewer.destroy(); viewer = null; };
  }
  return { can, card, hydrate, load, big, parse, mount, live, show };
})();
