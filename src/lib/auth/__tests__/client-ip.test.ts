import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTrustedClientIp } from '../client-ip';

afterEach(() => vi.unstubAllEnvs());

describe('getTrustedClientIp', () => {
  it('defaults to unknown even when IP headers are present', () => {
    vi.stubEnv('BORZOI_TRUST_PROXY_CLIENT_IP', undefined);
    expect(getTrustedClientIp(new Headers({
      'X-Forwarded-For': '192.0.2.15',
      'X-Borzoi-Client-IP': '192.0.2.20',
    }))).toBeNull();
  });

  it('reads a single normalized IP from the trusted proxy header', () => {
    vi.stubEnv('BORZOI_TRUST_PROXY_CLIENT_IP', 'true');
    expect(getTrustedClientIp(new Headers({
      'X-Forwarded-For': '192.0.2.15',
      'X-Borzoi-Client-IP': '2001:0DB8::0020',
    }))).toBe('2001:db8::20');
    expect(getTrustedClientIp(new Headers({
      'X-Borzoi-Client-IP': '192.0.2.20, 192.0.2.21',
    }))).toBeNull();
  });
});
