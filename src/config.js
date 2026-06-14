export function loadConfig(env = process.env) {
  const port = Number(env.PORT || 1234);
  const adminSecret = env.ADMIN_SECRET || '';
  const dataDir = env.DATA_DIR || 'data';
  const storeDebounce = Number(env.STORE_DEBOUNCE_MS || 2000);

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
