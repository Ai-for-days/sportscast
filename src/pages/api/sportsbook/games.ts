import type { APIRoute } from 'astro';
import { getFeedSummaries, getFeedGames } from '../../../lib/odds-feed-store';
import { LINES_ONLY_LEAGUES, type FeedGame } from '../../../lib/odds-feed';
import { feedLeagueForSport } from '../../../lib/sportsbook-sports';
import { getGameLines } from '../../../lib/sportsbook-odds';
import { getPublicRotationPairs } from '../../../lib/public-rotations';
import { SPORTSBOOK_GAMES_CACHE_CONTROL } from '../../../lib/cache-headers';
import { keepOnSidebar, sidebarLines, scoresByFeedId, venuesByFeedId, type SidebarScore, type SidebarVenue } from '../../../lib/sidebar-games';
import { getScheduleGames, type SiteLeague } from '../../../lib/league-schedule';
import { arenaForFeedHome, indoorTeamName } from '../../../lib/arena-data';
import { getIndoorSchedule } from '../../../lib/arena-schedule';

interface Market {
  id: string;
  key: string;
  description: string;
  outcomes: Array<{
    id: string;
    type: 'A' | 'H' | 'O' | 'U';
    description: string;
    american?: string | null;
    handicap?: string | null;
  }>;
}

interface GameWithOdds {
  id: string;
  description: string;
  startTime: number;
  startTimeISO: string;
  live: boolean;
  moneyline?: { away: number; home: number };
  spread?: { away: { point: number; price: number }; home: { point: number; price: number } };
  total?: { point: number; over: number; under: number };
  allMarkets?: Record<string, Market[]>;
  /** Official rotation numbers (The Odds API, same source as the Weatherboard # column); null when not posted or unavailable. */
  awayRotation: number | null;
  homeRotation: number | null;
  /** ESPN score once the game has started (DBD 2026-11-21); absent before kickoff or when unmatched. */
  score?: SidebarScore;
  /** Where the game is played (DBD 2026-12-03). Outdoor leagues read the ESPN
   *  schedule, so neutral sites are right; the indoor leagues read the arena
   *  list by home team. Absent only for a venue we do not track. */
  venue?: SidebarVenue;
}


function extractAllMarketGroups(game: FeedGame): Record<string, Market[]> {
  const allMarkets: Record<string, Market[]> = {};

  for (const group of game.groups || []) {
    for (const market of group.markets || []) {
      const key = market.key || 'unknown';
      if (!allMarkets[key]) {
        allMarkets[key] = [];
      }
      allMarkets[key].push({
        id: market.id,
        key: market.key ?? key,
        description: market.description,
        outcomes: market.outcomes.map(o => ({
          id: o.id,
          type: o.type as 'A' | 'H' | 'O' | 'U',
          description: o.description,
          american: o.price?.american ?? null,
          handicap: o.price?.handicap ?? null,
        })),
      });
    }
  }

  return allMarkets;
}

export const GET: APIRoute = async ({ url }) => {
  const sport = url.searchParams.get('sport') || 'football/nfl';
  // Unknown sport = no games. Never fall back to another sport's games
  // (that showed NFL games under "College Basketball", 2026-11-06).
  const league = feedLeagueForSport(sport);
  if (!league) {
    return new Response(JSON.stringify({ games: [], fetchedAt: Date.now(), unsupported: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': SPORTSBOOK_GAMES_CACHE_CONTROL },
    });
  }

  try {
    // DBD 2026-11-21: games stay up until 6 AM ET after their game day.
    const now = Date.now();
    const summaries = (await getFeedSummaries(league)).filter((s) => keepOnSidebar(s.startTime, now));
    // Scores and locations, from the same ESPN schedule the Weatherboard
    // reads. Any failure just means no scores and no locations; the prices
    // still show.
    let scores = new Map<string, SidebarScore>();
    let venues = new Map<string, SidebarVenue>();
    const linesOnly = (LINES_ONLY_LEAGUES as readonly string[]).includes(league);
    if (linesOnly) {
      // Indoor leagues use two sources. The arena list (arena-data.ts) is the
      // hand-checked one: its names match the arena pages and it carries the
      // street address, but it only knows each team's OWN arena. ESPN's
      // scoreboard is then consulted for the one thing it cannot know --
      // whether the game is at a NEUTRAL site instead (DBD 2026-12-03: "yes
      // add schedule matching for basketball and hockey"). Before this, an
      // early-season college tournament on neutral ground was shown at the
      // nominal home team's arena, in the wrong city.
      let espn = new Map<string, SidebarVenue>();
      if (summaries.length > 0) {
        const lastStart = Math.max(...summaries.map((s) => s.startTime));
        // The matcher accepts a feed name only when it is a PREFIX of the
        // schedule's name, so "Virginia Commonwealth" never reaches ESPN's
        // "VCU Rams": 7 of the 24 college games on 2026-12-03 went unmatched.
        // The arena list's curated aliases already place every board name, so
        // its full name rides along as the extra form nameScore accepts.
        const cands = summaries.map((s) => ({
          ...s,
          homeShort: indoorTeamName(league, s.home) ?? s.homeShort ?? null,
          awayShort: indoorTeamName(league, s.away) ?? s.awayShort ?? null,
        }));
        try {
          const sched = await getIndoorSchedule(league, Math.ceil((lastStart - now) / 86_400_000) + 1);
          if (sched) espn = venuesByFeedId(league, sched, cands);
        } catch { /* fall back to the arena list alone */ }
      }
      for (const s of summaries) {
        const site = espn.get(s.id);
        const arena = arenaForFeedHome(league, s.home);
        // A neutral site is the whole reason ESPN is consulted, so it wins.
        if (site?.neutralSite) venues.set(s.id, site);
        else if (arena) venues.set(s.id, { name: arena.name, city: arena.city, state: arena.state, neutralSite: false });
        else if (site) venues.set(s.id, site);
      }
    } else if (summaries.length > 0) {
      // One schedule read serves both. Its window has to reach the LAST game
      // on the sidebar, not just today: the sidebar carries a full NFL week,
      // so the 1-day window this used for scores would have left every game
      // after today with no location (DBD 2026-12-03, "all of the locations").
      // getLeagueEvents caches per league and filters the window in memory, so
      // a wider window costs no extra upstream call, and `lite` skips every
      // forecast, odds and roof fetch.
      //
      // Cost, stated plainly: this used to run only once a game had started,
      // so a pre-game call now adds getLeagueEvents' one cached schedule read
      // (a GET on a hit) to this endpoint's ~18 commands. The budget test
      // cannot see it -- it mocks scheduleDeps.getRawGames -- so it is written
      // down here instead. The cheaper alternative, mapping the feed's home
      // team straight to its venue with no schedule at all, was rejected: it
      // gets every neutral site wrong, and 5 of the 10 college football games
      // on 2026-12-03 were at neutral sites.
      const lastStart = Math.max(...summaries.map((s) => s.startTime));
      const days = Math.min(16, Math.max(1, Math.ceil((lastStart - now) / 86_400_000) + 1));
      try {
        const sched = await getScheduleGames(league as SiteLeague, days, undefined, { lite: true });
        venues = venuesByFeedId(league, sched.games, summaries);
        // Scores only once something has started, as before.
        if (summaries.some((s) => s.startTime <= now)) {
          scores = scoresByFeedId(league, sched.games, summaries);
        }
      } catch { /* no scores, no locations */ }
    }
    const games: GameWithOdds[] = [];
    // Rotation numbers, per Derek (2026-11-06): "we need for all of them to
    // have rotation numbers". Same source and matching as the Weatherboard
    // # column; getGameLines reads the shared per-sport Odds API cache, so
    // this adds no per-game API calls. Any failure just leaves them null.
    const rotations = await Promise.all(
      summaries.map((s) => getGameLines(league, s.home, s.away, new Date(s.startTime).toISOString()).catch(() => null)),
    );

    // Backup: the public schedule file, for games The Odds API did not give
    // a number (see public-rotations.ts). One cached file, no per-game calls.
    const publicPairs = await getPublicRotationPairs(
      league,
      summaries.map((s) => ({ homeTeam: s.home, awayTeam: s.away, kickoffUTC: new Date(s.startTime).toISOString() })),
    );

    // Every game's stored copy in one MGET, not one read per game.
    const fullGames = await getFeedGames(summaries.map((s) => s.id));
    for (const [idx, summary] of summaries.entries()) {
      const fullGame = fullGames[idx];
      const allMarkets = fullGame ? extractAllMarketGroups(fullGame.game) : {};

      // Stored lines are already-parsed GameLines numbers (odds-feed.ts
      // mainLinesFromGame), not raw strings. Reading the wrong field names
      // here left every sidebar price blank, shown as "(—)" (2026-11-06).
      // In-game prices win once the game has started, as on the boards.
      // In-game prices where Bovada posts them; the pre-game line fills any
      // suspended market, and a finished game shows its pre-game (closing)
      // line, so the prices never go blank (DBD 2026-11-21).
      const started = summary.startTime <= now;
      const score = scores.get(summary.id);
      const chosen = sidebarLines(summary.lines, summary.liveLines, started, score?.state === 'post');
      const lines = chosen.lines;
      games.push({
        id: summary.id,
        description: summary.description,
        startTime: summary.startTime,
        startTimeISO: new Date(summary.startTime).toISOString(),
        live: chosen.live,
        moneyline: lines && lines.moneylineAway !== null && lines.moneylineHome !== null
          ? { away: lines.moneylineAway, home: lines.moneylineHome }
          : undefined,
        spread: lines?.spreadAway && lines.spreadHome
          ? { away: { point: lines.spreadAway.point, price: lines.spreadAway.price }, home: { point: lines.spreadHome.point, price: lines.spreadHome.price } }
          : undefined,
        total: lines?.total
          ? { point: lines.total.point, over: lines.total.overPrice, under: lines.total.underPrice }
          : undefined,
        allMarkets: Object.keys(allMarkets).length > 0 ? allMarkets : undefined,
        awayRotation: rotations[idx]?.awayRotation ?? publicPairs[idx]?.away ?? null,
        homeRotation: rotations[idx]?.homeRotation ?? publicPairs[idx]?.home ?? null,
        ...(score ? { score } : {}),
        ...(venues.get(summary.id) ? { venue: venues.get(summary.id)! } : {}),
      });
    }

    // WOW-034: header only, the body is unchanged. Same for every caller
    // (this handler never reads the request's cookies; cookie-invariance.test.ts).
    return new Response(JSON.stringify({ games, fetchedAt: Date.now() }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': SPORTSBOOK_GAMES_CACHE_CONTROL },
    });
  } catch (err: any) {
    console.error('Error fetching games from odds feed:', err?.message);
    return new Response(JSON.stringify({ error: 'Failed to fetch games', details: err?.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};
