// ── Step 176: Sitemap shard definitions ─────────────────────────────────
//
// Source of truth for which URLs land in which sitemap shard. Used by:
//   - `src/pages/sitemap-index.xml.ts` (lists every child sitemap)
//   - `src/pages/sitemap-pages.xml.ts` (homepage + venues + map + historical)
//   - `src/pages/sitemap-states.xml.ts` (51 state hubs)
//   - `src/pages/sitemap-cities.xml.ts` (curated city hubs)
//   - `src/pages/sitemap-zips-[state].xml.ts` (per-state ZIP shards)
//   - `src/pages/sitemap-games.xml.ts` (frozen NFL / CFB game pages, WOW-032 S2)
//   - `src/lib/seo/seo-health.ts` (admin SEO health dashboard)
//
// Pure: builds URL lists from imported data. **Never throws.** All
// emitted URLs are non-www absolute against `https://wageronweather.com`.

import zipData from '../../data/us-zip-codes.json';
import { STATE_ABBR_TO_FULL, stateAbbrToSlug } from '../state-names';
import {
  CITY_HUB_ROSTER,
  sortZipPagesByPriority,
  type ZipRecord,
} from './zip-priority';
import { isNoIndexPathname } from './noindex-policy';
import { shouldIndexLocationPage, getIndexableUrlPath } from './location-indexability';

export const CANONICAL_HOST = 'https://wageronweather.com';

/** Shard slug used in URLs (`/sitemap-{slug}.xml`). */
export type ShardSlug =
  | 'pages'
  | 'states'
  | 'cities'
  | 'games'
  | `zips-${string}`;

export interface SitemapUrlEntry {
  loc: string;
  /** ISO timestamp used for `<lastmod>`. */
  lastmod?: string;
  /** Sitemap priority (0.0–1.0). */
  priority?: number;
  /** Sitemap change frequency. */
  changefreq?:
    | 'always'
    | 'hourly'
    | 'daily'
    | 'weekly'
    | 'monthly'
    | 'yearly'
    | 'never';
}

export interface ShardManifest {
  slug: ShardSlug;
  /** Human-readable shard name for the admin dashboard. */
  label: string;
  /** Full URL of the child sitemap on the canonical host. */
  url: string;
}

const ZIP_LIST = zipData as ZipRecord[];

// Step 178 narrowed the sitemap from all ~41k ZIPs down to Tier 1+2
// (~6,227) after 5 months live produced only ~38 indexed pages. GSC
// still showed the same "Discovered/Crawled – currently not indexed"
// pattern at that scale — 6,227 was still far more than Google was
// willing to index for a low-trust domain.
//
// Step 188 tightens this further and changes the mechanism: ZIP shards
// now emit ONLY `shouldIndexLocationPage()` URLs (the explicit
// allowlist in `seo-indexable-locations.json`), not a tier threshold.
// Every other ZIP page still renders and works for visitors — it's
// simply not advertised in the sitemap and carries `noindex,follow`.
// Expand deliberately by growing the allowlist, not by loosening a
// tier number here.

// ── Static shards ──────────────────────────────────────────────────────

/** Pages shard: homepage, venues hub, league pages, map, historical. */
export function buildPagesShard(): SitemapUrlEntry[] {
  const entries: SitemapUrlEntry[] = [
    { loc: `${CANONICAL_HOST}/`, priority: 1.0, changefreq: 'daily' },
    { loc: `${CANONICAL_HOST}/venues`, priority: 0.9, changefreq: 'weekly' },
    { loc: `${CANONICAL_HOST}/venues/mlb`, priority: 0.8, changefreq: 'weekly' },
    { loc: `${CANONICAL_HOST}/venues/nfl`, priority: 0.8, changefreq: 'weekly' },
    { loc: `${CANONICAL_HOST}/venues/ncaa-football`, priority: 0.8, changefreq: 'weekly' },
    { loc: `${CANONICAL_HOST}/venues/mls`, priority: 0.8, changefreq: 'weekly' },
    { loc: `${CANONICAL_HOST}/venues/community`, priority: 0.8, changefreq: 'weekly' },
    // 2026-12-03: NBA and NHL arenas (arena-data.ts).
    { loc: `${CANONICAL_HOST}/venues/arenas`, priority: 0.7, changefreq: 'weekly' },
    // 2026-12-05 (DBD's yes): the individual arena pages are OUT of the
    // sitemap and carry `noindex, follow`. Search Console, last 28 days:
    // 45 impressions and 2 clicks across 1,060 URLs, with every impression
    // on five hub pages and none on an arena, venue, game or ZIP page. The
    // 365 college arena pages carry ~40 unique words each. Same discipline
    // Step 178 applied to ZIPs: the pages stay fully useful to visitors and
    // keep passing link equity, they just stop diluting a domain that
    // cannot afford it. The arena INDEX stays in, as the crawl path.
    { loc: `${CANONICAL_HOST}/map`, priority: 0.7, changefreq: 'daily' },
    { loc: `${CANONICAL_HOST}/historical`, priority: 0.6, changefreq: 'monthly' },
    // WOW-025 R0: the score explainer (the old WES explainer URL 301s here).
    { loc: `${CANONICAL_HOST}/wow-score`, priority: 0.6, changefreq: 'monthly' },
    // Step 181: daily MLB Weather Report (today's games + ballpark weather).
    { loc: `${CANONICAL_HOST}/mlb-weather`, priority: 0.8, changefreq: 'daily' },
    // Step 183: weekly College Football Weather Report (current-week FBS slate).
    { loc: `${CANONICAL_HOST}/college-football-weather`, priority: 0.8, changefreq: 'daily' },
    // Step 184: weekly NFL Weather Report (current-week slate).
    { loc: `${CANONICAL_HOST}/nfl-weather`, priority: 0.8, changefreq: 'daily' },
    // 2026-09-08: the Weatherboards were missing from the sitemap entirely.
    // A URL inspection that day came back "URL is unknown to Google" for
    // /weatherboard — not crawled and not indexed, on the page the homepage's
    // primary button now points at. Nothing linked to it from an indexed page
    // either, so there was no path in. The five board routes are the
    // customer-facing scoreboard surface and belong here.
    { loc: `${CANONICAL_HOST}/weatherboard`, priority: 0.9, changefreq: 'daily' },
    { loc: `${CANONICAL_HOST}/weatherboard/mlb`, priority: 0.8, changefreq: 'daily' },
    { loc: `${CANONICAL_HOST}/weatherboard/nfl`, priority: 0.8, changefreq: 'daily' },
    { loc: `${CANONICAL_HOST}/weatherboard/college-football`, priority: 0.8, changefreq: 'daily' },
    { loc: `${CANONICAL_HOST}/weatherboard/mls`, priority: 0.8, changefreq: 'daily' },
    // 2026-09-08: the results archive — every game day on record, each opening
    // the finished board with the closing line each game started at. The hub
    // only; the dated pages under it are left out deliberately, since a
    // sitemap that grows by a URL a day is the "discovered, not indexed"
    // problem this site already has, not a fix for it.
    { loc: `${CANONICAL_HOST}/weatherboard/history`, priority: 0.7, changefreq: 'daily' },
    // Step 180 / 2026-12-05: the individual venue game-day-weather pages are
    // OUT of the sitemap and carry `noindex, follow`, for the reason recorded
    // on the arena block above. They remain real destinations for visitors and
    // are still reachable from /venues and the five league hubs, which stay
    // indexable.
  ];
  // Belt-and-suspenders: every URL must be a non-www, non-noindex path.
  return entries.filter((e) => isClean(e.loc));
}

/** States shard: every US state, DC, and Canadian-province slug (51). */
export function buildStatesShard(): SitemapUrlEntry[] {
  const seen = new Set<string>();
  const out: SitemapUrlEntry[] = [];
  // Only emit US state slugs that match the public hub routing. PR and
  // CA provinces are intentionally excluded — there is no public hub
  // page for them yet.
  for (const abbr of US_STATE_ABBRS) {
    const slug = STATE_ABBR_TO_FULL[abbr];
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const loc = `${CANONICAL_HOST}/weather/${slug}`;
    if (isClean(loc)) {
      out.push({ loc, priority: 0.7, changefreq: 'hourly' });
    }
  }
  return out;
}

/** Cities shard: curated city hub roster. */
export function buildCitiesShard(): SitemapUrlEntry[] {
  const out: SitemapUrlEntry[] = [];
  for (const hub of CITY_HUB_ROSTER) {
    const stateSlug = stateAbbrToSlug(hub.state);
    const citySlug = toSlug(hub.city);
    if (!stateSlug || !citySlug) continue;
    const loc = `${CANONICAL_HOST}/weather/${stateSlug}/${citySlug}`;
    if (isClean(loc)) {
      out.push({ loc, priority: 0.75, changefreq: 'hourly' });
    }
  }
  return out;
}

// ── Per-state ZIP shards ───────────────────────────────────────────────

/** All state abbreviations that have at least one ZIP in the dataset. */
export function listZipShardStates(): string[] {
  const seen = new Set<string>();
  for (const z of ZIP_LIST) {
    if (z.s) seen.add(z.s.toUpperCase());
  }
  return Array.from(seen).sort();
}

/** Build the ZIP shard for a single state. */
export function buildZipShardForState(stateAbbr: string): SitemapUrlEntry[] {
  const stateClean = stateAbbr.toUpperCase();
  const stateSlug = stateAbbrToSlug(stateClean);
  if (!stateSlug) return [];
  // Step 188 — only advertise ZIPs on the explicit indexable allowlist.
  // Everything else stays live/crawlable for visitors but out of the sitemap.
  const subset = ZIP_LIST.filter(
    (z) => z.s === stateClean && shouldIndexLocationPage({ zip: z.z, city: z.c, state: z.s }),
  );
  // Tier-1 ZIPs at the top of every shard so when GSC samples the
  // first N URLs from a shard it sees the highest-quality candidates.
  const sorted = sortZipPagesByPriority(subset);
  const out: SitemapUrlEntry[] = [];
  for (const z of sorted) {
    // Step 188 — use the allowlist's explicit URL path when it has one
    // (Cincinnati is indexed under the legacy format; emitting the
    // freshly-derived new-format URL instead would create a second,
    // un-redirected duplicate of an already-indexed page). Fall back to
    // deriving the standard format for entries with no override.
    const overridePath = getIndexableUrlPath(z.z);
    const citySlugClean = toSlug(z.c);
    const path = overridePath ?? (citySlugClean
      ? `/united-states-${stateSlug}-${citySlugClean}-${z.z}`
      : `/united-states-${stateSlug}-${z.z}`);
    const loc = `${CANONICAL_HOST}${path}`;
    if (isClean(loc)) {
      out.push({ loc, priority: 0.5, changefreq: 'hourly' });
    }
  }
  return out;
}

// ── Game pages shard (WOW-031 4, WOW-032 S2) ─────────────────────────────

/** NFL and college-football game pages only; MLB and MLS wait for their own ruling. */
const GAME_PAGE_PATH = /^\/games\/(nfl|college-football)\/\d{4}-\d{2}-\d{2}\/[a-z0-9]+(?:-[a-z0-9]+)*-at-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Games shard from the stored sitemap set (game-record-store.ts): each frozen,
 * indexable record's page, with lastmod = its frozenAt and nothing else (the
 * one true stored date, WOW-031 4). Entries without a real date are dropped
 * rather than given a made-up one. Pure.
 */
export function buildGamesShard(entries: readonly { path: string; lastmod: string }[]): SitemapUrlEntry[] {
  const seen = new Set<string>();
  const out: SitemapUrlEntry[] = [];
  for (const e of entries) {
    if (!GAME_PAGE_PATH.test(e.path) || seen.has(e.path)) continue;
    const ms = Date.parse(e.lastmod);
    if (!Number.isFinite(ms)) continue;
    const loc = `${CANONICAL_HOST}${e.path}`;
    if (!isClean(loc)) continue;
    seen.add(e.path);
    out.push({ loc, lastmod: new Date(ms).toISOString() });
  }
  return out.sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0));
}

// ── Manifest (sitemap-index.xml) ───────────────────────────────────────

/** Every shard the index references, in stable order. Pure. */
export function listShardManifest(): ShardManifest[] {
  const manifest: ShardManifest[] = [
    { slug: 'pages', label: 'Pages', url: `${CANONICAL_HOST}/sitemap-pages.xml` },
    { slug: 'states', label: 'State hubs', url: `${CANONICAL_HOST}/sitemap-states.xml` },
    { slug: 'cities', label: 'City hubs', url: `${CANONICAL_HOST}/sitemap-cities.xml` },
    // WOW-031 4 / WOW-032 S2: permanent NFL and college-football game pages.
    { slug: 'games', label: 'Game pages (NFL, CFB)', url: `${CANONICAL_HOST}/sitemap-games.xml` },
  ];
  for (const stateAbbr of listZipShardStates()) {
    // Step 188 — a state with zero allowlisted ZIPs would 404 on request
    // (see sitemap-zips-[state].xml.ts); don't list a child sitemap that
    // 404s. Most states will be skipped now that the allowlist is small
    // by design — that's expected, not a bug.
    if (buildZipShardForState(stateAbbr).length === 0) continue;
    const slug = `zips-${stateAbbr.toLowerCase()}` as const;
    manifest.push({
      slug,
      label: `ZIPs (${stateAbbr})`,
      url: `${CANONICAL_HOST}/sitemap-${slug}.xml`,
    });
  }
  return manifest;
}

// ── Pathname → shard URL (Step 177 reconciler) ─────────────────────────

/**
 * Pure pathname → child-sitemap URL classifier. Returns `undefined` for
 * paths that don't belong in any shard (admin, API, auth, account,
 * dashboard, settings, preview, internal, coord-fallback, etc.).
 *
 * Used by `src/lib/seo/gsc-import.ts` to attach a `sitemapShard` URL
 * to every reconciled GSC row so the dashboard can answer "which shard
 * is producing 'crawled, not indexed'?".
 */
export function assignSitemapShard(pathname: string): string | undefined {
  if (!pathname || typeof pathname !== 'string') return undefined;
  const p = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;

  // Belt-and-suspenders: never emit a shard for any noindex / private
  // route group.
  if (isNoIndexPathname(p)) return undefined;
  if (p.startsWith('/api/')) return undefined;

  if (p === '' || p === '/') return `${CANONICAL_HOST}/sitemap-pages.xml`;
  if (p === '/venues' || p.startsWith('/venues/')) {
    return `${CANONICAL_HOST}/sitemap-pages.xml`;
  }
  if (p === '/map' || p === '/historical') {
    return `${CANONICAL_HOST}/sitemap-pages.xml`;
  }
  if (GAME_PAGE_PATH.test(p)) return `${CANONICAL_HOST}/sitemap-games.xml`;
  if (p.startsWith('/weather/')) {
    const depth = p.split('/').filter(Boolean).length;
    if (depth === 2) return `${CANONICAL_HOST}/sitemap-states.xml`;
    if (depth === 3) return `${CANONICAL_HOST}/sitemap-cities.xml`;
    return undefined;
  }
  if (/^\/united-states-/.test(p)) {
    // Pull the state slug between `united-states-` and the trailing
    // `-{zip}`; map to its USPS abbreviation via STATE_ABBR_TO_FULL
    // inverse lookup.
    const stateAbbr = stateAbbrFromZipPath(p);
    if (!stateAbbr) return undefined;
    return `${CANONICAL_HOST}/sitemap-zips-${stateAbbr.toLowerCase()}.xml`;
  }
  return undefined;
}

const SLUG_TO_ABBR: Record<string, string> = (() => {
  const out: Record<string, string> = {};
  for (const [abbr, slug] of Object.entries(STATE_ABBR_TO_FULL)) {
    out[slug] = abbr;
  }
  return out;
})();

function stateAbbrFromZipPath(p: string): string | undefined {
  // p looks like `/united-states-{state-slug}-{city-slug}-{zip}` or
  // `/united-states-{state-slug}-{zip}`. The state slug can be
  // multiple `-` words (e.g. `new-york`, `district-of-columbia`).
  // Drop the leading prefix + trailing ZIP first, then iterate
  // increasingly long prefixes against the known slug map.
  const trimmed = p.replace(/^\/united-states-/, '').replace(/-\d{5}$/, '');
  if (!trimmed) return undefined;
  const parts = trimmed.split('-');
  // State slugs are at most 4 parts (`district-of-columbia`).
  for (let take = Math.min(parts.length, 4); take >= 1; take -= 1) {
    const candidate = parts.slice(0, take).join('-');
    if (SLUG_TO_ABBR[candidate]) return SLUG_TO_ABBR[candidate];
  }
  return undefined;
}

// ── XML serialization ──────────────────────────────────────────────────

export function renderUrlSet(entries: SitemapUrlEntry[]): string {
  const body = entries
    .map((e) => {
      const parts = [
        `<url>`,
        `<loc>${escapeXml(e.loc)}</loc>`,
      ];
      if (e.lastmod) parts.push(`<lastmod>${escapeXml(e.lastmod)}</lastmod>`);
      if (typeof e.priority === 'number') parts.push(`<priority>${e.priority.toFixed(2)}</priority>`);
      if (e.changefreq) parts.push(`<changefreq>${e.changefreq}</changefreq>`);
      parts.push(`</url>`);
      return parts.join('');
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

/**
 * `lastmod` is optional and omitted when not given. Google uses lastmod only
 * when it is "consistently and verifiably accurate"; this index used to stamp
 * every child with the request time, i.e. "changed just now" on every fetch,
 * which teaches Google to ignore it (SEO S2, Professor ruling WOW-015). Pass a
 * date only if it is the real time the child's content last changed.
 */
export function renderSitemapIndex(manifest: ShardManifest[], lastmod?: string): string {
  const body = manifest
    .map(
      (m) =>
        `<sitemap><loc>${escapeXml(m.url)}</loc>` +
        (lastmod ? `<lastmod>${escapeXml(lastmod)}</lastmod>` : '') +
        `</sitemap>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>\n`;
}

// ── Internal helpers ───────────────────────────────────────────────────

/** True iff the URL is non-www and not in any noindex route group. */
function isClean(loc: string): boolean {
  if (!loc.startsWith(`${CANONICAL_HOST}/`) && loc !== CANONICAL_HOST) return false;
  if (loc.includes('//www.')) return false;
  const pathname = loc.slice(CANONICAL_HOST.length) || '/';
  if (isNoIndexPathname(pathname)) return false;
  if (pathname.startsWith('/api/')) return false;
  return true;
}

function toSlug(s: string): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 50 states + DC. Source of truth for which slugs appear in the
 *  states shard. Excludes territories + Canadian provinces (no public
 *  hub for those yet). */
const US_STATE_ABBRS: ReadonlyArray<string> = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA',
  'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY',
  'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX',
  'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
];

