import { academicActionsEnabled } from '../config.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BlackboardClient } from '../client/index.js';
import { expand } from '../client/endpoints.js';
import type { BbUser } from '../client/types.js';
import { toBlackboardError } from '../lib/errors.js';
import { getClient } from './helpers.js';

const startedAt = new Date().toISOString();

export async function readHealthStatus(loadClient: () => Promise<BlackboardClient> = getClient) {
  let client: BlackboardClient | undefined;
  let availability: 'reachable' | 'unreachable' | 'unknown' = 'unknown';
  let authentication: 'valid' | 'reauth_required' | 'unconfigured' | 'unknown' = 'unknown';
  let status = 'degraded';
  let ttlSeconds: number | null = null;
  const probeErrors: string[] = [];
  try {
    client = await loadClient();
    const { http } = client;
    await http.adoptStoredSession();
    const user = await http.json<BbUser>({ path: expand('self'), retries: 0, timeoutMs: 12_000, allowRefresh: false });
    availability = 'reachable';
    if (!user?.id || !http.session.user?.id || user.id !== http.session.user.id) {
      http.invalidate();
      probeErrors.push(user?.id && http.session.user?.id ? 'ACCOUNT_MISMATCH' : 'ACCOUNT_UNVERIFIED');
      authentication = 'reauth_required';
      status = 'reauth_required';
    } else {
      authentication = 'valid';
      try {
        const remaining = await client.sessionSecondsRemaining();
        if (Number.isFinite(remaining) && remaining > 0) {
          ttlSeconds = remaining;
          status = 'ok';
        } else if (Number.isFinite(remaining)) {
          ttlSeconds = remaining;
          probeErrors.push('SESSION_EXPIRED');
          authentication = 'reauth_required';
          status = 'reauth_required';
        } else {
          probeErrors.push('TTL_UNAVAILABLE');
        }
      } catch (error) {
        const failure = toBlackboardError(error).code;
        probeErrors.push(failure);
        if (failure === 'SESSION_EXPIRED' || failure === 'NOT_AUTHENTICATED') {
          authentication = 'reauth_required';
          status = 'reauth_required';
        }
      }
    }
  } catch (error) {
    const failure = toBlackboardError(error).code;
    probeErrors.push(failure);
    if (failure === 'NOT_CONFIGURED') authentication = 'unconfigured';
    if (failure === 'SESSION_EXPIRED' || failure === 'NOT_AUTHENTICATED') {
      availability = failure === 'SESSION_EXPIRED' ? 'reachable' : 'unknown';
      authentication = 'reauth_required';
      status = 'reauth_required';
    } else if (failure === 'NETWORK') {
      availability = 'unreachable';
      status = 'offline';
    } else if (failure === 'RATE_LIMITED') {
      availability = 'reachable';
      status = 'rate_limited';
    } else if (failure === 'FORBIDDEN' || failure === 'UPSTREAM' || failure === 'NOT_FOUND') {
      availability = 'reachable';
    }
  }

  const observed = client?.http.healthSnapshot();
  const manual = observed?.interactiveLoginRequired === true ||
    probeErrors.some((code) => ['NOT_AUTHENTICATED', 'ACCOUNT_MISMATCH', 'ACCOUNT_UNVERIFIED'].includes(code));
  return {
    process: 'alive', tunnel: 'not_probed', permissions: 'check_per_resource',
    renewal: observed?.lastVerifiedRenewalAt ? 'verified_previously' : 'not_demonstrated',
    status, startedAt, checkedAt: new Date().toISOString(), availability, authentication, ttlSeconds,
    lastSuccessfulQueryAt: observed?.lastSuccessfulQueryAt ?? null,
    lastVerifiedRenewalAt: observed?.lastVerifiedRenewalAt ?? null,
    recentErrors: observed?.recentErrors ?? [],
    probeErrors,
    manualLoginRequired: authentication === 'reauth_required' ? (manual ? true : null) : false,
    nextAction: authentication === 'reauth_required'
      ? 'Check session renewal. If Blackboard requires interactive sign-in, reimport an authorized browser session on the host.'
      : null,
  };
}

export function registerHealthTools(server: McpServer, version: string): void {
  server.registerTool('bb_health_status', {
    title: 'Check Blackboard and session health',
    description: 'Checks the configured account against Blackboard without starting a sign-in flow. Returns only status, timestamps, and error codes.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => {
    const report = { version, academicActions: academicActionsEnabled(), ...(await readHealthStatus()) };
    return { structuredContent: report, content: [{ type: 'text', text: JSON.stringify(report) }] };
  });
}
