const connectionSettings = 'connect_timeout_with_failover_ms = 500, connections_with_failover_max_tries = 1, receive_timeout = 3, max_execution_time = 5';
const allowIncomplete = `SETTINGS skip_unavailable_shards = 1, ${connectionSettings}`;

export const healthTopologyQuery = `
  SELECT cluster, shard_num, replica_num, host_name, host_address, port, is_local
  FROM system.clusters
  ORDER BY cluster, shard_num, replica_num
  SETTINGS max_execution_time = 5
`;

// clusterAllReplicas assigns a distinct virtual shard number to every endpoint.
// The view makes each endpoint return a row even when its local table is empty.
function forHealthEndpoints(distributed: boolean, query: string) {
  return distributed
    ? `SELECT _shard_num AS endpoint, * FROM clusterAllReplicas({cluster:String}, view(${query})) ${allowIncomplete}`
    : `SELECT 1 AS endpoint, * FROM (${query}) SETTINGS max_execution_time = 5`;
}

export function healthResourcesQuery(distributed: boolean) {
  return forHealthEndpoints(distributed, `
    SELECT hostName() AS host,
      avgOrNullIf(value, startsWith(metric, 'OSIdleTimeCPU')) AS idle,
      maxOrNullIf(value, metric = 'MemoryResident') AS resident,
      maxOrNullIf(value, metric = 'OSMemoryTotal') AS total
    FROM system.asynchronous_metrics
    WHERE startsWith(metric, 'OSIdleTimeCPU') OR metric IN ('MemoryResident', 'OSMemoryTotal')
  `);
}

export function healthDisksQuery(distributed: boolean) {
  return forHealthEndpoints(distributed, `
    SELECT hostName() AS host,
      argMaxOrNull(eligible.name, tuple(used_percent, eligible.name)) AS disk,
      maxOrNull(used_percent) AS used
    FROM (
      SELECT name,
        100.0 * (toFloat64(total_space) - toFloat64(unreserved_space)) / toFloat64(total_space) AS used_percent
      FROM system.disks
      WHERE total_space > 0 AND total_space < 18446744073709551615
        AND is_broken = 0 AND is_read_only = 0 AND unreserved_space <= total_space
    ) AS eligible
    INNER JOIN (SELECT DISTINCT arrayJoin(disks) AS name FROM system.storage_policies) AS policy
      ON eligible.name = policy.name
  `);
}

export function healthReplicationQuery(distributed: boolean) {
  // system.replicas hides tables that the current user cannot see. These node-wide
  // metrics distinguish an observed zero from an empty, permission-filtered table list.
  return forHealthEndpoints(distributed, `
    SELECT hostName() AS host,
      maxOrNullIf(value, metric = 'AttachedReplicatedTable') AS replica_count,
      maxOrNullIf(value, metric = 'ReplicasMaxAbsoluteDelay') AS lag
    FROM (
      SELECT metric, toFloat64(value) AS value FROM system.metrics WHERE metric = 'AttachedReplicatedTable'
      UNION ALL
      SELECT metric, value FROM system.asynchronous_metrics WHERE metric = 'ReplicasMaxAbsoluteDelay'
    )
  `);
}

export const healthEndpointsProbe = `
  SELECT _shard_num AS endpoint FROM clusterAllReplicas({cluster:String}, system.one) ${allowIncomplete}
`;

export const healthStrictProbe = `
  SELECT count() FROM cluster({cluster:String}, system.one)
  SETTINGS skip_unavailable_shards = 0, ${connectionSettings}
`;
