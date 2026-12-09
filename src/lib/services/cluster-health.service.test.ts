import { ClickHouseError } from '@clickhouse/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialCache } from '@/lib/cache/credential-cache';
import { metricsCache } from '@/lib/cache/metrics-cache';
import { createClickHouseClient, resolveCredentials, type UnifiedClickHouseClient } from '@/lib/clickhouse';
import { getClusterHealth } from './cluster-health.service';

vi.mock('@/lib/clickhouse', () => ({
  createClickHouseClient: vi.fn(),
  resolveCredentials: vi.fn(),
}));

const topology = [
  { cluster: 'production', shard_num: 1, replica_num: 1, host_name: 'node-1', host_address: '192.0.2.1', port: 9000, is_local: 1 },
  { cluster: 'production', shard_num: 2, replica_num: 1, host_name: 'node-2', host_address: '192.0.2.2', port: 9000, is_local: 0 },
  { cluster: 'production', shard_num: 2, replica_num: 2, host_name: 'node-3', host_address: '192.0.2.3', port: 9000, is_local: 0 },
];

const hosts = topology.map((row, index) => ({ endpoint: index + 1, host: row.host_name }));
const healthyResources = hosts.map((host) => ({ ...host, idle: 1, resident: 10, total: 100 }));
const healthyDisks = hosts.map((host) => ({ ...host, disk: 'default', used: 10 }));
const noReplicas = hosts.map((host) => ({ ...host, replica_count: '0', lag: null }));
const denied = new ClickHouseError({ message: 'Not enough privileges', code: '497', type: 'ACCESS_DENIED' });

function connect(query: ReturnType<typeof vi.fn>) {
  vi.mocked(createClickHouseClient).mockResolvedValue({
    query,
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as UnifiedClickHouseClient);
}

function refusal(host: string) {
  return 'Code: 210. DB::NetException: Connection refused (' + host + ':9000). (NETWORK_ERROR)';
}

function coordinatorError(...lines: string[]) {
  return new Response(lines.join('\n') + '\n: While executing Remote. (ALL_CONNECTION_TRIES_FAILED)', {
    status: 500,
    headers: { 'X-ClickHouse-Exception-Code': '279' },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  metricsCache.clear();
  vi.mocked(resolveCredentials).mockResolvedValue({
    clusterUrl: 'http://coordinator.example.test:8123',
    username: 'monitor',
    password: 'fixture',
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('cluster health collection', () => {
  it('uses all endpoints for the worst disk and verifies absence of replicas', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce([...healthyDisks.slice(0, 2), { ...healthyDisks[2], disk: 'fast', used: 98 }])
      .mockResolvedValueOnce(noReplicas);
    connect(query);

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({
      score: 60,
      status: 'critical',
      reasons: [{ type: 'threshold', metric: 'disk', host: 'node-3', disk: 'fast', value: 98 }],
    });
    expect(result.metrics).toContainEqual({ metric: 'replicationLag', state: 'not-applicable', deduction: 0 });
    expect(query.mock.calls.slice(1).map(([call]) => call.query_params)).toEqual([
      { cluster: 'production' }, { cluster: 'production' }, { cluster: 'production' },
    ]);
  });

  it.each([[10, 'pending'], [98, 'critical']])('withholds the score for missing disk telemetry with another disk at %s%%', async (used, status) => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce([
        healthyDisks[0], { ...healthyDisks[1], disk: null, used: null }, { ...healthyDisks[2], used },
      ])
      .mockResolvedValueOnce(noReplicas));

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status, score: null });
    expect(result.reasons).toContainEqual({ type: 'collection', issue: 'missing' });
  });

  it('reports the shard outage when every replica is missing and the coordinator confirms refusals', async () => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources.slice(0, 1))
      .mockResolvedValueOnce(healthyDisks.slice(0, 1))
      .mockResolvedValueOnce(noReplicas.slice(0, 1))
      .mockResolvedValueOnce([{ endpoint: 1 }]));
    vi.mocked(resolveCredentials).mockResolvedValue({
      clusterUrl: 'http://coordinator.example.test:8123', username: 'monitor', password: '테스트',
    });
    const probe = vi.fn<typeof fetch>().mockResolvedValue(coordinatorError(refusal('node-2'), refusal('192.0.2.3')));
    vi.stubGlobal('fetch', probe);

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status: 'critical', score: null });
    expect(result.reasons[0]).toEqual({ type: 'outage', shards: [2] });
    const authorization = new Headers(probe.mock.calls[0][1]?.headers).get('Authorization');
    expect(Buffer.from(authorization?.slice(6) ?? '', 'base64').toString('utf8')).toBe('monitor:테스트');
  });

  it('defers when some replicas are absent and the coordinator reports an authentication failure', async () => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources.slice(0, 1))
      .mockResolvedValueOnce(healthyDisks.slice(0, 1))
      .mockResolvedValueOnce(noReplicas.slice(0, 1))
      .mockResolvedValueOnce([{ endpoint: 1 }]));
    const mixed = coordinatorError(refusal('node-2'), 'Code: 516. Authentication failed (AUTHENTICATION_FAILED)');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mixed));

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status: 'pending', score: null });
    expect(result.reasons[0]).toMatchObject({ type: 'collection', issue: 'topology' });
  });

  it('preserves an observed core threshold when another endpoint cannot supply replication lag', async () => {
    connect(vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce([
        { ...hosts[0], replica_count: '1', lag: '1800' },
        { ...hosts[1], replica_count: '1', lag: null },
        noReplicas[2],
      ]));

    const result = await getClusterHealth('c1', 'u1');
    expect(result).toMatchObject({ status: 'critical', score: null });
    expect(result.reasons[0]).toMatchObject({ type: 'threshold', metric: 'replicationLag', value: 1800 });
  });

  it('reuses a fresh assessment only for the same user and credential generation', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas)
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(topology)
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas)
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce(topology)
      .mockResolvedValueOnce(healthyResources)
      .mockResolvedValueOnce(healthyDisks)
      .mockResolvedValueOnce(noReplicas);
    connect(query);

    const first = await getClusterHealth('c1', 'u1');
    expect(first.score).toBe(100);
    await expect(getClusterHealth('c1', 'u1')).resolves.toEqual(first);
    expect(query).toHaveBeenCalledTimes(5);

    await expect(getClusterHealth('c1', 'u2')).resolves.toMatchObject({
      score: null, status: 'pending', reasons: [{ type: 'collection', issue: 'permission' }, expect.anything(), expect.anything()],
    });
    credentialCache.invalidate('u1', 'c1');
    await expect(getClusterHealth('c1', 'u1')).resolves.toMatchObject({ score: 100 });
    expect(query).toHaveBeenCalledTimes(14);
  });
});
