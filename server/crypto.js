'use strict';
// AES-256-GCM encryption for collections and settings stored in the database.
// Imported collections often contain secrets (HMAC keys, tokens), so nothing is stored in plain text.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function loadKey(dataDir, keyHex) {
  if (keyHex) {
    if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error('PORTAL_SECRET_KEY must be 64 hex characters');
    return Buffer.from(keyHex, 'hex');
  }
  const file = path.join(dataDir, 'secret.key');
  if (fs.existsSync(file)) {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('data/secret.key is not a valid 64-character hex key');
    return Buffer.from(hex, 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
  return key;
}

function makeBox(key) {
  return {
    encrypt(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
      return 'v1.' + [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
    },
    decrypt(blob) {
      const parts = String(blob).split('.');
      if (parts[0] !== 'v1' || parts.length !== 4) throw new Error('Unknown encrypted format');
      const [iv, tag, enc] = parts.slice(1).map((p) => Buffer.from(p, 'base64'));
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
    },
  };
}

module.exports = { loadKey, makeBox };
