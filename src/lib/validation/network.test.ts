import { describe, expect, it } from 'vitest';
import { isPrivateOrReservedIp } from './network';

describe('Webhook address policy', () => {
  it.each(['127.0.0.1', '192.0.2.8', '::1', '0:0:0:0:0:0:0:1', '::ffff:192.0.2.8', '2001:db8::8'])(
    'blocks non-public address %s',
    (address) => expect(isPrivateOrReservedIp(address)).toBe(true),
  );

  it.each(['1.1.1.1', '2606:4700::1111'])('allows public address %s', (address) => {
    expect(isPrivateOrReservedIp(address)).toBe(false);
  });
});
