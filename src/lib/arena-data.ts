// NBA and NHL arenas (DBD 2026-12-03: "find the address of the arenas for
// basketball and hockey and make venue pages. You can clarify that it is an
// inside arena, but people can still make the weather bets").
//
// Kept apart from venue-data.ts on purpose: that list feeds the Weatherboards,
// the auto weather-market engines, the ESPN schedule matching and the stadium
// sitemaps, and adding 51 indoor arenas there would quietly put them in all of
// those (and in the forecast fetches behind them). These pages only read.
//
// Names and street addresses were checked against official sources on
// 2026-12-03 (several arenas were renamed in 2025); coordinates are geocoded
// from those addresses. Data lives in src/data/arenas.json.

import arenasJson from '../data/arenas.json';
import collegeArenasJson from '../data/college-arenas.json';
import { buildLocationSlug } from './slug-utils';

export type ArenaLeague = 'nba' | 'nhl' | 'ncaab';

export interface ArenaTeam {
  league: ArenaLeague;
  name: string;
  /** College only: the other names sportsbooks use for the school ("CS Bakersfield", "VCU"). */
  aliases?: string[];
}

export interface Arena {
  id: string;
  name: string;
  teams: ArenaTeam[];
  street: string;
  city: string;
  /** Two-letter state or province code. */
  state: string;
  zip: string;
  country: 'US' | 'CA';
  lat: number;
  lon: number;
}

interface ArenaRow {
  id: string;
  name: string;
  teams: ([string, string] | [string, string, string[]])[];
  street: string;
  city: string;
  state: string;
  zip: string;
  country: string;
  lat: number;
  lon: number;
}

// College arenas (2026-12-03): names and cities from ESPN's team list, street,
// ZIP and coordinates geocoded from OpenStreetMap. Street is '' where the map
// has none. A college team that plays in an NBA/NHL arena is listed on that
// arena's row in arenas.json instead.
export const ARENAS: readonly Arena[] = ([...(arenasJson as ArenaRow[]), ...(collegeArenasJson as ArenaRow[])]).map((r) => ({
  id: r.id,
  name: r.name,
  teams: r.teams.map(([league, name, aliases]) => ({ league: league as ArenaLeague, name, ...(aliases ? { aliases } : {}) })),
  street: r.street,
  city: r.city,
  state: r.state,
  zip: r.zip,
  country: r.country === 'CA' ? 'CA' : 'US',
  lat: r.lat,
  lon: r.lon,
}));

export const ARENA_LEAGUE_NAMES: Record<ArenaLeague, string> = { nba: 'NBA', nhl: 'NHL', ncaab: 'College Basketball' };

/** The odds-feed league each arena league's games are stored under. */
export const ARENA_FEED_LEAGUE: Record<ArenaLeague, 'nba' | 'nhl' | 'ncaa-basketball'> = { nba: 'nba', nhl: 'nhl', ncaab: 'ncaa-basketball' };

export function getArenaById(id: string): Arena | undefined {
  return ARENAS.find((a) => a.id === id);
}

export function arenasByLeague(league: ArenaLeague): Arena[] {
  return ARENAS.filter((a) => a.teams.some((t) => t.league === league)).sort((a, b) => teamFor(a, league).localeCompare(teamFor(b, league)));
}

function teamFor(a: Arena, league: ArenaLeague): string {
  return a.teams.find((t) => t.league === league)?.name ?? a.name;
}

export function arenaHref(a: Pick<Arena, 'id'>): string {
  return `/venues/arenas/${a.id}`;
}

export function arenaAddressLine(a: Arena): string {
  // Bell Centre: sources disagree on its postal code, so none is shown (2026-12-03).
  // Some college arenas have no street on the map: city and state only.
  return `${a.street ? `${a.street}, ` : ''}${a.city}, ${a.state}${a.zip ? ` ${a.zip}` : ''}${a.country === 'CA' ? ', Canada' : ''}`;
}

/** The site's ZIP weather page for a US arena (where open weather wagers for the city show). Null in Canada. */
export function arenaZipUrl(a: Arena): string | null {
  if (a.country !== 'US' || !/^\d{5}$/.test(a.zip)) return null;
  return buildLocationSlug(a.zip, a.city, a.state, 'us');
}

export function arenaMapUrl(a: Arena): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${a.name}, ${arenaAddressLine(a)}`)}`;
}

/** Lower case, no ranking ("(#19)"), no punctuation, "saint"/"state" shortened. */
export function normalizeSchool(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\(#\d+\)/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/['’.]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\bsaint\b/g, 'st')
    .replace(/\bstate\b/g, 'st')
    .replace(/\buniversity\b/g, 'u')
    .trim();
}

/**
 * Does a feed (sportsbook) team name belong to this team? Pro teams: the feed
 * and the arena list can differ on the city part ("LA Clippers" / "Los Angeles
 * Clippers"), never on the nickname, and nicknames are unique within each
 * league. College: the feed gives the school only, often with a ranking, so it
 * must equal the school or one of its known aliases (nicknames repeat). Pure.
 */
export function feedTeamMatches(feedName: string, team: ArenaTeam): boolean {
  if (!feedName) return false;
  if (team.league === 'ncaab') {
    const n = normalizeSchool(feedName);
    return !!n && (team.aliases ?? []).some((a) => normalizeSchool(a) === n);
  }
  const nick = (s: string) => s.trim().toLowerCase().split(/\s+/).pop() ?? '';
  return nick(feedName) === nick(team.name);
}

/** Odds-feed league key -> arena league. The reverse of ARENA_FEED_LEAGUE. */
const FEED_TO_ARENA_LEAGUE: Record<string, ArenaLeague> = {
  nba: 'nba',
  nhl: 'nhl',
  'ncaa-basketball': 'ncaab',
};

/**
 * The arena a sportsbook game is played in, found from the feed's own name for
 * the HOME team (DBD 2026-12-03: "we need to check to make sure we put down
 * where ALL games in ALL sports is being played").
 *
 * This is the home team's own arena. These leagues have no ESPN schedule match
 * (see odds-feed.ts), so nothing here can spot a neutral-site game: an
 * early-season college tournament on neutral ground would show the nominal
 * home team's arena. The outdoor leagues do not have that gap, because they go
 * through the schedule, which carries the real game site. Pure.
 */
export function arenaForFeedHome(feedLeague: string, feedHomeName: string): Arena | undefined {
  return findFeedTeam(feedLeague, feedHomeName)?.arena;
}

function findFeedTeam(feedLeague: string, feedName: string): { arena: Arena; team: ArenaTeam } | undefined {
  const league = FEED_TO_ARENA_LEAGUE[feedLeague];
  if (!league || !feedName) return undefined;
  for (const arena of ARENAS) {
    for (const team of arena.teams) {
      if (team.league === league && feedTeamMatches(feedName, team)) return { arena, team };
    }
  }
  return undefined;
}

/**
 * This list's full name for a team the sportsbook calls something shorter --
 * "Virginia Commonwealth" -> "VCU Rams", "CS Northridge" -> "Cal State
 * Northridge Matadors". Null when the team is not on the list.
 *
 * Used to match indoor games against ESPN's schedule. The generic matcher
 * (odds-feed-match.ts) only accepts a feed name that is a PREFIX of ours, so
 * on its own it missed 7 of the 24 college games on 2026-12-03, all of them
 * cases where the board's name is not ESPN's name shortened. These aliases
 * are hand-curated and already place every board name on an arena, so handing
 * the canonical name to the matcher as an extra form closes that gap without
 * loosening the matching rules for anyone else.
 */
export function indoorTeamName(feedLeague: string, feedName: string): string | null {
  return findFeedTeam(feedLeague, feedName)?.team.name ?? null;
}
