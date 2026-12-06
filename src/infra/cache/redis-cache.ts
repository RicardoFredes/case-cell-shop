import { createClient } from 'redis';
import type { Logger } from '@/infra/telemetry/logger.js';
import { backoffDelayMs } from '@/shared/async/backoff.js';
import { withTimeout } from '@/shared/async/with-timeout.js';
import type { Cache } from './cache.js';

/** Only the commands the cache uses, so unit tests can pass a typed double. */
export type RedisCommands = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { expiration: { type: 'PX'; value: number } }): Promise<unknown>;
  ping(): Promise<string>;
};

type RedisCacheOptions = {
  client: RedisCommands;
  /** A slow Redis must not hold the request: past this, the command fails and the caller skips the cache. */
  commandTimeoutMs: number;
  /** Namespace for the keys (e.g. isolates integration tests sharing one Redis). */
  keyPrefix?: string;
};

export class RedisCache implements Cache {
  private readonly client: RedisCommands;
  private readonly commandTimeoutMs: number;
  private readonly keyPrefix: string;

  constructor({ client, commandTimeoutMs, keyPrefix = '' }: RedisCacheOptions) {
    this.client = client;
    this.commandTimeoutMs = commandTimeoutMs;
    this.keyPrefix = keyPrefix;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const raw = await withTimeout(() => this.client.get(this.keyPrefix + key), {
      ms: this.commandTimeoutMs,
      operation: 'cache.get',
    });
    return raw === null ? undefined : (JSON.parse(raw) as T);
  }

  /** Health probe for readiness: resolves when Redis answers within the command timeout. */
  async ping(): Promise<void> {
    await withTimeout(() => this.client.ping(), { ms: this.commandTimeoutMs, operation: 'cache.ping' });
  }

  async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
    await withTimeout(
      () =>
        this.client.set(this.keyPrefix + key, JSON.stringify(value), {
          expiration: { type: 'PX', value: ttlMs },
        }),
      { ms: this.commandTimeoutMs, operation: 'cache.set' },
    );
  }
}

type CreateRedisCacheOptions = {
  url: string;
  commandTimeoutMs: number;
  connectTimeoutMs: number;
  logger: Logger;
  keyPrefix?: string;
};

const RECONNECT_BACKOFF = { baseMs: 100, maxMs: 5_000 };

/**
 * Connects in the background and never blocks the caller: with Redis down, the process still boots and
 * every command fails at once (no offline queue), so the storefront goes straight to the ERP until the
 * connection is back.
 */
export function createRedisCache({
  url,
  commandTimeoutMs,
  connectTimeoutMs,
  logger,
  keyPrefix,
}: CreateRedisCacheOptions) {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: connectTimeoutMs,
      reconnectStrategy: (retries) => backoffDelayMs(retries + 1, RECONNECT_BACKOFF),
    },
  });
  // Without an `error` listener, a Redis error would crash the process.
  client.on('error', (err: unknown) => {
    logger.warn({ event: 'cache.redis_error', err }, 'erro no Redis; cache indisponível até reconectar');
  });
  client.on('ready', () => {
    logger.info({ event: 'cache.redis_connected' }, 'Redis conectado');
  });
  // The reconnect strategy never gives up, so this promise only settles once connected (or on close).
  client.connect().catch((err: unknown) => {
    logger.warn({ event: 'cache.redis_error', err }, 'conexão com o Redis encerrada');
  });

  return {
    cache: new RedisCache({ client, commandTimeoutMs, keyPrefix }),
    close: async () => {
      if (client.isOpen) await client.close();
    },
  };
}
