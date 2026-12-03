// DBD 2026-12-03: "yes add schedule matching for basketball and hockey."
// The indoor leagues had no schedule, so a neutral-site game was shown at the
// nominal home team's arena, in the wrong city.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { indoorGamesFromEvents, isIndoorScheduleLeague } from '../src/lib/arena-schedule';
import { venuesByFeedId } from '../src/lib/sidebar-games';

const at = (iso: string) => Date.parse(iso);

/** An ESPN scoreboard event, shaped as the real endpoint returns it. */
function event(opts: {
  home: string; away: string; date: string; venue: string;
  city?: string; state?: string; neutral?: boolean; status?: string;
  homeScore?: string; awayScore?: string;
}) {
  return {
    date: opts.date,
    competitions: [{
      neutralSite: !!opts.neutral,
      venue: { fullName: opts.venue, address: { city: opts.city ?? '', state: opts.state ?? '' }, indoor: true },
      status: { type: { state: opts.status ?? 'pre', shortDetail: opts.status === 'post' ? 'Final' : '7:00 PM ET' } },
      competitors: [
        { homeAway: 'home', team: { displayName: opts.home }, score: opts.homeScore },
        { homeAway: 'away', team: { displayName: opts.away }, score: opts.awayScore },
      ],
    }],
  };
}

describe('indoor schedule parsing', () => {
  it('reads the venue, its city and the neutral-site flag', () => {
    const games = indoorGamesFromEvents([
      event({ home: 'Chicago Bulls', away: 'Cleveland Cavaliers', date: '2026-12-04T01:00Z', venue: 'United Center', city: 'Chicago', state: 'IL' }),
      // The real 2026-12-04 neutral-site game ESPN reported.
      event({ home: 'Tennessee State Tigers', away: 'Grambling Tigers', date: '2026-12-04T23:00Z', venue: 'CareFirst Arena', city: 'Nashville', state: 'TN', neutral: true }),
    ]);
    assert.equal(games.length, 2);
    assert.deepEqual(games[0].venue, { name: 'United Center', city: 'Chicago', state: 'IL' });
    assert.equal(games[0].neutralSite, false);
    assert.equal(games[1].venue.name, 'CareFirst Arena');
    assert.equal(games[1].neutralSite, true);
    // ESPN names the ground the game is really at, so this is always true.
    assert.ok(games.every((g) => g.venueIsGameSite));
  });

  it('keeps a Canadian arena, province and all', () => {
    const [g] = indoorGamesFromEvents([
      event({ home: 'Toronto Maple Leafs', away: 'Florida Panthers', date: '2026-12-04T00:00Z', venue: 'Scotiabank Arena', city: 'Toronto', state: 'ON' }),
    ]);
    assert.deepEqual(g.venue, { name: 'Scotiabank Arena', city: 'Toronto', state: 'ON' });
  });

  it('drops an event with no venue, no teams or no date rather than guessing', () => {
    assert.equal(indoorGamesFromEvents([event({ home: 'A', away: 'B', date: '2026-12-04T01:00Z', venue: '' })]).length, 0);
    assert.equal(indoorGamesFromEvents([{ date: '2026-12-04T01:00Z', competitions: [] }]).length, 0);
    assert.equal(indoorGamesFromEvents([event({ home: 'A', away: 'B', date: '', venue: 'Somewhere' })]).length, 0);
    assert.equal(indoorGamesFromEvents([]).length, 0);
    assert.equal(indoorGamesFromEvents(undefined as any).length, 0);
  });

  it('covers exactly the three indoor leagues', () => {
    for (const l of ['nba', 'nhl', 'ncaa-basketball']) assert.ok(isIndoorScheduleLeague(l), l);
    for (const l of ['nfl', 'ncaa-football', 'mlb', 'mls', '']) assert.equal(isIndoorScheduleLeague(l), false, l);
  });

  it('asks for groups=50, without which ESPN returns almost no college games', () => {
    const src = readFileSync(new URL('../src/lib/arena-schedule.ts', import.meta.url), 'utf8');
    assert.match(src, /'basketball\/mens-college-basketball': \{ groups: '50' \}/);
  });
});

describe('indoor games match the sportsbook feed', () => {
  it('places a neutral-site college game at the real arena, not the home team\'s', () => {
    const sched = indoorGamesFromEvents([
      event({ home: 'Tennessee State Tigers', away: 'Grambling Tigers', date: '2026-12-04T23:00Z', venue: 'CareFirst Arena', city: 'Nashville', state: 'TN', neutral: true }),
    ]);
    const feed = [{ id: 'f1', startTime: at('2026-12-04T23:00:00Z'), home: 'Tennessee State', away: 'Grambling', homeShort: null, awayShort: null }];
    const m = venuesByFeedId('ncaa-basketball', sched, feed);
    assert.deepEqual(m.get('f1'), { name: 'CareFirst Arena', city: 'Nashville', state: 'TN', neutralSite: true });
  });

  it('matches a pro game whose feed name is shorter than ESPN\'s', () => {
    const sched = indoorGamesFromEvents([
      event({ home: 'Chicago Bulls', away: 'Cleveland Cavaliers', date: '2026-12-04T01:00Z', venue: 'United Center', city: 'Chicago', state: 'IL' }),
    ]);
    const feed = [{ id: 'f2', startTime: at('2026-12-04T01:00:00Z'), home: 'Chicago Bulls', away: 'Cleveland Cavaliers', homeShort: null, awayShort: null }];
    assert.equal(venuesByFeedId('nba', sched, feed).get('f2')?.name, 'United Center');
  });

  it('matches a college game where the feed drops the mascot', () => {
    const sched = indoorGamesFromEvents([
      event({ home: 'Indiana Hoosiers', away: 'Western Illinois Leathernecks', date: '2026-12-03T23:00Z', venue: 'Simon Skjodt Assembly Hall', city: 'Bloomington', state: 'IN' }),
    ]);
    // The board writes rankings into the name, as it did on 2026-12-03.
    const feed = [{ id: 'f3', startTime: at('2026-12-03T23:00:00Z'), home: 'Indiana (#19)', away: 'Western Illinois', homeShort: null, awayShort: null }];
    assert.equal(venuesByFeedId('ncaa-basketball', sched, feed).get('f3')?.name, 'Simon Skjodt Assembly Hall');
  });

  it('never matches a different school with a qualifier in its name', () => {
    const sched = indoorGamesFromEvents([
      event({ home: 'Indiana State Sycamores', away: 'Western Illinois Leathernecks', date: '2026-12-03T23:00Z', venue: 'Hulman Center', city: 'Terre Haute', state: 'IN' }),
    ]);
    const feed = [{ id: 'f4', startTime: at('2026-12-03T23:00:00Z'), home: 'Indiana', away: 'Western Illinois', homeShort: null, awayShort: null }];
    assert.equal(venuesByFeedId('ncaa-basketball', sched, feed).has('f4'), false);
  });
});

describe('the games API prefers the right source', () => {
  const src = readFileSync(new URL('../src/pages/api/sportsbook/games.ts', import.meta.url), 'utf8');
  it('consults the indoor schedule for the lines-only leagues', () => {
    assert.match(src, /getIndoorSchedule\(league, Math\.ceil\(\(lastStart - now\) \/ 86_400_000\) \+ 1\)/);
    assert.match(src, /espn = venuesByFeedId\(league, sched, cands\)/);
  });
  it('hands the arena list\'s name to the matcher as an extra form', () => {
    assert.match(src, /homeShort: indoorTeamName\(league, s\.home\)/);
    assert.match(src, /awayShort: indoorTeamName\(league, s\.away\)/);
  });
  it('lets a neutral site win and otherwise keeps the hand-checked arena', () => {
    assert.match(src, /if \(site\?\.neutralSite\) venues\.set\(s\.id, site\)/);
    assert.match(src, /else if \(arena\) venues\.set\(/);
    assert.match(src, /else if \(site\) venues\.set\(s\.id, site\)/);
  });
  it('still answers from the arena list when ESPN cannot be reached', () => {
    assert.match(src, /catch \{ \/\* fall back to the arena list alone \*\/ \}/);
  });
});
