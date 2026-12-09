import { ClickHouseError } from '@clickhouse/client';
import { credentialCache } from '@/lib/cache/credential-cache';
import { metricsCache } from '@/lib/cache/metrics-cache';
import { createClickHouseClient, resolveCredentials, type UnifiedClickHouseClient } from '@/lib/clickhouse';
import {
  healthDisksQuery,
  healthEndpointsProbe,
  healthReplicationQuery,
  healthResourcesQuery,
  healthStrictProbe,
  healthTopologyQuery,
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

const CACHE_FIELD = 'clusterHealth';
const pendingHealth = new Map<string, Promise<ClusterHealth>>();

type TopologyRow = {
  cluster: string;
  shard_num: number;
  replica_num: number;
  host_name: string;
  host_address: string;
  port: number;
  is_local: number;
};

type EndpointRow = { endpoint: number };
type HostRow = EndpointRow & { host: string };
type ResourcesRow = HostRow & { idle: number | null; resident: number | null; total: number | null };
type DiskRow = HostRow & { disk: string | null; used: number | null };
type ReplicaRow = HostRow & { replica_count: string | number | null; lag: string | number | null };
type QueryResult<T> = { rows: T[]; issue?: HealthCollectionIssue };

function classifyQueryError(error: unknown): HealthCollectionIssue {
  if (!(error instanceof ClickHouseError)) return 'connection';
  const type = error.type ?? '';
  if (['ACCESS_DENIED', 'AUTHENTICATION_FAILED', 'UNKNOWN_USER', 'WRONG_PASSWORD'].includes(type)) {
    return 'permission';
  }
  if (['NETWORK_ERROR', 'SOCKET_TIMEOUT', 'ALL_CONNECTION_TRIES_FAILED'].includes(type)) {
    return 'connection';
  }
  return 'query';
}

async function read<T>(client: UnifiedClickHouseClient, query: string, cluster?: string): Promise<QueryResult<T>> {
  try {
    const rows = await client.query<T>({
      query,
      query_params: cluster ? { cluster } : undefined,
      clickhouse_settings: { wait_end_of_query: 1 },
    });
    return { rows };
  } catch (error) {
    return { rows: [], issue: classifyQueryError(error) };
  }
}

function selectTopology(rows: TopologyRow[]): TopologyRow[] | null {
  const clusters = groupBy(rows, (row) => row.cluster);
  const local = [...clusters.values()].filter((replicas) => replicas.some((row) => row.is_local === 1));
  // Prefer the widest topology containing the configured coordinator. The query sorts
  // cluster names for a stable tie-break, including servers with a built-in single-node cluster.
  return local.sort((a, b) => b.length - a.length)[0] ?? (rows.length === 0 ? [] : null);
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
    if (idle === null || idle > 1) validCpu = false;
    else idleTotal += idle;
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

function addressWithPort(host: string, port: number): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
}

async function confirmUnavailableShards(
  client: UnifiedClickHouseClient,
  clusterId: string,
  userId: string,
  topology: TopologyRow[],
): Promise<number[]> {
  const cluster = topology[0].cluster;
  const reachable = await read<EndpointRow>(client, healthEndpointsProbe, cluster);
  if (reachable.issue) return [];

  const live = endpoints(reachable, topology.length);
  const reachableShards = new Set(topology.filter((_, index) => live.has(index + 1)).map((row) => row.shard_num));
  const unavailableShards = groupBy(
    topology.filter((row) => !reachableShards.has(row.shard_num)),
    (row) => row.shard_num,
  );
  if (!unavailableShards.size) return [];

  try {
    const credential = credentialCache.get(userId, clusterId) ?? await resolveCredentials(clusterId, userId);
    if (!credential) return [];
    const url = new URL(credential.clusterUrl);
    url.searchParams.set('param_cluster', cluster);
    url.searchParams.set('wait_end_of_query', '1');
    const authorization = 'Basic ' + Buffer.from(`${credential.username}:${credential.password}`, 'utf8').toString('base64');
    // The standard client retains only the last nested exception. Read the coordinator's
    // error directly here to verify that every member of the affected shard refused a connection.
    const response = await fetch(url, {
      method: 'POST',
      body: healthStrictProbe,
      cache: 'no-store',
      headers: { Authorization: authorization },
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
    });
    if (response.headers.get('X-ClickHouse-Exception-Code') !== '279') {
      await response.body?.cancel();
      return [];
    }
    const message = await response.text();
    if (!message.includes('(ALL_CONNECTION_TRIES_FAILED)')) return [];
    const refused = new Set(Array.from(
      message.matchAll(/^Code: 210\. DB::NetException: Connection refused \(([^)\r\n]+)\)\. \(NETWORK_ERROR\)/gm),
      (match) => match[1],
    ));
    return [...unavailableShards]
      .filter(([, replicas]) => replicas.every((row) =>
        [row.host_name, row.host_address].some((host) => host && refused.has(addressWithPort(host, row.port)))))
      .map(([shard]) => shard);
  } catch {
    return [];
  }
}

async function collectHealth(
  client: UnifiedClickHouseClient,
  clusterId: string,
  userId: string,
  topology: TopologyRow[],
): Promise<ClusterHealthSnapshot> {
  const observedAt = Date.now();
  const distributed = topology.length > 1;
  const cluster = distributed ? topology[0].cluster : undefined;
  const expected = distributed ? topology.length : 1;
  const [resources, disks, replicas] = await Promise.all([
    read<ResourcesRow>(client, healthResourcesQuery(distributed), cluster),
    read<DiskRow>(client, healthDisksQuery(distributed), cluster),
    read<ReplicaRow>(client, healthReplicationQuery(distributed), cluster),
  ]);
  const incomplete = [resources, disks, replicas].some((result) => !hasFullCoverage<EndpointRow>(result, expected));
  const disk = getDisk(disks, expected);
  const replication = getReplication(replicas, expected);
  let collectionIssue: HealthCollectionIssue | undefined = disk.missingDisk || replication.missingLag ? 'missing' : undefined;
  if (incomplete) collectionIssue = resources.issue ?? disks.issue ?? replicas.issue ?? 'topology';
  const unavailableShards = distributed && incomplete
    ? await confirmUnavailableShards(client, clusterId, userId, topology)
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
  const client = await createClickHouseClient(clusterId, userId);
  if (!client) return pendingClusterHealth('connection');

  try {
    const result = await read<TopologyRow>(client, healthTopologyQuery);
    if (result.issue) return pendingClusterHealth(result.issue);
    const topology = selectTopology(result.rows);
    if (!topology) return pendingClusterHealth('topology');
    if (credentialCache.generation !== generation) return pendingClusterHealth('permission');

    const scope = `${clusterId}:user:${userId}:health:${generation}:${JSON.stringify(topology)}`;
    if (!refresh) {
      const cached = metricsCache.get<ClusterHealth>(scope, CACHE_FIELD);
      if (cached?.observedAt != null && Date.now() - cached.observedAt < CLUSTER_HEALTH_TTL_MS) return cached;
    }

    const pending = pendingHealth.get(scope);
    if (pending) return await pending;
    const request = (async () => {
      const snapshot = await collectHealth(client, clusterId, userId, topology);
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
