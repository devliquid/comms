// comms end-to-end encryption (Web Crypto only, nothing from outside).
//
// Password → PBKDF2-SHA256 (310 000 rounds) → 64 bytes. The first half is the sign-in key
// sent to the host; the second half never leaves the device and seals the identity key
// backup, so the host can store the backup without being able to open it.
//
// Identity: an ECDH P-256 key pair per account. Every conversation message gets a fresh
// AES-256-GCM key; that key is wrapped for each member with a key derived (HKDF) from the
// ECDH secret between sender and member, the message id and both addresses. Only the
// sender and that member can unwrap it, so a host (or another member) cannot read or
// forge a message from someone else.
'use strict';
const CX = (() => {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const subtle = crypto.subtle;
  const b64 = (buf) => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const ECDH = { name: 'ECDH', namedCurve: 'P-256' };

  async function passwordKeys(password, name) {
    const base = await subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('comms-v1:' + name.trim().toLowerCase()), iterations: 310000 }, base, 512);
    const all = new Uint8Array(bits);
    const authKey = hex(all.slice(0, 32));
    const sealKey = await subtle.importKey('raw', all.slice(32), 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { authKey, sealKey };
  }

  async function newIdentity() {
    const kp = await subtle.generateKey(ECDH, true, ['deriveBits']);
    return { pub: b64(await subtle.exportKey('raw', kp.publicKey)), priv: await subtle.exportKey('jwk', kp.privateKey) };
  }

  async function sealBackup(sealKey, privJwk) {
    const iv = rand(12);
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, sealKey, enc.encode(JSON.stringify(privJwk)));
    return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) });
  }

  async function openBackup(sealKey, backup) {
    const b = JSON.parse(backup);
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(b.iv) }, sealKey, unb64(b.ct));
    return JSON.parse(dec.decode(pt));
  }

  const privCache = new Map();
  async function privKey(jwk) {
    const k = jwk.d;
    if (!privCache.has(k)) privCache.set(k, await subtle.importKey('jwk', jwk, ECDH, false, ['deriveBits']));
    return privCache.get(k);
  }
  const pubCache = new Map();
  async function pubKey(raw) {
    if (!pubCache.has(raw)) pubCache.set(raw, await subtle.importKey('raw', unb64(raw), ECDH, false, []));
    return pubCache.get(raw);
  }

  async function pairKey(myPrivJwk, theirPub, msgId, sender, recipient) {
    const secret = await subtle.deriveBits({ name: 'ECDH', public: await pubKey(theirPub) }, await privKey(myPrivJwk), 256);
    const hk = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(msgId), info: enc.encode('comms-dm-v1|' + sender + '|' + recipient) }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  // content: any JSON value. recipients: [{addr, pub}] (include yourself to read it later).
  async function seal(content, { msgId, sender, myPriv, recipients }) {
    const raw = rand(32);
    const key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const iv = rand(12);
    const aad = enc.encode(msgId + '|' + sender);
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, enc.encode(JSON.stringify(content)));
    const keys = {};
    for (const r of recipients) {
      const wk = await pairKey(myPriv, r.pub, msgId, sender, r.addr);
      const wiv = rand(12);
      keys[r.addr] = { iv: b64(wiv), k: b64(await subtle.encrypt({ name: 'AES-GCM', iv: wiv }, wk, raw)) };
    }
    return { v: 1, alg: 'p256-hkdf-aes256gcm', iv: b64(iv), ct: b64(ct), keys };
  }

  async function open(env, { msgId, sender, senderPub, me, myPriv }) {
    const mine = env.keys && env.keys[me];
    if (!mine) throw new Error('not sealed for this account');
    const wk = await pairKey(myPriv, senderPub, msgId, sender, me);
    const raw = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(mine.iv) }, wk, unb64(mine.k));
    const key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(env.iv), additionalData: enc.encode(msgId + '|' + sender) }, key, unb64(env.ct));
    return JSON.parse(dec.decode(pt));
  }

  // Files in conversations: encrypted before upload; key and iv travel inside the sealed message.
  async function encryptFile(buf) {
    const raw = rand(32), iv = rand(12);
    const key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, buf);
    return { data: ct, key: b64(raw), iv: b64(iv) };
  }
  async function decryptFile(buf, keyB64, ivB64) {
    const key = await subtle.importKey('raw', unb64(keyB64), 'AES-GCM', false, ['decrypt']);
    return subtle.decrypt({ name: 'AES-GCM', iv: unb64(ivB64) }, key, buf);
  }

  // 30 digits in groups of 5: compare these out loud to be sure nobody is in between.
  async function fingerprint(pub) {
    const h = new Uint8Array(await subtle.digest('SHA-256', unb64(pub)));
    const groups = [];
    for (let i = 0; i < 6; i++) {
      const n = ((h[i * 3] << 16) | (h[i * 3 + 1] << 8) | h[i * 3 + 2]) % 100000;
      groups.push(String(n).padStart(5, '0'));
    }
    return groups.join(' ');
  }
  async function safetyNumber(pubA, pubB) {
    const [a, b] = [await fingerprint(pubA), await fingerprint(pubB)].sort();
    return a + ' ' + b;
  }

  const newId = () => hex(rand(16));
  return { passwordKeys, newIdentity, sealBackup, openBackup, seal, open, encryptFile, decryptFile, fingerprint, safetyNumber, newId, b64, unb64 };
})();
