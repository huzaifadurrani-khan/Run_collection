'use strict';
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function openDb(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'api-checker.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS apps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      collection_enc TEXT NOT NULL,
      settings_enc TEXT NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      ready INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      state TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      total INTEGER NOT NULL DEFAULT 0,
      note TEXT
    );
    CREATE TABLE IF NOT EXISTS app_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      app_id INTEGER,
      app_name TEXT NOT NULL,
      state TEXT NOT NULL,
      verdict TEXT,
      summary_json TEXT,
      error TEXT,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_app_runs_run ON app_runs(run_id);
    CREATE INDEX IF NOT EXISTS idx_app_runs_app ON app_runs(app_id, id);
    CREATE TABLE IF NOT EXISTS results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_run_id INTEGER NOT NULL REFERENCES app_runs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      req_key TEXT NOT NULL,
      folder TEXT,
      name TEXT NOT NULL,
      method TEXT,
      url TEXT,
      host TEXT,
      status INTEGER,
      ms INTEGER,
      bytes INTEGER,
      outcome TEXT NOT NULL,
      kind TEXT,
      hint TEXT,
      reason TEXT,
      expected TEXT,
      assertions_json TEXT,
      body TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_results_app_run ON results(app_run_id, seq);
  `);
  return db;
}

module.exports = { openDb };
