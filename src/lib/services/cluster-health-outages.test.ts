// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmUnavailableShards, type HealthTopologyRow } from './cluster-health-outages';

const credential = { clusterUrl: 'http://coordinator.example.test:8123', username: 'monitor', password: '테스트' };
const signal = new AbortController().signal;

function endpoint(shard: number, weight: number, replica: number, host: string, port: number): HealthTopologyRow {
  return {
    cluster: 'queries',
    shard_num: shard,
    shard_weight: weight,
    replica_num: replica,
    host_name: `node-${port}`,
    host_address: host,
    port,
    is_local: 0,
  };
}

const topology = [
  endpoint(1, 2, 1, '192.0.2.1', 9011),
  endpoint(1, 2, 2, '192.0.2.2', 9012),
  endpoint(2, 1, 1, '192.0.2.3', 9021),
  endpoint(3, 3, 1, '2001:db8::4', 9031),
  endpoint(3, 3, 2, '2001:db8::5', 9032),
];

function refusal(address: string) {
  return `Code: 210. DB::NetException: Connection refused (${address}). (NETWORK_ERROR) (version 25.8.33.6 (official build))`;
}

function allConnectionsFailed(...lines: string[]) {
  return [
    'Code: 279. DB::NetException: All connection tries failed. Log:',
    '',
    ...lines,
    '',
    '. (ALL_CONNECTION_TRIES_FAILED) (version 25.8.33.6 (official build))',
  ].join('\n');
}

function noRemoteShardAvailable(...failures: string[]) {
  return [
    'Code: 519. DB::NetException: All attempts to get table structure failed. Log:',
    '',
    ...failures,
    '',
    '. (NO_REMOTE_SHARD_AVAILABLE) (version 25.8.33.6 (official build))',
  ].join('\n');
}

function response(code: string, body: string) {
  return new Response(body, { status: 500, headers: { 'X-ClickHouse-Exception-Code': code } });
}

const shardOneRefused = allConnectionsFailed(refusal('node-9011:9011'), refusal('192.0.2.2:9012'));
const shardThreeRefused = allConnectionsFailed(refusal('[2001:db8::4]:9031'), refusal('[2001:db8::5]:9032'));

afterEach(() => vi.unstubAllGlobals());

describe('shard outage confirmation', () => {
  it('isolates simultaneous outages using weighted slots through the same coordinator and account', async () => {
    const fetchProbe = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response('279', shardOneRefused))
      .mockResolvedValueOnce(response('279', shardThreeRefused));
    vi.stubGlobal('fetch', fetchProbe);

    await expect(confirmUnavailableShards(credential, [...topology].reverse(), [3, 1], signal)).resolves.toEqual([1, 3]);

    const urls = fetchProbe.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map((url) => url.searchParams.get('param_slot'))).toEqual(['0', '3']);
    for (const url of urls) {
      expect(url.origin).toBe(credential.clusterUrl);
      expect(url.searchParams.get('param_cluster')).toBe('queries');
      expect(url.searchParams.get('wait_end_of_query')).toBe('1');
    }
    for (const [, request] of fetchProbe.mock.calls) {
      const authorization = new Headers(request?.headers).get('Authorization');
      expect(Buffer.from(authorization?.slice(6) ?? '', 'base64').toString('utf8')).toBe('monitor:테스트');
      expect(request?.body).toContain('force_optimize_skip_unused_shards = 1');
      expect(request?.body).toContain('skip_unavailable_shards = 0');
    }
  });

  it('uses complete nested failures when no remote shard can serve the table schema', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () => response('519', noRemoteShardAvailable(
      shardOneRefused,
      allConnectionsFailed(refusal('192.0.2.3:9021')),
      shardThreeRefused,
    ))));

    await expect(confirmUnavailableShards(credential, topology, [1, 2, 3], signal)).resolves.toEqual([1, 2, 3]);
  });

  it.each(['164', '452', '472'])('tries the account profile once after setting rejection %s', async (code) => {
    const fetchProbe = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(code, 'Setting optimize_skip_unused_shards cannot be changed'))
      .mockResolvedValueOnce(response('519', noRemoteShardAvailable(shardOneRefused)));
    vi.stubGlobal('fetch', fetchProbe);

    await expect(confirmUnavailableShards(credential, topology, [1], signal)).resolves.toEqual([1]);

    expect(fetchProbe).toHaveBeenCalledTimes(2);
    const [url, request] = fetchProbe.mock.calls[1];
    expect(new URL(String(url)).searchParams.has('param_slot')).toBe(false);
    expect(request?.body).toBe('SELECT count() FROM cluster({cluster:String}, system.one)');
  });

  it('requires explicit refusals after an account falls back to its profile', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response('164', 'Cannot modify setting in readonly mode'))
      .mockResolvedValueOnce(response('519', noRemoteShardAvailable())));

    await expect(confirmUnavailableShards(credential, topology, [1], signal)).resolves.toEqual([]);
  });

  it('keeps refusals separate and ignores incomplete, mixed and unconfigured evidence', async () => {
    const mixedShardOne = allConnectionsFailed(
      refusal('node-9011:9011'),
      refusal('192.0.2.2:9012'),
      'Code: 516. DB::Exception: Authentication failed. (AUTHENTICATION_FAILED)',
    );
    const otherEndpoint = allConnectionsFailed(refusal('192.0.2.80:9021'));
    const partialShardThree = allConnectionsFailed(refusal('[2001:db8::4]:9031'));
    const fetchProbe = vi.fn<typeof fetch>()
      .mockImplementation(async () => response('519', noRemoteShardAvailable(
        mixedShardOne,
        otherEndpoint,
        partialShardThree,
        allConnectionsFailed(refusal('[2001:db8::5]:9032')),
      )));
    vi.stubGlobal('fetch', fetchProbe);

    await expect(confirmUnavailableShards(credential, topology, [1, 2, 3], signal)).resolves.toEqual([]);
  });

  it('still confirms a complete refusal group when a different shard has a DNS error', async () => {
    const dnsFailed = allConnectionsFailed(
      'Code: 198. DB::NetException: Not found address of host: missing.example.test. (DNS_ERROR)',
    );
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () =>
      response('519', noRemoteShardAvailable(dnsFailed, shardThreeRefused))));

    await expect(confirmUnavailableShards(credential, topology, [1, 3], signal)).resolves.toEqual([3]);
  });

  it('limits concurrent coordinator probes when many shards lack telemetry', async () => {
    const missing = Array.from({ length: 9 }, (_, index) => endpoint(
      index + 1, 1, 1, `192.0.2.${index + 1}`, 9000,
    ));
    let active = 0;
    let peak = 0;
    const fetchProbe = vi.fn<typeof fetch>().mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return new Response('0');
    });
    vi.stubGlobal('fetch', fetchProbe);

    await expect(confirmUnavailableShards(credential, missing, missing.map((row) => row.shard_num), signal))
      .resolves.toEqual([]);
    expect(fetchProbe).toHaveBeenCalledTimes(9);
    expect(peak).toBe(4);
  });

  it('uses an aggregate strict probe for a shard with no weighted slot', async () => {
    const noSlot = topology.map((row) => row.shard_num === 1 ? { ...row, shard_weight: 0 } : row);
    const fetchProbe = vi.fn<typeof fetch>().mockResolvedValueOnce(response('279', shardOneRefused));
    vi.stubGlobal('fetch', fetchProbe);

    await expect(confirmUnavailableShards(credential, noSlot, [1], signal)).resolves.toEqual([1]);

    const [url, request] = fetchProbe.mock.calls[0];
    expect(new URL(String(url)).searchParams.has('param_slot')).toBe(false);
    expect(request?.body).toContain('skip_unavailable_shards = 0');
  });
});
