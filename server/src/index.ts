import { config } from './config';
import { createApp } from './app';
import { migrate } from './db/migrate';
import { closePool } from './db/pool';

async function main(): Promise<void> {
  if (config.migrateOnStart) {
    try {
      await migrate();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[ONE OS] migration failed at startup:', err);
      if (config.isProd) process.exit(1);
    }
  }
  const app = createApp();
  const server = app.listen(config.port, '0.0.0.0', () => {
    // eslint-disable-next-line no-console
    console.log(`[ONE OS] ${config.appName} server listening on 0.0.0.0:${config.port} (${config.env})`);
  });

  const shutdown = (signal: string) => {
    // eslint-disable-next-line no-console
    console.log(`[ONE OS] received ${signal}, shutting down`);
    server.close(() => {
      closePool()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[ONE OS] fatal startup error', err);
  process.exit(1);
});
