import { describe, expect, it } from 'vitest';
import { evaluateClusterHealth, getHealthStatusForScore, type ClusterHealthSnapshot } from './cluster-health';

const observedAt = 1_000_000;

function snapshot(): ClusterHealthSnapshot {
  return {
    observedAt,
    unavailableShards: [],
    metrics: {
      disk: { state: 'observed', value: 20 },
      replicationLag: { state: 'observed', value: 0 },
      cpu: { state: 'observed', value: 20 },
      memory: { state: 'observed', value: 20 },
    },
  };
}

describe('cluster health scoring', () => {
  it.each([
    [59.99, 'critical'], [60, 'warning'], [89.99, 'warning'], [90, 'healthy'],
  ])('classifies the score boundary %s', (score, status) => {
    expect(getHealthStatusForScore(score)).toBe(status);
  });

  it.each([
    ['disk', 84.99, 100, 'healthy'],
    ['disk', 85, 80, 'warning'],
    ['disk', 94.99, 80, 'warning'],
    ['disk', 95, 60, 'warning'],
    ['disk', 97.99, 60, 'warning'],
    ['disk', 98, 60, 'critical'],
    ['replicationLag', 59, 100, 'healthy'],
    ['replicationLag', 60, 85, 'warning'],
    ['replicationLag', 299, 85, 'warning'],
    ['replicationLag', 300, 70, 'warning'],
    ['replicationLag', 1799, 70, 'warning'],
    ['replicationLag', 1800, 70, 'critical'],
    ['cpu', 79.99, 100, 'healthy'],
    ['cpu', 80, 92.5, 'healthy'],
    ['cpu', 94.99, 92.5, 'healthy'],
    ['cpu', 95, 85, 'warning'],
    ['memory', 79.99, 100, 'healthy'],
    ['memory', 80, 92.5, 'healthy'],
    ['memory', 94.99, 92.5, 'healthy'],
    ['memory', 95, 85, 'warning'],
  ] as const)('uses the agreed threshold for %s at %s', (metric, value, score, status) => {
    const observation = snapshot();
    observation.metrics[metric] = { state: 'observed', value };
    expect(evaluateClusterHealth(observation, observedAt)).toMatchObject({ score, status });
  });

  it('adds deductions across metrics', () => {
    const observation = snapshot();
    observation.metrics.disk = { state: 'observed', value: 95 };
    observation.metrics.cpu = { state: 'observed', value: 80 };
    expect(evaluateClusterHealth(observation, observedAt)).toMatchObject({ score: 52.5, status: 'critical' });
  });

  it('keeps the measured cause and reports Critical when another metric is missing', () => {
    const observation = snapshot();
    observation.metrics.cpu = { state: 'unavailable', issue: 'permission' };
    observation.metrics.disk = { state: 'observed', value: 98, host: 'host1', disk: 'default' };
    const health = evaluateClusterHealth(observation, observedAt);
    expect(health).toMatchObject({ status: 'critical', score: null });
    expect(health.reasons[0]).toEqual({
      type: 'threshold', metric: 'disk', value: 98, threshold: 98, host: 'host1', disk: 'default',
    });
  });

  it('prioritizes a confirmed outage with unavailable telemetry and rejects expired observations', () => {
    const observation = snapshot();
    observation.unavailableShards = [2];
    observation.collectionIssue = 'topology';
    expect(evaluateClusterHealth(observation, observedAt + 59_999)).toMatchObject({
      status: 'critical', score: null, reasons: [{ type: 'outage', shards: [2] }, { type: 'collection' }],
    });
    expect(evaluateClusterHealth(observation, observedAt + 60_000)).toMatchObject({
      status: 'pending', score: null, reasons: [{ type: 'collection', issue: 'stale' }],
    });
  });

  it('distinguishes absent replication from unavailable measurements', () => {
    const observation = snapshot();
    expect(evaluateClusterHealth(observation, observedAt)).toMatchObject({ score: 100, status: 'healthy' });
    observation.metrics.replicationLag = { state: 'not-applicable' };
    expect(evaluateClusterHealth(observation, observedAt)).toMatchObject({ score: 100, status: 'healthy' });
    observation.metrics.replicationLag = { state: 'unavailable', issue: 'permission' };
    expect(evaluateClusterHealth(observation, observedAt)).toMatchObject({
      score: null, status: 'pending', reasons: [{ type: 'collection', issue: 'permission', metric: 'replicationLag' }],
    });
  });
});
