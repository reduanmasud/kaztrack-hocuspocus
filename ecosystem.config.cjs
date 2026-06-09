// PM2 process definition for the KazTrack Hocuspocus server.
//
// NOTE: this file is `.cjs`, not `.js`, on purpose — the package is ESM
// ("type": "module"), so PM2's CommonJS config loader needs the .cjs extension
// (a plain .js with module.exports throws "module is not defined in ES module
// scope").
//
// Start with:  pm2 start ecosystem.config.cjs
//
// Why this matters: it runs `node` DIRECTLY (not `npm start`). PM2 then manages
// the node process itself, so its restart/stop signal reaches the server's
// graceful-shutdown handler — the port is released cleanly and no orphaned
// node child can keep holding it (which caused the EADDRINUSE crash loop).

module.exports = {
    apps: [
        {
            name: 'kaztrack-hocuspocus',
            script: 'server.js',
            cwd: __dirname,
            // Load .env (Node >= 20.6). Same as the package.json `start` script.
            node_args: '--env-file=.env',
            exec_mode: 'fork',
            instances: 1,
            autorestart: true,
            // Give the SIGINT/SIGTERM handler time to flush open documents.
            kill_timeout: 5000,
            // Back off instead of hammering restarts on a persistent failure.
            max_restarts: 10,
            restart_delay: 2000,
            max_memory_restart: '300M',
        },
    ],
};
