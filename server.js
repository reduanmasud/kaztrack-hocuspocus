import { loadConfig } from './src/config.js';
import { BackendStore } from './src/store.js';
import { createAdminRouter } from './src/admin-router.js';
import { buildServer } from './src/hocuspocus.js';

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(`[hocuspocus] ${e.message}`);
  process.exit(1);
}

// Store only matters when the admin UI is enabled.
let store = null;
if (config.adminEnabled) {
  try {
    store = new BackendStore({ dataDir: config.dataDir, adminSecret: config.adminSecret });
  } catch (e) {
    console.error(`[hocuspocus] failed to load backend store: ${e.message}`);
    process.exit(1);
  }
}

const adminRouter = createAdminRouter({ store, config });
const { server, log } = buildServer({ store, config, adminRouter });

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} — flushing open documents…`);
  try {
    await server.destroy();
  } catch (e) {
    console.error('[hocuspocus] shutdown error', e);
  }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server
  .listen()
  .then(() => {
    const count = (config.adminEnabled ? store.all().length : 0) + (config.legacy ? 1 : 0);
    log(`listening on :${config.port} — admin ${config.adminEnabled ? 'enabled' : 'disabled'}, ${count} backend(s)`);
  })
  .catch((e) => {
    console.error('[hocuspocus] failed to bind', e);
    process.exit(1);
  });
