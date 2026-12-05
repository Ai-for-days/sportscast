import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../lib/admin-auth';
import {
  listAlerts,
  generateAlerts,
  acknowledgeAlert,
  resolveAlert,
  clearResolved,
  getAlertSummary,
  resolveStaleOpenAlerts,
  STALE_SWEEP_MIN_AGE_MS,
} from '../../../lib/alerts';
import { runHealthChecks, computeHealthOverview } from '../../../lib/execution-health';
import { logAuditEvent } from '../../../lib/audit-log';

/* ------------------------------------------------------------------ */
/*  GET                                                                 */
/* ------------------------------------------------------------------ */

export const GET: APIRoute = async ({ request }) => {
  const session = await requireAdmin(request);
  if (!session) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  try {
    const [alerts, summary, checks] = await Promise.all([
      listAlerts(100),
      getAlertSummary(),
      runHealthChecks(),
    ]);
    const healthOverview = computeHealthOverview(checks);

    return new Response(JSON.stringify({
      alerts,
      summary,
      healthChecks: checks,
      healthOverview,
    }), { status: 200 });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), { status: 500 });
  }
};

/* ------------------------------------------------------------------ */
/*  POST                                                                */
/* ------------------------------------------------------------------ */

export const POST: APIRoute = async ({ request }) => {
  const session = await requireAdmin(request);
  if (!session) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  try {
    const body = await request.json();
    const { action } = body;

    switch (action) {
      case 'run-health-checks': {
        const checks = await runHealthChecks();
        const overview = computeHealthOverview(checks);
        const generated = await generateAlerts();
        await logAuditEvent({
          actor: 'admin',
          eventType: 'health_checks_run',
          targetType: 'system',
          targetId: 'health',
          summary: `Health checks run: ${overview.healthy} healthy, ${overview.warning} warning, ${overview.critical} critical. ${generated.length} alerts generated.`,
        });
        return new Response(JSON.stringify({ ok: true, checks, overview, alertsGenerated: generated.length }), { status: 200 });
      }

      case 'acknowledge-alert': {
        const { id } = body;
        if (!id) return new Response(JSON.stringify({ error: 'id required' }), { status: 400 });
        const alert = await acknowledgeAlert(id);
        if (!alert) return new Response(JSON.stringify({ error: 'Alert not found' }), { status: 404 });
        return new Response(JSON.stringify({ ok: true, alert }), { status: 200 });
      }

      case 'resolve-alert': {
        const { id } = body;
        if (!id) return new Response(JSON.stringify({ error: 'id required' }), { status: 400 });
        const alert = await resolveAlert(id);
        if (!alert) return new Response(JSON.stringify({ error: 'Alert not found' }), { status: 404 });
        return new Response(JSON.stringify({ ok: true, alert }), { status: 200 });
      }

      case 'clear-resolved': {
        const count = await clearResolved();
        return new Response(JSON.stringify({ ok: true, cleared: count }), { status: 200 });
      }

      // Close the pre-2026-12-05 backlog, which holds no recovery pointer and
      // so can never close itself. Operator-driven and dated on purpose: it is
      // a one-off tidy-up, not a scheduled job, and it resolves without
      // deleting anything.
      case 'resolve-stale-alerts': {
        const cutoff = Date.parse(String(body.before ?? ''));
        if (!Number.isFinite(cutoff)) {
          return new Response(JSON.stringify({ error: 'before must be a date, e.g. 2026-12-01' }), { status: 400 });
        }
        if (cutoff > Date.now() - STALE_SWEEP_MIN_AGE_MS) {
          return new Response(JSON.stringify({
            error: 'before must be at least 24 hours ago, so a sweep cannot take out current alerts',
          }), { status: 400 });
        }
        const swept = await resolveStaleOpenAlerts(cutoff);
        return new Response(JSON.stringify({ ok: true, ...swept }), { status: 200 });
      }

      default:
        return new Response(JSON.stringify({ error: `Unknown action: ${action}` }), { status: 400 });
    }
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), { status: 500 });
  }
};
