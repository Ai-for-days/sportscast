// Closing the backlog that nothing could ever close.
//
// On 2026-12-05 `alerts:all` held 5,000 alerts -- its entire ALERT_KEEP ceiling
// -- and every one was `open` and `critical`: 4,930 `data_source_dark` plus 70
// from the auto-market engines, dated 11-02 to 11-30. They were open because
// until that day `resolveAlert` was reachable only from the admin UI. The
// recovery fix shipped the same day only carries NEW alerts, which hold a
// pointer; these hold none and pre-date the 30-day TTL, so they would have
// stayed open for ever. (My own estimate of "about 37" came from reading the
// newest 60 and quoting the slice as the population -- these tests use the
// whole index for exactly that reason.)
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  raiseAlert, listAlerts, getAlert, acknowledgeAlert,
  resolveStaleOpenAlerts, STALE_SWEEP_MIN_AGE_MS,
} from '../src/lib/alerts';
import { listAuditEvents } from '../src/lib/audit-log';
import { setRedisForTests } from '../src/lib/redis';
import { FakeRedis } from './helpers/fake-redis';

let r: FakeRedis;
beforeEach(() => { r = new FakeRedis(); setRedisForTests(r); });
afterEach(() => { setRedisForTests(null); });

const DAY = 86400_000;

/** Raise an alert and backdate its index score, the way an old alert really sits. */
async function oldAlert(ageDays: number, type: string, source?: string) {
  const a = await raiseAlert('critical', type, 'Source is not answering', 'went dark', undefined,
    source ? { source } : undefined);
  const at = Date.now() - ageDays * DAY;
  r.zsets.get('alerts:all')!.set(a.id, at);
  const raw = JSON.parse(String(r.kv.get(`alert:${a.id}`)));
  raw.createdAt = new Date(at).toISOString();
  r.kv.set(`alert:${a.id}`, JSON.stringify(raw));
  return a;
}

describe('the stale alert sweep', () => {
  it('resolves the old open ones and leaves recent alerts alone', async () => {
    const old1 = await oldAlert(30, 'data_source_dark', 'open-meteo');
    const old2 = await oldAlert(10, 'data_source_dark', 'espn');
    const recent = await oldAlert(0.1, 'data_source_dark', 'nws'); // ~2.4h old

    const out = await resolveStaleOpenAlerts(Date.now() - 2 * DAY);

    assert.equal(out.scanned, 2, 'only the two older than the cutoff were even read');
    assert.equal(out.resolved, 2);
    assert.equal((await getAlert(old1.id))?.status, 'resolved');
    assert.equal((await getAlert(old2.id))?.status, 'resolved');
    assert.equal((await getAlert(recent.id))?.status, 'open', 'a current alert is untouched');
  });

  it('refuses a cutoff inside the last 24 hours, however it is asked', async () => {
    await oldAlert(30, 'data_source_dark', 'open-meteo');
    await assert.rejects(
      () => resolveStaleOpenAlerts(Date.now() - STALE_SWEEP_MIN_AGE_MS + 60_000),
      /last 24 hours/,
    );
    await assert.rejects(() => resolveStaleOpenAlerts(Date.now()), /last 24 hours/);
    await assert.rejects(() => resolveStaleOpenAlerts(Number.NaN), /not a time/);
    const still = (await listAlerts(10)).filter((a) => a.status === 'open');
    assert.equal(still.length, 1, 'a refused sweep changes nothing');
  });

  it('never deletes an alert: that stays the operator decision', async () => {
    const a = await oldAlert(30, 'data_source_dark', 'open-meteo');
    await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    assert.ok(await getAlert(a.id), 'the alert is still there, just closed');
    assert.equal(r.calls.filter((c) => c.cmd === 'del').length, 0, 'no DEL was issued');
  });

  it('leaves an acknowledged alert as the operator left it', async () => {
    const a = await oldAlert(30, 'data_source_dark', 'open-meteo');
    await acknowledgeAlert(a.id);
    // Acknowledging re-scores the index to now, so backdate it again to put the
    // alert back inside the swept range -- otherwise this would pass for the
    // wrong reason, by the sweep never looking at it.
    r.zsets.get('alerts:all')!.set(a.id, Date.now() - 30 * DAY);
    const out = await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    assert.equal(out.alreadyClosed, 1);
    assert.equal(out.resolved, 0);
    assert.equal((await getAlert(a.id))?.status, 'acknowledged');
  });

  it('also closes alerts that carry no source, which recovery can never reach', async () => {
    // The 70 auto-market alerts are raised with no source, so they get no
    // pointer and resolveAlertsOnRecovery can never close them.
    const a = await oldAlert(20, 'auto_market_implausible_forecast');
    const out = await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    assert.equal(out.resolved, 1);
    assert.equal((await getAlert(a.id))?.status, 'resolved');
  });

  it('writes one audit event for the sweep, not one per alert', async () => {
    for (let i = 0; i < 12; i++) await oldAlert(30 + i, 'data_source_dark', `src-${i}`);
    const before = (await listAuditEvents(200)).length;
    const out = await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    assert.equal(out.resolved, 12);
    const events = await listAuditEvents(200);
    const sweeps = events.filter((e) => e.eventType === 'alerts_stale_swept');
    assert.equal(sweeps.length, 1, '12 alerts, one audit entry');
    assert.equal(events.length - before, 1);
    assert.match(sweeps[0].summary, /12 resolved of 12/);
  });

  it('costs about one command per alert closed, not five', async () => {
    for (let i = 0; i < 300; i++) await oldAlert(30, 'data_source_dark', `src-${i}`);
    r.calls = [];
    const out = await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    assert.equal(out.resolved, 300);
    // 1 ZRANGE + 1 MGET per 400 + 1 SET per alert + 3 for the single audit event.
    assert.ok(r.calls.length <= 310, `sweep cost ${r.calls.length} commands for 300 alerts`);
    // The audit event legitimately zadds to its own index; the ALERT index must
    // not be rewritten, or the sweep would cost 2 commands an alert and reset
    // every score it touched.
    assert.equal(
      r.calls.filter((c) => c.cmd === 'zadd' && c.key === 'alerts:all').length, 0,
      'the alert index is not rewritten',
    );
  });

  it('keeps any TTL, so a sweep cannot resurrect an expiring key', async () => {
    await oldAlert(30, 'data_source_dark', 'open-meteo');
    await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    const sets = r.calls.filter((c) => c.cmd === 'set' && c.key.startsWith('alert:'));
    const last = sets[sets.length - 1];
    assert.equal((last.args[1] as any)?.keepTtl, true, 'written with keepTtl');
  });

  it('an alert raised after the cutoff is spared even if the index says otherwise', async () => {
    // saveAlert re-scores on every write, so a score can disagree with
    // createdAt. The payload must win.
    const a = await raiseAlert('critical', 'data_source_dark', 'Fresh', 'just now', undefined, { source: 'nws' });
    r.zsets.get('alerts:all')!.set(a.id, Date.now() - 30 * DAY); // looks ancient by score
    const out = await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    assert.equal(out.scanned, 1, 'the score put it in range');
    assert.equal(out.tooNew, 1, 'but createdAt kept it open');
    assert.equal(out.resolved, 0);
    assert.equal((await getAlert(a.id))?.status, 'open');
  });

  it('a second sweep finds nothing left to do', async () => {
    await oldAlert(30, 'data_source_dark', 'open-meteo');
    await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    const again = await resolveStaleOpenAlerts(Date.now() - 2 * DAY);
    assert.equal(again.resolved, 0);
    assert.equal(again.alreadyClosed, 1, 'idempotent');
  });
});
