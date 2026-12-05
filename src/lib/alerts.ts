import { getRedis } from './redis';
import { logAuditEvent } from './audit-log';
import { runHealthChecks, type HealthCheck } from './execution-health';
import { emailCriticalAlert } from './alert-email';

/* ------------------------------------------------------------------ */
/*  Types                                                               */
/* ------------------------------------------------------------------ */

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertStatus = 'open' | 'acknowledged' | 'resolved';

export interface Alert {
  id: string;
  createdAt: string;
  severity: AlertSeverity;
  type: string;
  title: string;
  message: string;
  status: AlertStatus;
  link?: string;
  metadata?: any;
  acknowledgedAt?: string;
  resolvedAt?: string;
}

/* ------------------------------------------------------------------ */
/*  Redis keys                                                          */
/* ------------------------------------------------------------------ */

const ALERT_PREFIX = 'alert:';
const ALERT_SET = 'alerts:all';
/** One dedupe slot per type+severity+source; see createAlert. */
const ALERT_DEDUPE_PREFIX = 'alert-dedupe:';

/**
 * Which alert is currently open for a type+source, so a recovery can close it
 * without reading the alert list. The dedupe slot above holds the same id but
 * expires in 10 minutes; a source can be dark for hours, so recovery needs a
 * pointer that lasts as long as the alert does.
 */
const ALERT_OPEN_PREFIX = 'alert-open:';
function openAlertKey(type: string, source: string): string {
  return `${ALERT_OPEN_PREFIX}${type}:${source}`;
}
const DEDUPE_WINDOW_SECONDS = 600;
/**
 * Alerts are operational notices, not records: the digest reads the last day
 * and the pages read the newest few hundred. Until 2026-12-03 nothing expired
 * them and nothing trimmed the index -- only an operator pressing "clear
 * resolved" ever deleted one -- so they just accumulated: 14,060 of them when
 * measured on 2026-12-03, back to 2026-08-30, about 147 a day. The index now
 * keeps the newest ALERT_KEEP (roughly a month at that rate, and the digest
 * only ever reads a day) and every detail key carries the same 30-day TTL the
 * snapshot store settled on in WOW-034, so neither can grow without bound
 * again. As there, existing keys are deliberately NOT touched: deleting them
 * is Derek's call, not this change's.
 */
const ALERT_TTL_SECONDS = 30 * 24 * 60 * 60;
const ALERT_KEEP = 5000;

/* ------------------------------------------------------------------ */
/*  CRUD                                                                */
/* ------------------------------------------------------------------ */

async function saveAlert(alert: Alert, openPointer?: string): Promise<void> {
  const redis = getRedis();
  const p = redis.pipeline();
  p.set(`${ALERT_PREFIX}${alert.id}`, JSON.stringify(alert), { ex: ALERT_TTL_SECONDS });
  // Same round trip as the alert itself: one more billed command on the rare
  // create path, and it is what lets recovery cost nothing on the hot path.
  if (openPointer) p.set(openPointer, alert.id, { ex: ALERT_TTL_SECONDS });
  p.zadd(ALERT_SET, { score: Date.now(), member: alert.id });
  // Trim by rank in the same round trip: this keeps the newest ALERT_KEEP
  // whatever else is writing at the same moment, so it needs no count read
  // first and cannot race one.
  p.zremrangebyrank(ALERT_SET, 0, -ALERT_KEEP - 1);
  await p.exec();
}

export async function getAlert(id: string): Promise<Alert | null> {
  const redis = getRedis();
  const raw = await redis.get(`${ALERT_PREFIX}${id}`);
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw as unknown as Alert;
}

export async function listAlerts(limit = 100): Promise<Alert[]> {
  const redis = getRedis();
  const ids = (await redis.zrange(ALERT_SET, 0, limit - 1, { rev: true })) as string[];
  if (!ids || ids.length === 0) return [];
  // One MGET, not one GET per alert. Upstash bills per command, so reading 50
  // alerts cost 51 commands and 51 sequential round trips; it now costs 2.
  const raw = (await redis.mget(...ids.map((id) => `${ALERT_PREFIX}${id}`))) as unknown[];
  const alerts: Alert[] = [];
  for (const v of raw ?? []) {
    if (v) alerts.push(typeof v === 'string' ? JSON.parse(v) : (v as Alert));
  }
  return alerts;
}

/* ------------------------------------------------------------------ */
/*  Alert actions                                                       */
/* ------------------------------------------------------------------ */

export async function acknowledgeAlert(id: string): Promise<Alert | null> {
  const alert = await getAlert(id);
  if (!alert) return null;
  alert.status = 'acknowledged';
  alert.acknowledgedAt = new Date().toISOString();
  await saveAlert(alert);
  await logAuditEvent({
    actor: 'admin',
    eventType: 'alert_acknowledged',
    targetType: 'alert',
    targetId: id,
    summary: `Alert acknowledged: ${alert.title}`,
  });
  return alert;
}

export async function resolveAlert(id: string, by: 'admin' | 'system' = 'admin'): Promise<Alert | null> {
  const alert = await getAlert(id);
  if (!alert) return null;
  alert.status = 'resolved';
  alert.resolvedAt = new Date().toISOString();
  await saveAlert(alert);
  // Nothing is open for this type+source any more. On the recovery path the
  // pointer has already been claimed with GETDEL, so this is one wasted
  // command there; keeping it unconditional is worth more than saving it,
  // because an operator resolving by hand must not leave a pointer behind
  // that a later recovery would try to resolve a second time.
  const source = alert.metadata?.source;
  if (source) await getRedis().del(openAlertKey(alert.type, String(source)));
  await logAuditEvent({
    actor: by,
    eventType: 'alert_resolved',
    targetType: 'alert',
    targetId: id,
    summary: by === 'system'
      ? `Alert resolved automatically, the condition recovered: ${alert.title}`
      : `Alert resolved: ${alert.title}`,
  });
  return alert;
}

/**
 * Close the alerts a source raised, because the source is answering again.
 *
 * Until 2026-12-05 nothing did this: `resolveAlert` was reachable only from the
 * admin UI, so every alert ever raised stayed `open` for good. 37 of the 60
 * newest alerts were `data_source_dark`, and the newest of them named
 * Open-Meteo as not answering while Open-Meteo was in fact answering 200 --
 * the outage was a 429 burst lasting under a minute. The effect was that
 * "open critical alerts" counted history rather than state, and so could not
 * say whether anything was wrong now.
 *
 * Cost, which is why this is a pointer and not a scan: `recordSourceSuccess`
 * runs on every healthy fetch, and reading the alert list on each one is the
 * mistake that rate-limited the database in the first place (see createAlert).
 * This runs ONLY on the transition back to healthy -- proved by the DEL of the
 * failure key removing something -- and costs one GETDEL per alert type, plus
 * a resolve only if a pointer was actually held.
 *
 * GETDEL, not GET then DEL, so that when several instances recover at once
 * exactly one of them claims the alert and writes the audit entry.
 */
export async function resolveAlertsOnRecovery(source: string, types: string[]): Promise<string[]> {
  if (!types.length) return [];
  const redis = getRedis();
  const p = redis.pipeline();
  for (const type of types) p.getdel(openAlertKey(type, source));
  const ids = (await p.exec()) as (string | null)[];
  const resolved: string[] = [];
  for (const id of ids) {
    if (!id) continue;
    const alert = await getAlert(id);
    // Acknowledged or already resolved: leave the operator's decision alone.
    if (!alert || alert.status !== 'open') continue;
    await resolveAlert(id, 'system');
    resolved.push(id);
  }
  return resolved;
}

/** Every alert created at or after `sinceMs`, oldest first (alerts:all is scored by creation ms). */
export async function listAlertsSince(sinceMs: number): Promise<Alert[]> {
  const redis = getRedis();
  const ids = (await redis.zrange(ALERT_SET, sinceMs, '+inf', { byScore: true })) as string[];
  const alerts: Alert[] = [];
  // MGET per batch, not a pipeline of 200 single GETs: one round trip either
  // way, but a pipeline is billed as 200 commands and this as one (2026-12-03).
  for (let i = 0; i < ids.length; i += 200) {
    const keys = ids.slice(i, i + 200).map((id) => `${ALERT_PREFIX}${id}`);
    const raw = (await redis.mget(...keys)) as unknown[];
    for (const v of raw ?? []) {
      if (v) alerts.push(typeof v === 'string' ? JSON.parse(v) : (v as Alert));
    }
  }
  return alerts;
}

export interface StaleSweepResult {
  cutoff: string;
  scanned: number;
  missing: number;
  alreadyClosed: number;
  /** In range by index score, but raised after the cutoff -- see below. */
  tooNew: number;
  resolved: number;
}

/** Nothing may sweep alerts newer than this, however the caller asks. */
export const STALE_SWEEP_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** A bound on one sweep, so a slip cannot spend the database. */
export const STALE_SWEEP_MAX = 20000;

/**
 * Close the open alerts left behind by the years before anything resolved them.
 *
 * On 2026-12-05 `alerts:all` held 5,000 alerts -- its whole ALERT_KEEP ceiling
 * -- and every one of them was `open` and `critical`: 4,930 `data_source_dark`
 * plus 70 from the auto-market engines, dated 11-02 to 11-30 at a few hundred a
 * day. They are open because until that day `resolveAlert` was reachable only
 * from the admin UI, so nothing ever closed one when its cause passed. The
 * recovery fix added the same day only carries NEW alerts, which hold a pointer;
 * these hold none, and they pre-date the 30-day TTL, so they would have stayed
 * open for ever and gone on drowning the only number the alert system exists to
 * report. Resolving by hand was 5,000 clicks.
 *
 * It resolves. It never deletes: removing them is `clearResolved`, an operator's
 * decision, and this leaves that decision intact.
 *
 * Cost: one ZRANGE by score, one MGET per 400, one SET per alert actually
 * closed, and ONE audit event for the sweep rather than one per alert (5,000
 * audit events would be 15,000 commands to say one thing). About 5,000 commands
 * for the backlog above, roughly a cent at this plan's $0.20/100K.
 *
 * SET carries `keepTtl` so a sweep cannot resurrect a key that was already
 * counting down, which is what a bare SET would do.
 */
export async function resolveStaleOpenAlerts(beforeMs: number, max = STALE_SWEEP_MAX): Promise<StaleSweepResult> {
  const now = Date.now();
  if (!Number.isFinite(beforeMs)) throw new Error('resolveStaleOpenAlerts: cutoff is not a time');
  if (beforeMs > now - STALE_SWEEP_MIN_AGE_MS) {
    throw new Error('resolveStaleOpenAlerts: refusing a cutoff inside the last 24 hours');
  }
  const redis = getRedis();
  const result: StaleSweepResult = {
    cutoff: new Date(beforeMs).toISOString(), scanned: 0, missing: 0, alreadyClosed: 0, tooNew: 0, resolved: 0,
  };
  // The index is scored by creation time, so the old ones come back by score
  // in one command -- no need to read 5,000 alerts to find out which are old.
  const ids = ((await redis.zrange(ALERT_SET, 0, beforeMs, { byScore: true })) as string[] ?? []).slice(0, Math.max(0, max));
  result.scanned = ids.length;
  if (!ids.length) return result;

  const stamp = new Date(now).toISOString();
  for (let i = 0; i < ids.length; i += 400) {
    const batch = ids.slice(i, i + 400);
    const raw = (await redis.mget(...batch.map((id) => `${ALERT_PREFIX}${id}`))) as unknown[];
    const writes: { key: string; value: string }[] = [];
    for (const v of raw ?? []) {
      if (!v) { result.missing += 1; continue; }
      const alert = (typeof v === 'string' ? JSON.parse(v) : v) as Alert;
      if (alert.status !== 'open') { result.alreadyClosed += 1; continue; }
      // The index score is when the alert was last WRITTEN, not when it was
      // raised: saveAlert re-scores it on every save, so acknowledging an alert
      // makes it look new. Narrowing by score is only the cheap first pass; the
      // alert's own createdAt decides, so a sweep can never close something
      // raised after the cutoff.
      const born = Date.parse(alert.createdAt);
      if (!Number.isFinite(born) || born >= beforeMs) { result.tooNew += 1; continue; }
      alert.status = 'resolved';
      alert.resolvedAt = stamp;
      alert.metadata = { ...(alert.metadata ?? {}), resolvedBy: 'stale-sweep' };
      writes.push({ key: `${ALERT_PREFIX}${alert.id}`, value: JSON.stringify(alert) });
    }
    // Write in smaller pipelines: one request per 250 keeps the body well
    // inside the 10 MB request limit at ~500 bytes an alert.
    for (let j = 0; j < writes.length; j += 250) {
      const p = redis.pipeline();
      for (const w of writes.slice(j, j + 250)) p.set(w.key, w.value, { keepTtl: true });
      await p.exec();
    }
    result.resolved += writes.length;
  }

  await logAuditEvent({
    actor: 'admin',
    eventType: 'alerts_stale_swept',
    targetType: 'system',
    targetId: 'alerts',
    summary: `Stale alert sweep: ${result.resolved} resolved of ${result.scanned} created before ${result.cutoff}`
      + ` (${result.alreadyClosed} already closed, ${result.tooNew} raised later, ${result.missing} already expired).`,
  });
  return result;
}

export async function clearResolved(): Promise<number> {
  const alerts = await listAlerts(500);
  const resolved = alerts.filter(a => a.status === 'resolved');
  const redis = getRedis();
  for (const a of resolved) {
    await redis.del(`${ALERT_PREFIX}${a.id}`);
    await redis.zrem(ALERT_SET, a.id);
  }
  return resolved.length;
}

/* ------------------------------------------------------------------ */
/*  Create alert (deduplication by type within 10 minutes)              */
/* ------------------------------------------------------------------ */

async function createAlert(
  severity: AlertSeverity,
  type: string,
  title: string,
  message: string,
  link?: string,
  metadata?: any,
): Promise<Alert> {
  // Deduplicate: skip it if the same type+severity+source alert is still open
  // inside a 10-minute window. Same SOURCE too (2026-10-11): data-source
  // alarms all share the type `data_source_dark`, so an ESPN alert used to
  // swallow an Open-Meteo one raised in the same window, and that second
  // outage never got recorded.
  //
  // Why this changed (2026-12-03): the check used to read the newest 50
  // alerts and scan them in memory, costing 1 + 50 commands over 51 sequential
  // round trips on EVERY attempt, duplicates included. Every failure path in
  // the system calls raiseAlert, so an outage made the alerting itself hammer
  // the database, which is how Upstash came to rate-limit us 1,703 times
  // between 12-01 and 12-03. A dedupe slot costs one SET NX instead: the first
  // caller takes the slot, and a later one reads only the alert it points at.
  const id = `alrt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const redis = getRedis();
  const slot = `${ALERT_DEDUPE_PREFIX}${type}:${severity}:${metadata?.source ?? ''}`;
  const tookSlot = await redis.set(slot, id, { nx: true, ex: DEDUPE_WINDOW_SECONDS });
  if (!tookSlot) {
    const heldId = (await redis.get(slot)) as string | null;
    const held = heldId ? await getAlert(heldId) : null;
    // Still open: that alert already says this, so say nothing. Resolved,
    // acknowledged or already gone: the condition counts as new again, so take
    // the slot over and raise a fresh one, as the old scan did.
    if (held && held.status === 'open') return held;
    await redis.set(slot, id, { ex: DEDUPE_WINDOW_SECONDS });
  }

  const alert: Alert = {
    id,
    createdAt: new Date().toISOString(),
    severity,
    type,
    title,
    message,
    status: 'open',
    link,
    metadata,
  };

  await saveAlert(alert, metadata?.source ? openAlertKey(type, String(metadata.source)) : undefined);

  await logAuditEvent({
    actor: 'system',
    eventType: 'alert_created',
    targetType: 'alert',
    targetId: alert.id,
    summary: `Alert created: [${severity}] ${title}`,
  });

  // Tell a person (2026-10-11). Throttled per type+source inside, never throws.
  await emailCriticalAlert(alert);

  return alert;
}

/**
 * Raise an alert from anywhere in the system, not just the health-check sweep.
 *
 * Added 2026-08-27 so the auto-market cron engines can report a forecast value
 * they refused to price. Everything before this only produced alerts when an
 * operator opened the alerts page, which is no use for something that has to
 * be caught between ticks. Deduplication by type within 10 minutes is
 * inherited from createAlert, so a stuck engine cannot flood the inbox.
 */
export async function raiseAlert(
  severity: AlertSeverity,
  type: string,
  title: string,
  message: string,
  link?: string,
  metadata?: any,
): Promise<Alert> {
  return createAlert(severity, type, title, message, link, metadata);
}

/* ------------------------------------------------------------------ */
/*  Generate alerts from health checks + system state                   */
/* ------------------------------------------------------------------ */

export async function generateAlerts(): Promise<Alert[]> {
  const checks = await runHealthChecks();
  const generated: Alert[] = [];

  // Alerts from health checks
  for (const check of checks) {
    if (check.status === 'critical') {
      const alert = await createAlert(
        'critical', `health_${check.key}`, `${check.label} — Critical`, check.message,
        '/admin/alerts', { healthCheck: check.key },
      );
      generated.push(alert);
    } else if (check.status === 'warning') {
      const alert = await createAlert(
        'warning', `health_${check.key}`, `${check.label} — Warning`, check.message,
        '/admin/alerts', { healthCheck: check.key },
      );
      generated.push(alert);
    }
  }

  // Additional system-level alerts
  const redis = getRedis();

  // Kill switch active
  try {
    const ksRaw = await redis.get('kill-switch');
    if (ksRaw) {
      const ks = typeof ksRaw === 'string' ? JSON.parse(ksRaw) : ksRaw as any;
      if (ks.active) {
        const a = await createAlert('critical', 'kill_switch_active', 'Kill Switch Active', 'Kill switch is currently engaged. All execution halted.', '/admin/execution-control');
        generated.push(a);
      }
    }
  } catch { /* ignore */ }

  // High unreconciled count
  try {
    const reconIds = await redis.zrange('recon:all', 0, -1);
    let unreconciled = 0;
    for (const id of (reconIds || []).slice(0, 100)) {
      const raw = await redis.get(`recon:record:${id}`);
      if (!raw) continue;
      const rec = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (rec.discrepancy && rec.status !== 'reviewed') unreconciled++;
    }
    if (unreconciled >= 5) {
      const a = await createAlert('warning', 'high_unreconciled', 'High Unreconciled Count', `${unreconciled} unreconciled discrepancies`, '/admin/reconciliation');
      generated.push(a);
    }
  } catch { /* ignore */ }

  // Stale repricing queue
  try {
    const rpIds = await redis.zrange('reprice:applied:all', 0, 0, { rev: true });
    if (rpIds && rpIds.length > 0) {
      const raw = await redis.get(`reprice:applied:${rpIds[0]}`);
      if (raw) {
        const last = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const ageH = (Date.now() - new Date(last.appliedAt).getTime()) / 3600000;
        if (ageH > 24) {
          const a = await createAlert('info', 'stale_repricing', 'Repricing Queue Stale', `No repricing applied in ${Math.round(ageH)}h`, '/admin/market-making');
          generated.push(a);
        }
      }
    }
  } catch { /* ignore */ }

  // Live readiness degraded
  try {
    const lrRaw = await redis.get('live-trading-config');
    if (lrRaw) {
      const cfg = typeof lrRaw === 'string' ? JSON.parse(lrRaw) : lrRaw as any;
      if (cfg.enabled) {
        // Check if preflight is stale
        const pfRaw = await redis.get('live-preflight:latest');
        if (pfRaw) {
          const pf = typeof pfRaw === 'string' ? JSON.parse(pfRaw) : pfRaw;
          const ageMin = (Date.now() - new Date(pf.completedAt || pf.createdAt).getTime()) / 60000;
          if (ageMin > 240) {
            const a = await createAlert('warning', 'preflight_stale', 'Live Preflight Expired', `Preflight completed ${Math.round(ageMin)}m ago`, '/admin/live-readiness');
            generated.push(a);
          }
        }
      }
    }
  } catch { /* ignore */ }

  return generated;
}

/* ------------------------------------------------------------------ */
/*  Summary for dashboard integration                                   */
/* ------------------------------------------------------------------ */

export interface AlertSummary {
  openCritical: number;
  openWarnings: number;
  openInfo: number;
  total: number;
}

export async function getAlertSummary(): Promise<AlertSummary> {
  const alerts = await listAlerts(200);
  const open = alerts.filter(a => a.status === 'open');
  return {
    openCritical: open.filter(a => a.severity === 'critical').length,
    openWarnings: open.filter(a => a.severity === 'warning').length,
    openInfo: open.filter(a => a.severity === 'info').length,
    total: alerts.length,
  };
}
