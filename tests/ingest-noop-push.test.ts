// A push that has nothing to write must succeed, not fail the whole ingest.
//
// 2026-12-04: production logged "[odds-ingest] store failed: Pipeline is empty"
// 21 times. Every write in ingestFeed's closing pipeline is conditional, and
// 9629a47 made the lastIngest write conditional too -- the one command that had
// always been there. A push whose games are all gone and whose `seen` ids are no
// longer in the summary hash then queued nothing, and @upstash/redis throws from
// exec() on an empty pipeline, so the endpoint answered 500 and
// recordSourceSuccess never ran. Nothing needed writing, so nothing was lost;
// the cost was a failed push and a health signal that said the feed was broken.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ingestFeed, resetIngestThrottle } from '../src/lib/odds-feed-store';
import type { FeedGame, FeedMarket, FeedPayload } from '../src/lib/odds-feed';
import { FakeRedis } from './helpers/fake-redis';

const KICK = Date.parse('2026-12-06T18:00:00Z');

function market(id: string): FeedMarket {
  return {
    id, key: '2W-12', description: 'Moneyline', status: 'O',
    period: { description: 'Game', abbreviation: 'G', live: false, main: true },
    outcomes: [
      { id: `${id}-0`, description: 'A', type: 'A', status: 'O', price: { american: '+150', handicap: null } },
      { id: `${id}-1`, description: 'H', type: 'H', status: 'O', price: { american: '-175', handicap: null } },
    ],
  };
}

function game(id: string): FeedGame {
  return {
    id, league: 'nhl', description: `Away ${id} @ Home ${id}`, startTime: KICK, live: false, scope: 'full',
    competitors: [{ name: `Home ${id}`, home: true }, { name: `Away ${id}`, home: false }],
    groups: [{ description: 'Game Lines', markets: [market(`${id}-ml`)] }],
  };
}

const payload = (games: FeedGame[], seen: { id: string; league: string }[] = []): FeedPayload =>
  ({ v: 1, source: 'scraper', sentAt: 0, games, seen }) as FeedPayload;

describe('an ingest push with nothing to write', () => {
  it('a push of no games, whose seen ids are not stored, does not throw', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    // A real push first, so the lastIngest write is throttled off for the next one.
    await ingestFeed(payload([game('a')]), KICK - 3600_000, r as any);
    const before = r.calls.length;

    // The board has emptied out and the ids it still reports have aged off the
    // summary hash: there is nothing to store, nothing seen to refresh.
    const result = await ingestFeed(payload([], [{ id: 'gone', league: 'nhl' }]), KICK - 3600_000 + 20_000, r as any);

    assert.deepEqual(result, { stored: 0, moved: 0, rejected: [] });
    assert.equal(r.calls.length - before, 1, 'the HMGET that looked for the seen id, and no writes');
  });

  it('the empty pipeline was the only thing wrong: a later real push still writes', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    await ingestFeed(payload([game('a')]), KICK - 3600_000, r as any);
    await ingestFeed(payload([], [{ id: 'gone', league: 'nhl' }]), KICK - 3600_000 + 20_000, r as any);
    const result = await ingestFeed(payload([game('b')]), KICK - 3600_000 + 40_000, r as any);
    assert.equal(result.stored, 1);
    assert.ok(
      r.calls.some((c) => c.cmd === 'hset' && c.key === 'oddsfeed:summary:nhl'),
      'the summary is still written on a push that has work to do',
    );
  });

  it('a rejection alone is enough to need the pipeline, and still writes', async () => {
    resetIngestThrottle();
    const r = new FakeRedis();
    await ingestFeed(payload([game('a')]), KICK - 3600_000, r as any);
    const empty = { ...game('c'), groups: [] };
    const result = await ingestFeed(payload([empty]), KICK - 3600_000 + 20_000, r as any);
    assert.equal(result.stored, 0);
    assert.equal(result.rejected.length, 1);
  });
});
