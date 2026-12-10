export const CLUSTER_HEALTH_TTL_MS = 60_000;

export const CLUSTER_HEALTH_RULES = {
  disk: { weight: 40, warning: 85, severe: 95, critical: 98 },
  replicationLag: { weight: 30, warning: 60, severe: 300, critical: 1800 },
  cpu: { weight: 15, warning: 80, severe: 95, critical: null },
  memory: { weight: 15, warning: 80, severe: 95, critical: null },
} as const;

export type HealthMetric = keyof typeof CLUSTER_HEALTH_RULES;
export type HealthStatus = 'healthy' | 'warning' | 'critical' | 'pending';
export type HealthCollectionIssue = 'permission' | 'connection' | 'topology' | 'topology-selection' | 'missing' | 'stale' | 'query' | 'timeout';

export type HealthObservation =
  | { state: 'observed'; value: number; host?: string; disk?: string }
  | { state: 'not-applicable' }
  | { state: 'unavailable'; issue: HealthCollectionIssue };

export type HealthMetricResult = HealthObservation & { metric: HealthMetric; deduction: number | null };

export type ClusterHealthReason =
  | { type: 'outage'; shards: number[] }
  | { type: 'threshold' | 'deduction'; metric: HealthMetric; value: number; threshold: number; host?: string; disk?: string }
  | { type: 'collection'; issue: HealthCollectionIssue; metric?: HealthMetric };

export interface ClusterHealth {
  status: HealthStatus;
  score: number | null;
  observedAt: number | null;
  metrics: HealthMetricResult[];
  reasons: ClusterHealthReason[];
}

export interface ClusterHealthResponse extends ClusterHealth {
  validForMs: number;
}

export interface ClusterHealthSnapshot {
  observedAt: number;
  metrics: Record<HealthMetric, HealthObservation>;
  unavailableShards: number[];
  collectionIssue?: HealthCollectionIssue;
}

export function pendingClusterHealth(issue: HealthCollectionIssue): ClusterHealth {
  return {
    status: 'pending',
    score: null,
    observedAt: null,
    metrics: [],
    reasons: [{ type: 'collection', issue }],
  };
}

export function getHealthStatusForScore(score: number): Exclude<HealthStatus, 'pending'> {
  if (score < 60) return 'critical';
  return score >= 90 ? 'healthy' : 'warning';
}

export function evaluateClusterHealth(snapshot: ClusterHealthSnapshot, now: number): ClusterHealth {
  if (now - snapshot.observedAt >= CLUSTER_HEALTH_TTL_MS) {
    return pendingClusterHealth('stale');
  }

  const metricNames = Object.keys(CLUSTER_HEALTH_RULES) as HealthMetric[];
  const metrics: HealthMetricResult[] = [];
  const criticalReasons: ClusterHealthReason[] = [];
  const collectionReasons: ClusterHealthReason[] = [];
  const deductions: Array<{ points: number; reason: ClusterHealthReason }> = [];

  if (snapshot.unavailableShards.length) {
    criticalReasons.push({ type: 'outage', shards: snapshot.unavailableShards });
  }
  if (snapshot.collectionIssue) {
    collectionReasons.push({ type: 'collection', issue: snapshot.collectionIssue });
  }

  for (const metric of metricNames) {
    const observation = snapshot.metrics[metric];
    const rule = CLUSTER_HEALTH_RULES[metric];
    if (observation.state === 'not-applicable' && metric === 'replicationLag') {
      metrics.push({ metric, ...observation, deduction: 0 });
      continue;
    }
    if (observation.state !== 'observed' || !Number.isFinite(observation.value) || observation.value < 0) {
      const issue = observation.state === 'unavailable' ? observation.issue : 'missing';
      metrics.push({ metric, state: 'unavailable', issue, deduction: null });
      collectionReasons.push({ type: 'collection', issue, metric });
      continue;
    }

    const { value, host, disk } = observation;
    const threshold = value >= rule.severe ? rule.severe : rule.warning;
    const deduction = value >= threshold
      ? (threshold === rule.severe ? rule.weight : rule.weight / 2)
      : 0;
    metrics.push({ metric, ...observation, deduction });

    if (rule.critical !== null && value >= rule.critical) {
      criticalReasons.push({ type: 'threshold', metric, value, threshold: rule.critical, host, disk });
    } else if (deduction > 0) {
      deductions.push({ points: deduction, reason: { type: 'deduction', metric, value, threshold, host, disk } });
    }
  }

  const score = collectionReasons.length
    ? null
    : 100 - metrics.reduce((total, metric) => total + (metric.deduction ?? 0), 0);
  const status = criticalReasons.length ? 'critical' : score === null ? 'pending' : getHealthStatusForScore(score);

  return {
    status,
    score,
    observedAt: snapshot.observedAt,
    metrics,
    reasons: [
      ...criticalReasons,
      ...collectionReasons,
      ...deductions.sort((a, b) => b.points - a.points).map(({ reason }) => reason),
    ],
  };
}
