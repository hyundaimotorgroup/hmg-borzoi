// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthedHandler } from '@/lib/auth/middleware';

const mocks = vi.hoisted(() => ({ resolveCredentials: vi.fn() }));

vi.mock('@/lib/clickhouse/index', () => ({ resolveCredentials: mocks.resolveCredentials }));
vi.mock('@/lib/auth/middleware', () => ({
  withFeatureFlag: (_isEnabled: () => boolean, handler: unknown) => handler,
  withClusterAccess: (handler: AuthedHandler) =>
    (request: NextRequest, context: { params: Promise<Record<string, string>> }) =>
      handler(request, context, { id: 'u1', name: 'User', email: 'user@example.com', role: 'developer' }),
}));

import { POST } from '@/app/api/clusters/[id]/execute/stream/route';

let server: Server;

beforeAll(async () => {
  server = createServer((request, response) => {
    request.resume();
    response.end([
      '["order_id","amount","quantity"]',
      '["UInt64","Decimal(38, 2)","Int32"]',
      '[1234567890123456789,12345678901234567.89,3]',
      '[1234567890123456790,-0.25,-3]',
      '',
    ].join('\n'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  mocks.resolveCredentials.mockResolvedValue({
    clusterUrl: `http://127.0.0.1:${port}`, username: 'reader', password: 'password',
  });
});

afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

describe('query result stream', () => {
  it('keeps every digit of large integers and decimals', async () => {
    const response = await POST(
      new NextRequest('http://localhost/api/clusters/c1/execute/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'SELECT order_id, amount, quantity FROM orders' }),
      }),
      { params: Promise.resolve({ id: 'c1' }) },
    );
    const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));

    expect(events.find((event) => event.type === 'data')?.data).toEqual([
      ['1234567890123456789', '12345678901234567.89', 3],
      ['1234567890123456790', -0.25, -3],
    ]);
  });
});
