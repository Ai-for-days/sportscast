/**
 * What a failed Redis call actually means, said plainly in the log.
 *
 * Two shapes dominated the 2026-12-01..03 production errors, and only one of
 * them was legible. An UpstashError says outright that the database was
 * rate-limited (1,703 of those). But the client auto-pipelines, and when the
 * REST API answers with an error payload instead of an array of results, the
 * client calls .map on it -- so the SAME rate limit also reached the log as a
 * bare `TypeError: res.map is not a function` thrown from inside node_modules,
 * with nothing on it to say what had gone wrong (53 under the odds ingest, 2
 * under the forecast-quality cron). Anyone reading that log would have gone
 * looking for a bug in our own mapping code. This names the real cause.
 */
export function describeRedisError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/res\.map is not a function/.test(msg)) {
    return 'Upstash answered with an error payload instead of results, which the client '
      + 'reports as "res.map is not a function". It is normally a rate limit or a refused '
      + 'request, NOT a bug in our mapping code';
  }
  if (/rate.?limited/i.test(msg)) return `Upstash rate limit: ${msg}`;
  return msg;
}
