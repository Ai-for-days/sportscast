// How many Redis commands one odds push costs (2026-12-03, after the Upstash
// rate-limit outage). Upstash bills per command, pipelined or not, so these
// counts are the bill. They pin the savings so a later change cannot quietly
// bring the old cost back.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ingestFeed, resetIngestThrottle, getLastIngest, SIG_TTL_FIELD } from '../src/lib/odds-feed-store';
import type { FeedGame, FeedMarket, FeedPayload } from '../src/lib/odds-feed';
import { FakeRedis } from './helpers/fake-redis';

const KICK = Date.parse('2026-12-06T18:00:00Z');
const MIN = 60_000;

function market(id: string, key: string, desc: string, outcomes: [string, string, string | null][]): FeedMarket {
  return {
    id, key, description: desc, status: 'O',
    period: { description: 'Game', abbreviation: 'G', live: false, main: true },
    outcomes: outcomes.map(([type, american, handicap], i) => ({ id: `${id}-${i}`, description: type, type, status: 'O', price: { american, handicap } })),
  };
}

function game(id: string, spread: number, scope: 'full' | 'main' = 'full'): FeedGame {
  return {
    id, league: 'nfl', description: `Away ${id} @ Home ${id}`, startTime: KICK, live: scope === 'main', scope,
    competitors: [{ name: `Home ${id}`, home: true }, { name: `Away ${id}`, home: false }],
    groups: [{
      description: 'Game Lines',
      markets: [
        market(`${id}-ml`, '2W-12', 'Moneyline', [['A', '+150', null], ['H', '-175', null]]),
        market(`${id}-sp`, '2W-HCAP', 'Point Spread', [['A', '-110', String(-spread)], ['H', '-110', String(spread)]]),
        market(`${id}-tot`, '2W-OU', 'Total', [['O', '-110', '47.5'], ['U', '-110', '47.5']]),
      ],
    }],
  };
}

const payload = (games: FeedGame[], source: 'scraper' | 'live', seen: { id: string; league: string }[] = []) =>
  ({ v: 1, source, sentAt: 0, games, seen }) as FeedPayload;

export async function countPush(r: FakeRedis, p: FeedPayload, now: number): Promise<number> {
  const before = r.calls.length;
  await ingestFeed(p, now, r as any);
  return r.calls.length - before;
}

describe('commands per odds push', () => {
  // Before 2026-12-03: 38 for the live push below, 11 for the scraper push.
  it('a live push of 5 moving games, repeated: the steady-state cost', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const t0 = KICK - 120 * MIN;
    await countPush(r, payload(ids.map((id) => game(id, -3)), 'scraper'), t0);
    let total = 0;
    for (let i = 1; i <= 10; i++) total += await countPush(r, payload(ids.map((id) => game(id, -3 - i * 0.5, 'main')), 'live'), t0 + i * 20_000);
    const per = total / 10;
    console.log(`live push, 5 moved games: ${per} commands`);
    assert.ok(per <= 28, `live push costs ${per} commands`);
  });

  it('a full-scrape push of one changed game, repeated', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    const t0 = KICK - 3 * 86400_000;
    await countPush(r, payload([game('g', -3)], 'scraper'), t0);
    let total = 0;
    for (let i = 1; i <= 10; i++) total += await countPush(r, payload([game('g', -3 - i * 0.5)], 'scraper'), t0 + i * 15 * MIN);
    const per = total / 10;
    console.log(`scraper push, 1 changed game: ${per} commands`);
    assert.ok(per <= 9, `scraper push costs ${per} commands`);
  });
});

describe('what the cuts keep', () => {
  it('history and sig TTLs: set on the first write, refreshed once a day, not on every push', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    const t0 = KICK - 5 * 86400_000;
    const expires = () => r.calls.filter((c) => c.cmd === 'expire').length;
    await ingestFeed(payload([game('g', -3)], 'scraper'), t0, r as any);
    assert.equal(expires(), 2, 'first write sets both TTLs');
    assert.equal(r.ttl.get('oddsfeed:hist:g'), 10 * 86400);
    assert.equal(r.hashes.get('oddsfeed:sig:g')?.get(SIG_TTL_FIELD), String(t0));
    for (let i = 1; i <= 20; i++) await ingestFeed(payload([game('g', -3 - i * 0.5)], 'scraper'), t0 + i * 15 * MIN, r as any);
    assert.equal(expires(), 2, 'no refresh inside the day');
    await ingestFeed(payload([game('g', -20)], 'scraper'), t0 + 86400_000, r as any);
    assert.equal(expires(), 4, 'refreshed a day later');
    // A sig hash from before this change (no marker) is refreshed on its next move.
    r.hashes.get('oddsfeed:sig:g')!.delete(SIG_TTL_FIELD);
    await ingestFeed(payload([game('g', -21)], 'scraper'), t0 + 86400_000 + MIN, r as any);
    assert.equal(expires(), 6);
    // The marker never counts as a market: history holds only real market ids.
    assert.ok(![...r.hashes.get('oddsfeed:hist:g')!.keys()].includes(SIG_TTL_FIELD));
  });

  it('last-ingest: written at most once a minute per instance, but at once for a new source or a refused game', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    const t0 = KICK - 60 * MIN;
    const lastWrites = () => r.writes('oddsfeed:last-ingest').length;
    await ingestFeed(payload([game('a', -3)], 'scraper'), t0, r as any);
    assert.equal(lastWrites(), 1);
    await ingestFeed(payload([game('a', -3.5, 'main')], 'live'), t0 + 1000, r as any);
    assert.equal(lastWrites(), 2, 'source changed');
    await ingestFeed(payload([game('a', -4, 'main')], 'live'), t0 + 21_000, r as any);
    assert.equal(lastWrites(), 2, 'throttled');
    await ingestFeed(payload([game('a', -5, 'main')], 'live'), t0 + 62_000, r as any);
    assert.equal(lastWrites(), 3, 'a minute later');
    const refused = { ...game('y', -3), groups: [] };
    await ingestFeed(payload([refused], 'scraper'), t0 + 63_000, r as any);
    await ingestFeed(payload([refused], 'scraper'), t0 + 64_000, r as any);
    assert.equal(lastWrites(), 5, 'refused games are always recorded');
  });
});

describe('summary reads (2026-12-03): only the games in the push, full hash once an hour', () => {
  it('reads with HMGET between hourly cleanups, and the cleanup still drops finished games', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    const t0 = KICK - 3 * 86400_000;
    // A finished game already in the summary.
    r.hashes.set('oddsfeed:summary:nfl', new Map([['old', JSON.stringify({ id: 'old', league: 'nfl', startTime: t0 - 3 * 86400_000, seenAt: t0 - 3 * 86400_000 })]]));
    const reads = () => r.calls.filter((c) => c.key === 'oddsfeed:summary:nfl' && (c.cmd === 'hgetall' || c.cmd === 'hmget')).map((c) => c.cmd);
    await ingestFeed(payload([game('g', -3)], 'scraper'), t0, r as any);
    assert.deepEqual(reads(), ['hgetall']);
    assert.equal(r.hashes.get('oddsfeed:summary:nfl')!.has('old'), false, 'finished game dropped');
    r.hashes.get('oddsfeed:summary:nfl')!.set('old2', JSON.stringify({ id: 'old2', league: 'nfl', startTime: t0 - 3 * 86400_000, seenAt: 0 }));
    await ingestFeed(payload([game('g', -4)], 'scraper'), t0 + 15 * MIN, r as any);
    await ingestFeed(payload([game('g', -5, 'main')], 'live'), t0 + 16 * MIN, r as any);
    assert.deepEqual(reads(), ['hgetall', 'hmget', 'hmget']);
    assert.ok(r.hashes.get('oddsfeed:summary:nfl')!.has('old2'), 'kept until the next hourly cleanup');
    // The merge still sees the stored summary: fullAt from the scrape survives the live push.
    const g = JSON.parse(String(r.hashes.get('oddsfeed:summary:nfl')!.get('g')));
    assert.equal(g.fullAt, t0 + 15 * MIN);
    assert.equal(g.lines.spreadHome.point, -4);
    await ingestFeed(payload([game('g', -6)], 'scraper'), t0 + 61 * MIN, r as any);
    assert.equal(reads().at(-1), 'hgetall');
    assert.equal(r.hashes.get('oddsfeed:summary:nfl')!.has('old2'), false);
  });
});
