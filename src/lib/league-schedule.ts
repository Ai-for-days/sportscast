// League-wide upcoming schedule — every tracked game in a league within a
// rolling window, no matter which venue it's at, enriched with that venue's
// weather forecast and DraftKings lines.
//
// Scoped to venues we actually track (venue-data.ts): a game only appears
// once its home team resolves to one of our tracked venues, via the same
// team-espn-ids.json mapping venue pages already use. That keeps the page
// bounded (not literally every FBS/FCS or NWSL matchup on Earth) while still
// covering every MLB, NFL, MLS/NWSL, and major-conference NCAA football team
// we have a venue for.
//
// Data sources, each already-established elsewhere in this codebase and
// reused as-is (not new fetch patterns, to avoid repeating the ESPN
// rate-limiting incident from 2026-08-19 — see venue-schedule.ts):
//  - MLB: mlb-schedule.ts (MLB Stats API, not ESPN) — also carries probable
//    pitchers and live inning state, from the same range fetch.
//  - NFL / NCAA football / MLS+NWSL: venue-schedule.ts's per-LEAGUE cached
//    ESPN scoreboard fetch (getLeagueEvents) — one call per league, not per
//    team or per game.
//  - Odds: sportsbook-odds.ts's per-SPORT cached Odds API fetch.

import { etDateStr } from './weatherboard-next-up';
import { venues, getVenueById, getMlbVenueByTeamName, isFcsVenue } from './venue-data';
import { getLeagueEvents } from './venue-schedule';
import { formatLivePeriodClock, type EspnPeriodStyle } from './espn-scoreboard';
import { getUpcomingMlbGames, startOfGameDayET, roofStatusFromCondition, type ProbablePitcher, type RoofStatus } from './mlb-schedule';
import { getOddsApiEvents, getOddsApiScores, type GameLines, type OddsScheduleGame } from './sportsbook-odds';
import { getBoardLines } from './odds-source';
import { getForecast, getCachedForecasts, BACKGROUND_FORECAST_MAX_AGE_SECONDS } from './weather-queries';
import { getInningForecast, getGameWindowForecast } from './mlb-game-forecast';
import { getQuarterForecast } from './football-game-forecast';
import { getFootballFieldAxis } from './football-stadium-orientation';
import { buildGameWeatherNarrative, buildMlbGameWeatherNarrative, buildFootballGameWeatherNarrative } from './game-weather-narrative';
import { computeGameWes, getWesConfig, type WesResult, type WesConfig } from './wes';
import { wesSnapshotKey, getWesSnapshots, rememberWesSnapshots, withWesSnapshot } from './game-wes-snapshot';
import { saveKickoffSnapshot, getForecastAccuracyWriteup, getActualConditionsSummary } from './game-forecast-accuracy';
import { getRoofOverrides } from './roof-override';
import { rotationKey, getRememberedRotations, rememberRotations, withRememberedRotations } from './rotation-numbers';
import { getPublicRotationPairs } from './public-rotations';
import { closingOddsKey, getClosingOdds, rememberClosingOdds, withClosingOdds } from './game-closing-odds';
import type { Venue, ForecastResponse, DailyForecast } from './types';
import teamEspnIdsRaw from '../data/team-espn-ids.json';
import stadiumOrientations from '../data/stadium-orientations.json';

const stadiumBearings = stadiumOrientations as unknown as Record<string, number>;
const FOOTBALL_LEAGUES: ReadonlySet<SiteLeague> = new Set(['nfl', 'ncaa-football']);

export type SiteLeague = 'mlb' | 'nfl' | 'ncaa-football' | 'mls';

const teamEspnIds = teamEspnIdsRaw as Record<string, { leaguePath: string; teamId: string }>;

// ESPN league path(s) that back each site league. MLS's venue pool covers
// both MLS and NWSL teams (see venue-data.ts), so its schedule pulls both.
const LEAGUE_PATHS: Record<Exclude<SiteLeague, 'mlb'>, string[]> = {
  nfl: ['football/nfl'],
  'ncaa-football': ['football/college-football'],
  mls: ['soccer/usa.1', 'soccer/usa.nwsl'],
};

// `${leaguePath}:${espnTeamId}` -> our tracked venue for that team.
const espnKeyToVenue = new Map<string, Venue>();
for (const [venueId, espn] of Object.entries(teamEspnIds)) {
  const v = getVenueById(venueId);
  if (!v) continue;
  espnKeyToVenue.set(`${espn.leaguePath}:${espn.teamId}`, v);
}

function normTeam(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normVenueName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The two teams in a fixture, in an order neither feed controls. */
function unorderedPair(a: string, b: string): string {
  return [normTeam(a), normTeam(b)].sort().join('|');
}

/**
 * Tracked venue by its own name, for neutral-site games.
 *
 * A neutral-site game is not played at either team's stadium, so the home
 * team's venue is the wrong answer for it. ESPN names the real one on the
 * competition, which is how `espn-football-schedule.ts` has always resolved
 * bowls and kickoff classics for the public report.
 */
const venueNameToVenue = new Map<string, Venue>();
for (const v of venues) {
  if (isFcsVenue(v)) continue; // FCS venues are away-only, never a game site
  const key = normVenueName(v.name);
  if (!venueNameToVenue.has(key)) venueNameToVenue.set(key, v);
}

/** ESPN-sourced leagues count their periods differently; MLB never reaches
 * here (it carries an inning/inningState pair from the MLB Stats API). */
function periodStyleFor(league: SiteLeague): EspnPeriodStyle {
  return league === 'mls' ? 'soccer' : 'football';
}

// SiteLeague -> team display name -> our tracked venue. Used solely by the
// Odds-API schedule fallback below (keyed by name, not ESPN team ID, since
// that's all The Odds API gives us). One map per ESPN-sourced league (NFL,
// NCAA football, MLS — MLB routes through mlb-schedule.ts instead, no
// fallback needed there). MLS's map covers NWSL team names too (same
// venue-data `league: 'mls'` pool) even though the Odds API has no NWSL
// key to ever actually surface an NWSL game through this fallback.
const teamNameToVenueByLeague = new Map<Exclude<SiteLeague, 'mlb'>, Map<string, Venue>>();
for (const leagueKey of Object.keys(LEAGUE_PATHS) as Exclude<SiteLeague, 'mlb'>[]) {
  const m = new Map<string, Venue>();
  for (const v of venues) {
    if (v.league === leagueKey && v.team) m.set(normTeam(v.team), v);
  }
  teamNameToVenueByLeague.set(leagueKey, m);
}

function localDateOf(iso: string, utcOffsetSeconds: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + utcOffsetSeconds * 1000).toISOString().slice(0, 10);
}

function findDailyForDate(f: ForecastResponse, kickoffUTC: string): DailyForecast | null {
  const dateStr = localDateOf(kickoffUTC, f.utcOffsetSeconds);
  return (f.daily ?? []).find((d) => d.date === dateStr) ?? null;
}

/**
 * The daily row for the US-Eastern calendar date of `kickoffUTC`. Used only for
 * a game whose kickoff time is TBD (WOW-006): ESPN then lists a placeholder of
 * 00:00 ET (e.g. 05:00Z), which is still the PREVIOUS evening at any venue west
 * of Eastern, so the venue-local date would pick the wrong day. The ET date is
 * the game's real date.
 */
function findDailyForEtDate(f: ForecastResponse, kickoffUTC: string): DailyForecast | null {
  const dateStr = etDateStr(kickoffUTC);
  if (!dateStr) return null;
  return (f.daily ?? []).find((d) => d.date === dateStr) ?? null;
}

/**
 * ESPN's own "kickoff time not set" flag (WOW-006): competitions[0].timeValid
 * is false for a TBD game, true for a timed one. Only the explicit boolean
 * false counts; a missing flag means "not TBD" (behavior unchanged). Never
 * inferred from the clock time: a real Hawaii night game also kicks off at
 * 05:00Z (00:00 ET).
 */
export function espnKickoffTimeTBD(comp: { timeValid?: unknown } | null | undefined): boolean {
  return comp?.timeValid === false;
}

// ── Raw schedule per league ──────────────────────────────────────────────

export interface RawGame {
  id: string;
  homeTeam: string;
  awayTeam: string;
  kickoffUTC: string;
  state: 'pre' | 'in' | 'post';
  statusDetail: string;
  homeScore: number | null;
  awayScore: number | null;
  /** Where the game is actually PLAYED. At a neutral site this is neither
   *  team's own park, so it is the right answer for game-time weather and for
   *  the auto-market pointer key, and the WRONG answer for "the home team's
   *  stadium" — use `homeTeamVenue` for that. */
  venue: Venue;
  /** The home team's OWN park. Identical to `venue` for an ordinary game, and
   *  different at a neutral site: for Virginia vs West Virginia at Bank of
   *  America Stadium this is Scott Stadium. The cross-venue markets pair the
   *  two TEAMS' parks, so they read this rather than `venue`; without it the
   *  home team's stadium drops out of its own fixture. Null if we don't track
   *  it (an untracked host at a neutral site can still leave this set). */
  homeTeamVenue: Venue | null;
  /** True when `venue` really is where this game is played. False only for a
   *  neutral-site game at a venue we don't track, where `venue` falls back to
   *  the home team's park purely so the fixture stays visible. Anything that
   *  prices or grades GAME-TIME weather must refuse a game with this false. */
  venueIsGameSite: boolean;
  /** What the source says about this game's roof: 'closed', 'open', or
   *  'unknown' when nothing has been reported yet. Only MLB reports it;
   *  every other league is always 'unknown' (no live roof feed exists, see
   *  roof-override.ts). 'unknown' must never be read as 'open'. */
  roofStatus: RoofStatus;
  /** Neutral-site flag straight from the feed. */
  neutralSite: boolean;
  /** The venue name the feed reports, even when we don't track it, so the board
   *  can say where the game actually is (e.g. "Melbourne Cricket Ground"). */
  gameSiteName: string;
  /** The away team's OWN park — for linking their name, not for this game's weather/odds. Null if they're not a venue we track. */
  awayVenue: Venue | null;
  // MLB only — null for ESPN-sourced leagues (NFL/NCAA/MLS).
  inning: number | null;
  inningState: string | null;
  homePitcher: ProbablePitcher | null;
  awayPitcher: ProbablePitcher | null;
  /** NFL/NCAA/MLS "point in the game" (e.g. "Q3 6:49", "2nd Half 71:12") —
   * MLB's equivalent is the inning/inningState pair above instead. Null when
   * not live, or when the source (Odds-API fallback) doesn't carry it. */
  livePeriodClock: string | null;
  /** ESPN says the kickoff time is not set yet (see espnKickoffTimeTBD).
   *  Optional: absent means false. kickoffUTC is then ESPN's placeholder. */
  kickoffTimeTBD?: boolean;
}

async function getRawGames(league: SiteLeague, windowDays: number): Promise<RawGame[]> {
  const nowMs = Date.now();
  const floorMs = startOfGameDayET(new Date(nowMs));
  const cutoffMs = nowMs + windowDays * 86400000;

  if (league === 'mlb') {
    const games = await getUpcomingMlbGames(windowDays);
    const out: RawGame[] = [];
    for (const g of games) {
      const homeParkVenue = getMlbVenueByTeamName(g.homeTeam);
      if (!homeParkVenue) continue;
      // MLB plays a handful of neutral-site games a year (London, Mexico City,
      // Tokyo, Field of Dreams, the Little League Classic). The home-team
      // lookup above returns that team's regular park for all of them, which
      // is the same defect the football leagues had. The feed names the real
      // venue, so trust that when it disagrees.
      const feedVenue = g.feedVenueName ? venueNameToVenue.get(normVenueName(g.feedVenueName)) : undefined;
      const mlbNeutral = !!g.feedVenueName && normVenueName(g.feedVenueName) !== normVenueName(homeParkVenue.name);
      const venue = mlbNeutral ? (feedVenue ?? homeParkVenue) : homeParkVenue;
      out.push({
        id: String(g.gamePk),
        homeTeam: venue.team ?? g.homeTeam,
        awayTeam: g.awayTeam,
        kickoffUTC: g.kickoffUTC,
        state: g.state,
        statusDetail: g.statusDetail,
        homeScore: g.homeScore,
        awayScore: g.awayScore,
        venue,
        roofStatus: roofStatusFromCondition(g.weatherCondition),
        venueIsGameSite: !mlbNeutral || !!feedVenue,
        neutralSite: mlbNeutral,
        gameSiteName: g.feedVenueName || venue.name,
        homeTeamVenue: homeParkVenue,
        awayVenue: getMlbVenueByTeamName(g.awayTeam) ?? null,
        inning: g.inning,
        inningState: g.inningState,
        homePitcher: g.homePitcher,
        awayPitcher: g.awayPitcher,
        livePeriodClock: null,
        kickoffTimeTBD: false, // MLB Stats API gives real first-pitch times
      });
    }
    return out;
  }

  const leaguePaths = LEAGUE_PATHS[league];
  const perPath = await Promise.all(
    leaguePaths.map(async (lp) => {
      const events = await getLeagueEvents(lp);
      if (!events) return [];
      const out: RawGame[] = [];
      for (const ev of events) {
        const comp = ev?.competitions?.[0];
        if (!comp) continue;
        const competitors = comp?.competitors ?? [];
        const home = competitors.find((c: any) => c?.homeAway === 'home');
        const away = competitors.find((c: any) => c?.homeAway === 'away');
        if (!home || !away) continue;
        const ms = Date.parse(ev?.date ?? comp?.date ?? '');
        if (!Number.isFinite(ms) || ms < floorMs || ms > cutoffMs) continue;
        // Where the game is actually PLAYED, which for a neutral-site game is
        // neither team's stadium. Getting this wrong is not merely a label:
        // the auto-market engines key their Redis pointer on this venue's id
        // and price the market off its forecast, so a bowl game read as the
        // nominal home team's stadium creates a market that grades weather
        // hundreds of miles from the field. It also duplicates, because the
        // Odds API fallback names the OTHER team as home for these games and
        // so resolves a different venue for the very same fixture.
        const neutralSite = !!comp?.neutralSite;
        const gameSiteName = String(comp?.venue?.fullName ?? '');
        // An FCS home team's stadium is on file only to stand for a visiting
        // FCS team's city (see fcs-venues.ts), so an FCS host does not put a
        // game on the board: FCS-vs-FCS games stay off it, as before.
        const homeLookup = espnKeyToVenue.get(`${lp}:${String(home?.team?.id ?? '')}`);
        const homeParkVenue = isFcsVenue(homeLookup) ? undefined : homeLookup;
        const trueVenue = neutralSite ? venueNameToVenue.get(normVenueName(gameSiteName)) : homeParkVenue;
        // A neutral site we don't track (Melbourne Cricket Ground, Aviva
        // Stadium, the Sun Bowl) must NOT take the game off the board. Dropping
        // it is worse than the labelling problem it was meant to fix: the
        // 2026-09-10 49ers/Rams game in Melbourne vanished from every
        // Weatherboard instead of merely showing the wrong park. So fall back
        // to the home team's park to keep the fixture visible, and record that
        // this venue is NOT where the game is played so the market engines can
        // refuse to price game-time weather against it.
        const venue = trueVenue ?? homeParkVenue;
        if (!venue) continue; // neither team resolves to a venue we track
        const venueIsGameSite = !neutralSite || !!trueVenue;
        const homeScoreNum = Number(home?.score);
        const awayScoreNum = Number(away?.score);
        const espnState = comp?.status?.type?.state === 'in' || comp?.status?.type?.state === 'post' ? comp.status.type.state : 'pre';
        out.push({
          id: String(ev?.id ?? `${lp}-${ms}`),
          // `venue.team` is the team that venue belongs to, which is the home
          // team only when they are actually hosting. At a neutral site it is
          // the resident pro tenant, so a college bowl at Bank of America
          // Stadium would list "Carolina Panthers" as the home team.
          homeTeam: (neutralSite ? home?.team?.displayName : venue.team ?? home?.team?.displayName) ?? '',
          awayTeam: away?.team?.displayName ?? '',
          kickoffUTC: ev?.date ?? comp?.date ?? '',
          state: espnState,
          statusDetail: comp?.status?.type?.shortDetail ?? comp?.status?.type?.description ?? '',
          homeScore: Number.isFinite(homeScoreNum) ? homeScoreNum : null,
          awayScore: Number.isFinite(awayScoreNum) ? awayScoreNum : null,
          venue,
          roofStatus: 'unknown' as RoofStatus,
          venueIsGameSite,
          neutralSite,
          gameSiteName,
          homeTeamVenue: homeParkVenue ?? null,
          awayVenue: espnKeyToVenue.get(`${lp}:${String(away?.team?.id ?? '')}`) ?? null,
          inning: null,
          inningState: null,
          homePitcher: null,
          awayPitcher: null,
          livePeriodClock: espnState === 'in' ? formatLivePeriodClock(periodStyleFor(league), comp?.status?.period, comp?.status?.displayClock) : null,
          kickoffTimeTBD: espnKickoffTimeTBD(comp),
        });
      }
      return out;
    }),
  );

  let out = perPath.flat();

  // ESPN-sourced-league fallback (NFL, NCAA football, MLS — MLB, which
  // routes through the separate MLB Stats API, already returned above):
  // ESPN's free scoreboard has repeatedly 403'd our egress IP (see
  // venue-schedule.ts's own comment on this), which takes that WHOLE
  // league's section dark when it happens (Weatherboard, venue "Next Game"
  // cards). getOddsApiEvents (The Odds API's free /events endpoint) covers
  // the WHOLE known schedule for every one of these leagues — a much longer
  // horizon than the /odds endpoint used for lines (which only lists a game
  // once a bookmaker has posted odds, typically a few weeks out) — so use
  // it to fill in any games ESPN's response is missing. A league with no
  // Odds API key (NWSL — see SPORT_KEYS) just gets back [] and this is a
  // no-op.
  {
    const teamNameToVenue = teamNameToVenueByLeague.get(league) ?? new Map<string, Venue>();
    const oddsGames = await getOddsApiEvents(league).catch(() => []); // free — always safe to check
    const seenPairs = new Set(out.map((g) => `${normTeam(g.homeTeam)}|${normTeam(g.awayTeam)}`));
    // getOddsApiScores costs real credits (2 per sport key, see sportsbook-
    // odds.ts) — only pay for it when there's an actual gap worth filling.
    // See hasScoreGap's own doc comment for the two live incidents (2026-08-23,
    // 2026-08-24) that shaped this gate.
    const hasGap = hasScoreGap(oddsGames, seenPairs, teamNameToVenue, floorMs, nowMs);
    const oddsScores = hasGap ? await getOddsApiScores(league).catch(() => []) : [];
    out = mergeOddsScheduleFallback(out, oddsGames, floorMs, cutoffMs, teamNameToVenue, oddsScores);
  }

  return out.sort((a, b) => Date.parse(a.kickoffUTC) - Date.parse(b.kickoffUTC));
}

/**
 * Is it worth PAYING for the Odds API's metered /scores endpoint right now?
 * Only true when a game The Odds API knows about, that ESPN's response is
 * missing, has ALREADY started (commenceTimeISO <= nowMs) — that's the one
 * scenario the fallback exists for (an ESPN outage/gap on a live or just-
 * finished game). A future game that hasn't kicked off yet has no live/final
 * score to fetch anyway; the free mergeOddsScheduleFallback below already
 * adds it correctly as 'pre' with no score, at zero cost.
 *
 * Reported live (2026-08-24): before this was split out, the equivalent
 * inline check scanned the FULL lookahead window (up to `cutoffMs`, which
 * can be 16-60 days out for the auto-pricing cron and calendar navigation)
 * instead of stopping at `nowMs` — and the Odds API's free /events endpoint
 * lists a league's WHOLE season months in advance (see fetchSportEvents's
 * own comment). Before NFL's regular season or NCAA Football's season had
 * even started, essentially every future game looked "missing" from ESPN's
 * near-term/off-season-empty scoreboard — not an outage, just normal
 * off-season quiet — so this fired on nearly every schedule fetch: 400
 * credits burned on Scores alone in one 200-request rolling log window
 * (146 of them NCAA Football, which hadn't played a single game yet).
 *
 * Pure and exported for unit testing. League-agnostic — used for NFL, NCAA
 * football, and MLS.
 */
export function hasScoreGap(
  oddsGames: OddsScheduleGame[],
  seenPairs: ReadonlySet<string>,
  teamNameToVenue: ReadonlyMap<string, Venue>,
  floorMs: number,
  nowMs: number,
): boolean {
  return oddsGames.some((og) => {
    const ms = Date.parse(og.commenceTimeISO);
    if (!Number.isFinite(ms) || ms < floorMs || ms > nowMs) return false;
    const key = `${normTeam(og.homeTeam)}|${normTeam(og.awayTeam)}`;
    return !seenPairs.has(key) && teamNameToVenue.has(normTeam(og.homeTeam));
  });
}

/**
 * Fills in games The Odds API knows about but ESPN's response is missing
 * from — deduped by team pair (ESPN's version always wins where both have
 * the same game, since it carries live score/state the Odds API doesn't)
 * and bounded to the same [floorMs, cutoffMs] window as the ESPN games.
 * `scores` (from the Odds API's separate /scores endpoint — see
 * getOddsApiScores) fills in real state/score for each fallback game; omit
 * it (or pass []) and every fallback game is just 'pre' with no score, as
 * before. Pure and exported for unit testing. League-agnostic — used for
 * NFL, NCAA football, and MLS.
 */
/**
 * Two games at the same venue this close together are the same game.
 *
 * Matching on team names alone put the SAME game on the board twice, once from
 * each source, whenever they spell a school differently. Live on 2026-08-31,
 * the NCAA board for September 3 showed:
 *
 *   6:00pm  Massachusetts Minutemen @ Rutgers   (ESPN, id 401858423)
 *   6:00pm  UMass Minutemen @ Rutgers           (Odds API fallback)
 *   7:00pm  UAlbany Great Danes @ Buffalo       (ESPN)
 *   7:00pm  Albany @ Buffalo                    (Odds API fallback)
 *
 * It only appeared once ESPN started answering again (the mirror-host fix
 * earlier the same day). While ESPN was 403ing there was one source, so there
 * was nothing to disagree with. An alias list would have to grow forever;
 * where and when a game is played is the thing both sources actually agree on.
 *
 * 90 minutes is comfortably wider than any disagreement between the two feeds
 * and comfortably narrower than a doubleheader, whose games sit hours apart.
 */
const SAME_GAME_TOLERANCE_MS = 90 * 60 * 1000;

export function mergeOddsScheduleFallback(
  espnGames: RawGame[],
  oddsGames: { homeTeam: string; awayTeam: string; commenceTimeISO: string }[],
  floorMs: number,
  cutoffMs: number,
  teamNameToVenue: Map<string, Venue>,
  scores: { homeTeam: string; awayTeam: string; homeScore: number | null; awayScore: number | null; completed: boolean }[] = [],
): RawGame[] {
  const out = [...espnGames];
  const seen = new Set(out.map((g) => `${normTeam(g.homeTeam)}|${normTeam(g.awayTeam)}`));
  // Where and when, alongside who. See SAME_GAME_TOLERANCE_MS.
  const placed: { pair: string; venueId: string; ms: number }[] = out
    .map((g) => ({ pair: unorderedPair(g.homeTeam, g.awayTeam), venueId: g.venue.id, ms: Date.parse(g.kickoffUTC) }))
    .filter((p) => Number.isFinite(p.ms));
  const scoreByPair = new Map(scores.map((s) => [`${normTeam(s.homeTeam)}|${normTeam(s.awayTeam)}`, s]));
  for (const og of oddsGames) {
    const ms = Date.parse(og.commenceTimeISO);
    if (!Number.isFinite(ms) || ms < floorMs || ms > cutoffMs) continue;
    const key = `${normTeam(og.homeTeam)}|${normTeam(og.awayTeam)}`;
    if (seen.has(key)) continue; // ESPN already has this game, by name
    const pair = unorderedPair(og.homeTeam, og.awayTeam);
    // The same two teams at the same time is the same game even when the two
    // feeds disagree about which of them is at home. They do disagree, on
    // every neutral-site game: for Virginia vs West Virginia at Bank of
    // America Stadium ESPN calls Virginia the home team and the Odds API
    // calls West Virginia the home team. Neither the ordered name check above
    // nor the venue check below can see through that — the names are in the
    // opposite order and the two feeds resolve two different venues — so the
    // fixture was added twice and every engine built a second set of markets
    // for it. Bowl season is ~40 neutral-site games.
    //
    // Time-bounded rather than name-only so a home-and-home pair, whose legs
    // sit days apart, still counts as two games.
    if (placed.some((p) => p.pair === pair && Math.abs(p.ms - ms) <= SAME_GAME_TOLERANCE_MS)) continue;
    const venue = teamNameToVenue.get(normTeam(og.homeTeam));
    if (!venue) continue; // not a venue we track
    if (isFcsVenue(venue)) continue; // FCS venues are away-only (fcs-venues.ts)
    // ...and by place and time, which is what actually identifies a game.
    if (placed.some((p) => p.venueId === venue.id && Math.abs(p.ms - ms) <= SAME_GAME_TOLERANCE_MS)) continue;
    seen.add(key);
    placed.push({ pair, venueId: venue.id, ms });
    const score = scoreByPair.get(key);
    const hasScore = !!score && (score.homeScore !== null || score.awayScore !== null);
    const state: RawGame['state'] = score?.completed ? 'post' : hasScore ? 'in' : 'pre';
    out.push({
      id: `odds-${key}-${ms}`,
      homeTeam: venue.team ?? og.homeTeam,
      awayTeam: og.awayTeam,
      kickoffUTC: og.commenceTimeISO,
      state,
      statusDetail: state === 'post' ? 'Final' : state === 'in' ? 'In Progress' : '',
      homeScore: score?.homeScore ?? null,
      awayScore: score?.awayScore ?? null,
      venue,
      roofStatus: 'unknown' as RoofStatus,
      venueIsGameSite: true,
      neutralSite: false,
      gameSiteName: venue.name,
      homeTeamVenue: venue,
      awayVenue: teamNameToVenue.get(normTeam(og.awayTeam)) ?? null,
      inning: null,
      inningState: null,
      homePitcher: null,
      awayPitcher: null,
      // The Odds API's /scores endpoint carries a score but no period/clock —
      // honest to leave this null rather than show a fake "In Progress" badge.
      livePeriodClock: null,
      // The Odds API carries a real commence time; no TBD signal exists here.
      kickoffTimeTBD: false,
    });
  }
  return out;
}

// ── Public API ────────────────────────────────────────────────────────────

export interface FirstPitchWeather {
  tempF: number;
  windSpeedMph: number;
  windGustMph: number;
  /** Compass bearing the wind blows FROM (0 = N). */
  windDirectionDeg: number;
  precipProbability: number;
}

export interface EnrichedScheduleGame {
  id: string;
  homeTeam: string;
  awayTeam: string;
  kickoffUTC: string;
  state: 'pre' | 'in' | 'post';
  statusDetail: string;
  homeScore: number | null;
  awayScore: number | null;
  venue: Venue;
  /** Roof state as reported. See RawGame.roofStatus. */
  roofStatus: RoofStatus;
  /** True when this is a retractable venue and NOBODY has told us which way
   *  the roof is: no admin override, no season-long call, and the feed has
   *  not published a condition yet. The weather shown is then a forecast for
   *  an open stadium that may be shut, so a display must not assert it. */
  roofUncertain: boolean;
  venueIsGameSite: boolean;
  neutralSite: boolean;
  gameSiteName: string;
  homeTeamVenue: Venue | null;
  awayVenue: Venue | null;
  weatherMatters: boolean;
  /** True when this specific game's retractable roof is confirmed closed —
   * only known/checked for today's games (see getRoofStatus). Weather
   * doesn't matter for a closed-roof game even though the park normally
   * plays outdoors. */
  roofClosed: boolean;
  day: DailyForecast | null;
  /** Prose write-up of conditions (MLB: innings 1-9; other leagues: kickoff
   * through +3.5h); null when the hourly forecast doesn't reach that far out
   * yet — falls back to `day`. */
  weatherNarrative: string | null;
  /** MLB only: conditions at first pitch, for the compact Weatherboard summary. */
  firstPitchWeather: FirstPitchWeather | null;
  /** Weather Experience Score (see wes.ts) — null when weather doesn't matter (indoor/roof-closed) or the hourly forecast doesn't reach this game yet. */
  wes: WesResult | null;
  /** True when `wes` is the score frozen before the game started rather than
   * one computed from the forecast still in hand (see game-wes-snapshot.ts).
   * Always false before the game starts. From then on this is the normal case:
   * a played game's window has already fallen out of the hourly forecast, so
   * the frozen score is the only honest one left. The board labels it, in the
   * league's own words (see `gameStartNoun`). */
  wesIsFrozen: boolean;
  lines: GameLines | null;
  /** True when `lines` is the frozen pre-kickoff line rather than a live
   * quote — see game-closing-odds.ts. Always false before kickoff. The board
   * labels this, so a reader is never shown a settled price as if the market
   * were still moving. */
  linesAreClosing: boolean;
  // MLB only — null for ESPN-sourced leagues.
  inning: number | null;
  inningState: string | null;
  homePitcher: ProbablePitcher | null;
  awayPitcher: ProbablePitcher | null;
  /** NFL/NCAA/MLS "point in the game" — see RawGame's own field comment. */
  livePeriodClock: string | null;
  /** Once the game is final: a neutral write-up comparing our kickoff
   * forecast to what actually happened, per NWS observations — see
   * game-forecast-accuracy.ts. Null pre-game, live, or when there's nothing
   * to compare (no snapshot was ever saved, or the venue's station/
   * observation couldn't be resolved). */
  forecastAccuracyWriteup: string | null;
  /** Once the game is final, when there's no snapshot for the fuller
   * accuracy write-up above: a plain statement of the actual NWS-observed
   * conditions at kickoff, so a finished game never falls back to
   * pre-game forecast language (e.g. a stale "% chance of precip", which
   * makes no sense after the fact). Null pre-game, live, or when the
   * venue's station/observation couldn't be resolved. */
  actualConditionsSummary: string | null;
  /** When WagerOnWeather assembled the forecast this game's weather came from
   *  (ForecastResponse.generatedAt), NOT a provider's model-run issue time.
   *  Null when no usable forecast was used (indoor, none, synthetic, lite). */
  forecastGeneratedAt: string | null;
  /** Label of the forecast's source (ForecastResponse.source.label), or null. */
  forecastSource: string | null;
  /** DBD 2026-11-17: while the game is under way ('in'), the stadium's current
   *  conditions from the venue forecast's `current` block (the same "now"
   *  the ZIP pages show). Null before and after the game, indoors, closed
   *  roofs, or with no usable forecast. Optional so older fixtures compile. */
  liveConditions?: {
    asOf: string;
    tempF: number;
    feelsLikeF: number;
    windSpeedMph: number;
    windGustMph: number;
    windDirectionDeg: number;
    precipProbability: number;
    description: string;
  } | null;
  /** True when the only forecast fetched for this game was synthetic and was
   *  therefore refused (see usableForecast). The game then shows no weather. */
  forecastSynthetic: boolean;
  /** The single kickoff-instant forecast sample (first quarter/inning slot,
   *  or the kickoff hour), or null. */
  kickoffWeather: { tempF: number; windSpeedMph: number; windGustMph: number; precipProbability: number } | null;
  /** True when ESPN says the kickoff time is not set (WOW-006). kickoffUTC is
   *  then a placeholder (00:00 ET), so nothing tied to the kickoff hour is
   *  computed (WES, narrative, period slots, kickoff sample) and `day` is the
   *  forecast for the game's ET date. Displays say "time TBD". */
  kickoffTimeTBD: boolean;
}

export interface ScheduleResult {
  games: EnrichedScheduleGame[];
  windowDays: number;
  truncated: boolean;
}

/** The site's reference clock: every board groups its games by ET day,
 *  matching the timeZone the table's own date header uses. */
const ET_ZONE = 'America/New_York';

const MAX_RESULTS = 150;

/**
 * Manual season-long roof override, applied to every league (checked below
 * regardless of `league`) — for a venue where no live per-game roof check
 * exists (only MLB has one, via getRoofStatus) or where Derek has told us
 * the roof is staying in one position for a stretch longer than a live
 * per-game check would ever know about:
 *  - Houston, Texas, Arizona (MLB) — 2026-08-21: expected to keep their
 *    retractable roofs closed for the rest of THIS MLB season (summer
 *    heat). Revisit/remove next season, or sooner if one of these teams
 *    starts playing with the roof open again.
 *  - Atlanta United (MLS, Mercedes-Benz Stadium) — 2026-08-23, per Derek:
 *    closed for the rest of the MLS season. There is no live roof-status
 *    API for MLS (confirmed: ESPN's soccer scoreboard carries no roof/
 *    indoor field at all, unlike MLB's dedicated live-feed endpoint), so
 *    this manual call is the only signal available. Revisit if that
 *    changes or the team plays with it open again.
 */
const SEASON_CLOSED_ROOF_VENUES = new Set(['mlb-hou', 'mlb-tex', 'mlb-ari', 'mls-atl', 'mls-van']);

/**
 * Every tracked game in `league` starting within `windowDays`, enriched with
 * venue weather and odds. Bulletproof — a failure in any one data source
 * just leaves that field empty for the affected games.
 *
 * `teamFilter` (added 2026-08-21): when a caller only cares about ONE
 * team's games — venue pages, building their "Next Game"/"Next Home Game"
 * cards — narrow to that team's games BEFORE the per-venue weather fetch
 * below. Without this, a venue page calling getScheduleGames('mlb', 7) to
 * find its own team's next 1-2 games was fetching weather for every unique
 * venue with ANY game in the next 7 days (~25 venues across the league) —
 * confirmed in production hammering Open-Meteo into 429s and driving
 * 16-24s page loads. With a team filter, the same call only ever touches
 * that team's own park plus whichever 1-3 opponents' parks it visits that
 * week. The Weatherboard (which genuinely needs every game) simply omits
 * this param and is unaffected.
 */
/**
 * Every upstream getScheduleGames reaches, gathered in one object so a test can
 * stand in for them (tests/board-synthetic-guard.test.ts, WOW-002 t9/t10). Normal
 * callers never touch this; each entry is the real function. Production code
 * must never reassign it.
 */
export const scheduleDeps = {
  getRawGames: (league: SiteLeague, windowDays: number) => getRawGames(league, windowDays),
  getForecast,
  getCachedForecasts,
  getWesConfig,
  getBoardLines,
  getRememberedRotations,
  rememberRotations,
  getPublicRotationPairs,
  getClosingOdds,
  rememberClosingOdds,
  getWesSnapshots,
  rememberWesSnapshots,
  getRoofOverrides,
  saveKickoffSnapshot,
  getForecastAccuracyWriteup,
  getActualConditionsSummary,
};

/**
 * The forecast a game may be shown from (WOW-002 W1-guard, rule 5: never
 * invent data to fill a gap). A synthetic forecast (every provider failed and
 * no recent real one was held) is treated as no forecast at all, so the board
 * shows its existing "forecast unavailable" state instead of narrating or
 * scoring invented numbers.
 */
export function usableForecast(f: ForecastResponse | null | undefined): ForecastResponse | null {
  if (!f || f.synthetic) return null;
  return f;
}

export async function getScheduleGames(league: SiteLeague, windowDays: number, teamFilter?: string, opts?: { skipForecastCache?: boolean; lite?: boolean; forecastMaxAgeSeconds?: number; onlyDate?: string; weatherOnly?: boolean }): Promise<ScheduleResult> {
  const rawAll = await scheduleDeps.getRawGames(league, windowDays).catch(() => [] as RawGame[]);
  const teamScoped = teamFilter ? rawAll.filter((g) => g.homeTeam === teamFilter || g.awayTeam === teamFilter) : rawAll;
  // `onlyDate` (YYYY-MM-DD, added 2026-11-06, Professor ruling
  // WOW-WB-NEXTUP-001): keep only games on that ET calendar day BEFORE any
  // enrichment, so a board showing one day never pays forecast/odds/roof
  // fetches for the other days in its window. Same bucketing as the board
  // table filters (etDateStr). Omitted = unchanged behavior for every caller.
  const raw = opts?.onlyDate ? teamScoped.filter((g) => etDateStr(g.kickoffUTC) === opts.onlyDate) : teamScoped;
  const truncated = raw.length > MAX_RESULTS;
  const limited = raw.slice(0, MAX_RESULTS);

  // `lite: true` (added 2026-08-25): skip every bit of DISPLAY enrichment
  // below (per-venue forecast fetch, WES, weather narrative, odds/lines,
  // live roof-status check, kickoff snapshots) for a caller that only
  // needs game identity/venue/kickoff data, not what the Weatherboard shows.
  // Added for the automated market-pricing engines (auto-hvl-market.ts and
  // friends): each one calls getScheduleGames() with no teamFilter (they
  // need every game), and the full enrichment path fetches forecasts,
  // odds, and live roof status for every game in the league on every single
  // cron tick, exactly the "no team filter, whole league" pattern the
  // 2026-08-21 comment above already identified as hammering Open-Meteo
  // into 429s. Confirmed live 2026-08-25: 37 straight 504 timeouts in 24h
  // on /api/cron/auto-hvl-pricing, well before today's 3 new engines even
  // existed. This was already failing most of the time, it just wasn't
  // being watched closely since HvL's occasional lucky success looked like
  // "working." None of the 4 pricing engines read `day`/`weatherNarrative`/
  // `wes`/`lines`/`firstPitchWeather`/`forecastAccuracyWriteup`; they only
  // use `venue`/`awayVenue`/`kickoffUTC`/`state`/`id`, and fetch their own
  // targeted per-venue forecast afterward.
  if (opts?.lite) {
    const games: EnrichedScheduleGame[] = limited.map((g) => ({
      id: g.id,
      homeTeam: g.homeTeam,
      awayTeam: g.awayTeam,
      kickoffUTC: g.kickoffUTC,
      state: g.state,
      statusDetail: g.statusDetail,
      homeScore: g.homeScore,
      awayScore: g.awayScore,
      venue: g.venue,
      roofStatus: g.roofStatus,
      roofUncertain: false, // lite shape feeds the pricing engines, which never read it
      venueIsGameSite: g.venueIsGameSite,
      neutralSite: g.neutralSite,
      gameSiteName: g.gameSiteName,
      homeTeamVenue: g.homeTeamVenue,
      awayVenue: g.awayVenue,
      weatherMatters: g.venue.type !== 'indoor',
      roofClosed: false,
      day: null,
      weatherNarrative: null,
      firstPitchWeather: null,
      wes: null,
      wesIsFrozen: false, // lite shape feeds the pricing engines, which never read it
      lines: null,
      linesAreClosing: false,
      inning: g.inning,
      inningState: g.inningState,
      homePitcher: g.homePitcher,
      awayPitcher: g.awayPitcher,
      livePeriodClock: g.livePeriodClock,
      forecastAccuracyWriteup: null,
      actualConditionsSummary: null,
      forecastGeneratedAt: null,
      forecastSource: null,
      forecastSynthetic: false,
      kickoffWeather: null,
      kickoffTimeTBD: !!g.kickoffTimeTBD,
    }));
    return { games, windowDays, truncated };
  }

  // Weather: one fetch per unique open-air/retractable venue in play.
  const uniqueVenues = new Map<string, Venue>();
  for (const g of limited) {
    if (g.venue.type !== 'indoor' && !uniqueVenues.has(g.venue.id)) uniqueVenues.set(g.venue.id, g.venue);
  }
  // Reported 2026-08-23: a handful of venues (usually the less-visited ones,
  // with a cold cache) came back blank on a page that fetches many venues'
  // forecasts at once — a page like the bare /weatherboard hits every
  // league's unique venues in one burst of concurrent requests, and a
  // transient upstream hiccup under that load took out just those few. One
  // retry after a short delay is cheap insurance against exactly that,
  // without adding real latency to the common (already-cached) case.
  // weatherOnly (the game weather feed) reads forecasts in background mode
  // (WOW-004): a cached or last-real forecast up to 3 h old, matching the
  // feed's own 3 h stale cutoff, so a cold feed request costs Redis reads,
  // not a burst of Open-Meteo calls. The default board path is unchanged.
  const forecastMaxAge = opts?.forecastMaxAgeSeconds ?? (opts?.weatherOnly ? BACKGROUND_FORECAST_MAX_AGE_SECONDS : undefined);
  // WOW-034: every venue's cached forecast in ONE MGET (was one GET per
  // venue). A hit is exactly what getForecast would have returned from that
  // same cache; a miss goes to getForecast as before, told not to re-read the
  // key it just missed. skipForecastCache callers skip the cache entirely.
  const venueList = [...uniqueVenues.values()];
  const cachedForecasts = opts?.skipForecastCache
    ? venueList.map(() => null)
    : await scheduleDeps.getCachedForecasts(venueList.map((v) => ({ lat: v.lat, lon: v.lon })), 16);
  const forecastEntries = await Promise.all(
    venueList.map(async (v, i) => {
      const hit = cachedForecasts[i];
      if (hit) return [v.id, hit] as const;
      try {
        return [v.id, await scheduleDeps.getForecast(v.lat, v.lon, 16, { skipCache: opts?.skipForecastCache, maxAgeSeconds: forecastMaxAge, cacheMissKnown: !opts?.skipForecastCache })] as const;
      } catch {
        try {
          await new Promise((resolve) => setTimeout(resolve, 500));
          return [v.id, await scheduleDeps.getForecast(v.lat, v.lon, 16, { skipCache: opts?.skipForecastCache, maxAgeSeconds: forecastMaxAge })] as const;
        } catch {
          return [v.id, null] as const;
        }
      }
    }),
  );
  const forecasts = new Map(forecastEntries);
  const wesConfig: WesConfig = await scheduleDeps.getWesConfig();

  // `weatherOnly: true` (WOW-002, for /api/feeds/game-weather): no odds at all.
  // Skips the board lines, rotation numbers and closing odds, reads and writes
  // alike, so a weather-only caller costs no Odds API calls and no odds Redis
  // writes. Omitted = unchanged behavior for every existing caller.
  let lines: (GameLines | null)[];
  let resolvedLines: { lines: GameLines | null; isClosing: boolean }[];
  if (opts?.weatherOnly) {
    lines = limited.map(() => null);
    resolvedLines = limited.map(() => ({ lines: null, isClosing: false }));
  } else {
  // Odds: the pushed feed or The Odds API, per ODDS_SOURCE (odds-source.ts).
  const liveLines = await scheduleDeps.getBoardLines(
    league,
    limited.map((g) => ({ homeTeam: g.homeTeam, awayTeam: g.awayTeam, kickoffUTC: g.kickoffUTC, neutralSite: g.neutralSite })),
  ).catch(() => limited.map(() => null));

  // Rotation numbers outlive the market that carried them. Per Derek: "don't
  // erase the rotation numbers when the games end." The Odds API drops a game
  // from /odds once it is under way, which took the whole lines object with it
  // and blanked the board's `#` column on every finished game. See
  // rotation-numbers.ts — a rotation number is an identifier, not a price.
  const rotationKeys = limited.map((g) => rotationKey(g.venue.id, g.kickoffUTC));
  const remembered = await scheduleDeps.getRememberedRotations(rotationKeys);
  // Backup rotation numbers from the public schedule file (2026-11-06; see
  // public-rotations.ts). Only for games where neither the live lines nor
  // memory has a pair, so The Odds API still wins whenever it answers. A pair
  // found here is remembered like any other, so it survives kickoff.
  const needPublic = limited.map((g, i) => {
    const l = liveLines[i];
    const k = rotationKeys[i];
    return !(l?.homeRotation || l?.awayRotation) && !(k && remembered.has(k));
  });
  if (needPublic.some(Boolean)) {
    const publicPairs = await scheduleDeps.getPublicRotationPairs(league, limited.map((g) => ({ homeTeam: g.homeTeam, awayTeam: g.awayTeam, kickoffUTC: g.kickoffUTC })));
    const learned: { key: string | null; pair: { home: number | null; away: number | null } }[] = [];
    publicPairs.forEach((pair, i) => {
      const k = rotationKeys[i];
      if (!pair || !k || !needPublic[i]) return;
      remembered.set(k, pair);
      learned.push({ key: k, pair });
    });
    await scheduleDeps.rememberRotations(learned);
  }
  // Only write what changed. Every game with live odds appears on every render,
  // so writing unconditionally meant a Redis write per game per board load.
  await scheduleDeps.rememberRotations(
    liveLines
      .map((l, i) => ({
        key: rotationKeys[i],
        pair: { home: l?.homeRotation ?? null, away: l?.awayRotation ?? null },
      }))
      .filter((e) => {
        const known = e.key ? remembered.get(e.key) : undefined;
        return !known || known.home !== e.pair.home || known.away !== e.pair.away;
      }),
  );
  // The line a game started with, kept for good. Per Derek: "keep the odds
  // betting information up the entire time, locked in to what the lines were
  // when the games started." The Odds API drops a game from /odds at kickoff,
  // so without this every price on a started game is an em dash. Writes only
  // happen for 'pre' games (game-closing-odds.ts enforces that itself), which is
  // what makes the stored number a closing line rather than whatever a book
  // left up mid-game.
  const closingKeys = limited.map((g) => closingOddsKey(g.venue.id, g.kickoffUTC));
  const frozenLines = await scheduleDeps.getClosingOdds(closingKeys);
  await scheduleDeps.rememberClosingOdds(
    limited.map((g, i) => ({ key: closingKeys[i], state: g.state, lines: liveLines[i], startMs: g.kickoffTimeTBD ? null : Date.parse(g.kickoffUTC) })),
    frozenLines,
  );

  resolvedLines = liveLines.map((l, i) => {
    const closingKey = closingKeys[i];
    // In-game prices from the feed show while the game is on (Derek,
    // 2026-10-13: "we should be getting in game lines"). Without a fresh live
    // update the started game shows its closing line as before.
    if (limited[i].state === 'in' && l?.live) {
      const rotKey = rotationKeys[i];
      return { lines: withRememberedRotations(l, rotKey ? remembered.get(rotKey) : undefined), isClosing: false };
    }
    const { lines: chosen, isClosing } = withClosingOdds(
      l,
      limited[i].state,
      closingKey ? frozenLines.get(closingKey) : undefined,
    );
    const rotKey = rotationKeys[i];
    return {
      lines: withRememberedRotations(chosen, rotKey ? remembered.get(rotKey) : undefined),
      isClosing,
    };
  });
  lines = resolvedLines.map((r) => r.lines);
  }

  // The WES a game was played in, kept for good. A played game's own 3.5h
  // window has already fallen out of the hourly forecast (which is trimmed to
  // "current hour onward"), so computeGameWes below has nothing left to score
  // and the chip used to vanish the moment a game got under way. Same freeze
  // the closing line above gets, for the same reason. See
  // game-wes-snapshot.ts, which also explains why a frozen score is the more
  // honest one rather than merely the only one available.
  const wesKeys = limited.map((g) => wesSnapshotKey(g.venue.id, g.kickoffUTC));
  const frozenWes = await scheduleDeps.getWesSnapshots(wesKeys);

  // Manual admin override (/admin/system/roof-status) — always wins over
  // everything below, since it's the most current information there is for
  // every league besides MLB's own live check. See roof-override.ts.
  const retractableVenueIds = [...new Set(limited.filter((g) => g.venue.type === 'retractable').map((g) => g.venue.id))];
  const roofOverrides = await scheduleDeps.getRoofOverrides(retractableVenueIds);

  // Roof status now rides in on the schedule fetch itself (MLB's `weather`
  // hydrate), so there is nothing extra to call here. That replaces a
  // per-game live-feed request for every retractable game on the slate, each
  // of which pulled a full play-by-play document to read one string.
  //
  // It also widens the window. The old per-game check only ran for TODAY, on
  // the reasoning that the roof decision is made day-of; but the feed reports
  // the condition from Pre-Game onward and keeps it after the game is Final,
  // so yesterday's board can state what the roof actually did instead of
  // guessing, and today's knows hours before first pitch.

  const games: EnrichedScheduleGame[] = await Promise.all(limited.map(async (g, i) => {
    const override = roofOverrides.get(g.venue.id);
    const seasonClosed = SEASON_CLOSED_ROOF_VENUES.has(g.venue.id);
    const roofClosed = override
      ? override === 'closed'
      : seasonClosed || g.roofStatus === 'closed';
    // Retractable, nobody has said which way, and the feed has not published
    // a condition. The forecast below is for an open stadium, so this flag
    // exists to stop a display asserting that it IS open.
    const roofUncertain = g.venue.type === 'retractable' && !override && !seasonClosed && g.roofStatus === 'unknown';
    const weatherMatters = g.venue.type !== 'indoor' && !roofClosed;
    const fetched = weatherMatters ? forecasts.get(g.venue.id) ?? null : null;
    const forecastSynthetic = !!fetched?.synthetic;
    const f = usableForecast(fetched);
    // Kickoff time TBD (WOW-006): kickoffUTC is ESPN's 00:00-ET placeholder, so
    // every kickoff-hour output would describe midnight. Compute none of them,
    // and take the game day from the ET date. Only before the game: once it is
    // under way or final, ESPN reports the real time.
    const tbd = !!g.kickoffTimeTBD && g.state === 'pre';
    const day = f ? (tbd ? findDailyForEtDate(f, g.kickoffUTC) : findDailyForDate(f, g.kickoffUTC)) : null;
    const mlbSlots = (league === 'mlb' && f && !tbd) ? getInningForecast(f.hourly, g.kickoffUTC, f.utcOffsetSeconds) : [];
    const footballSlots = (FOOTBALL_LEAGUES.has(league) && f && !tbd) ? getQuarterForecast(f.hourly, g.kickoffUTC, f.utcOffsetSeconds) : [];
    const weatherNarrative = f && !tbd
      ? league === 'mlb'
        ? buildMlbGameWeatherNarrative({
            slots: mlbSlots,
            lat: g.venue.lat,
            lon: g.venue.lon,
            airQuality: f.airQuality ?? null,
            stadiumBearingDeg: stadiumBearings[g.venue.id],
          })
        : FOOTBALL_LEAGUES.has(league)
          ? buildFootballGameWeatherNarrative({
              slots: footballSlots,
              lat: g.venue.lat,
              lon: g.venue.lon,
              airQuality: f.airQuality ?? null,
              fieldAxis: getFootballFieldAxis(g.venue),
            })
          : buildGameWeatherNarrative({
              hourly: f.hourly,
              kickoffUTC: g.kickoffUTC,
              utcOffsetSeconds: f.utcOffsetSeconds,
              lat: g.venue.lat,
              lon: g.venue.lon,
              airQuality: f.airQuality ?? null,
            })
      : null;
    const firstPitch = mlbSlots[0] ?? null;
    const firstPitchWeather: FirstPitchWeather | null = firstPitch
      ? {
          tempF: firstPitch.tempF,
          windSpeedMph: firstPitch.windSpeedMph,
          windGustMph: firstPitch.windGustMph,
          windDirectionDeg: firstPitch.windDirectionDeg,
          precipProbability: firstPitch.precipProbability,
        }
      : null;
    const liveWes = f && !tbd
      ? computeGameWes(f.hourly, g.kickoffUTC, f.utcOffsetSeconds, g.venue.lat, g.venue.lon, f.alerts ?? [], wesConfig)
      : null;
    const wesKey = wesKeys[i];
    const { wes, isFrozen: wesIsFrozen } = withWesSnapshot(
      liveWes,
      g.state,
      wesKey ? frozenWes.get(wesKey) : undefined,
    );

    // ── Kickoff-instant snapshot (any league) — feeds the post-game
    // forecast-accuracy write-up. Reuses whichever slots this league already
    // computed above (innings/quarters); ESPN-sourced leagues without
    // per-period slots (MLS) get a single kickoff-instant sample instead. ──
    const kickoffSlot = mlbSlots[0] ?? footballSlots[0]
      ?? (f && !tbd ? getGameWindowForecast(f.hourly, g.kickoffUTC, f.utcOffsetSeconds, 0)[0] ?? null : null);
    let forecastAccuracyWriteup: string | null = null;
    // Independent of kickoffSlot (unlike the snapshot below): getForecast()'s
    // hourly array is trimmed to "current hour onward" everywhere in the app
    // (see open-meteo.ts), so a past kickoff has already fallen out of it by
    // the time a finished game is checked — kickoffSlot is null for nearly
    // every 'post' game regardless of whether a snapshot exists. Both
    // lookups below go straight to Redis/NWS instead of the forecast object.
    let actualConditionsSummary: string | null = null;
    if (weatherMatters) {
      if (g.state === 'pre' && kickoffSlot) {
        await scheduleDeps.saveKickoffSnapshot(g.id, {
          tempF: kickoffSlot.tempF,
          windSpeedMph: kickoffSlot.windSpeedMph,
          precipProbability: kickoffSlot.precipProbability,
          description: kickoffSlot.description,
        });
      } else if (g.state === 'post') {
        forecastAccuracyWriteup = await scheduleDeps.getForecastAccuracyWriteup(g.id, g.venue, g.kickoffUTC);
        if (!forecastAccuracyWriteup) {
          actualConditionsSummary = await scheduleDeps.getActualConditionsSummary(g.id, g.venue, g.kickoffUTC);
        }
      } else if (g.state === 'in' && !weatherNarrative) {
        // A live game's kickoff has, by definition, already happened — so it
        // hits the exact same trimmed-hourly-array problem as a finished game
        // (see the comment above) once enough of its window has elapsed
        // (extra innings, a late/long game). Only worth the NWS round-trip
        // when weatherNarrative actually came back empty — the common case
        // (early in a game, most of its window still ahead) already has one.
        forecastAccuracyWriteup = await scheduleDeps.getForecastAccuracyWriteup(g.id, g.venue, g.kickoffUTC);
        if (!forecastAccuracyWriteup) {
          actualConditionsSummary = await scheduleDeps.getActualConditionsSummary(g.id, g.venue, g.kickoffUTC);
        }
      }
    }

    return {
      id: g.id,
      homeTeam: g.homeTeam,
      awayTeam: g.awayTeam,
      kickoffUTC: g.kickoffUTC,
      state: g.state,
      statusDetail: g.statusDetail,
      homeScore: g.homeScore,
      awayScore: g.awayScore,
      venue: g.venue,
      venueIsGameSite: g.venueIsGameSite,
      neutralSite: g.neutralSite,
      gameSiteName: g.gameSiteName,
      homeTeamVenue: g.homeTeamVenue,
      awayVenue: g.awayVenue,
      weatherMatters,
      roofClosed,
      roofStatus: g.roofStatus,
      roofUncertain,
      day,
      weatherNarrative,
      firstPitchWeather,
      wes,
      wesIsFrozen,
      lines: lines[i] ?? null,
      linesAreClosing: resolvedLines[i]?.isClosing ?? false,
      inning: g.inning,
      inningState: g.inningState,
      homePitcher: g.homePitcher,
      awayPitcher: g.awayPitcher,
      livePeriodClock: g.livePeriodClock,
      forecastAccuracyWriteup,
      actualConditionsSummary,
      forecastGeneratedAt: f?.generatedAt ?? null,
      forecastSource: f ? (f.source?.label ?? null) : null,
      liveConditions: g.state === 'in' && f?.current
        ? {
            asOf: f.generatedAt,
            tempF: f.current.tempF,
            feelsLikeF: f.current.feelsLikeF,
            windSpeedMph: f.current.windSpeedMph,
            windGustMph: f.current.windGustMph,
            windDirectionDeg: f.current.windDirectionDeg,
            precipProbability: f.current.precipProbability,
            description: f.current.description,
          }
        : null,
      forecastSynthetic,
      kickoffWeather: kickoffSlot
        ? {
            tempF: kickoffSlot.tempF,
            windSpeedMph: kickoffSlot.windSpeedMph,
            windGustMph: kickoffSlot.windGustMph,
            precipProbability: kickoffSlot.precipProbability,
          }
        : null,
      kickoffTimeTBD: !!g.kickoffTimeTBD,
    };
  }));

  // Freeze each not-yet-started game's score, so it still has one after it is
  // played. Keyed off the game rather than the loop index, since the sort
  // below reorders this array. Writes only happen for 'pre' games (the module
  // enforces that itself) and only when the forecast actually moved.
  // A TBD game's kickoffUTC is a placeholder, so it gets no snapshot at all
  // (WOW-006): nothing computed for "midnight" is frozen as its WES.
  await scheduleDeps.rememberWesSnapshots(
    games
      .filter((g) => !g.kickoffTimeTBD)
      .map((g) => ({ key: wesSnapshotKey(g.venue.id, g.kickoffUTC), state: g.state, wes: g.wes })),
    frozenWes,
  );

  // ── Rotation order ────────────────────────────────────────────────────────
  //
  // Per Derek (2026-09-12): "none of the schedules are in rotation number
  // order for any sport". A sportsbook sheet is read in rotation order, and
  // the board prints the rotation number in its first column, so listing the
  // games by kickoff instead left that column jumping around.
  //
  // Rotation numbers are only known AFTER enrichment (they arrive on the odds
  // lines), which is why this sorts here rather than in getRawGames.
  //
  // Day first, rotation second. Rotation numbers restart each day, so sorting
  // on them alone would interleave tomorrow's early game with today's late
  // one and break the date grouping the table renders from. Within a day the
  // away number is the lower of the pair and is the one sheets lead with.
  //
  // A game with no rotation number yet (no book has posted it, see
  // rotation-numbers.ts) sorts after the numbered games for its day rather
  // than to the top, and keeps kickoff order among its peers: an absent
  // number is unknown, not zero.
  const etDay = (iso: string): string => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    return new Date(ms).toLocaleDateString('en-CA', { timeZone: ET_ZONE });
  };
  const rotationOf = (g: EnrichedScheduleGame): number => {
    const a = g.lines?.awayRotation, h = g.lines?.homeRotation;
    const nums = [a, h].filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
    return nums.length ? Math.min(...nums) : Number.POSITIVE_INFINITY;
  };
  games.sort((x, y) => {
    const dx = etDay(x.kickoffUTC), dy = etDay(y.kickoffUTC);
    if (dx !== dy) return dx < dy ? -1 : 1;
    const rx = rotationOf(x), ry = rotationOf(y);
    if (rx !== ry) return rx - ry;
    return Date.parse(x.kickoffUTC) - Date.parse(y.kickoffUTC);
  });

  return { games, windowDays, truncated };
}

/**
 * What this game's league calls the moment a game starts.
 *
 * Per Derek (2026-09-24): "'first pitch' is baseball, football and soccer are
 * 'kick offs'." The boards carry all four leagues, so any copy about the start
 * of a game has to come from the game rather than be written once in baseball
 * terms. Read off the venue's own sport, which is set for every venue any
 * board can reach (the only 'multi' venues in venue-data are community fields,
 * which no league schedule touches). The narrative builders in
 * game-weather-narrative.ts already split this way per league; this is the same
 * distinction for the shorter labels around them.
 *
 * Lowercase so it reads inside a sentence. The board's chip label is
 * uppercased in CSS.
 */
export function gameStartNoun(g: Pick<EnrichedScheduleGame, 'venue'>): 'first pitch' | 'kickoff' {
  return g.venue.sport === 'baseball' ? 'first pitch' : 'kickoff';
}

/**
 * Where a game is being PLAYED, for the boards' location line (DBD 2026-12-03:
 * "we need to have all of the locations for the outdoor games in the sportsbook
 * and on /weatherboard"). One rule, shared by the plain and extended boards, so
 * the two can never disagree.
 *
 * `venue` is the ground being played on whenever we track it, including a
 * neutral site that matched one of our venues. When a neutral-site game is on a
 * ground we do NOT track, only the feed's name for it is known: the name is
 * given with NO city, rather than borrowing the home park's city, which would
 * be a plain untruth about where the game is. The sportsbook sidebar follows
 * the same rule (venuesByFeedId in sidebar-games.ts).
 *
 * An empty name means say nothing at all. Pure.
 */
export function gameSite(
  g: Pick<EnrichedScheduleGame, 'venue' | 'venueIsGameSite' | 'gameSiteName'>,
): { name: string; city: string } {
  const name = (g.venueIsGameSite ? g.venue.name : g.gameSiteName || '').trim();
  if (!name) return { name: '', city: '' };
  const city = g.venueIsGameSite ? [g.venue.city, g.venue.state].filter(Boolean).join(', ') : '';
  return { name, city };
}

/** The single source of truth for "what does the Weather column say" — used
 * by both the Weatherboard and any other page (e.g. a venue page's next-game
 * card) that shows one of these games, so they never disagree. */
export function describeGameWeather(g: Pick<EnrichedScheduleGame, 'roofClosed' | 'roofUncertain' | 'weatherMatters' | 'weatherNarrative' | 'day' | 'state' | 'forecastAccuracyWriteup' | 'actualConditionsSummary'>): string {
  if (g.roofClosed) return 'Roof closed — weather is not a factor for this game.';
  if (!g.weatherMatters) return 'Indoors';
  // A retractable roof nobody has reported yet. Everything below this line is
  // a forecast for an open stadium, so say that it is conditional rather than
  // narrating wind direction and sun glare for a field that may be covered.
  const roofCaveat = g.roofUncertain ? 'Roof status not yet reported — conditions below assume it is open. ' : '';

  // Once a game is final, pre-game forecast language (weatherNarrative, or
  // the day's forecast/precip-chance below) is both stale AND nonsensical
  // (a "% chance of rain" for a game that already happened) — show what
  // actually happened instead: the full forecast-vs-actual write-up when a
  // snapshot exists, or just the actual conditions when it doesn't. Only
  // fall through to forecast language if NWS couldn't resolve either one —
  // and even then, still don't show the stale day-forecast fallback below.
  if (g.state === 'post') {
    return g.forecastAccuracyWriteup ?? g.actualConditionsSummary ?? '—';
  }

  // A live game's own kickoff-to-now window can ALSO have fallen entirely
  // out of the trimmed forecast array (extra innings, a long game nearing
  // its end) — same fix as 'post', just preferring the forward-looking
  // narrative when it's actually available (the common case, early in a
  // game with most of its window still ahead).
  if (g.state === 'in') {
    return g.weatherNarrative ?? g.forecastAccuracyWriteup ?? g.actualConditionsSummary ?? '—';
  }

  // 'pre' — the only state where a forward-looking forecast is honest, and
  // the only one where the roof can still be unreported: once a game reaches
  // Pre-Game the feed publishes the condition, so 'in' and 'post' already know.
  if (g.weatherNarrative) return `${roofCaveat}${g.weatherNarrative}`;
  if (!g.day) return roofCaveat || '—';
  return `${roofCaveat}${Math.round(g.day.highF)}°/${Math.round(g.day.lowF)}° · ${Math.round(g.day.windSpeedMph)}mph wind · ${g.day.precipProbability}% precip.`;
}
