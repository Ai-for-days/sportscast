// An alert closes itself when the condition it reported recovers.
//
// 2026-12-05: `resolveAlert` was reachable only from the admin UI, so nothing
// ever closed an alert when its cause went away. 37 of the 60 newest alerts
// were `data_source_dark`, and the newest of those said Open-Meteo was not
// answering while Open-Meteo was answering 200 -- the outage had been a 429
// burst lasting under a minute ("3 consecutive failures over 0 minute(s)").
// So "open critical alerts" counted history, not state, and could not say
// whether anything was wrong now.
//
// The cost rule matters as much as the behaviour: recordSourceSuccess runs on
// every healthy fetch, and reading the alert list on each one is exactly what
// rate-limited the database 1,703 times between 12-01 and 12-03. These tests
// pin that an ordinary success still touches no alert key at all.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { raiseAlert, listAlerts, acknowledgeAlert, getAlert } from '../src/lib/alerts';
import { recordSourceFailure, recordSourceSuccess, FAILURE_ALERT_THRESHOLD } from '../src/lib/data-source-health';
import { listAuditEvents } from '../src/lib/audit-log';
import { setRedisForTests } from '../src/lib/redis';
import { FakeRedis } from './helpers/fake-redis';

let r: FakeRedis;
beforeEach(() => { r = new FakeRedis(); setRedisForTests(r); });
afterEach(() => { setRedisForTests(null); });

/** Drive a source dark the way production does: FAILURE_ALERT_THRESHOLD in a row. */
async function goDark(source: any, error = 'Open-Meteo API returned 429') {
  for (let i = 0; i < FAILURE_ALERT_THRESHOLD; i++) await recordSourceFailure(source, error);
}

describe('a recovered source closes its own alert', () => {
  it('the dark alert is resolved when the source answers again', async () => {
    await goDark('open-meteo');
    const raised = (await listAlerts(10)).filter((a) => a.type === 'data_source_dark');
    assert.equal(raised.length, 1, 'the outage raised one alert');
    assert.equal(raised[0].status, 'open');

    await recordSourceSuccess('open-meteo');

    const after = await getAlert(raised[0].id);
    assert.equal(after?.status, 'resolved', 'recovery closed it');
    assert.ok(after?.resolvedAt, 'and stamped when');
  });

  it('the audit trail says the system resolved it, not an admin', async () => {
    await goDark('nws', 'NWS timed out');
    await recordSourceSuccess('nws');
    const events = await listAuditEvents(20);
    const ev = events.find((e) => e.eventType === 'alert_resolved');
    assert.ok(ev, 'a resolve was recorded');
    assert.equal(ev!.actor, 'system', 'not attributed to a person who did nothing');
    assert.match(ev!.summary, /recovered/i);
  });

  it('an ordinary success touches no alert key, so the hot path is unchanged', async () => {
    // No failure streak: this is what almost every call looks like.
    r.calls = [];
    await recordSourceSuccess('odds-api');
    const keys = r.calls.map((c) => c.key);
    assert.equal(r.calls.length, 2, 'still just the ok write and the fail delete');
    assert.equal(keys.filter((k) => k.startsWith('alert')).length, 0, 'no alert key read or written');
  });

  it('an acknowledged alert is left alone: that was an operator decision', async () => {
    await goDark('openweather', 'HTTP 429');
    const raised = (await listAlerts(10)).filter((a) => a.type === 'data_source_dark')[0];
    await acknowledgeAlert(raised.id);
    await recordSourceSuccess('openweather');
    assert.equal((await getAlert(raised.id))?.status, 'acknowledged', 'not silently resolved');
  });

  it('only the source that recovered is closed', async () => {
    await goDark('open-meteo', 'open-meteo 429');
    await goDark('odds-api', 'odds 500');
    const byType = (await listAlerts(20)).filter((a) => a.type === 'data_source_dark');
    assert.equal(byType.length, 2, 'two sources, two alerts (the 2026-10-11 fix)');

    await recordSourceSuccess('open-meteo');

    const metered = await Promise.all(byType.map(async (a) => [a.metadata?.source, (await getAlert(a.id))?.status]));
    assert.deepEqual(
      Object.fromEntries(metered as any),
      { 'open-meteo': 'resolved', 'odds-api': 'open' },
    );
  });

  it('a fresh outage after a recovery raises a new alert, not a revived one', async () => {
    await goDark('rotation-feed', 'schedule 500');
    const first = (await listAlerts(10)).filter((a) => a.type === 'data_source_dark')[0];
    await recordSourceSuccess('rotation-feed');
    assert.equal((await getAlert(first.id))?.status, 'resolved');

    await goDark('rotation-feed', 'schedule 500 again');
    const open = (await listAlerts(10)).filter((a) => a.type === 'data_source_dark' && a.status === 'open');
    assert.equal(open.length, 1, 'the condition came back and says so again');
    assert.notEqual(open[0].id, first.id, 'a new alert, so the recovery is not erased from history');
  });

  it('two instances recovering at once resolve it once, not twice', async () => {
    await goDark('open-meteo');
    const raised = (await listAlerts(10)).filter((a) => a.type === 'data_source_dark')[0];
    // GETDEL means the pointer can only be claimed once, so the second
    // recovery finds nothing and writes no second audit entry.
    await Promise.all([recordSourceSuccess('open-meteo'), recordSourceSuccess('open-meteo')]);
    const resolves = (await listAuditEvents(30)).filter(
      (e) => e.eventType === 'alert_resolved' && e.targetId === raised.id,
    );
    assert.equal(resolves.length, 1, `resolved ${resolves.length} times`);
  });

  it('an alert with no source still works, and costs what it did before', async () => {
    r.calls = [];
    await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    assert.equal(r.calls.length, 7, 'no pointer is written when there is no source to key it on');
  });
});
