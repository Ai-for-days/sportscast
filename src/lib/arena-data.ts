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
import { buildLocationSlug } from './slug-utils';

export type ArenaLeague = 'nba' | 'nhl';

export interface ArenaTeam {
  league: ArenaLeague;
  name: string;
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
  teams: [string, string][];
  street: string;
  city: string;
  state: string;
  zip: string;
  country: string;
  lat: number;
  lon: number;
}

export const ARENAS: readonly Arena[] = (arenasJson as ArenaRow[]).map((r) => ({
  id: r.id,
  name: r.name,
  teams: r.teams.map(([league, name]) => ({ league: league as ArenaLeague, name })),
  street: r.street,
  city: r.city,
  state: r.state,
  zip: r.zip,
  country: r.country === 'CA' ? 'CA' : 'US',
  lat: r.lat,
  lon: r.lon,
}));

export const ARENA_LEAGUE_NAMES: Record<ArenaLeague, string> = { nba: 'NBA', nhl: 'NHL' };

/** The odds-feed league each arena league's games are stored under. */
export const ARENA_FEED_LEAGUE: Record<ArenaLeague, 'nba' | 'nhl'> = { nba: 'nba', nhl: 'nhl' };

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
  return `${a.street}, ${a.city}, ${a.state}${a.zip ? ` ${a.zip}` : ''}${a.country === 'CA' ? ', Canada' : ''}`;
}

/** The site's ZIP weather page for a US arena (where open weather wagers for the city show). Null in Canada. */
export function arenaZipUrl(a: Arena): string | null {
  if (a.country !== 'US' || !/^\d{5}$/.test(a.zip)) return null;
  return buildLocationSlug(a.zip, a.city, a.state, 'us');
}

export function arenaMapUrl(a: Arena): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${a.name}, ${arenaAddressLine(a)}`)}`;
}

/**
 * Does a feed (sportsbook) team name belong to this team? The feed and the arena
 * list can differ on the city part ("LA Clippers" / "Los Angeles Clippers"),
 * never on the nickname, and nicknames are unique within each league. Pure.
 */
export function feedTeamMatches(feedName: string, team: ArenaTeam): boolean {
  const nick = (s: string) => s.trim().toLowerCase().split(/\s+/).pop() ?? '';
  return !!feedName && nick(feedName) === nick(team.name);
}
