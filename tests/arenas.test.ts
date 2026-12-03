// NBA and NHL arena pages (DBD 2026-12-03). Data checks, then real renders of
// the index and one arena page against fixture data (no network).
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { CountingRedis, strict } from './helpers/counting-redis';
import { NOW, forecastAt, forecastKey } from './helpers/usage-fixtures';
import { bootAstro, type AstroHarness } from './helpers/astro-render';
import { ARENAS, arenasByLeague, arenaAddressLine, arenaZipUrl, feedTeamMatches, getArenaById } from '../src/lib/arena-data';
import { venues } from '../src/lib/venue-data';
import { buildPagesShard } from '../src/lib/seo/sitemap-shards';

describe('arena data', () => {
  it('every NBA (30) and NHL (32) team appears exactly once', () => {
    for (const [league, n] of [['nba', 30], ['nhl', 32]] as const) {
      const teams = ARENAS.flatMap((a) => a.teams.filter((t) => t.league === league).map((t) => t.name));
      assert.equal(teams.length, n, league);
      assert.equal(new Set(teams).size, n, `${league} duplicate team`);
      assert.equal(arenasByLeague(league).length, n, `${league} arenas`);
    }
    assert.equal(new Set(ARENAS.map((a) => a.id)).size, ARENAS.length, 'ids unique');
  });

  it('every arena has a street address and coordinates inside North America', () => {
    for (const a of ARENAS) {
      assert.ok(a.street && a.city && a.state, a.id);
      assert.ok(a.lat > 24 && a.lat < 60 && a.lon > -130 && a.lon < -60, `${a.id} ${a.lat},${a.lon}`);
      if (a.country === 'US') assert.match(a.zip, /^\d{5}$/, a.id);
    }
  });

  it('arenas stay out of venue-data (no Weatherboard, wager engine or schedule side effects)', () => {
    const ids = new Set(venues.map((v) => v.id));
    for (const a of ARENAS) assert.ok(!ids.has(a.id), a.id);
  });

  it('the 2025 renames and the verified addresses', () => {
    assert.equal(getArenaById('xfinity-mobile-arena')?.teams.map((t) => t.name).join(), 'Philadelphia 76ers,Philadelphia Flyers');
    assert.ok(getArenaById('mortgage-matchup-center'));
    assert.ok(getArenaById('rocket-arena'));
    assert.ok(getArenaById('grand-casino-arena'));
    assert.ok(getArenaById('benchmark-international-arena'));
    assert.equal(arenaAddressLine(getArenaById('frost-bank-center')!), '1 Frost Bank Center Dr, San Antonio, TX 78219');
    // Bell Centre: no postal code shown (sources disagree), and no dangling space.
    assert.equal(arenaAddressLine(getArenaById('bell-centre')!), '1909 Av. des Canadiens-de-Montréal, Montreal, QC, Canada');
  });

  it('ZIP weather links for US arenas only', () => {
    assert.equal(arenaZipUrl(getArenaById('td-garden')!), '/united-states-massachusetts-boston-02114');
    assert.equal(arenaZipUrl(getArenaById('scotiabank-arena')!), null);
  });

  it('Bovada names match on the nickname, whatever the city part says', () => {
    const clippers = getArenaById('intuit-dome')!.teams[0];
    assert.ok(feedTeamMatches('Los Angeles Clippers', clippers));
    assert.ok(!feedTeamMatches('Los Angeles Lakers', clippers));
    const blazers = getArenaById('moda-center')!.teams[0];
    assert.ok(feedTeamMatches('Portland Trail Blazers', blazers));
    assert.ok(!feedTeamMatches('', blazers));
  });

  it('the sitemap lists the arena index and every arena page', () => {
    const locs = buildPagesShard().map((e) => e.loc);
    assert.ok(locs.some((l) => l.endsWith('/venues/arenas')));
    for (const a of ARENAS) assert.ok(locs.some((l) => l.endsWith(`/venues/arenas/${a.id}`)), a.id);
  });
});

describe('arena pages render', () => {
  let h: AstroHarness;
  let setRedis: (r: unknown) => void;
  const realFetch = globalThis.fetch;

  before(async () => {
    (globalThis as any).fetch = async () => { throw new Error('network disabled in test'); };
    h = await bootAstro();
    setRedis = (await h.load('/src/lib/redis.ts')).setRedisForTests;
    mock.timers.enable({ apis: ['Date'], now: NOW });
  });
  after(async () => {
    mock.timers.reset();
    setRedis?.(null);
    await h?.close();
    (globalThis as any).fetch = realFetch;
  });

  it('the index lists both leagues', async () => {
    setRedis(strict(new CountingRedis()));
    const res = await h.render('/src/pages/venues/arenas/index.astro', 'https://wageronweather.com/venues/arenas', { params: {} });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('NBA Arenas') && html.includes('NHL Arenas'));
    assert.ok(html.includes('Xfinity Mobile Arena') && html.includes('Canada Life Centre'));
  });

  it('an arena page: address, the indoor note, the forecast and the next home game with its Bovada line', async () => {
    const a = getArenaById('td-garden')!;
    const r = new CountingRedis();
    r.kv.set(forecastKey(a.lat, a.lon), JSON.stringify(forecastAt(a.lat, a.lon)));
    const game = {
      id: '1', league: 'nba', startTime: NOW + 26 * 3600_000, description: 'Miami Heat @ Boston Celtics',
      home: 'Boston Celtics', away: 'Miami Heat', homeShort: 'BOS', awayShort: 'MIA',
      lines: { moneylineAway: 180, moneylineHome: -220, spreadHome: { point: -5.5, price: -110 }, spreadAway: { point: 5.5, price: -110 }, total: { point: 221.5, overPrice: -110, underPrice: -110 }, live: false },
      liveLines: null, marketCount: 3, groups: [], fullAt: NOW - 60_000, seenAt: NOW - 60_000, liveAt: null, liveSeenAt: null,
    };
    r.hashes.set('oddsfeed:summary:nba', new Map([['1', JSON.stringify(game)]]));
    setRedis(strict(r));
    const res = await h.render('/src/pages/venues/arenas/[id].astro', `https://wageronweather.com/venues/arenas/${a.id}`, { params: { id: a.id } });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('100 Legends Way, Boston, MA 02114'));
    assert.ok(html.includes('Indoor arena'));
    assert.ok(html.includes('You can still bet on the weather in Boston'));
    assert.ok(html.includes('Miami Heat @ Boston Celtics'));
    assert.ok(html.includes('+180 / -220'));
    assert.ok(html.includes('BOS -5.5 (-110)'));
    assert.ok(html.includes('7-Day Weather Outside TD Garden'));
  });

  it('an unknown arena redirects to the index', async () => {
    setRedis(strict(new CountingRedis()));
    const res = await h.render('/src/pages/venues/arenas/[id].astro', 'https://wageronweather.com/venues/arenas/nope', { params: { id: 'nope' } });
    assert.equal(res.status, 301);
  });
});
