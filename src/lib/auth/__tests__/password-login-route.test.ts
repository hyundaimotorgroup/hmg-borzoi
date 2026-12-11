// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  compare: vi.fn(),
  createSession: vi.fn(),
  delay: vi.fn(),
  prisma: {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    user: { findUnique: vi.fn() },
    auditLog: { create: vi.fn() },
  },
  setCookie: vi.fn(),
}));

vi.mock('bcrypt', () => ({ default: { hashSync: () => 'dummy-hash', compare: mocks.compare } }));
vi.mock('next/headers', () => ({ cookies: async () => ({ set: mocks.setCookie }) }));
vi.mock('node:timers/promises', () => ({ setTimeout: mocks.delay }));
vi.mock('@/lib/prisma', () => ({ prisma: mocks.prisma }));
vi.mock('@/lib/feature-flags', () => ({ isSsoEnabled: () => false, isSecureCookieRequired: () => false }));
vi.mock('@/lib/auth/session-store', () => ({
  createSession: mocks.createSession,
  PasswordChangedDuringLoginError: class extends Error {},
}));

import { POST } from '@/app/api/auth/login/route';

function loginRequest(ip?: string) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (ip) headers.set('X-Borzoi-Client-IP', ip);
  return new NextRequest('http://localhost/api/auth/login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'admin@example.com', password: 'password123' }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('BORZOI_TRUST_PROXY_CLIENT_IP', 'false');
  mocks.prisma.user.findUnique.mockResolvedValue({
    id: 'u1', email: 'admin@example.com', name: 'Admin', role: 'admin', password: 'real-hash',
  });
  mocks.createSession.mockResolvedValue({ token: 'new-session', expiresAt: new Date() });
});
afterEach(() => vi.unstubAllEnvs());

describe('password login throttling', () => {
  it('checks a correct password after the account limit, without an unattributed bucket', async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([{ attempts: 11, retryAfter: 90 }]);
    mocks.compare.mockResolvedValue(true);

    expect((await POST(loginRequest())).status).toBe(200);
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledOnce();
    expect(mocks.compare).toHaveBeenCalledWith('password123', 'real-hash');
    expect(mocks.setCookie).toHaveBeenCalledWith('app_session', 'new-session', expect.any(Object));
    expect(mocks.delay).not.toHaveBeenCalled();
  });

  it('allows valid credentials when a verified IP is throttled', async () => {
    vi.stubEnv('BORZOI_TRUST_PROXY_CLIENT_IP', 'true');
    mocks.prisma.$queryRaw.mockResolvedValue([{ attempts: 121, retryAfter: 90 }]);
    mocks.compare.mockResolvedValue(true);

    expect((await POST(loginRequest('192.0.2.1'))).status).toBe(200);
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('delays and throttles a failed attempt after the password check', async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([{ attempts: 11, retryAfter: 90 }]);
    mocks.compare.mockResolvedValue(false);

    const response = await POST(loginRequest());

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('90');
    expect(mocks.compare).toHaveBeenCalledBefore(mocks.delay);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('checks a dummy hash for an unknown account under the same throttle', async () => {
    mocks.prisma.user.findUnique.mockResolvedValue(null);
    mocks.prisma.$queryRaw.mockResolvedValue([{ attempts: 11, retryAfter: 90 }]);
    mocks.compare.mockResolvedValue(false);

    expect((await POST(loginRequest())).status).toBe(429);
    expect(mocks.compare).toHaveBeenCalledWith('password123', 'dummy-hash');
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});
