'use strict';
// Reads settings from .env (if present) and the process environment. Defaults keep the tool local-only.
const path = require('path');
const fs = require('fs');

const root = path.resolve(__dirname, '..');
try {
  process.loadEnvFile(path.join(root, '.env'));
} catch (e) {
  /* .env is optional */
}

function int(name, def, min, max) {
  const n = parseInt(process.env[name] || '', 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

const dataDir = path.resolve(root, process.env.DATA_DIR || './data');
fs.mkdirSync(dataDir, { recursive: true });

module.exports = {
  root,
  host: process.env.HOST || '127.0.0.1',
  port: int('PORT', 3000, 1, 65535),
  dataDir,
  secretKeyHex: (process.env.PORTAL_SECRET_KEY || '').trim(),
  appDeadlineMs: int('RUN_APP_DEADLINE_MS', 120000, 5000, 3600000),
  keepRuns: int('KEEP_RUNS', 30, 1, 1000),
};
