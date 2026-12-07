import crypto from 'node:crypto';
import { getBillingGraceDays, isTestEnv } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import { runDataRetentionPurge } from './governance.ts';
import { logger, metrics } from './observability.ts';
import { consumeOutboxBatch } from './outboxConsumer.ts';
import { pruneExpiredRateLimitBuckets } from './rateLimit.ts';

export interface LifecycleSweepSummary {
  run_id: string;
  trigger_source: 'scheduled' | 'admin_manual';
  trials_expired: number;
  cancellations_finalized: number;
  past_due_suspended: number;
  outbox_enqueued: number;
  outbox_dispatched: number;
  rate_buckets_pruned: number;
  retention_purged: {
    sessions_purged: number;
    challenges_purged: number;
    weather_cache_purged: number;
    push_logs_purged: number;
  };
  started_at: string;
  completed_at: string;
}

let workerTimer: NodeJS.Timeout | null = null;

/**
 * Idempotent subscription lifecycle & retention worker sweep:
 * 1. Transitions expired TRIALING subscriptions -> TRIAL_EXPIRED
 * 2. Finalizes CANCEL_AT_PERIOD_END subscriptions whose billing period has ended -> CANCELLED
 * 3. Suspends PAST_DUE subscriptions past BILLING_GRACE_DAYS -> SUSPENDED
 * 4. Leaves emitted outbox_events pending for the Transactional Outbox Consumer (webhooks, Sendchamp email, VAPID push)
 * 5. Runs NDPA/GDPR automated data retention purge (expired sessions, challenges, weather cache, aged push logs)
 * 6. Prunes expired persistent rate_limit_buckets
 */
export function runSubscriptionLifecycleSweep(
  triggerSource: 'scheduled' | 'admin_manual' = 'scheduled',
  nowDate: Date = new Date()
): LifecycleSweepSummary {
  const startedAt = nowDate.toISOString();
  const runId = `lcy_${crypto.randomUUID().slice(0, 10)}`;
  const graceDays = getBillingGraceDays();
  const graceCutoffIso = new Date(nowDate.getTime() - graceDays * 86400 * 1000).toISOString();

  let trialsExpired = 0;
  let cancellationsFinalized = 0;
  let pastDueSuspended = 0;
  let outboxEnqueued = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    // 1. Expire finished trials
    const expiredTrials = db
      .prepare(
        `SELECT id, scope_type, scope_id FROM subscriptions
         WHERE status = 'TRIALING' AND trial_ends_at IS NOT NULL AND trial_ends_at < ?`
      )
      .all(startedAt) as Array<{ id: string; scope_type: string; scope_id: string }>;

    for (const sub of expiredTrials) {
      db.prepare(`UPDATE subscriptions SET status = 'TRIAL_EXPIRED' WHERE id = ?`).run(sub.id);
      db.prepare(
        `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
         VALUES (?, 'subscription', ?, 'subscription.trial_expired', ?, ?, 0)`
      ).run(
        `obx_${crypto.randomUUID().slice(0, 10)}`,
        sub.id,
        JSON.stringify({ subscription_id: sub.id, scope_type: sub.scope_type, scope_id: sub.scope_id }),
        startedAt
      );
      if (sub.scope_type === 'ORGANISATION') {
        recordAuditEvent({
          tenant_id: sub.scope_id,
          actor_user_id: 'system-lifecycle-worker',
          actor_role: 'platform_admin',
          action: 'SUBSCRIPTION_TRIAL_EXPIRED_AUTO',
          resource_type: 'subscription',
          resource_id: sub.id,
          details: { run_id: runId },
        });
      }
      trialsExpired += 1;
      outboxEnqueued += 1;
    }

    // 2. Finalize scheduled cancellations
    const endingCancels = db
      .prepare(
        `SELECT id, scope_type, scope_id FROM subscriptions
         WHERE status = 'CANCEL_AT_PERIOD_END' AND current_period_end < ?`
      )
      .all(startedAt) as Array<{ id: string; scope_type: string; scope_id: string }>;

    for (const sub of endingCancels) {
      db.prepare(`UPDATE subscriptions SET status = 'CANCELLED' WHERE id = ?`).run(sub.id);
      db.prepare(
        `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
         VALUES (?, 'subscription', ?, 'subscription.cancelled_at_period_end', ?, ?, 0)`
      ).run(
        `obx_${crypto.randomUUID().slice(0, 10)}`,
        sub.id,
        JSON.stringify({ subscription_id: sub.id, scope_type: sub.scope_type, scope_id: sub.scope_id }),
        startedAt
      );
      cancellationsFinalized += 1;
      outboxEnqueued += 1;
    }

    // 3. Suspend PAST_DUE subscriptions past grace period
    const overduePastDue = db
      .prepare(
        `SELECT id, scope_type, scope_id FROM subscriptions
         WHERE status = 'PAST_DUE' AND current_period_end < ?`
      )
      .all(graceCutoffIso) as Array<{ id: string; scope_type: string; scope_id: string }>;

    for (const sub of overduePastDue) {
      db.prepare(`UPDATE subscriptions SET status = 'SUSPENDED' WHERE id = ?`).run(sub.id);
      db.prepare(
        `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
         VALUES (?, 'subscription', ?, 'subscription.suspended_grace_expired', ?, ?, 0)`
      ).run(
        `obx_${crypto.randomUUID().slice(0, 10)}`,
        sub.id,
        JSON.stringify({
          subscription_id: sub.id,
          scope_type: sub.scope_type,
          scope_id: sub.scope_id,
          grace_days: graceDays,
        }),
        startedAt
      );
      if (sub.scope_type === 'ORGANISATION') {
        recordAuditEvent({
          tenant_id: sub.scope_id,
          actor_user_id: 'system-lifecycle-worker',
          actor_role: 'platform_admin',
          action: 'SUBSCRIPTION_SUSPENDED_PAST_GRACE',
          resource_type: 'subscription',
          resource_id: sub.id,
          details: { run_id: runId, grace_days: graceDays },
        });
      }
      pastDueSuspended += 1;
      outboxEnqueued += 1;
    }

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }

  // 4. Prune expired persistent rate-limit records & run NDPA/GDPR retention purge
  const rateBucketsPruned = pruneExpiredRateLimitBuckets(nowDate.getTime());
  const retentionResult = runDataRetentionPurge(triggerSource);
  const completedAt = new Date().toISOString();

  db.prepare(
    `INSERT INTO subscription_lifecycle_runs (
      id, trigger_source, trials_expired, cancellations_finalized, past_due_suspended,
      outbox_dispatched, rate_buckets_pruned, started_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    runId,
    triggerSource,
    trialsExpired,
    cancellationsFinalized,
    pastDueSuspended,
    0,
    rateBucketsPruned,
    startedAt,
    completedAt
  );

  metrics.increment('lifecycle_sweeps');
  if (trialsExpired > 0) metrics.increment('lifecycle_trials_expired', trialsExpired);
  if (pastDueSuspended > 0) metrics.increment('lifecycle_past_due_suspended', pastDueSuspended);

  const summary: LifecycleSweepSummary = {
    run_id: runId,
    trigger_source: triggerSource,
    trials_expired: trialsExpired,
    cancellations_finalized: cancellationsFinalized,
    past_due_suspended: pastDueSuspended,
    outbox_enqueued: outboxEnqueued,
    outbox_dispatched: 0,
    rate_buckets_pruned: rateBucketsPruned,
    retention_purged: {
      sessions_purged: retentionResult.sessions_purged,
      challenges_purged: retentionResult.challenges_purged,
      weather_cache_purged: retentionResult.weather_cache_purged,
      push_logs_purged: retentionResult.push_logs_purged,
    },
    started_at: startedAt,
    completed_at: completedAt,
  };

  logger.info('SUBSCRIPTION_LIFECYCLE_SWEEP_COMPLETED', summary as unknown as Record<string, unknown>);
  return summary;
}

export function startLifecycleWorker(intervalMs = 5 * 60 * 1000): void {
  if (workerTimer || isTestEnv()) return;
  const tick = () => {
    try {
      runSubscriptionLifecycleSweep('scheduled');
      consumeOutboxBatch().catch((err) => {
        logger.error('LIFECYCLE_OUTBOX_DISPATCH_FAILED', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      logger.error('LIFECYCLE_SCHEDULED_SWEEP_FAILED', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  tick();
  workerTimer = setInterval(tick, intervalMs);
  workerTimer.unref();
}

export function stopLifecycleWorker(): void {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}
