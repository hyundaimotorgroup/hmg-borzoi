import { afterEach, describe, expect, it, vi } from 'vitest';
import { notificationChannelSchema } from '../validation';
import { isAllowedWebhookProtocol } from '../webhook-protocol';

afterEach(() => vi.unstubAllEnvs());

describe('webhook protocol policy', () => {
  it.each([
    ['development', 'true', 'https:', true],
    ['development', 'true', 'http:', true],
    ['development', 'true', 'ftp:', false],
    ['development', 'false', 'http:', false],
    ['production', 'true', 'http:', false],
  ] as const)('uses the same policy for saving and delivery in %s with flag %s and protocol %s', (environment, flag, scheme, allowed) => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('ALERT_ALLOW_INSECURE_WEBHOOKS', flag);

    const parsed = notificationChannelSchema.safeParse({ type: 'webhook', url: `${scheme}//example.com/hook` });
    expect(parsed.success).toBe(allowed);
    expect(isAllowedWebhookProtocol(scheme)).toBe(allowed);
  });
});
