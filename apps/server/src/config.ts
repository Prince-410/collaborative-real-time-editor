import { randomId } from '@collab/protocol';

export interface Config {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  /** Browser origins allowed to call the API and open WebSockets. */
  corsOrigins: string[];
  /** Unique per process; used to ignore our own messages on the Redis bus. */
  serverId: string;
  /** Fold the op log into a snapshot once this many ops have been written since the last one. */
  compactAfterOps: number;
  /** Unload a document this long after its last local client disconnects. */
  roomIdleMs: number;
  /** How often an open room re-reads Postgres to catch ops missed on the (lossy) Redis bus. */
  antiEntropyMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 4000),
    databaseUrl: env.DATABASE_URL ?? 'postgres://collab:collab@localhost:5432/collab',
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    corsOrigins: (env.CORS_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    serverId: env.SERVER_ID ?? `srv-${randomId(6)}`,
    compactAfterOps: Number(env.COMPACT_AFTER_OPS ?? 500),
    roomIdleMs: Number(env.ROOM_IDLE_MS ?? 30_000),
    antiEntropyMs: Number(env.ANTI_ENTROPY_MS ?? 30_000),
  };
}
