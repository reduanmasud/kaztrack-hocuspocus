export function loadConfig(env = process.env) {
  const port = Number(env.PORT || 1234);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer 1-65535 (got "${env.PORT}").`);
  }
  const adminSecret = env.ADMIN_SECRET || '';
  if (adminSecret && adminSecret.length < 32) {
    throw new Error('ADMIN_SECRET must be at least 32 characters.');
  }
  const dataDir = env.DATA_DIR || 'data';
  const storeDebounce = Number(env.STORE_DEBOUNCE_MS || 2000);
  if (!Number.isFinite(storeDebounce) || storeDebounce < 0) {
    throw new Error(`STORE_DEBOUNCE_MS must be a non-negative number (got "${env.STORE_DEBOUNCE_MS}").`);
  }

  const legacyUrl = (env.LARAVEL_INTERNAL_URL || '').replace(/\/+$/, '');
  const legacy = legacyUrl && env.JWT_SECRET && env.WEBHOOK_SECRET
    ? {
        id: 'legacy',
        name: 'Default (.env)',
        url: legacyUrl,
        jwtSecret: env.JWT_SECRET,
        webhookSecret: env.WEBHOOK_SECRET,
      }
    : null;

  if (!adminSecret && !legacy) {
    throw new Error(
      'Set ADMIN_SECRET to enable the admin UI, or provide legacy ' +
        'LARAVEL_INTERNAL_URL + JWT_SECRET + WEBHOOK_SECRET.',
    );
  }

  return {
    port,
    adminSecret,
    adminEnabled: Boolean(adminSecret),
    dataDir,
    storeDebounce,
    legacy,
  };
}
