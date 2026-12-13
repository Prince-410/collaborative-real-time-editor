import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createApp } from './app';
import { loadConfig } from './config';
import { log } from './log';
import { migrate } from './migrate';
import { MemoryPersistence } from './persistence/memory';
import { PostgresPersistence } from './persistence/postgres';
import type { Persistence } from './persistence/types';
import { LocalBus } from './pubsub/local';
import { RedisPubSub } from './pubsub/redis';
import type { PubSub } from './pubsub/types';

// Load the repo-root .env if there is one (values already in the environment win).
const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const config = loadConfig();

let persistence: Persistence;
let pubsub: PubSub & { connect?: () => Promise<void> };
if (process.env.STORAGE === 'memory') {
  // No Docker needed; single instance only, nothing survives a restart.
  log.warn('STORAGE=memory: using in-memory storage and bus');
  persistence = new MemoryPersistence();
  pubsub = new LocalBus().connect(config.serverId);
} else {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
  pool.on('error', (err) => log.warn('postgres pool error', { err: err.message }));
  await migrate(pool);
  persistence = new PostgresPersistence(pool);
  const redis = new RedisPubSub(config.redisUrl, config.serverId);
  await redis.connect();
  pubsub = redis;
}

const app = createApp({ config, persistence, pubsub });
app.server.listen(config.port, () => {
  log.info('server listening', { port: config.port, serverId: config.serverId });
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  try {
    await app.close();
    await pubsub.close();
    await persistence.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
