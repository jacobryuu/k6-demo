import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

function numberFromEnv(name, defaultValue) {
  if (!__ENV[name] || __ENV[name].trim() === '') {
    return defaultValue;
  }

  const value = Number(__ENV[name]);
  return Number.isFinite(value) ? value : defaultValue;
}

function envOrDefault(name, defaultValue) {
  return __ENV[name] && __ENV[name].trim() !== '' ? __ENV[name] : defaultValue;
}

const targetUrl = envOrDefault('TARGET_URL', 'http://test-api').replace(/\/$/, '');
const endpoints = envOrDefault('ENDPOINTS', '/')
  .split(',')
  .map((endpoint) => endpoint.trim())
  .filter(Boolean);

const vus = numberFromEnv('VUS', 10);
const p95ThresholdMs = numberFromEnv('P95_THRESHOLD_MS', 500);
const failureRateThreshold = numberFromEnv('FAILURE_RATE_THRESHOLD', 0.01);

export const options = {
  scenarios: {
    main: {
      executor: 'ramping-vus',
      stages: [
        { duration: envOrDefault('RAMP_UP', '30s'), target: vus },
        { duration: envOrDefault('DURATION', '2m'), target: vus },
        { duration: envOrDefault('RAMP_DOWN', '30s'), target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    http_req_failed: [`rate<${failureRateThreshold}`],
    http_req_duration: [`p(95)<${p95ThresholdMs}`],
    checks: ['rate>0.99'],
  },
  tags: {
    test_type: envOrDefault('TEST_TYPE', 'load'),
    target: targetUrl,
  },
};

const businessErrors = new Counter('business_errors');
const successfulResponses = new Rate('successful_responses');
const appLatency = new Trend('app_latency', true);

function pickEndpoint() {
  return endpoints[Math.floor(Math.random() * endpoints.length)];
}

function buildUrl(endpoint) {
  if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) {
    return endpoint;
  }

  return `${targetUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
}

function sleepSeconds() {
  if (!__ENV.SLEEP_SECONDS || __ENV.SLEEP_SECONDS.trim() === '') {
    return Math.random() * 2 + 1;
  }

  const configured = Number(__ENV.SLEEP_SECONDS);
  return Number.isFinite(configured) ? configured : Math.random() * 2 + 1;
}

export default function () {
  const endpoint = pickEndpoint();
  const response = http.get(buildUrl(endpoint), {
    tags: {
      endpoint,
    },
  });

  const ok = check(response, {
    'status is 2xx or 3xx': (res) => res.status >= 200 && res.status < 400,
    'body is not empty': (res) => Boolean(res.body && res.body.length > 0),
  });

  successfulResponses.add(ok, { endpoint });
  appLatency.add(response.timings.duration, { endpoint });

  if (!ok) {
    businessErrors.add(1, {
      endpoint,
      status: String(response.status),
    });
  }

  sleep(sleepSeconds());
}

export function handleSummary(data) {
  const metrics = data.metrics;
  const duration = metrics.http_req_duration;
  const failed = metrics.http_req_failed;
  const requests = metrics.http_reqs;

  const lines = [
    '',
    'k6 summary',
    `  requests: ${requests?.values?.count ?? 0}`,
    `  failure rate: ${((failed?.values?.rate ?? 0) * 100).toFixed(2)}%`,
    `  avg latency: ${(duration?.values?.avg ?? 0).toFixed(2)} ms`,
    `  p95 latency: ${(duration?.values?.['p(95)'] ?? 0).toFixed(2)} ms`,
    '',
  ];

  return {
    '/results/summary.json': JSON.stringify(data, null, 2),
    stdout: `${lines.join('\n')}\n`,
  };
}
