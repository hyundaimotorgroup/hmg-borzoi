import { NextResponse } from 'next/server';
import { withClusterAccess } from '@/lib/auth/middleware';
import { CLUSTER_HEALTH_TTL_MS, pendingClusterHealth, type ClusterHealthResponse } from '@/lib/metrics/cluster-health';
import { getClusterHealth } from '@/lib/services/cluster-health.service';
import { logger } from '@/lib/utils/logger';

export const GET = withClusterAccess(async (request, { params }, user) => {
  const { id } = await params;
  const refresh = request.nextUrl.searchParams.get('refresh') === '1';
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    const health = await getClusterHealth(id, user.id, refresh);
    const age = health.observedAt == null ? 0 : Math.max(0, Date.now() - health.observedAt);
    const validForMs = Math.max(0, CLUSTER_HEALTH_TTL_MS - age);
    return NextResponse.json({ ...health, validForMs } satisfies ClusterHealthResponse, { headers });
  } catch (error) {
    logger.error('[ClusterHealth] Failed to load health:', error);
    return NextResponse.json(pendingClusterHealth('query'), { status: 500, headers });
  }
});
