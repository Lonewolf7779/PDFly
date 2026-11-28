import { timingSafeEqual } from 'node:crypto';

type Labels = Record<string, string>;

interface Observation {
  count: number;
  sum: number;
  buckets: number[];
}

const DURATION_BUCKETS_MS = [
  10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000,
];

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatLabels(labels: Labels): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  return `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(',')}}`;
}

function labelKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`)
    .join('|');
}

class Counter {
  private readonly values = new Map<string, { labels: Labels; value: number }>();

  inc(labels: Labels, value = 1): void {
    const key = labelKey(labels);
    const current = this.values.get(key);
    if (current) current.value += value;
    else this.values.set(key, { labels, value });
  }

  clear(): void {
    this.values.clear();
  }

  collect(name: string, help: string): string[] {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} counter`];
    for (const { labels, value } of this.values.values()) {
      lines.push(`${name}${formatLabels(labels)} ${value}`);
    }
    return lines;
  }
}

class Gauge {
  private value = 0;

  set(value: number): void {
    this.value = value;
  }

  clear(): void {
    this.value = 0;
  }

  collect(name: string, help: string): string[] {
    return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${this.value}`];
  }
}

class Histogram {
  private readonly values = new Map<string, { labels: Labels; observation: Observation }>();

  constructor(private readonly buckets: number[]) {}

  observe(labels: Labels, value: number): void {
    const key = labelKey(labels);
    let entry = this.values.get(key);
    if (!entry) {
      entry = {
        labels,
        observation: { count: 0, sum: 0, buckets: this.buckets.map(() => 0) },
      };
      this.values.set(key, entry);
    }
    entry.observation.count += 1;
    entry.observation.sum += value;
    this.buckets.forEach((bucket, index) => {
      if (value <= bucket) entry.observation.buckets[index] += 1;
    });
  }

  clear(): void {
    this.values.clear();
  }

  collect(name: string, help: string): string[] {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
    for (const { labels, observation } of this.values.values()) {
      const bucketCounts = [...observation.buckets];
      this.buckets.forEach((bucket, index) => {
        lines.push(
          `${name}_bucket${formatLabels({ ...labels, le: String(bucket) })} ${bucketCounts[index]}`,
        );
      });
      lines.push(`${name}_bucket${formatLabels({ ...labels, le: '+Inf' })} ${observation.count}`);
      lines.push(`${name}_sum${formatLabels(labels)} ${observation.sum}`);
      lines.push(`${name}_count${formatLabels(labels)} ${observation.count}`);
    }
    return lines;
  }
}

const httpRequests = new Counter();
const httpDuration = new Histogram(DURATION_BUCKETS_MS);
const jobsCreated = new Counter();
const jobsCompleted = new Counter();
const jobsFailed = new Counter();
const jobDuration = new Histogram(DURATION_BUCKETS_MS);
const scans = new Counter();
const toolFeedback = new Counter();
const uploadBytes = new Counter();
const memoryRssBytes = new Gauge();
const syncJobsActive = new Gauge();
const syncJobsQueued = new Gauge();
const syncJobsMaxConcurrent = new Gauge();
const syncJobsMaxQueued = new Gauge();

export interface RuntimeGauges {
  memoryRssBytes: number;
  syncJobsActive: number;
  syncJobsQueued: number;
  syncJobsMaxConcurrent: number;
  syncJobsMaxQueued: number;
}

export function recordHttpRequest(
  method: string,
  route: string,
  status: number,
  durationMs: number,
): void {
  const labels = { method, route, status: String(status) };
  httpRequests.inc(labels);
  httpDuration.observe(labels, durationMs);
}

export function recordUploadBytes(bytes: number): void {
  if (bytes > 0) uploadBytes.inc({}, bytes);
}

export function recordJobCreated(tool: string): void {
  jobsCreated.inc({ tool });
}

export function recordJobFinished(
  tool: string,
  status: 'completed' | 'failed',
  durationMs: number,
): void {
  if (status === 'completed') jobsCompleted.inc({ tool });
  else jobsFailed.inc({ tool });
  jobDuration.observe({ tool, status }, durationMs);
}

export function recordScan(result: 'clean' | 'infected' | 'unavailable'): void {
  scans.inc({ result });
}

export function recordFeedback(tool: string, rating: 'up' | 'down'): void {
  toolFeedback.inc({ tool, rating });
}

export function setRuntimeGauges(values: RuntimeGauges): void {
  memoryRssBytes.set(values.memoryRssBytes);
  syncJobsActive.set(values.syncJobsActive);
  syncJobsQueued.set(values.syncJobsQueued);
  syncJobsMaxConcurrent.set(values.syncJobsMaxConcurrent);
  syncJobsMaxQueued.set(values.syncJobsMaxQueued);
}

export function renderMetrics(): string {
  const families = [
    httpRequests.collect('pdfly_http_requests_total', 'Total HTTP requests.'),
    httpDuration.collect('pdfly_http_request_duration_ms', 'HTTP request duration in milliseconds.'),
    jobsCreated.collect('pdfly_jobs_created_total', 'Jobs created by tool.'),
    jobsCompleted.collect('pdfly_jobs_completed_total', 'Jobs completed by tool.'),
    jobsFailed.collect('pdfly_jobs_failed_total', 'Jobs failed by tool.'),
    jobDuration.collect('pdfly_job_duration_ms', 'Job duration in milliseconds.'),
    scans.collect('pdfly_scans_total', 'Malware scan results.'),
    toolFeedback.collect('pdfly_tool_feedback_total', 'User satisfaction feedback by tool and rating.'),
    uploadBytes.collect('pdfly_upload_bytes_total', 'Uploaded body bytes.'),
    memoryRssBytes.collect('pdfly_memory_rss_bytes', 'Process resident set size in bytes.'),
    syncJobsActive.collect('pdfly_sync_jobs_active', 'Active synchronous PDF jobs.'),
    syncJobsQueued.collect('pdfly_sync_jobs_queued', 'Queued synchronous PDF jobs.'),
    syncJobsMaxConcurrent.collect(
      'pdfly_sync_jobs_max_concurrent',
      'Maximum concurrent synchronous PDF jobs.',
    ),
    syncJobsMaxQueued.collect('pdfly_sync_jobs_max_queued', 'Maximum queued synchronous PDF jobs.'),
  ];
  return `${families.flat().join('\n')}\n`;
}

export function resetMetrics(): void {
  httpRequests.clear();
  httpDuration.clear();
  jobsCreated.clear();
  jobsCompleted.clear();
  jobsFailed.clear();
  jobDuration.clear();
  scans.clear();
  toolFeedback.clear();
  uploadBytes.clear();
  memoryRssBytes.clear();
  syncJobsActive.clear();
  syncJobsQueued.clear();
  syncJobsMaxConcurrent.clear();
  syncJobsMaxQueued.clear();
}

export function metricsTokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
