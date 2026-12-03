// DBD 2026-11-21: sidebar scores, lines and odds stay up until 6 AM ET the next day.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sidebarKeepUntil, keepOnSidebar, sidebarLines, scoresByFeedId, venuesByFeedId } from '../src/lib/sidebar-games';

const at = (iso: string) => Date.parse(iso);
const pre = { moneylineAway: 150, moneylineHome: -170, spreadAway: { point: 3.5, price: -110 }, spreadHome: { point: -3.5, price: -110 }, total: { point: 45.5, overPrice: -110, underPrice: -110 } } as any;
const live = { moneylineAway: -200, moneylineHome: 170, spreadAway: { point: -4.5, price: -115 }, spreadHome: { point: 4.5, price: -105 }, total: { point: 51.5, overPrice: -110, underPrice: -110 } } as any;

describe('sidebar keeps games until 6 AM ET after their game day', () => {
  it('a Saturday noon game stays until Sunday 6 AM ET (EST, UTC-5)', () => {
    assert.equal(new Date(sidebarKeepUntil(at('2026-11-21T17:00:00Z'))).toISOString(), '2026-11-22T11:00:00.000Z');
  });
  it('a late game that ends after midnight still stays until 6 AM', () => {
    const start = at('2026-11-22T03:30:00Z'); // 10:30 PM ET Saturday
    assert.ok(keepOnSidebar(start, at('2026-11-22T10:59:00Z')));
    assert.ok(!keepOnSidebar(start, at('2026-11-22T11:00:00Z')));
  });
  it('a 1 AM ET start belongs to the previous game day', () => {
    assert.equal(new Date(sidebarKeepUntil(at('2026-11-22T06:00:00Z'))).toISOString(), '2026-11-22T11:00:00.000Z');
  });
  it('summer (EDT, UTC-4)', () => {
    assert.equal(new Date(sidebarKeepUntil(at('2026-07-04T23:00:00Z'))).toISOString(), '2026-07-05T10:00:00.000Z');
  });
  it('across the fall-back DST change', () => {
    assert.equal(new Date(sidebarKeepUntil(at('2026-10-31T23:00:00Z'))).toISOString(), '2026-11-01T11:00:00.000Z');
  });
  it('the 36 h store window is always longer than the sidebar window', () => {
    for (let t = at('2026-11-01T00:00:00Z'); t < at('2026-11-15T00:00:00Z'); t += 17 * 60_000) {
      const keep = sidebarKeepUntil(t) - t;
      assert.ok(keep > 0 && keep <= 36 * 3600_000, new Date(t).toISOString());
    }
  });
});

describe('sidebar lines never go blank', () => {
  it('before kickoff: pre-game', () => assert.deepEqual(sidebarLines(pre, null, false, false), { lines: pre, live: false }));
  it('in progress: in-game prices', () => assert.deepEqual(sidebarLines(pre, live, true, false), { lines: live, live: true }));
  it('in progress with suspended markets: pre-game fills them', () => {
    const r = sidebarLines(pre, { ...live, moneylineAway: null, spreadHome: null, total: null }, true, false);
    assert.equal(r.lines!.moneylineAway, 150);
    assert.deepEqual(r.lines!.spreadAway, pre.spreadAway);
    assert.deepEqual(r.lines!.total, pre.total);
  });
  it('final: the pre-game closing line', () => assert.deepEqual(sidebarLines(pre, live, true, true), { lines: pre, live: false }));
  it('started with no in-game feed: pre-game', () => assert.deepEqual(sidebarLines(pre, null, true, false), { lines: pre, live: false }));
});

describe('sidebar scores', () => {
  it('matches the ESPN game and reads its score; pre-game games carry none', () => {
    const sched = [
      { homeTeam: 'Central Florida Knights', awayTeam: 'Iowa State Cyclones', kickoffUTC: '2026-11-21T17:00:00Z', state: 'post' as const, statusDetail: 'Final', homeScore: 24, awayScore: 10 },
      { homeTeam: 'Toledo Rockets', awayTeam: 'Bowling Green Falcons', kickoffUTC: '2026-11-22T00:00:00Z', state: 'pre' as const, statusDetail: '', homeScore: null, awayScore: null },
    ];
    const feed = [
      { id: 'f1', startTime: at('2026-11-21T17:00:00Z'), home: 'Central Florida', away: 'Iowa State', homeShort: 'UCF', awayShort: 'ISU' },
      { id: 'f2', startTime: at('2026-11-22T00:00:00Z'), home: 'Toledo', away: 'Bowling Green', homeShort: null, awayShort: null },
    ];
    const m = scoresByFeedId('ncaa-football', sched, feed);
    assert.deepEqual(m.get('f1'), { away: 10, home: 24, state: 'post', detail: 'Final' });
    assert.equal(m.has('f2'), false);
  });
  it('the games API filters by the sidebar window and uses sidebarLines', () => {
    const src = readFileSync(new URL('../src/pages/api/sportsbook/games.ts', import.meta.url), 'utf8');
    assert.match(src, /filter\(\(s\) => keepOnSidebar\(s\.startTime, now\)\)/);
    assert.match(src, /sidebarLines\(summary\.lines, summary\.liveLines, started, score\?\.state === 'post'\)/);
  });
});

// DBD 2026-12-03: "we need to have all of the locations for the outdoor games
// in the sportsbook and on /weatherboard."
describe('sidebar locations for outdoor games', () => {
  const venue = (name: string, city: string, st: string) => ({ name, city, state: st });
  const sched = [
    // An ordinary home game, still pre-game: it must carry a location anyway.
    { homeTeam: 'Chicago Bears', awayTeam: 'Jacksonville Jaguars', kickoffUTC: '2026-12-06T18:00:00Z', state: 'pre' as const, statusDetail: '', homeScore: null, awayScore: null, venue: venue('Soldier Field', 'Chicago', 'IL'), venueIsGameSite: true, gameSiteName: 'Soldier Field', neutralSite: false },
    // A neutral site we DO track.
    { homeTeam: 'Utah Utes', awayTeam: 'Texas Tech Red Raiders', kickoffUTC: '2026-12-04T01:00:00Z', state: 'pre' as const, statusDetail: '', homeScore: null, awayScore: null, venue: venue('AT&T Stadium', 'Arlington', 'TX'), venueIsGameSite: true, gameSiteName: 'AT&T Stadium', neutralSite: true },
    // A neutral site we do NOT track: `venue` is only the home team's park
    // standing in, so the city must not be shown.
    { homeTeam: 'Los Angeles Rams', awayTeam: 'San Francisco 49ers', kickoffUTC: '2026-12-05T09:00:00Z', state: 'pre' as const, statusDetail: '', homeScore: null, awayScore: null, venue: venue('SoFi Stadium', 'Inglewood', 'CA'), venueIsGameSite: false, gameSiteName: 'Melbourne Cricket Ground', neutralSite: true },
  ];
  const feed = [
    { id: 'f1', startTime: at('2026-12-06T18:00:00Z'), home: 'Chicago Bears', away: 'Jacksonville Jaguars', homeShort: null, awayShort: null },
    { id: 'f2', startTime: at('2026-12-04T01:00:00Z'), home: 'Utah', away: 'Texas Tech', homeShort: null, awayShort: null },
    { id: 'f3', startTime: at('2026-12-05T09:00:00Z'), home: 'Los Angeles Rams', away: 'San Francisco 49ers', homeShort: null, awayShort: null },
    { id: 'f4', startTime: at('2026-12-06T21:00:00Z'), home: 'Nowhere United', away: 'Parts Unknown', homeShort: null, awayShort: null },
  ];

  it('a pre-game home fixture gets its venue, city and state', () => {
    const m = venuesByFeedId('nfl', sched, feed);
    assert.deepEqual(m.get('f1'), { name: 'Soldier Field', city: 'Chicago', state: 'IL', neutralSite: false });
  });
  it('a tracked neutral site is flagged and keeps its city', () => {
    const m = venuesByFeedId('ncaa-football', sched, feed);
    assert.deepEqual(m.get('f2'), { name: 'AT&T Stadium', city: 'Arlington', state: 'TX', neutralSite: true });
  });
  it('an untracked neutral site shows the real ground and NO city, never the home park', () => {
    const m = venuesByFeedId('nfl', sched, feed);
    const v = m.get('f3');
    assert.equal(v?.name, 'Melbourne Cricket Ground');
    assert.equal(v?.city, '');
    assert.equal(v?.state, '');
    assert.equal(v?.neutralSite, true);
  });
  it('a game the schedule does not carry gets no location rather than a wrong one', () => {
    assert.equal(venuesByFeedId('nfl', sched, feed).has('f4'), false);
  });
  it('the games API asks for a window reaching the last game, not just today', () => {
    const src = readFileSync(new URL('../src/pages/api/sportsbook/games.ts', import.meta.url), 'utf8');
    // A fixed 1-day window would leave every game after today with no location.
    assert.match(src, /Math\.max\(\.\.\.summaries\.map\(\(s\) => s\.startTime\)\)/);
    assert.match(src, /getScheduleGames\(league as SiteLeague, days, undefined, \{ lite: true \}\)/);
    assert.match(src, /venues = venuesByFeedId\(league, sched\.games, summaries\)/);
  });
  it('the indoor leagues get their location from the arena list instead', () => {
    const src = readFileSync(new URL('../src/pages/api/sportsbook/games.ts', import.meta.url), 'utf8');
    assert.match(src, /if \(linesOnly\)/);
    assert.match(src, /arenaForFeedHome\(league, s\.home\)/);
  });
  it('the sidebar renders the location', () => {
    const src = readFileSync(new URL('../src/components/betting/GamesList.tsx', import.meta.url), 'utf8');
    assert.match(src, /game\.venue/);
    assert.match(src, /Neutral site:/);
  });
});
