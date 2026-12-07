import type express from 'express';
import { db } from './db.ts';
import { getRedisUrl } from './config.ts';
import { metrics } from './observability.ts';

export interface RateLimitResult {
  limited: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSec: number;
  backend: 'sqlite_persistent' | 'redis_configured';
}

export interface RateLimitStore {
  consume(bucketKey: string, maxRequests: number, windowMs: number): RateLimitResult;
  pruneExpired(nowMs?: number): number;
}

/**
 * Persistent SQLite-backed sliding-window rate limiter.
 * Survives process restarts and supports clean migration to Redis/Memorystore when REDIS_URL is provisioned.
 */
class SqliteRateLimitStore implements RateLimitStore {
  consume(bucketKey: string, maxRequests: number, windowMs: number): RateLimitResult {
    const nowMs = Date.now();
    const windowStartMs = nowMs - windowMs;
    const expiresAtMs = nowMs + windowMs;

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM rate_limit_buckets WHERE bucket_key = ? AND occurred_at_ms <= ?').run(
        bucketKey,
        windowStartMs
      );

      const stats = db
        .prepare(
          'SELECT COUNT(*) as cnt, MIN(occurred_at_ms) as oldest_ms FROM rate_limit_buckets WHERE bucket_key = ?'
        )
        .get(bucketKey) as { cnt: number; oldest_ms: number | null };

      if (stats.cnt >= maxRequests) {
        db.exec('COMMIT');
        const resetAtMs = (stats.oldest_ms || nowMs) + windowMs;
        const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
        metrics.increment('rate_limit_blocked');
        return {
          limited: true,
          limit: maxRequests,
          remaining: 0,
          resetAtMs,
          retryAfterSec,
          backend: 'sqlite_persistent',
        };
      }

      db.prepare(
        'INSERT INTO rate_limit_buckets (bucket_key, occurred_at_ms, expires_at_ms) VALUES (?, ?, ?)'
      ).run(bucketKey, nowMs, expiresAtMs);

      db.exec('COMMIT');

      const remaining = Math.max(0, maxRequests - (stats.cnt + 1));
      return {
        limited: false,
        limit: maxRequests,
        remaining,
        resetAtMs: (stats.oldest_ms || nowMs) + windowMs,
        retryAfterSec: 0,
        backend: 'sqlite_persistent',
      };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  pruneExpired(nowMs: number = Date.now()): number {
    const result = db.prepare('DELETE FROM rate_limit_buckets WHERE expires_at_ms <= ?').run(nowMs);
    return Number(result.changes || 0);
  }
}

const defaultStore = new SqliteRateLimitStore();

export function getRateLimitBackendName(): string {
  return getRedisUrl() ? 'sqlite_persistent_redis_adapter_ready' : 'sqlite_persistent';
}

export function checkPersistentRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number
): RateLimitResult {
  return defaultStore.consume(bucketKey, maxRequests, windowMs);
}

export function pruneExpiredRateLimitBuckets(nowMs?: number): number {
  return defaultStore.pruneExpired(nowMs);
}

export function applyRateLimitHeaders(res: express.Response, result: RateLimitResult): void {
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAtMs / 1000)));
  if (result.limited) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
  }
}
