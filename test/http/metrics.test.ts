import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { metricValue, samplesOf } from '@test/helpers/telemetry.js';
import { describe, expect, it } from 'vitest';
import { outboxEvents } from '@/infra/database/outbox.schema.js';

const REQUEST_COUNT = 'http_server_request_duration_count';

const makeSut = () => createTestApp();

describe('GET /metrics', () => {
  it('leaves the database gauges out of the scrape, still answering 200, when the database fails', async () => {
    // Arrange
    const { client, lines } = makeSut();

    // Act
    const res = await client.get<string>('/metrics');

    // Assert
    expect(res.status).toBe(200);
    expect(metricValue(res.body, 'outbox_events_pending')).toBeUndefined();
    expect(lines).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'telemetry.gauge_failed', source: 'outbox' }),
    );
  });

  it('reports the pending outbox events and the age of the oldest one', async () => {
    // Arrange
    const database = await createTestDatabase();
    const { client } = createTestApp({ database });
    const minuteAgo = new Date(Date.now() - 60_000);
    await database.db.insert(outboxEvents).values(
      [minuteAgo, new Date()].map((createdAt) => ({
        id: randomUUID(),
        type: 'order.placed',
        aggregateId: randomUUID(),
        payload: {},
        correlationId: 'corr-1',
        createdAt,
      })),
    );

    // Act
    const res = await client.get<string>('/metrics');
    await database.close();

    // Assert
    expect(metricValue(res.body, 'outbox_events_pending')).toBe(2);
    expect(metricValue(res.body, 'outbox_oldest_pending_age')).toBeGreaterThanOrEqual(60);
    expect(metricValue(res.body, 'dead_letter_messages')).toBe(0);
    expect(metricValue(res.body, 'orders_reconciling')).toBe(0);
  });

  it('keeps a path no route serves in a single unmatched series', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    await client.get('/nada/1');
    await client.get('/outra-coisa/2');
    const res = await client.get<string>('/metrics');

    // Assert
    const unknown = samplesOf(res.body, REQUEST_COUNT, { http_response_status_code: '404' });
    expect(unknown).toEqual([expect.objectContaining({ value: 2 })]);
    expect(unknown[0]?.labels.http_route).toBe('unmatched');
  });

  it('does not share series between two apps', async () => {
    // Arrange
    const first = makeSut();
    const second = makeSut();

    // Act
    await first.client.get('/health');
    const res = await second.client.get<string>('/metrics');

    // Assert
    expect(samplesOf(res.body, REQUEST_COUNT, { http_route: '/health' })).toEqual([]);
  });

  it('does not measure the scrape itself', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    await client.get('/metrics');
    const res = await client.get<string>('/metrics');

    // Assert
    expect(samplesOf(res.body, REQUEST_COUNT, { http_route: '/metrics' })).toEqual([]);
  });

  it('labels requests with the route template, never the real path', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    await client.get('/orders/primeiro/status');
    await client.get('/orders/segundo/status');
    const res = await client.get<string>('/metrics');

    // Assert
    const series = samplesOf(res.body, REQUEST_COUNT, { http_route: '/orders/:orderId/status' });
    expect(series).toEqual([expect.objectContaining({ value: 2 })]);
    expect(series[0]?.labels).toMatchObject({ http_request_method: 'GET', http_response_status_code: '422' });
  });

  it('answers 200 in the Prometheus exposition format', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    const res = await client.get<string>('/metrics');

    // Assert
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(res.body).toContain('# TYPE target_info gauge');
  });
});
