import type { CachedCredential } from '@/lib/cache/credential-cache';
import { healthConnectionSettings } from '@/lib/clickhouse/queries/cluster-health';

export type HealthTopologyRow = {
  cluster: string;
  shard_num: number;
  shard_weight: number;
  replica_num: number;
  host_name: string;
  host_address: string;
  port: number;
  is_local: number;
};

type ProbeFailure = { code: string; message: string };
type ShardProbe = { shard: number; replicas: HealthTopologyRow[]; slot: number | null };

const MAX_CONCURRENT_PROBES = 4;
const PROBE_TIMEOUT_MS = 7000;
const settingErrors = {
  '164': 'READONLY',
  '452': 'SETTING_CONSTRAINT_VIOLATION',
  '472': 'READONLY_SETTING',
} as const;

const aggregateProbe = 'SELECT count() FROM cluster({cluster:String}, system.one)';
const strictSettings = `skip_unavailable_shards = 0, ${healthConnectionSettings}`;
// A virtual _shard_num filter leaves every shard in the query plan. An explicit
// sharding key lets ClickHouse prune by its weighted slots before it reads rows.
const shardProbe = `
  SELECT count() FROM cluster({cluster:String}, system, one, toUInt64(dummy))
  WHERE toUInt64(dummy) = {slot:UInt64}
  SETTINGS optimize_skip_unused_shards = 1, force_optimize_skip_unused_shards = 1, ${strictSettings}
`;

export function isHealthSettingRejection(type: string): boolean {
  return Object.values(settingErrors).some((settingError) => settingError === type);
}

function buildProbes(topology: HealthTopologyRow[], candidates: Set<number>): ShardProbe[] {
  const shards = new Map<number, HealthTopologyRow[]>();
  for (const row of topology) {
    const replicas = shards.get(row.shard_num);
    if (replicas) replicas.push(row);
    else shards.set(row.shard_num, [row]);
  }

  let nextSlot = 0;
  const probes: ShardProbe[] = [];
  for (const [shard, replicas] of [...shards].sort(([left], [right]) => left - right)) {
    const weight = replicas[0].shard_weight;
    const validWeight = Number.isSafeInteger(weight) && weight >= 0 &&
      replicas.every((replica) => replica.shard_weight === weight);
    if (candidates.has(shard)) {
      const slot = validWeight && weight > 0 && Number.isSafeInteger(nextSlot) ? nextSlot : null;
      probes.push({ shard, slot, replicas });
    }
    nextSlot = validWeight ? nextSlot + weight : Infinity;
  }
  return probes;
}

async function readProbeFailure(
  credential: CachedCredential,
  cluster: string,
  query: string,
  signal: AbortSignal,
  slot?: number,
): Promise<ProbeFailure | null> {
  if (signal.aborted) return null;
  try {
    const url = new URL(credential.clusterUrl);
    url.searchParams.set('param_cluster', cluster);
    url.searchParams.set('wait_end_of_query', '1');
    if (slot !== undefined) url.searchParams.set('param_slot', String(slot));
    const authorization = 'Basic ' + Buffer.from(`${credential.username}:${credential.password}`, 'utf8').toString('base64');
    // The client error parser only retains one nested exception. The raw
    // coordinator response carries the evidence for each replica.
    const response = await fetch(url, {
      method: 'POST',
      body: query,
      cache: 'no-store',
      headers: { Authorization: authorization },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
    });
    const code = response.headers.get('X-ClickHouse-Exception-Code');
    if (response.ok || !code) {
      await response.body?.cancel();
      return null;
    }
    return { code, message: await response.text() };
  } catch {
    return null;
  }
}

function refusedByShard({ code, message }: ProbeFailure): Set<string>[] {
  if (code !== '279' && (code !== '519' || !message.includes('(NO_REMOTE_SHARD_AVAILABLE)'))) return [];

  const groups = message.matchAll(
    /^Code: 279\.[^\r\n]+\r?\n([\s\S]*?)^[^\r\n]*\(ALL_CONNECTION_TRIES_FAILED\)[^\r\n]*$/gm,
  );
  const refusal = /^Code: 210\. DB::NetException: Connection refused \(([^)]+)\)\. \(NETWORK_ERROR\)(?: \(version [^\r\n]*\))?$/;
  const refused: Set<string>[] = [];
  for (const [, group] of groups) {
    const lines = group.trim().split(/\r?\n/).filter(Boolean);
    const addresses = lines.map((line) => line.match(refusal)?.[1]);
    if (addresses.length && addresses.every((address): address is string => address !== undefined)) {
      refused.push(new Set(addresses));
    }
  }
  return refused;
}

function addressWithPort(host: string, port: number): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
}

function confirmFromFailure(failure: ProbeFailure, probes: ShardProbe[], confirmed: Set<number>) {
  const refusalGroups = refusedByShard(failure);
  if (!refusalGroups.length) return;
  for (const { shard, replicas } of probes) {
    const addresses = replicas.map((row) => [row.host_name, row.host_address]
      .filter(Boolean)
      .map((host) => addressWithPort(host, row.port)));
    const configured = new Set(addresses.flat());
    if (refusalGroups.some((refused) =>
      addresses.every((replica) => replica.some((address) => refused.has(address))) &&
      [...refused].every((address) => configured.has(address)),
    )) {
      confirmed.add(shard);
    }
  }
}

export async function confirmUnavailableShards(
  credential: CachedCredential,
  topology: HealthTopologyRow[],
  candidates: number[],
  signal: AbortSignal,
): Promise<number[]> {
  if (!topology.length || !candidates.length || signal.aborted) return [];
  const cluster = topology[0].cluster;
  const probes = buildProbes(topology, new Set(candidates));
  const confirmed = new Set<number>();
  let tryAggregate = probes.some(({ slot }) => slot === null);
  let useProfile = false;

  const targeted = probes.filter((probe): probe is ShardProbe & { slot: number } => probe.slot !== null);
  for (let index = 0; index < targeted.length && !signal.aborted && !useProfile; index += MAX_CONCURRENT_PROBES) {
    const batch = targeted.slice(index, index + MAX_CONCURRENT_PROBES);
    await Promise.all(batch.map(async (probe) => {
      if (confirmed.has(probe.shard)) return;
      const failure = await readProbeFailure(credential, cluster, shardProbe, signal, probe.slot);
      if (!failure) return;
      if (Object.hasOwn(settingErrors, failure.code)) {
        useProfile = true;
        return;
      }
      // Schema discovery runs before sharding-key pruning. A 519 shows which
      // replicas refused connections across every shard tried during discovery.
      confirmFromFailure(failure, failure.code === '519' ? probes : [probe], confirmed);
      if (failure.code === '507' || failure.code === '519') tryAggregate = true;
    }));
  }

  if ((tryAggregate || useProfile) && probes.some(({ shard }) => !confirmed.has(shard))) {
    const query = useProfile ? aggregateProbe : `${aggregateProbe} SETTINGS ${strictSettings}`;
    const failure = await readProbeFailure(credential, cluster, query, signal);
    if (failure) confirmFromFailure(failure, probes, confirmed);
  }
  return [...confirmed].sort((left, right) => left - right);
}
