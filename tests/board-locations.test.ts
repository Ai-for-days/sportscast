// DBD 2026-12-03: "still no location information in the sportsbook and
// /weatherboard games". The sportsbook sidebar did carry one, but the
// Weatherboard's own game rows named a ground only for neutral-site games, so
// an ordinary game said nowhere at all.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gameSite } from '../src/lib/league-schedule';

const venue = (name: string, city: string, state: string) =>
  ({ id: 'v', name, sport: 'football' as const, lat: 0, lon: 0, city, state, capacity: 0, type: 'outdoor' as const });

describe('gameSite: where a game is played', () => {
  it('names the park and its city for an ordinary home game', () => {
    assert.deepEqual(
      gameSite({ venue: venue('SoFi Stadium (Rams)', 'Inglewood', 'CA'), venueIsGameSite: true, gameSiteName: 'SoFi Stadium' }),
      { name: 'SoFi Stadium (Rams)', city: 'Inglewood, CA' },
    );
  });

  it('names the real ground for a neutral site we do track', () => {
    // 5 of the 10 college football games on 2026-12-03 were at neutral sites.
    assert.deepEqual(
      gameSite({ venue: venue('Mercedes-Benz Stadium', 'Atlanta', 'GA'), venueIsGameSite: true, gameSiteName: 'Mercedes-Benz Stadium' }),
      { name: 'Mercedes-Benz Stadium', city: 'Atlanta, GA' },
    );
  });

  it('gives NO city for a neutral ground we do not track, rather than the home park\'s', () => {
    const got = gameSite({ venue: venue('Lambeau Field', 'Green Bay', 'WI'), venueIsGameSite: false, gameSiteName: 'Melbourne Cricket Ground' });
    assert.equal(got.name, 'Melbourne Cricket Ground');
    assert.equal(got.city, '', 'borrowing the home park\'s city would say the game is in Green Bay');
  });

  it('says nothing when no ground is named at all', () => {
    assert.deepEqual(gameSite({ venue: venue('', '', ''), venueIsGameSite: true, gameSiteName: '' }), { name: '', city: '' });
    assert.deepEqual(gameSite({ venue: venue('Somewhere', 'X', 'ST'), venueIsGameSite: false, gameSiteName: '   ' }), { name: '', city: '' });
  });

  it('is the same rule the sportsbook sidebar uses', () => {
    // venuesByFeedId drops the city for an untracked neutral site too; if one
    // changes without the other, the sidebar and the board disagree.
    const src = readFileSync(new URL('../src/lib/sidebar-games.ts', import.meta.url), 'utf8');
    assert.match(src, /const tracked = g\.venueIsGameSite/);
    assert.match(src, /city: tracked \? g\.venue\.city : ''/);
  });
});

describe('both boards render the location', () => {
  for (const f of ['WeatherboardTable.astro', 'WeatherboardExtendedTable.astro']) {
    const src = readFileSync(new URL(`../src/components/schedule/${f}`, import.meta.url), 'utf8');
    it(`${f} shows it for every game, not only neutral sites`, () => {
      assert.match(src, /const \{ name: siteName, city: siteCity \} = gameSite\(g\)/);
      assert.match(src, /\{siteName && \(/);
      assert.match(src, /\{siteCity && <span> &middot; \{siteCity\}<\/span>\}/);
      // The old gate showed a ground ONLY when the game was at a neutral site.
      assert.doesNotMatch(src, /\{g\.neutralSite && g\.gameSiteName && \(/);
    });
    it(`${f} still marks a neutral site and a stand-in forecast`, () => {
      assert.match(src, /\{g\.neutralSite && <span>Neutral site: <\/span>\}/);
      assert.match(src, /\{!g\.venueIsGameSite && <span> &middot; weather shown is \{g\.venue\.name\}<\/span>\}/);
    });
  }
});
