import { getRedis } from './redis';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface AuditEvent {
  id: string;
  createdAt: string;
  actor: string;
  eventType: string;
  targetType?: string;
  targetId?: string;
  summary: string;
  details?: any;
}

const AUDIT_SORTED_SET = 'audit:events';
const AUDIT_KEY_PREFIX = 'audit:event:';
const MAX_EVENTS = 500;
/**
 * The index keeps MAX_EVENTS, but until 2026-12-03 the detail keys had no TTL
 * and were deleted only by the trim running in the same call. Any id that left
 * the index without its key being deleted leaked a key nothing would ever read
 * or remove again -- and the old trim read the surplus ids with ZRANGE and then
 * removed them with ZREMRANGEBYRANK, two separate round trips, so a second
 * instance writing in between shifted the ranks and the removal dropped
 * different ids than the ones just deleted. Measured on 2026-12-03: 10,021
 * audit:event keys against an index holding exactly its 500, so about 9,500
 * were orphans that nothing could read or ever remove. A TTL makes an orphan
 * expire by itself, and the trim below cannot create one. Existing keys are
 * deliberately NOT touched, as in WOW-034's snapshot store: deleting them is
 * Derek's call, not this change's.
 */
const AUDIT_TTL_SECONDS = 30 * 24 * 60 * 60;

/* ------------------------------------------------------------------ */
/*  Write                                                              */
/* ------------------------------------------------------------------ */

export async function logAuditEvent(
  event: Omit<AuditEvent, 'id' | 'createdAt'>
): Promise<AuditEvent> {
  const redis = getRedis();
  const id = `audit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();

  const entry: AuditEvent = { id, createdAt: now, ...event };
  // Three commands in one round trip: store the event, index it, and drop the
  // surplus by rank. This was a SET, a ZADD and a ZCARD and then, whenever it
  // trimmed, a ZRANGE plus one DEL per removed id and a ZREMRANGEBYRANK -- five
  // or more commands over as many sequential round trips, every time anything
  // in the system raised an alert or an admin touched a record (2026-12-03).
  const p = redis.pipeline();
  p.set(`${AUDIT_KEY_PREFIX}${id}`, JSON.stringify(entry), { ex: AUDIT_TTL_SECONDS });
  p.zadd(AUDIT_SORTED_SET, { score: Date.now(), member: id });
  p.zremrangebyrank(AUDIT_SORTED_SET, 0, -MAX_EVENTS - 1);
  await p.exec();

  return entry;
}

/* ------------------------------------------------------------------ */
/*  Read                                                               */
/* ------------------------------------------------------------------ */

export async function listAuditEvents(limit = 50): Promise<AuditEvent[]> {
  const redis = getRedis();
  // Ask for only the ids we are about to read, then fetch them in one MGET.
  // This used to pull all MAX_EVENTS ids and then GET each wanted event on its
  // own: 1 + limit commands, and the default limit is 50 (2026-12-03).
  const ids = (await redis.zrange(AUDIT_SORTED_SET, 0, limit - 1, { rev: true })) as string[];
  if (!ids || ids.length === 0) return [];

  const raw = (await redis.mget(...ids.map((id) => `${AUDIT_KEY_PREFIX}${id}`))) as unknown[];
  const events: AuditEvent[] = [];
  for (const v of raw ?? []) {
    if (v) events.push(typeof v === 'string' ? JSON.parse(v) : (v as AuditEvent));
  }
  return events;
}
