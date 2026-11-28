import request from 'supertest';
import { createApp } from '../src/app';
import {
  metricsTokenMatches,
  recordJobCreated,
  recordJobFinished,
  renderMetrics,
  resetMetrics,
} from '../src/metrics';

const app = createApp();

describe('Metrics', () => {
  it('serves Prometheus text with request counters', async () => {
    resetMetrics();
    await request(app).get('/api/health').expect(200);

    const response = await request(app).get('/api/metrics').expect(200);

    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.text).toContain('pdfly_http_requests_total');
    expect(response.text).toContain('route="/api/health"');
    expect(response.text).toContain('pdfly_memory_rss_bytes');
  });

  it('records job counters and duration buckets', () => {
    resetMetrics();
    recordJobCreated('merge');
    recordJobFinished('merge', 'completed', 12);

    const text = renderMetrics();

    expect(text).toContain('pdfly_jobs_created_total{tool="merge"} 1');
    expect(text).toContain('pdfly_jobs_completed_total{tool="merge"} 1');
    expect(text).toContain(
      'pdfly_job_duration_ms_bucket{tool="merge",status="completed",le="25"} 1',
    );
  });

  it('compares metric tokens without length leaks', () => {
    expect(metricsTokenMatches('secret', 'secret')).toBe(true);
    expect(metricsTokenMatches('secret', 'secreT')).toBe(false);
    expect(metricsTokenMatches('short', 'a-much-longer-token')).toBe(false);
  });
});
