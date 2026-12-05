// Storage for the pushed sportsbook feed (2026-10-13). See odds-feed.ts for the format.
//
// Redis keys (all ids are the feed's game / market ids):
//   oddsfeed:game:<id>       the full game, every market (one scraper push, ~15 min)
//   oddsfeed:live:<id>       in-game main lines only (live pusher, every ~20s while they move)
//   oddsfeed:sig:<id>        hash marketId -> price signature, so history only grows on a change
//   oddsfeed:hist:<id>       hash marketId -> line-movement points, capped per market
//   oddsfeed:summary:<lg>    hash gameId -> what the Weatherboard needs: teams, start, main lines
//   oddsfeed:last-ingest     when anything last arrived, for staleness + health
//   oddsfeed:rejected        the last 100 refused games, for the admin page
//   oddsfeed:close:<id>      the last pre-start full-scrape main lines, with capture time (45 days)
//   oddsfeed:open:<id>       the first main lines ever seen for the game, SET NX (45 days)
//
// The close and open keys feed the permanent game record (game-record.ts,
// WOW-031 4, WOW-032 D). The close is written only from a FULL push whose main
// lines changed, while now < the feed's startTime and the game is not flagged
// live: a post-start full push carries in-play prices and must never become
// the close. The open is written once, with the same guard, the first time a
// game's main lines are seen at all (so a game already on the board before
// this existed never gets a "first seen" line that is not its first).
//
// Cost is deliberately per CHANGED game: the scraper only sends games whose
// prices moved, live updates touch only the small live key, and history reads
// and writes only the markets that changed.
//
// A full push with zero markets is refused and the stored game kept (Derek,
// 2026-10-13: "make sure an empty result never overwrites a good snapshot").
// A live push merges markets in and never removes one.

import { getRedis } from './redis';
import { closeRefreshDue, hasAnyPrice, pricesDiffer } from './game-closing-odds';
import type { StoredFeedLine } from './game-record';
import {
  appendHistory, historyPointFor, mainLinesFromGame, marketCount, marketSignature,
  type FeedGame, type FeedLines, type FeedPayload, type FeedSeen, type HistoryPoint,
} from './odds-feed';

const GAME_TTL = 10 * 86400;
const LIVE_TTL = 86400;
const SUMMARY_KEEP_AFTER_START_MS = 36 * 3600_000;
const REJECTED_KEEP = 100;
/** WOW-031 4: the close and open keys live as long as the board's own frozen lines. */
export const CLOSE_OPEN_TTL = 45 * 86400;

const k = {
  game: (id: string) => `oddsfeed:game:${id}`,
  live: (id: string) => `oddsfeed:live:${id}`,
  sig: (id: string) => `oddsfeed:sig:${id}`,
  hist: (id: string) => `oddsfeed:hist:${id}`,
  summary: (league: string) => `oddsfeed:summary:${league}`,
  lastIngest: 'oddsfeed:last-ingest',
  rejected: 'oddsfeed:rejected',
  close: (id: string) => `oddsfeed:close:${id}`,
  open: (id: string) => `oddsfeed:open:${id}`,
};

export const feedCloseKey = k.close;
export const feedOpenKey = k.open;

/** One feed game as the Weatherboard sees it. */
export interface FeedSummary {
  id: string;
  league: string;
  startTime: number;
  description: string;
  home: string;
  away: string;
  homeShort: string | null;
  awayShort: string | null;
  /** Main lines from the latest full push. */
  lines: FeedLines | null;
  /** Main lines from the latest live push (game in progress). */
  liveLines: FeedLines | null;
  marketCount: number;
  groups: string[];
  /** Last full push that carried this game, and last time either source confirmed it unchanged. */
  fullAt: number | null;
  seenAt: number;
  liveAt: number | null;
  liveSeenAt: number | null;
  /** When oddsfeed:close:<id> was last written (WOW-033 a), so a refresh needs no extra GET. */
  closeAt?: number | null;
}

/**
 * oddsfeed:last-ingest is only read for "has the feed gone quiet for 45
 * minutes" and the admin page, so one write a minute per server instance is
 * enough; the live pusher posts every ~20 seconds (2026-12-03). A push with a
 * refused game, or from the other source, still writes at once.
 */
const LAST_INGEST_WRITE_MS = 60_000;
let lastIngestWritten: { at: number; source: LastIngest['source'] } | null = null;

/** Finished-game cleanup: one full read of a league's summary per hour per instance. */
const CLEANUP_EVERY_MS = 3600_000;
const lastCleanupAt = new Map<string, number>();

/** Test hook: forget the per-instance write throttles. */
export function resetIngestThrottle(): void {
  lastIngestWritten = null;
  lastCleanupAt.clear();
}

export interface LastIngest {
  at: number;
  source: 'scraper' | 'live';
  games: number;
  stored: number;
  rejected: number;
}

function parse<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return raw as T;
}

function teamsOf(game: FeedGame) {
  const home = game.competitors.find((c) => c.home);
  const away = game.competitors.find((c) => !c.home);
  return { home: home?.name ?? '', away: away?.name ?? '', homeShort: home?.shortName ?? null, awayShort: away?.shortName ?? null };
}

/**
 * What one pushed game may write to the close and open keys. Pure.
 *
 * Both need: scope 'full', now < the feed's startTime, the game not flagged
 * live, and main lines that are not live and carry a price. On top of that the
 * close needs the main lines to differ from the summary's previous ones, or
 * (WOW-033 a) unchanged lines inside the last 180 minutes before the start
 * when the stored close is 30 minutes old or more (`lastCloseAt`, from the
 * summary; undefined means unknown and never refreshes). The open needs there
 * to have been no previous lines at all (it is then written with SET NX, so it
 * can only ever be set once).
 */
export function closeOpenWrites(
  game: FeedGame,
  lines: FeedLines | null,
  prevLines: FeedLines | null | undefined,
  nowMs: number,
  lastCloseAt?: number | null,
): { close: StoredFeedLine | null; open: StoredFeedLine | null } {
  const none = { close: null, open: null };
  if (game.scope !== 'full') return none;
  if (!(nowMs < game.startTime)) return none;
  if (game.live === true) return none;
  if (!lines || lines.live === true || !hasAnyPrice(lines)) return none;
  const t = teamsOf(game);
  const value: StoredFeedLine = {
    v: 1,
    feedId: game.id,
    league: game.league,
    lines: { ...lines, live: false },
    capturedAt: nowMs,
    startTime: game.startTime,
    minutesBeforeStart: Math.floor((game.startTime - nowMs) / 60_000),
    home: t.home,
    away: t.away,
    homeShort: t.homeShort,
    awayShort: t.awayShort,
  };
  return {
    close: pricesDiffer(lines, prevLines ?? undefined) || closeRefreshDue(game.startTime, lastCloseAt, nowMs) ? value : null,
    open: prevLines ? null : value,
  };
}

/** The Redis calls ingestFeed makes: the real client in production, a fake in tests. */
type FeedRedis = Pick<ReturnType<typeof getRedis>, 'hgetall' | 'hmget' | 'set' | 'pipeline'>;

/**
 * The sig hash also carries this field: when its TTL (and the history's) was
 * last refreshed. Upstash bills every command, pipelined or not, and refreshing
 * both TTLs on every push was 2 of the ~7 commands each moving game cost. Once
 * a day is plenty for a 10-day TTL (2026-12-03, after the rate-limit outage).
 * Market ids are Bovada's numeric ids, so the name cannot collide.
 */
export const SIG_TTL_FIELD = '_ttlAt';
const TTL_REFRESH_MS = 86400_000;

/** Diff a game's markets against their stored signatures and extend the history of those that moved. */
async function recordMovement(game: FeedGame, at: number, redis: FeedRedis): Promise<number> {
  const markets = game.groups.flatMap((g) => g.markets);
  if (!markets.length) return 0;
  const stored = ((await redis.hgetall(k.sig(game.id))) ?? {}) as Record<string, unknown>;
  const changed = markets.filter((m) => String(stored[m.id] ?? '') !== marketSignature(m));
  if (!changed.length) return 0;
  const ids = changed.map((m) => m.id);
  const existing = (await redis.hmget(k.hist(game.id), ...ids)) as Record<string, unknown> | null;
  const hist: Record<string, string> = {};
  const sigs: Record<string, string> = {};
  for (const m of changed) {
    hist[m.id] = JSON.stringify(appendHistory(parse<HistoryPoint[]>(existing?.[m.id]), historyPointFor(m, at)));
    sigs[m.id] = marketSignature(m);
  }
  const ttlAt = Number(stored[SIG_TTL_FIELD]);
  const refreshTtl = !Number.isFinite(ttlAt) || at - ttlAt >= TTL_REFRESH_MS || ttlAt > at;
  if (refreshTtl) sigs[SIG_TTL_FIELD] = String(at);
  const p = redis.pipeline();
  p.hset(k.hist(game.id), hist);
  p.hset(k.sig(game.id), sigs);
  if (refreshTtl) {
    p.expire(k.hist(game.id), GAME_TTL);
    p.expire(k.sig(game.id), GAME_TTL);
  }
  await p.exec();
  return changed.length;
}

export interface IngestResult {
  stored: number;
  moved: number;
  rejected: { id: string; reason: string }[];
}

/** Store one validated push. */
export async function ingestFeed(payload: FeedPayload, now = Date.now(), redis: FeedRedis = getRedis()): Promise<IngestResult> {
  const result: IngestResult = { stored: 0, moved: 0, rejected: [] };

  // Current summaries for the games this push touches, so each merges with
  // what we hold. One command per league either way: HMGET of just those
  // games, or (scraper pushes, once an hour per league per instance) the whole
  // hash, so finished games can be dropped. Reading the whole hash on every
  // push moved the full league each time, and college basketball's is large
  // (2026-12-03).
  const leagues = [...new Set([...payload.games.map((g) => g.league), ...payload.seen.map((s) => s.league)])];
  const summaries = new Map<string, Record<string, FeedSummary>>();
  const cleaned = new Set<string>();
  for (const league of leagues) {
    const ids = [...new Set([...payload.games.filter((g) => g.league === league).map((g) => g.id), ...payload.seen.filter((s) => s.league === league).map((s) => s.id)])];
    const cleanup = payload.source === 'scraper' && now - (lastCleanupAt.get(league) ?? -Infinity) >= CLEANUP_EVERY_MS;
    const raw = (cleanup
      ? (await redis.hgetall(k.summary(league)))
      : (await redis.hmget(k.summary(league), ...ids))) ?? {};
    const m: Record<string, FeedSummary> = {};
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
      const s = parse<FeedSummary>(v);
      if (s) m[id] = s;
    }
    summaries.set(league, m);
    if (cleanup) cleaned.add(league);
  }
  const dirty = new Map<string, Record<string, string>>();
  const markDirty = (league: string, s: FeedSummary) => {
    const d = dirty.get(league) ?? {};
    d[s.id] = JSON.stringify(s);
    dirty.set(league, d);
  };
  const closes: StoredFeedLine[] = [];
  const opens: StoredFeedLine[] = [];

  for (const game of payload.games) {
    const prev = summaries.get(game.league)?.[game.id];
    const count = marketCount(game);
    if (game.scope === 'full' && count === 0) {
      result.rejected.push({ id: game.id, reason: prev ? 'no markets in this push; kept the stored copy' : 'no markets in this push' });
      continue;
    }
    const t = teamsOf(game);
    const base: FeedSummary = prev ?? {
      id: game.id, league: game.league, startTime: game.startTime, description: game.description,
      home: t.home, away: t.away, homeShort: t.homeShort, awayShort: t.awayShort,
      lines: null, liveLines: null, marketCount: 0, groups: [], fullAt: null, seenAt: now, liveAt: null, liveSeenAt: null,
    };
    const next: FeedSummary = { ...base, startTime: game.startTime, description: game.description, ...t };
    if (game.scope === 'full') {
      await redis.set(k.game(game.id), JSON.stringify({ ...game, receivedAt: now }), { ex: GAME_TTL });
      const lines = mainLinesFromGame(game, now);
      // A summary from before closeAt existed counts as "written long ago" (0).
      const co = closeOpenWrites(game, lines, prev?.lines ?? null, now, prev ? prev.closeAt ?? 0 : null);
      if (co.close) {
        closes.push(co.close);
        next.closeAt = now;
      }
      if (co.open) opens.push(co.open);
      Object.assign(next, {
        lines,
        marketCount: count,
        groups: game.groups.filter((g) => g.markets.length).map((g) => g.description),
        fullAt: now,
        seenAt: now,
      });
    } else {
      await redis.set(k.live(game.id), JSON.stringify({ ...game, receivedAt: now }), { ex: LIVE_TTL });
      Object.assign(next, { liveLines: mainLinesFromGame(game, now), liveAt: now, liveSeenAt: now });
      if (!prev) next.seenAt = now;
    }
    result.moved += await recordMovement(game, now, redis);
    summaries.get(game.league)![game.id] = next;
    markDirty(game.league, next);
    result.stored += 1;
  }

  // Unchanged games are still on offer: keep them fresh without resending them.
  for (const s of payload.seen) {
    const cur = summaries.get(s.league)?.[s.id];
    if (!cur) continue;
    if (payload.source === 'live') cur.liveSeenAt = now;
    else cur.seenAt = now;
    markDirty(s.league, cur);
  }

  // Every write below is conditional, so a no-op push can queue nothing at all
  // -- and @upstash/redis throws "Pipeline is empty" from exec() rather than
  // doing nothing. That failed the whole push with a 500 (2026-12-04, 21 times).
  // Until 9629a47 the lastIngest write was unconditional and always kept the
  // pipeline occupied; counting what we queue is what makes that safe to lose.
  const p = redis.pipeline();
  let queued = 0;
  for (const [league, fields] of dirty) { p.hset(k.summary(league), fields); queued += 1; }
  for (const c of closes) { p.set(k.close(c.feedId), JSON.stringify(c), { ex: CLOSE_OPEN_TTL }); queued += 1; }
  for (const o of opens) { p.set(k.open(o.feedId), JSON.stringify(o), { ex: CLOSE_OPEN_TTL, nx: true }); queued += 1; }
  // Finished games drop off the summary on the hourly full read (above).
  for (const league of cleaned) {
    const old = Object.values(summaries.get(league)!).filter((s) => s.startTime < now - SUMMARY_KEEP_AFTER_START_MS).map((s) => s.id);
    if (old.length) { p.hdel(k.summary(league), ...old); queued += 1; }
  }
  const last: LastIngest = { at: now, source: payload.source, games: payload.games.length, stored: result.stored, rejected: result.rejected.length };
  const lastDue = !lastIngestWritten || lastIngestWritten.source !== payload.source || result.rejected.length > 0
    || now - lastIngestWritten.at >= LAST_INGEST_WRITE_MS || now < lastIngestWritten.at;
  if (lastDue) { p.set(k.lastIngest, JSON.stringify(last)); queued += 1; }
  for (const r of result.rejected) { p.lpush(k.rejected, JSON.stringify({ ...r, at: now })); queued += 1; }
  if (result.rejected.length) { p.ltrim(k.rejected, 0, REJECTED_KEEP - 1); queued += 1; }
  if (queued) await p.exec();
  if (lastDue) lastIngestWritten = { at: now, source: payload.source };
  for (const league of cleaned) lastCleanupAt.set(league, now);
  return result;
}

export async function getLastIngest(): Promise<LastIngest | null> {
  try {
    return parse<LastIngest>(await getRedis().get(k.lastIngest));
  } catch {
    return null;
  }
}

export async function getRecentRejections(limit = 50): Promise<{ id: string; reason: string; at: number }[]> {
  try {
    const raw = await getRedis().lrange(k.rejected, 0, limit - 1);
    return raw.map((r) => parse<{ id: string; reason: string; at: number }>(r)).filter((r): r is { id: string; reason: string; at: number } => !!r);
  } catch {
    return [];
  }
}

// Board renders call this once per league; a short in-process cache and
// in-flight sharing keep a page that renders four leagues to four reads.
const SUMMARY_CACHE_MS = 10_000;
const summaryCache = new Map<string, { at: number; value: FeedSummary[] }>();
const summaryInFlight = new Map<string, Promise<FeedSummary[]>>();

export async function getFeedSummaries(league: string): Promise<FeedSummary[]> {
  const hit = summaryCache.get(league);
  if (hit && Date.now() - hit.at < SUMMARY_CACHE_MS) return hit.value;
  const pending = summaryInFlight.get(league);
  if (pending) return pending;
  const p = (async () => {
    try {
      const raw = ((await getRedis().hgetall(k.summary(league))) ?? {}) as Record<string, unknown>;
      const value = Object.values(raw).map((v) => parse<FeedSummary>(v)).filter((s): s is FeedSummary => !!s);
      summaryCache.set(league, { at: Date.now(), value });
      return value;
    } catch {
      return [];
    } finally {
      summaryInFlight.delete(league);
    }
  })();
  summaryInFlight.set(league, p);
  return p;
}

export async function getFeedSummary(league: string, id: string): Promise<FeedSummary | null> {
  try {
    return parse<FeedSummary>(await getRedis().hget(k.summary(league), id));
  } catch {
    return null;
  }
}

/**
 * Many games at once, in input order, in ONE MGET (2026-12-03). The sidebar
 * used to call getFeedGame per game, one command each; college basketball
 * lists 100+ games. Null where a game is not stored.
 */
export async function getFeedGames(ids: readonly string[]): Promise<({ game: FeedGame & { receivedAt?: number }; live: (FeedGame & { receivedAt?: number }) | null } | null)[]> {
  if (!ids.length) return [];
  try {
    const raw = (await getRedis().mget(...ids.flatMap((id) => [k.game(id), k.live(id)]))) as unknown[];
    return ids.map((_, i) => {
      const g = parse<FeedGame & { receivedAt?: number }>(raw[2 * i]);
      return g ? { game: g, live: parse<FeedGame & { receivedAt?: number }>(raw[2 * i + 1]) } : null;
    });
  } catch {
    return ids.map(() => null);
  }
}

/** The full game for the game page, with the newest in-game lines merged in. */
export async function getFeedGame(id: string): Promise<{ game: FeedGame & { receivedAt?: number }; live: (FeedGame & { receivedAt?: number }) | null } | null> {
  try {
    const [game, live] = (await getRedis().mget(k.game(id), k.live(id))) as unknown[];
    const g = parse<FeedGame & { receivedAt?: number }>(game);
    if (!g) return null;
    return { game: g, live: parse<FeedGame & { receivedAt?: number }>(live) };
  } catch {
    return null;
  }
}

export async function getMarketHistory(id: string, marketIds: string[]): Promise<Record<string, HistoryPoint[]>> {
  if (!marketIds.length) return {};
  try {
    const raw = (await getRedis().hmget(k.hist(id), ...marketIds)) as Record<string, unknown> | null;
    const out: Record<string, HistoryPoint[]> = {};
    for (const m of marketIds) out[m] = parse<HistoryPoint[]>(raw?.[m]) ?? [];
    return out;
  } catch {
    return {};
  }
}
