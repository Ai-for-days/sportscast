// NBA and NHL arena pages (DBD 2026-12-03). Data checks, then real renders of
// the index and one arena page against fixture data (no network).
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { CountingRedis, strict } from './helpers/counting-redis';
import { NOW, forecastAt, forecastKey } from './helpers/usage-fixtures';
import { bootAstro, type AstroHarness } from './helpers/astro-render';
import { ARENAS, arenasByLeague, arenaAddressLine, arenaZipUrl, feedTeamMatches, getArenaById, normalizeSchool, arenaForFeedHome, indoorTeamName } from '../src/lib/arena-data';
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

  it('every arena has a city, state and coordinates inside North America or Hawaii (and pro arenas a street)', () => {
    for (const a of ARENAS) {
      assert.ok(a.city && a.state, a.id);
      if (a.teams.some((t) => t.league !== 'ncaab')) assert.ok(a.street, a.id);
      assert.ok((a.lat > 24 && a.lat < 60 && a.lon > -130 && a.lon < -60) || (a.state === 'HI' && a.lat > 18 && a.lon > -161), `${a.id} ${a.lat},${a.lon}`);
      if (a.country === 'US' && a.teams.some((t) => t.league !== 'ncaab')) assert.match(a.zip, /^\d{5}$/, a.id);
      if (a.zip && a.country === 'US') assert.match(a.zip, /^\d{5}$/, a.id);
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

  it('college: 350+ schools, each once', () => {
    const teams = ARENAS.flatMap((a) => a.teams.filter((t) => t.league === 'ncaab').map((t) => t.name));
    assert.ok(teams.length >= 350, String(teams.length));
    assert.equal(new Set(teams).size, teams.length);
  });

  it('college: every school name seen on the board on 2026-12-03 finds exactly one team', () => {
    const seen = ['Vermont', 'Princeton', 'Indiana (#19)', 'Western Illinois', 'Le Moyne College', 'Binghamton', 'Virginia Commonwealth',
      'Coppin State', 'Elon', 'James Madison', 'North Florida', 'South Dakota', 'Wisconsin Green Bay', 'Northern Illinois', 'Howard',
      'Grambling', 'Northern Colorado', 'Idaho', 'Arkansas State', 'Missouri State', 'Northern Arizona', 'Montana', 'North Dakota State',
      'UC Davis', 'Nicholls State', 'UT Rio Grande Valley', 'Southern Illinois', 'Washington State', 'Wisconsin Milwaukee', 'Wright State',
      'Southern Utah', 'Idaho State', 'Utah Tech', 'Weber State', 'CS Bakersfield', 'UC Santa Barbara', 'CS Northridge', 'Cal Poly',
      'Portland State', 'Eastern Washington', 'CS Fullerton', 'Sacramento State', 'UC Irvine', 'UC Riverside', 'Long Beach State',
      'Utah Valley', 'UC San Diego', 'California Baptist'];
    const college = ARENAS.flatMap((a) => a.teams.filter((t) => t.league === 'ncaab'));
    for (const name of seen) {
      const hits = college.filter((t) => feedTeamMatches(name, t)).map((t) => t.name);
      assert.equal(hits.length, 1, `${name}: ${hits.join(', ')}`);
    }
    assert.ok(!feedTeamMatches('Indiana State', college.find((t) => t.name === 'Indiana Hoosiers')!));
  });

  it('college: no alias points at two schools', () => {
    const owner = new Map<string, string>();
    for (const t of ARENAS.flatMap((a) => a.teams.filter((x) => x.league === 'ncaab'))) {
      for (const al of new Set((t.aliases ?? []).map(normalizeSchool))) {
        assert.ok(!owner.has(al) || owner.get(al) === t.name, `${al}: ${owner.get(al)} / ${t.name}`);
        owner.set(al, t.name);
      }
    }
  });

  // 2026-12-05 (DBD's yes): reversed deliberately. The arena index stays in
  // the sitemap as the crawl path; the individual arena pages are out of it
  // and carry `noindex, follow`, because 1,060 indexable URLs earned 45
  // impressions in 28 days and none of them were arena pages. This test now
  // guards that decision instead of the old one.
  it('the sitemap lists the arena index but not the individual arena pages', () => {
    const locs = buildPagesShard().map((e) => e.loc);
    assert.ok(locs.some((l) => l.endsWith('/venues/arenas')));
    for (const a of ARENAS) {
      assert.ok(!locs.some((l) => l.endsWith(`/venues/arenas/${a.id}`)), a.id);
    }
  });

  // DBD 2026-12-03: "where ALL games in ALL sports is being played". The
  // indoor leagues have no ESPN schedule, so the sidebar's location comes from
  // this lookup on the feed's own home-team name.
  describe('arenaForFeedHome', () => {
    it('finds a pro arena from the feed name, whatever the city wording', () => {
      assert.equal(arenaForFeedHome('nba', 'Los Angeles Clippers')?.id, arenaForFeedHome('nba', 'LA Clippers')?.id);
      assert.ok(arenaForFeedHome('nba', 'LA Clippers'));
      assert.ok(arenaForFeedHome('nhl', 'Toronto Maple Leafs'));
    });
    it('finds a college arena through its alias list, ranking and all', () => {
      const ranked = arenaForFeedHome('ncaa-basketball', 'Indiana (#19)');
      assert.ok(ranked, 'Indiana (#19)');
      assert.equal(ranked?.id, arenaForFeedHome('ncaa-basketball', 'Indiana')?.id);
    });
    it('keeps the leagues apart and refuses what it cannot place', () => {
      assert.equal(arenaForFeedHome('ncaa-basketball', 'Toronto Maple Leafs'), undefined);
      assert.equal(arenaForFeedHome('nba', 'Nowhere Unknowns'), undefined);
      assert.equal(arenaForFeedHome('nba', ''), undefined);
      // The outdoor leagues go through the schedule, never this.
      assert.equal(arenaForFeedHome('nfl', 'Chicago Bears'), undefined);
    });
    it('indoorTeamName bridges a board name to the schedule name', () => {
      // The cases that went unmatched against ESPN on 2026-12-03, where the
      // board's name is not simply ESPN's name shortened.
      assert.equal(indoorTeamName('ncaa-basketball', 'Virginia Commonwealth'), 'VCU Rams');
      assert.equal(indoorTeamName('ncaa-basketball', 'CS Northridge'), 'Cal State Northridge Matadors');
      assert.equal(indoorTeamName('ncaa-basketball', 'Wisconsin Green Bay'), 'Green Bay Phoenix');
      assert.equal(indoorTeamName('ncaa-basketball', 'CS Bakersfield'), 'Cal State Bakersfield Roadrunners');
      assert.equal(indoorTeamName('ncaa-basketball', 'Indiana (#19)'), 'Indiana Hoosiers');
      // Both spellings reach the one name ESPN also uses ("LA Clippers").
      assert.equal(indoorTeamName('nba', 'Los Angeles Clippers'), 'LA Clippers');
      assert.equal(indoorTeamName('nba', 'LA Clippers'), 'LA Clippers');
      assert.equal(indoorTeamName('ncaa-basketball', 'Nowhere Unknowns'), null);
      assert.equal(indoorTeamName('nfl', 'Chicago Bears'), null);
    });
    it('every arena resolves from its own team names and aliases', () => {
      for (const a of ARENAS) {
        for (const t of a.teams) {
          const feedLeague = t.league === 'ncaab' ? 'ncaa-basketball' : t.league;
          const names = t.league === 'ncaab' ? (t.aliases ?? []) : [t.name];
          for (const n of names) {
            assert.ok(arenaForFeedHome(feedLeague, n), `${a.id} / ${n}`);
          }
        }
      }
    });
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

  it('the index lists all three leagues', async () => {
    setRedis(strict(new CountingRedis()));
    const res = await h.render('/src/pages/venues/arenas/index.astro', 'https://wageronweather.com/venues/arenas', { params: {} });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('NBA Arenas') && html.includes('NHL Arenas'));
    assert.ok(html.includes('Xfinity Mobile Arena') && html.includes('Canada Life Centre'));
    assert.ok(html.includes('College Basketball Arenas') && html.includes('Rupp Arena'));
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

  it('a college arena page finds its game under the board name with a ranking', async () => {
    const a = getArenaById('simon-skjodt-assembly-hall')!;
    const r = new CountingRedis();
    r.kv.set(forecastKey(a.lat, a.lon), JSON.stringify(forecastAt(a.lat, a.lon)));
    const game = {
      id: '2', league: 'ncaa-basketball', startTime: NOW + 20 * 3600_000, description: 'Western Illinois @ Indiana (#19)',
      home: 'Indiana (#19)', away: 'Western Illinois', homeShort: null, awayShort: null,
      lines: { moneylineAway: null, moneylineHome: null, spreadHome: { point: -24.5, price: -110 }, spreadAway: { point: 24.5, price: -110 }, total: { point: 148.5, overPrice: -110, underPrice: -110 }, live: false },
      liveLines: null, marketCount: 2, groups: [], fullAt: NOW - 60_000, seenAt: NOW - 60_000, liveAt: null, liveSeenAt: null,
    };
    r.hashes.set('oddsfeed:summary:ncaa-basketball', new Map([['2', JSON.stringify(game)]]));
    setRedis(strict(r));
    const res = await h.render('/src/pages/venues/arenas/[id].astro', `https://wageronweather.com/venues/arenas/${a.id}`, { params: { id: a.id } });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('Indiana Hoosiers') && html.includes('College Basketball'));
    assert.ok(html.includes('Western Illinois @ Indiana (#19)'));
    assert.ok(html.includes('Indoor arena'));
  });

  it('an unknown arena redirects to the index', async () => {
    setRedis(strict(new CountingRedis()));
    const res = await h.render('/src/pages/venues/arenas/[id].astro', 'https://wageronweather.com/venues/arenas/nope', { params: { id: 'nope' } });
    assert.equal(res.status, 301);
  });
});
