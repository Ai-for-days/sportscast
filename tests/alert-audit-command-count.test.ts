// What one alert costs in Redis commands, and what the cuts keep (2026-12-03).
//
// Why this file exists: Upstash rate-limited the database 1,703 times between
// 12-01 and 12-03. The ingest was blamed and already trimmed, but the burst
// came from the alerting. createAlert deduped by READING THE NEWEST 50 ALERTS
// one GET at a time -- 51 commands over 51 sequential round trips on every
// attempt, duplicates included -- and every failure path in the system calls
// raiseAlert, so an outage made the alerting hammer the database and kept it
// rate-limited. Upstash bills per command, pipelined or not, so these counts
// are the bill as well as the burst.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { raiseAlert, listAlerts, resolveAlert, listAlertsSince } from '../src/lib/alerts';
import { logAuditEvent, listAuditEvents } from '../src/lib/audit-log';
import { describeRedisError } from '../src/lib/redis-errors';
import { setRedisForTests } from '../src/lib/redis';
import { FakeRedis } from './helpers/fake-redis';

let r: FakeRedis;
beforeEach(() => { r = new FakeRedis(); setRedisForTests(r); });
afterEach(() => { setRedisForTests(null); });

/** Commands, as Upstash bills them: every queued command counts, not round trips. */
const commands = () => r.calls.length;

describe('one alert, in commands', () => {
  it('a new warning alert costs 7 commands, not ~57', async () => {
    await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    // 1 dedupe SET NX + 3 for the alert (set, zadd, trim) + 3 for its audit event.
    assert.equal(commands(), 7);
    const cmds = r.calls.map((c) => c.cmd);
    // The 50 GETs the dedupe used to do are gone.
    assert.equal(cmds.filter((c) => c === 'get').length, 0);
  });

  it('a duplicate inside the window costs 3 commands, not 51', async () => {
    const first = await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    r.calls = [];
    const second = await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    assert.equal(second.id, first.id, 'the duplicate returns the alert already raised');
    // SET NX (refused) + GET the slot + GET the alert it points at.
    assert.equal(commands(), 3);
  });

  it('still tells two sources apart inside one window (the 2026-10-11 fix)', async () => {
    const espn = await raiseAlert('critical', 'data_source_dark', 'ESPN dark', 'no answer',
      undefined, { source: 'espn' });
    const meteo = await raiseAlert('critical', 'data_source_dark', 'Open-Meteo dark', 'no answer',
      undefined, { source: 'open-meteo' });
    assert.notEqual(espn.id, meteo.id, 'one source must not swallow the other');
  });

  it('raises again once the held alert is resolved, as the old scan did', async () => {
    const first = await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    await resolveAlert(first.id);
    const again = await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    assert.notEqual(again.id, first.id, 'a recurrence after a resolve is new news');
  });
});

describe('nothing accumulates without bound any more', () => {
  it('every alert detail key carries the same 30-day TTL as WOW-034 snapshots', async () => {
    const a = await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    assert.equal(r.ttl.get(`alert:${a.id}`), 30 * 24 * 60 * 60);
  });

  it('the alert index is trimmed to the newest 5000 on every write', async () => {
    await raiseAlert('warning', 'engine_refused', 'Engine refused', 'No price');
    const trim = r.calls.find((c) => c.cmd === 'zremrangebyrank' && c.key === 'alerts:all');
    assert.ok(trim, 'alerts:all is never trimmed');
    assert.deepEqual(trim!.args, [0, -5001]);
  });

  it('every audit event carries a 30-day TTL and trims its index by rank', async () => {
    const e = await logAuditEvent({ actor: 'system', eventType: 't', summary: 's' });
    assert.equal(r.ttl.get(`audit:event:${e.id}`), 30 * 24 * 60 * 60);
    const trim = r.calls.find((c) => c.cmd === 'zremrangebyrank' && c.key === 'audit:events');
    assert.deepEqual(trim!.args, [0, -501]);
  });

  it('the audit trim never deletes a key, so it cannot orphan one', async () => {
    for (let i = 0; i < 5; i++) await logAuditEvent({ actor: 'system', eventType: 't', summary: `s${i}` });
    assert.equal(r.calls.filter((c) => c.cmd === 'del').length, 0);
  });

  it('one audit event is three commands in a single pipeline', async () => {
    await logAuditEvent({ actor: 'system', eventType: 't', summary: 's' });
    assert.equal(commands(), 3);
    assert.deepEqual(r.calls.map((c) => c.cmd), ['set', 'zadd', 'zremrangebyrank']);
  });
});

describe('reads fetch in one MGET, not one GET per row', () => {
  it('listAlerts reads N alerts in 2 commands', async () => {
    for (let i = 0; i < 8; i++) {
      await raiseAlert('warning', `t${i}`, `Alert ${i}`, 'body');
    }
    r.calls = [];
    const got = await listAlerts(50);
    assert.equal(got.length, 8);
    assert.equal(commands(), 2);
    assert.deepEqual(r.calls.map((c) => c.cmd), ['zrange', 'mget']);
  });

  it('listAlerts asks for only the ids it will read', async () => {
    await raiseAlert('warning', 't', 'Alert', 'body');
    r.calls = [];
    await listAlerts(5);
    assert.deepEqual(r.calls[0].args.slice(0, 2), [0, 4]);
  });

  it('listAlertsSince reads a batch per MGET, not a GET per alert', async () => {
    const t0 = Date.now() - 1000;
    for (let i = 0; i < 6; i++) await raiseAlert('warning', `t${i}`, `Alert ${i}`, 'body');
    r.calls = [];
    const got = await listAlertsSince(t0);
    assert.equal(got.length, 6);
    assert.equal(r.calls.filter((c) => c.cmd === 'get').length, 0);
    assert.equal(r.calls.filter((c) => c.cmd === 'mget').length, 1);
  });

  it('listAuditEvents reads in 2 commands and asks for only its limit', async () => {
    for (let i = 0; i < 6; i++) await logAuditEvent({ actor: 'system', eventType: 't', summary: `s${i}` });
    r.calls = [];
    const got = await listAuditEvents(4);
    assert.equal(got.length, 4);
    assert.deepEqual(r.calls.map((c) => c.cmd), ['zrange', 'mget']);
    assert.deepEqual(r.calls[0].args.slice(0, 2), [0, 3]);
  });
});

describe('a rate limit now says so in the log', () => {
  it('names the real cause of the client TypeError', () => {
    const note = describeRedisError(new TypeError('res.map is not a function'));
    assert.match(note, /error payload instead of results/);
    assert.match(note, /rate limit/);
    assert.match(note, /NOT a bug in our mapping code/);
  });

  it('keeps an UpstashError rate limit legible', () => {
    const note = describeRedisError(new Error('Your database has been temporarily rate-limited, please contact support@upstash.com'));
    assert.match(note, /^Upstash rate limit:/);
  });

  it('passes any other message through unchanged', () => {
    assert.equal(describeRedisError(new Error('WRONGTYPE')), 'WRONGTYPE');
    assert.equal(describeRedisError('plain string'), 'plain string');
  });

  it('the ingest logs the note, so a throttle is never an unexplained TypeError', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/api/odds/ingest.ts', import.meta.url), 'utf8');
    assert.match(src, /console\.error\('\[odds-ingest\] store failed:', describeRedisError\(e\), e\)/);
  });
});
