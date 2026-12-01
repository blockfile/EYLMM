'use strict';
// ELYMM's API server (spec 1, 8): config → db → express. It holds no key, never loads a wallet or
// a sender, and writes only operator commands.
require('dotenv').config();
const { loadConfig } = require('./src/config');
const { createLog } = require('./src/log');
const { connect, ensureIndexes } = require('./src/db');
const { createApp } = require('./src/api/app');

async function main() {
  const config = loadConfig(process.env);
  const log = createLog({ name: 'server', level: process.env.LOG_LEVEL || 'info' });
  const { client, db } = await connect(config.mongoUri, config.mongoDb);
  await ensureIndexes(db);
  const app = createApp({ db, config, log });
  const server = app.listen(config.api.port, () => log.info(`ELYMM API on port ${config.api.port}${config.api.operatorApiKey ? '' : ' (operator routes disabled: no OPERATOR_API_KEY)'}`));
  const shutdown = (signal) => {
    log.info(`${signal}: closing`);
    server.close();
    server.closeAllConnections(); // SSE streams would otherwise hold it open
    client.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`ELYMM API stopped: ${err.message}\n`);
  process.exit(1);
});
