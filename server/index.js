'use strict';
const config = require('./config');
const { openDb } = require('./db');
const { loadKey, makeBox } = require('./crypto');
const { createStore } = require('./store');
const { createRunner } = require('./runs');
const { createApp } = require('./app');

const db = openDb(config.dataDir);
const box = makeBox(loadKey(config.dataDir, config.secretKeyHex));
const store = createStore(db, box);
const runner = createRunner({ db, store, config });
const app = createApp({ db, store, runner, config });

const server = app.listen(config.port, config.host, () => {
  console.log('API Checker is running: open http://localhost:' + config.port);
  if (config.host !== '127.0.0.1' && config.host !== '::1' && config.host !== 'localhost') {
    console.log('Note: listening on ' + config.host + '. Only do this inside Docker, and publish the port on 127.0.0.1 only.');
  }
});

function stop() {
  runner.cancel();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
