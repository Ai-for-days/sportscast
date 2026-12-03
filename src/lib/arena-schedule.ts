// Where an INDOOR game is actually played, from ESPN's free keyless
// scoreboard (DBD 2026-12-03: "yes add schedule matching for basketball and
// hockey").
//
// Why this sits apart from league-schedule.ts / venue-schedule.ts: those feed
// the Weatherboards, the auto weather-market engines, the ESPN schedule
// matching for outdoor leagues and the per-venue forecast fetches behind them.
// Adding NBA, NHL and college basketball to SiteLeague would quietly put ~400
// indoor arenas into all of that (the same reason arena-data.ts is kept out of
// venue-data.ts). This module answers one question only -- where is this game
// being played -- and nothing else reads it.
//
// What it fixes: the indoor leagues had no schedule at all, so the sidebar
// showed the NOMINAL home team's arena. An early-season college tournament on
// neutral ground was therefore shown in the wrong city. ESPN carries both the
// real venue and a `neutralSite` flag, e.g. on 2026-12-04
// "Grambling @ Tennessee State" at CareFirst Arena, neutralSite true.
//
// Bulletproof: every failure returns null, and the caller falls back to the
// arena list exactly as before.

import { getRedis } from './redis';
import { fetchEspnScoreboard } from './espn-scoreboard';
import { scoreboardDateRange } from './venue-schedule';

/** Odds-feed league key -> ESPN scoreboard path. */
const ESPN_PATHS: Record<string, string> = {
  nba: 'basketball/nba',
  nhl: 'hockey/nhl',
  'ncaa-basketball': 'basketball/mens-college-basketball',
};

/**
 * Division I college basketball needs `groups=50`. Without it ESPN returns a
 * near-empty slate: measured 2026-12-03, 1 event without it and 29 with it,
 * against 24 games on the sportsbook board that day.
 */
const EXTRA_PARAMS: Record<string, Record<string, string>> = {
  'basketball/mens-college-basketball': { groups: '50' },
};

// Same reasoning as venue-schedule.ts's LEAGUE_CACHE_TTL: one scoreboard fetch
// serves every game in the league. These games carry live state we do not read
// (only the venue), so the TTL is the longer one of the two.
const CACHE_TTL_SECONDS = 300;
const FAILURE_BACKOFF_SECONDS = 180;
const FETCH_TIMEOUT_MS = 8000;
const MAX_WINDOW_DAYS = 16;

/** One ESPN game, in the shape `venuesByFeedId` (sidebar-games.ts) accepts. */
export interface IndoorSchedGame {
  homeTeam: string;
  awayTeam: string;
  kickoffUTC: string;
  state: 'pre' | 'in' | 'post';
  statusDetail: string;
  homeScore: number | null;
  awayScore: number | null;
  neutralSite: boolean;
  venue: { name: string; city: string; state: string };
  /** Always true: ESPN names the ground the game is actually played at. */
  venueIsGameSite: boolean;
  gameSiteName: string;
}

/** Is this a league this module covers? */
export function isIndoorScheduleLeague(feedLeague: string): boolean {
  return feedLeague in ESPN_PATHS;
}

function parseEvent(ev: any): IndoorSchedGame | null {
  const comp = ev?.competitions?.[0];
  if (!comp) return null;
  const competitors = comp?.competitors ?? [];
  const home = competitors.find((c: any) => c?.homeAway === 'home');
  const away = competitors.find((c: any) => c?.homeAway === 'away');
  if (!home || !away) return null;
  const homeName = String(home?.team?.displayName ?? '').trim();
  const awayName = String(away?.team?.displayName ?? '').trim();
  const kickoffUTC = String(ev?.date ?? comp?.date ?? '');
  const venueName = String(comp?.venue?.fullName ?? '').trim();
  if (!homeName || !awayName || !kickoffUTC || !venueName) return null;
  const addr = comp?.venue?.address ?? {};
  const rawState = String(addr?.state ?? '').trim();
  // ESPN gives a province for Canadian arenas and sometimes no state at all.
  const city = String(addr?.city ?? '').trim();
  const espnState = comp?.status?.type?.state;
  const homeScoreNum = Number(home?.score);
  const awayScoreNum = Number(away?.score);
  return {
    homeTeam: homeName,
    awayTeam: awayName,
    kickoffUTC,
    state: espnState === 'in' || espnState === 'post' ? espnState : 'pre',
    statusDetail: String(comp?.status?.type?.shortDetail ?? ''),
    homeScore: Number.isFinite(homeScoreNum) ? homeScoreNum : null,
    awayScore: Number.isFinite(awayScoreNum) ? awayScoreNum : null,
    neutralSite: !!comp?.neutralSite,
    venue: { name: venueName, city, state: rawState },
    venueIsGameSite: true,
    gameSiteName: venueName,
  };
}

/** Pure: ESPN's raw events -> the games we can place. Exported for tests. */
export function indoorGamesFromEvents(events: any[]): IndoorSchedGame[] {
  const out: IndoorSchedGame[] = [];
  for (const ev of events ?? []) {
    const g = parseEvent(ev);
    if (g) out.push(g);
  }
  return out;
}

/**
 * Every ESPN game for an indoor league over `windowDays`, cached per league.
 * Null when ESPN could not be reached at all, so the caller can fall back.
 */
export async function getIndoorSchedule(feedLeague: string, windowDays: number): Promise<IndoorSchedGame[] | null> {
  const leaguePath = ESPN_PATHS[feedLeague];
  if (!leaguePath) return null;
  const days = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.ceil(windowDays)));
  const cacheKey = `arena:schedule:${leaguePath}:${days}`;

  try {
    const raw = await getRedis().get(cacheKey);
    if (raw !== null && raw !== undefined) {
      return (typeof raw === 'string' ? JSON.parse(raw) : raw) as IndoorSchedGame[];
    }
  } catch {
    /* redis unconfigured or miss — fall through to fetch */
  }

  let games: IndoorSchedGame[] | null = null;
  try {
    const data = await fetchEspnScoreboard(
      leaguePath,
      { dates: scoreboardDateRange(new Date(Date.now()), days), limit: '1000', ...(EXTRA_PARAMS[leaguePath] ?? {}) },
      'arena-schedule',
      FETCH_TIMEOUT_MS,
    );
    if (data) games = indoorGamesFromEvents(data.events ?? []);
  } catch {
    games = null;
  }

  // Cache either way, as venue-schedule.ts does: a failure gets the short
  // backoff so an ESPN outage is not retried on every single sidebar poll.
  try {
    await getRedis().set(cacheKey, JSON.stringify(games ?? []), {
      ex: games ? CACHE_TTL_SECONDS : FAILURE_BACKOFF_SECONDS,
    });
  } catch {
    /* ignore */
  }

  return games;
}
