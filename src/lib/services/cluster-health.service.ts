import { ClickHouseError } from '@clickhouse/client';
import { credentialCache } from '@/lib/cache/credential-cache';
import { metricsCache } from '@/lib/cache/metrics-cache';
import { createClickHouseClient, resolveCredentials, type UnifiedClickHouseClient } from '@/lib/clickhouse';
import {
  healthDisksQuery,
  healthEndpointsProbe,
  healthReplicationQuery,
  healthResourcesQuery,
  healthTopologyQuery,
  type ClusterHealthQuery,
} from '@/lib/clickhouse/queries/cluster-health';
import {
  CLUSTER_HEALTH_TTL_MS,
  evaluateClusterHealth,
  pendingClusterHealth,
  type ClusterHealth,
  type ClusterHealthSnapshot,
  type HealthCollectionIssue,
  type HealthObservation,
} from '@/lib/metrics/cluster-health';
import { prisma } from '@/lib/prisma';
import {
  confirmUnavailableShards,
  isHealthSettingRejection,
  type HealthTopologyRow as TopologyRow,
} from './cluster-health-outages';

const CACHE_FIELD = 'clusterHealth';
const HEALTH_COLLECTION_TIMEOUT_MS = 20_000;
const pendingHealth = new Map<string, Promise<ClusterHealth>>();

type EndpointRow = { endpoint: number };
type HostRow = EndpointRow & { host: string };
type ResourcesRow = HostRow & { idle: number | null; resident: number | null; total: number | null };
type DiskRow = HostRow & { disk: string | null; used: number | null };
type ReplicaRow = HostRow & { replica_count: string | number | null; lag: string | number | null };
type QueryResult<T> = { rows: T[]; issue?: HealthCollectionIssue };

function classifyQueryError(error: unknown): HealthCollectionIssue {
  if (!(error instanceof ClickHouseError)) return 'connection';
  // The driver may retain the innermost exception type from a distributed error.
  if (error.code === '279' || error.code === '519') return 'connection';
  const type = error.type ?? '';
  if (['ACCESS_DENIED', 'AUTHENTICATION_FAILED', 'UNKNOWN_USER', 'WRONG_PASSWORD'].includes(type)) {
    return 'permission';
  }
  if (['NETWORK_ERROR', 'SOCKET_TIMEOUT', 'ALL_CONNECTION_TRIES_FAILED', 'NO_REMOTE_SHARD_AVAILABLE'].includes(type)) {
    return 'connection';
  }
  return 'query';
}

async function read<T>(
  client: UnifiedClickHouseClient,
  signal: AbortSignal,
  query: ClusterHealthQuery,
  cluster?: string,
): Promise<QueryResult<T>> {
  const run = (sql: string) => client.query<T>({
    query: sql,
    query_params: cluster === undefined ? undefined : { cluster },
    clickhouse_settings: { wait_end_of_query: 1 },
    abort_signal: signal,
  });
  try {
    signal.throwIfAborted();
    const rows = await run(query.sql).catch((error: unknown) => {
      if (!signal.aborted && query.profileSql && error instanceof ClickHouseError &&
          isHealthSettingRejection(error.type ?? '')) {
        return run(query.profileSql);
      }
      throw error;
    });
    signal.throwIfAborted();
    return { rows };
  } catch (error) {
    return { rows: [], issue: signal.aborted ? 'timeout' : classifyQueryError(error) };
  }
}

function selectTopology(rows: TopologyRow[], configuredName: string | null, registeredName: string): TopologyRow[] | null {
  const clusters = groupBy(rows, (row) => row.cluster);
  if (configuredName !== null) return clusters.get(configuredName) ?? null;

  const localDefault = clusters.get('default');
  if (clusters.size > 1 && localDefault?.length === 1 && localDefault[0].is_local === 1) {
    clusters.delete('default');
  }
  if (clusters.size > 1) {
    // The dashboard hides the " Cluster" suffix used by some connection names.
    return clusters.get(registeredName) ?? clusters.get(registeredName.replace(/ Cluster$/, '')) ?? null;
  }
  return clusters.values().next().value ?? [];
}

function groupBy<Key>(rows: TopologyRow[], keyOf: (row: TopologyRow) => Key): Map<Key, TopologyRow[]> {
  const groups = new Map<Key, TopologyRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function endpoints<T extends EndpointRow>(result: QueryResult<T>, expected: number) {
  return new Set(result.rows.map((row) => row.endpoint).filter((id) =>
    Number.isInteger(id) && id >= 1 && id <= expected));
}

function hasFullCoverage<T extends EndpointRow>(result: QueryResult<T>, expected: number) {
  return !result.issue && result.rows.length === expected && endpoints(result, expected).size === expected;
}

function unavailable(issue: HealthCollectionIssue = 'missing'): HealthObservation {
  return { state: 'unavailable', issue };
}

function readNumber(value: string | number | null): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function getResources(result: QueryResult<ResourcesRow>, expected: number) {
  if (!hasFullCoverage(result, expected)) {
    const missing = unavailable(result.issue ?? 'topology');
    return { cpu: missing, memory: missing };
  }

  let idleTotal = 0;
  let residentTotal = 0;
  let memoryTotal = 0;
  let validCpu = true;
  let validMemory = true;
  for (const row of result.rows) {
    const idle = readNumber(row.idle);
    const resident = readNumber(row.resident);
    const total = readNumber(row.total);
    // ClickHouse can report more than 100% idle when sampling CPU ticks over elapsed time.
    if (idle === null) validCpu = false;
    else idleTotal += Math.min(idle, 1);
    if (resident === null || total === null || total <= 0) validMemory = false;
    else {
      residentTotal += resident;
      memoryTotal += total;
    }
  }

  const cpu: HealthObservation = validCpu
    ? { state: 'observed', value: 100 * (1 - idleTotal / expected) }
    : unavailable();
  const memory: HealthObservation = validMemory
    ? { state: 'observed', value: 100 * residentTotal / memoryTotal }
    : unavailable();
  return { cpu, memory };
}

function getDisk(result: QueryResult<DiskRow>, expected: number): {
  observation: HealthObservation;
  missingDisk: boolean;
} {
  let worst: (Pick<DiskRow, 'host'> & { disk: string; value: number }) | undefined;
  const observedEndpoints = new Set<number>();
  for (const row of result.rows) {
    const value = readNumber(row.used);
    if (Number.isInteger(row.endpoint) && row.endpoint >= 1 && row.endpoint <= expected &&
        row.disk && value !== null && value <= 100) {
      observedEndpoints.add(row.endpoint);
      if (!worst || value > worst.value) worst = { value, host: row.host, disk: row.disk };
    }
  }
  return {
    observation: worst ? { state: 'observed', ...worst } : unavailable(result.issue),
    missingDisk: observedEndpoints.size !== expected,
  };
}

function getReplication(result: QueryResult<ReplicaRow>, expected: number): {
  observation: HealthObservation;
  missingLag: boolean;
} {
  let worst: { value: number; host: string } | undefined;
  let allWithoutReplicas = hasFullCoverage(result, expected);
  let missingLag = false;
  for (const row of result.rows) {
    if (!Number.isInteger(row.endpoint) || row.endpoint < 1 || row.endpoint > expected) continue;
    const count = readNumber(row.replica_count);
    if (count === 0) continue;
    allWithoutReplicas = false;
    const value = readNumber(row.lag);
    if (count === null || value === null) {
      missingLag = true;
    } else if (!worst || value > worst.value) {
      worst = { value, host: row.host };
    }
  }
  if (allWithoutReplicas) return { observation: { state: 'not-applicable' }, missingLag: false };
  return {
    observation: worst ? { state: 'observed', ...worst } : unavailable(result.issue),
    missingLag,
  };
}

async function findUnavailableShards(
  client: UnifiedClickHouseClient,
  clusterId: string,
  userId: string,
  topology: TopologyRow[],
  topologyEndpoints: TopologyRow[][],
  signal: AbortSignal,
): Promise<number[]> {
  const cluster = topology[0].cluster;
  const reachable = await read<EndpointRow>(client, signal, healthEndpointsProbe, cluster);
  // An entirely remote topology can fail during table structure discovery (519).
  // In that case use the configured membership and look for explicit refusals.
  if (reachable.issue && reachable.issue !== 'connection') return [];
  const live = endpoints(reachable, topologyEndpoints.length);
  const candidates = new Set(topology.map((row) => row.shard_num));
  for (const [index, replicas] of topologyEndpoints.entries()) {
    if (live.has(index + 1)) {
      for (const replica of replicas) candidates.delete(replica.shard_num);
    }
  }
  if (!candidates.size || signal.aborted) return [];

  try {
    const credential = credentialCache.get(userId, clusterId) ?? await resolveCredentials(clusterId, userId);
    if (!credential) return [];
    return await confirmUnavailableShards(credential, topology, [...candidates], signal);
  } catch {
    return [];
  }
}

async function collectHealth(
  client: UnifiedClickHouseClient,
  clusterId: string,
  userId: string,
  topology: TopologyRow[],
  signal: AbortSignal,
): Promise<ClusterHealthSnapshot> {
  const observedAt = Date.now();
  const distributed = topology.length > 1 || (topology.length === 1 && topology[0].is_local !== 1);
  const cluster = distributed ? topology[0].cluster : undefined;
  // clusterAllReplicas numbers virtual shards in replica order, deduplicating host/port.
  const topologyEndpoints = [...groupBy(topology, (row) => JSON.stringify([row.host_name, row.port])).values()];
  const expected = distributed ? topologyEndpoints.length : 1;
  const [resources, disks, replicas] = await Promise.all([
    read<ResourcesRow>(client, signal, healthResourcesQuery(distributed), cluster),
    read<DiskRow>(client, signal, healthDisksQuery(distributed), cluster),
    read<ReplicaRow>(client, signal, healthReplicationQuery(distributed), cluster),
  ]);
  const incomplete = [resources, disks, replicas].some((result) => !hasFullCoverage<EndpointRow>(result, expected));
  const disk = getDisk(disks, expected);
  const replication = getReplication(replicas, expected);
  let collectionIssue: HealthCollectionIssue | undefined = disk.missingDisk || replication.missingLag ? 'missing' : undefined;
  if (incomplete) collectionIssue = resources.issue ?? disks.issue ?? replicas.issue ?? 'topology';
  const unavailableShards = distributed && incomplete
    ? await findUnavailableShards(client, clusterId, userId, topology, topologyEndpoints, signal)
    : [];
  return {
    observedAt,
    collectionIssue,
    unavailableShards,
    metrics: {
      ...getResources(resources, expected),
      disk: disk.observation,
      replicationLag: replication.observation,
    },
  };
}

export async function getClusterHealth(clusterId: string, userId: string, refresh = false): Promise<ClusterHealth> {
  const generation = credentialCache.generation;
  const signal = AbortSignal.timeout(HEALTH_COLLECTION_TIMEOUT_MS);
  const client = await createClickHouseClient(clusterId, userId);
  if (!client) return pendingClusterHealth('connection');

  try {
    const [result, configuredCluster] = await Promise.all([
      read<TopologyRow>(client, signal, healthTopologyQuery),
      prisma.cluster.findUnique({ where: { id: clusterId }, select: { name: true, healthClusterName: true } }),
    ]);
    if (result.issue) return pendingClusterHealth(result.issue);
    if (!configuredCluster) return pendingClusterHealth('topology');
    const topology = selectTopology(result.rows, configuredCluster.healthClusterName, configuredCluster.name);
    if (!topology) return pendingClusterHealth('topology-selection');
    if (credentialCache.generation !== generation) return pendingClusterHealth('permission');

    const scope = `${clusterId}:user:${userId}:health:${generation}:${JSON.stringify(topology)}`;
    if (!refresh) {
      const cached = metricsCache.get<ClusterHealth>(scope, CACHE_FIELD);
      if (cached?.observedAt != null && Date.now() - cached.observedAt < CLUSTER_HEALTH_TTL_MS) return cached;
    }

    const pending = pendingHealth.get(scope);
    if (pending) return await pending;
    const request = (async () => {
      const snapshot = await collectHealth(client, clusterId, userId, topology, signal);
      if (credentialCache.generation !== generation) return pendingClusterHealth('permission');
      const health = evaluateClusterHealth(snapshot, Date.now());
      if (health.observedAt !== null) metricsCache.set(scope, CACHE_FIELD, health, CLUSTER_HEALTH_TTL_MS / 1000);
      return health;
    })().finally(() => pendingHealth.delete(scope));
    pendingHealth.set(scope, request);
    return await request;
  } finally {
    await client.close();
  }
}
