// The 3D viewer's file readers, without a browser: STL, OBJ and the kinds of 3MF files slicers write
// (parts in separate files, plates, zip64 archives, sliced print files with only plate pictures).
// Usage: node tests/viewer3d.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';

let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const cx = { DataView, Uint8Array, Float32Array, TextDecoder, Blob, Response, DecompressionStream, URL, Map, Set, Promise, Math, Number, String, RegExp, Error, console,
  esc: (s) => s, store: { get: () => true }, document: {}, IntersectionObserver: class { observe() {} } };
vm.createContext(cx);
vm.runInContext(fs.readFileSync(new URL('../ui/viewer3d.js', import.meta.url), 'utf8') + '\nthis.V = View3D;', cx);
const V = cx.V;
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

// A zip writer: deflated entries, optionally in the zip64 form (sizes and offset in an extra field).
function zip(entries, zip64 = false) {
  const local = [], central = [];
  let off = 0;
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.isBuffer(text) ? text : Buffer.from(text), data = zlib.deflateRawSync(raw), nb = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(zip64 ? 45 : 20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc(raw), 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    local.push(lh, nb, data);
    const extra = zip64 ? Buffer.alloc(28) : Buffer.alloc(0);
    if (zip64) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(24, 2); extra.writeBigUInt64LE(BigInt(raw.length), 4); extra.writeBigUInt64LE(BigInt(data.length), 12); extra.writeBigUInt64LE(BigInt(off), 20); }
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(45, 4); ch.writeUInt16LE(zip64 ? 45 : 20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc(raw), 16);
    ch.writeUInt32LE(zip64 ? 0xffffffff : data.length, 20); ch.writeUInt32LE(zip64 ? 0xffffffff : raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt16LE(extra.length, 30);
    ch.writeUInt32LE(zip64 ? 0xffffffff : off, 42);
    central.push(ch, nb, extra);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...local, cd, end]);
}
const NS = 'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"';
const cube = (id, s) => `<object id="${id}" type="model"><mesh><vertices>${[[0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0], [0, 0, s], [s, 0, s], [s, s, s], [0, s, s]].map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('')}</vertices><triangles>${[[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]].map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('')}</triangles></mesh></object>`;
const rels = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
const size = (m) => { const P = m.pos, lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9]; for (let i = 0; i < P.length; i++) { const k = i % 3; lo[k] = Math.min(lo[k], P[i]); hi[k] = Math.max(hi[k], P[i]); } return hi.map((v, k) => +(v - lo[k]).toFixed(3)); };

try {
  // STL, binary and text
  const bin = Buffer.alloc(84 + 50); bin.writeUInt32LE(1, 80); [[0, 0, 0], [10, 0, 0], [0, 5, 0]].flat().forEach((v, i) => bin.writeFloatLE(v, 84 + 12 + i * 4));
  ok((await V.parse(ab(bin), 'a.stl')).pos.length === 9, 'a binary STL');
  ok((await V.parse(ab(Buffer.from('solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid')), 'a.STL')).pos.length === 9, 'a text STL, with the name in capitals');
  ok((await V.parse(ab(Buffer.from('v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n')), 'a.obj')).pos.length === 18, 'an OBJ with a four-sided face');

  // a plain 3MF, the way simple programs write it
  const plain = zip({ '_rels/.rels': rels, '3D/3dmodel.model': `<model unit="millimeter" ${NS}><resources>${cube(1, 10)}</resources><build><item objectid="1"/></build></model>` });
  const p1 = await V.parse(ab(plain), 'plain.3mf');
  ok(p1.pos.length === 12 * 9 && size(p1).join() === '10,10,10', 'a plain 3MF: one 10 mm cube');

  // a slicer project: parts in their own files, three plates, the middle one the biggest
  const main = `<model unit="millimeter" ${NS}><resources>
    <object id="2" type="model"><components><component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components></object>
    <object id="4" type="model"><components><component p:path="/3D/Objects/object_2.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/><component p:path="/3D/Objects/object_3.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 30 0 0"/></components></object>
    <object id="6" type="model"><components><component p:path="/3D/Objects/object_1.model" objectid="1" transform="2 0 0 0 2 0 0 0 2 0 0 0"/></components></object>
    </resources><build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 0"/><item objectid="4" transform="1 0 0 0 1 0 0 0 1 300 0 0"/><item objectid="6" transform="1 0 0 0 1 0 0 0 1 600 0 0"/></build></model>`;
  const plates = `<?xml version="1.0"?><config>${[['2'], ['4'], ['6']].map((ids, i) => `<plate><metadata key="plater_id" value="${i + 1}"/>${ids.map((id) => `<model_instance><metadata key="object_id" value="${id}"/></model_instance>`).join('')}</plate>`).join('')}</config>`;
  const project = { '_rels/.rels': rels, '3D/3dmodel.model': main, 'Metadata/model_settings.config': plates };
  for (const n of [1, 2, 3]) project[`3D/Objects/object_${n}.model`] = `<model unit="millimeter" ${NS}><resources>${cube(1, n * 5)}</resources><build/></model>`;
  const proj = zip(project);
  const d = await V.parse(ab(proj), 'project.3mf');
  ok(d.plates === 3 && d.plate === 2, `a slicer project opens on its biggest plate (plate ${d.plate} of ${d.plates})`);
  ok(d.pos.length === 24 * 9 && size(d).join() === '45,15,15', 'with both parts of that plate, from their own files, placed side by side (' + size(d).join(' × ') + ')');
  const d1 = await V.parse(ab(proj), 'project.3mf', 1), d3 = await V.parse(ab(proj), 'project.3mf', 3);
  ok(d1.pos.length === 12 * 9 && size(d1).join() === '5,5,5', 'plate 1 on its own');
  ok(d3.pos.length === 12 * 9 && size(d3).join() === '10,10,10', 'plate 3: a part used again at twice the size');
  ok((await V.parse(ab(proj), 'project.3mf', 9)).plate === 3, 'a plate number past the end gives the last plate');

  // the same project in a zip64 archive, as some slicers write it
  const z64 = await V.parse(ab(zip(project, true)), 'project64.3mf');
  ok(z64.pos.length === d.pos.length, 'a zip64 archive reads the same');

  // a sliced print file: no model, only the plates' pictures
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const sliced = zip({ '_rels/.rels': rels, '3D/3dmodel.model': `<model ${NS}><resources/><build/></model>`, 'Metadata/plate_1.gcode': 'G28', 'Metadata/plate_2.png': png, 'Metadata/plate_1.png': png, 'Metadata/plate_1_small.png': png });
  const err = await V.parse(ab(sliced), 'print.gcode.3mf').then(() => null, (e) => e);
  ok(err && /sliced print file/.test(err.message) && err.pictures && err.pictures.length === 2, 'a sliced print file shows its 2 plate pictures instead (' + (err && err.message) + ')');

  // damaged files say so
  ok(/damaged/.test((await V.parse(new ArrayBuffer(40), 'x.3mf').catch((e) => e)).message), 'a damaged 3MF says it is damaged');
} catch (e) { console.error(e); failed++; }
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
