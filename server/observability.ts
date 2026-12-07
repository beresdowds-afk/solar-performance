import crypto from 'node:crypto';
import type express from 'express';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERN = /(password|secret|token|authorization|cookie|key_material|code_verifier|api_key|private_key)/i;

function getConfiguredLogLevel(): LogLevel {
  const raw = String(process.env.LOG_LEVEL || 'info').toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  return 'info';
}

export function redactSensitiveFields(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveFields(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSensitiveFields(v, depth + 1);
    }
  }
  return out;
}

function emitLog(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[getConfiguredLogLevel()]) {
    return;
  }
  if (process.env.SUPPRESS_TEST_LOGS === 'true' && level !== 'error') {
    return;
  }
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: process.env.OTEL_SERVICE_NAME || 'solar-performance-intelligence',
    event,
    ...(redactSensitiveFields(fields) as Record<string, unknown>),
  };
  const serialized = JSON.stringify(entry);
  if (level === 'error') {
    console.error(serialized);
  } else if (level === 'warn') {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
}

export const logger = {
  debug: (event: string, fields?: Record<string, unknown>) => emitLog('debug', event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emitLog('info', event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emitLog('warn', event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emitLog('error', event, fields),
};

// Lightweight Prometheus-compatible in-process metrics store
class MetricsRegistry {
  private httpRequestsTotal = new Map<string, number>();
  private httpDurationBuckets = new Map<string, number>();
  private counters = new Map<string, number>();
  private readonly startedAtMs = Date.now();
  private readonly latencyBoundsMs = [10, 50, 100, 250, 500, 1000, 2500, 5000];

  observeHttpRequest(method: string, routeGroup: string, statusCode: number, durationMs: number): void {
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const key = `method="${method}",route="${routeGroup}",status="${statusClass}"`;
    this.httpRequestsTotal.set(key, (this.httpRequestsTotal.get(key) || 0) + 1);

    for (const bound of this.latencyBoundsMs) {
      if (durationMs <= bound) {
        const bKey = `le="${bound}"`;
        this.httpDurationBuckets.set(bKey, (this.httpDurationBuckets.get(bKey) || 0) + 1);
      }
    }
    this.httpDurationBuckets.set('le="+Inf"', (this.httpDurationBuckets.get('le="+Inf"') || 0) + 1);
  }

  increment(name: string, amount = 1): void {
    this.counters.set(name, (this.counters.get(name) || 0) + amount);
  }

  getCounter(name: string): number {
    return this.counters.get(name) || 0;
  }

  renderPrometheusText(extraGauges: Record<string, number> = {}): string {
    const lines: string[] = [];
    lines.push('# HELP sp_process_uptime_seconds Process uptime in seconds.');
    lines.push('# TYPE sp_process_uptime_seconds gauge');
    lines.push(`sp_process_uptime_seconds ${Math.round((Date.now() - this.startedAtMs) / 1000)}`);

    lines.push('# HELP sp_http_requests_total Total HTTP API requests served.');
    lines.push('# TYPE sp_http_requests_total counter');
    for (const [labels, count] of this.httpRequestsTotal.entries()) {
      lines.push(`sp_http_requests_total{${labels}} ${count}`);
    }

    lines.push('# HELP sp_http_request_duration_ms_bucket HTTP request latency histogram in milliseconds.');
    lines.push('# TYPE sp_http_request_duration_ms_bucket histogram');
    for (const bound of [...this.latencyBoundsMs.map(String), '+Inf']) {
      const val = this.httpDurationBuckets.get(`le="${bound}"`) || 0;
      lines.push(`sp_http_request_duration_ms_bucket{le="${bound}"} ${val}`);
    }

    for (const [name, val] of this.counters.entries()) {
      const safeName = name.replace(/[^a-zA-Z0-9_]/g, '_');
      lines.push(`# TYPE sp_${safeName}_total counter`);
      lines.push(`sp_${safeName}_total ${val}`);
    }

    for (const [name, val] of Object.entries(extraGauges)) {
      const safeName = name.replace(/[^a-zA-Z0-9_]/g, '_');
      lines.push(`# TYPE sp_${safeName} gauge`);
      lines.push(`sp_${safeName} ${val}`);
    }

    return `${lines.join('\n')}\n`;
  }
}

export const metrics = new MetricsRegistry();

function normalizeRouteGroup(urlPath: string): string {
  const clean = urlPath.split('?')[0];
  if (!clean.startsWith('/api')) return clean === '/healthz' || clean === '/readyz' || clean === '/metrics' ? clean : 'static';
  return clean
    .replace(/\/[a-z]{2,6}_[A-Za-z0-9_-]{6,}/g, '/:id')
    .replace(/\/tenant-[A-Za-z0-9_-]+/g, '/:orgId')
    .replace(/\/inst-[A-Za-z0-9_-]+/g, '/:installationId')
    .replace(/\/case-[A-Za-z0-9_-]+/g, '/:caseId')
    .replace(/\/[0-9a-f]{8,}/gi, '/:id');
}

function generateTraceParent(): string {
  const traceId = crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  return `00-${traceId}-${spanId}-01`;
}

export function observabilityMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  const startNs = process.hrtime.bigint();

  const incomingReqId = String(req.header('x-request-id') || '').trim();
  const requestId = /^[A-Za-z0-9._-]{4,128}$/.test(incomingReqId) ? incomingReqId : `req_${crypto.randomUUID()}`;

  const incomingTrace = String(req.header('traceparent') || '').trim();
  const traceparent = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(incomingTrace)
    ? incomingTrace
    : generateTraceParent();

  (req as unknown as { requestId?: string; traceparent?: string }).requestId = requestId;
  (req as unknown as { requestId?: string; traceparent?: string }).traceparent = traceparent;

  res.setHeader('X-Request-ID', requestId);
  res.setHeader('traceparent', traceparent);

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const routeGroup = normalizeRouteGroup(req.originalUrl || req.url);
    metrics.observeHttpRequest(req.method, routeGroup, res.statusCode, durationMs);

    if (req.originalUrl.startsWith('/api') || req.originalUrl === '/healthz' || req.originalUrl === '/readyz') {
      logger.info('HTTP_REQUEST_COMPLETED', {
        request_id: requestId,
        traceparent,
        method: req.method,
        path: req.originalUrl.split('?')[0],
        route_group: routeGroup,
        status: res.statusCode,
        duration_ms: Math.round(durationMs * 100) / 100,
      });
    }
  });

  next();
}
