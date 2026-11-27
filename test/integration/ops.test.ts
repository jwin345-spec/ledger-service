import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createTestDatabase, type TestDatabase } from '../helpers/database.js';
import { type TestContext, createTestContext } from '../helpers/app.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

describe('operational endpoints', () => {
  it('reports liveness', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('reports readiness when the database answers', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });
  });

  it('serves an OpenAPI document generated from the zod schemas', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/docs/json' });
    expect(response.statusCode).toBe(200);
    const spec = response.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining([
        '/accounts',
        '/accounts/{id}',
        '/accounts/{id}/balance',
        '/accounts/{id}/entries',
        '/transactions',
        '/transactions/{id}',
        '/transactions/{id}/reverse',
      ]),
    );
    expect(spec.components.schemas).toHaveProperty('Transaction');
    expect(spec.components.schemas).toHaveProperty('Problem');
  });

  it('serves the Swagger UI', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/docs/' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/html/);
  });

  it('returns problem+json for unknown routes', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/nope?x=1' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: 'Route GET /nope does not exist',
    });
  });
});

describe('request ids', () => {
  it('generates a request id and echoes it in the response and problem body', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/nope' });
    const requestId = response.headers['x-request-id'];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.json().requestId).toBe(requestId);
  });

  it('propagates a well-formed caller-supplied request id', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'edge-proxy.abc-123' },
    });
    expect(response.headers['x-request-id']).toBe('edge-proxy.abc-123');
  });

  it('ignores a malformed caller-supplied request id', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'bad id with spaces\u0000' },
    });
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('readiness during shutdown and outages', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase();
  });

  it('fails readiness while shutting down', async () => {
    const app = await buildApp({ db: database.db, isShuttingDown: () => true });
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'shutting-down' });
    await app.close();
  });

  it('fails readiness when the database is unavailable', async () => {
    const app = await buildApp({ db: database.db });
    await database.destroy();
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'database-unavailable' });
    await app.close();
  });
});
