import { Buffer } from 'node:buffer';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StartupError } from '../../src/app.js';
import type { HawkApi } from '../../src/clients/hawk-api.js';
import type { Config, HeartbeatConfig, StageTimeouts } from '../../src/config/load.js';
import type { RunResult } from '../../src/engine/result.js';
import type { ScenarioName } from '../../src/scenarios/names.js';
import type { ScenarioRunner } from '../../src/scheduler/scheduler.js';
import { CheckError } from '../../src/errors/taxonomy.js';
import { createProvisioner } from '../../src/notifications/provisioning.js';
import { openDatabase } from '../../src/storage/database.js';
import * as historyModule from '../../src/storage/history.js';
import { createHistory } from '../../src/storage/history.js';
import type { History } from '../../src/storage/history.js';
import type { RunWithResult } from '../../src/storage/types.js';
import { MATCH_CHANGED_KEY, runSequenceKey } from '../../src/storage/keys.js';
import { LEASE_KEY, LEASE_REFRESH_MS, LEASE_TWIN_MARGIN_MS, writeLease } from '../../src/storage/lease.js';
import type { RunRow } from '../../src/storage/types.js';
import { httpAddress } from '../support/address.js';
import { seedLease, tempDatabase } from '../support/database.js';
import type { TempDatabase } from '../support/database.js';
import { TEST_RECEIVER_SECRET } from '../support/env.js';
import { startFakeCollector } from '../support/fake-hawk/collector.js';
import type { FakeCollector } from '../support/fake-hawk/collector.js';
import { startFakeHawk } from '../support/fake-hawk/index.js';
import type { FakeHawk } from '../support/fake-hawk/index.js';
import { decodeTokenKey } from '../support/fake-hawk/token.js';
import { startFakeHealthchecks } from '../support/fake-healthchecks.js';
import { startFakeNotify } from '../support/fake-notify.js';
import type { FakeNotify, FakeNotifyAnswer } from '../support/fake-notify.js';
import { memoryLogger } from '../support/logger.js';
import type { MemoryLogger } from '../support/logger.js';
import { createTestDeps } from '../support/scenario.js';
import { reservedPort } from '../support/ports.js';
import { systemClock } from '../../src/time/clock.js';
import type { Clock } from '../../src/time/clock.js';
import { startServe } from '../../src/serve/serve.js';
import type { ProcessIdentity, ServeHandle } from '../../src/serve/serve.js';

const SEND = 'send-and-receive-event';
const NOTIFY = 'check-notification';
const PROBE = 'endpoints-probe';
const WAIT = { timeout: 15_000,
  interval: 25 };
const FAKE_ID = 'fake';

/** One scenario in `/stats`. */
interface StatsEntry {
  /** Scenario. */
  scenario: string;
  /** Last 24 hours. */
  last24h: {
    /** Runs that ended ok. */
    ok: number;
  };
}

/** The part of `/stats` the tests read. */
interface StatsBody {
  /** Time of the answer. */
  generatedAt: string;
  /** Statistics per scenario. */
  scenarios: StatsEntry[];
  /** Failed writes. */
  storageFailures: number;
  /** Failed sweeps. */
  sweepFailures: number;
  /** Age of the oldest unsent alert. */
  alertBacklogAgeMs: number | null;
  /** Rejections in a row. */
  alertRejected: number;
}

/** A 400 answer. */
interface ErrorBody {
  /** Kind of the error. */
  error: string;
  /** What is wrong. */
  message: string;
}

/** A proxy that starts forwarding after some requests. */
interface Proxy {
  /** Port it listens on. */
  port: number;
  /**
   * Counts the requests seen.
   * @returns Number of requests.
   */
  hits(): number;
}

/** Everything a test needs from a running serve. */
interface Harness {
  /** Handle of the serve. */
  handle: ServeHandle;
  /** Fake Hawk. */
  hawk: FakeHawk;
  /** Fake bot. */
  bot: FakeNotify;
  /** Log of the serve. */
  logger: MemoryLogger;
  /** Configuration the serve got. */
  config: Config;
  /** The `exit` spy. */
  exit: ReturnType<typeof vi.fn<(code: number) => void>>;
  /** Database file. */
  database: TempDatabase;
}

/** What a test may change. */
interface LaunchOptions {
  /** Scenarios to run; send-and-receive only by default. */
  scenarios?: Array<typeof NOTIFY | typeof PROBE | typeof SEND>;
  /** Interval between runs of a scenario. */
  intervalMs?: number;
  /** Stagger between the first runs. */
  staggerMs?: number;
  /** Variables for the configuration. */
  env?: Record<string, string>;
  /** First answer of the bot. */
  answer?: FakeNotifyAnswer;
  /** Port of the receiver, random by default. */
  receiverPort?: number;
  /** Writes to the database before the serve starts. */
  seed?: (history: History) => void;
  /** Identity of the process. */
  identity?: ProcessIdentity;
  /** Clock of the serve; the system clock by default. */
  clock?: Clock;
  /** Address lookup of the scenario; gets the configured port of the receiver. */
  resolveAddress?: (port: number) => Promise<ReturnType<typeof httpAddress>>;
  /** Wait between self-checks of a new address. */
  addressPollMs?: number;
  /** Wait before the first sweep of leftover events. */
  sweepFirstDelayMs?: number;
  /** Replaces the Hawk API client of the scenarios with a changed copy. */
  wrapApi?: (api: HawkApi) => HawkApi;
  /** Address and interval of the heartbeat, set on the configuration directly so that the interval can be short. */
  heartbeat?: HeartbeatConfig;
  /** Time added to the watchdog of a run, set on the configuration directly. */
  watchdogGraceMs?: number;
  /** Shutdown budget, 1000 ms by default. */
  shutdownTimeoutMs?: number;
  /** Stage timeouts that replace the test ones, set on the configuration directly. */
  timeouts?: Partial<StageTimeouts>;
  /** Replaces the runner of a scenario. */
  runners?: Partial<Record<ScenarioName, ScenarioRunner>>;
  /** Interval of the probe, set on the configuration directly so that it can be short. */
  probeIntervalMs?: number;
  /** Token of manual runs; the route exists only with one. */
  runToken?: string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

/**
 * Calls the address lookup of a test, which may be absent.
 * @param lookup Lookup of the test.
 * @param port Configured port of the receiver.
 * @returns The address.
 */
async function resolveFor(lookup: LaunchOptions['resolveAddress'], port: number): Promise<ReturnType<typeof httpAddress>> {
  if (lookup === undefined) {
    throw new Error('The test gave no address lookup');
  }

  return lookup(port);
}

/**
 * Starts a fake Hawk that is closed after the test.
 * @returns Running fake.
 */
async function hawkFor(): Promise<FakeHawk> {
  const hawk = await startFakeHawk();

  // A short interval projects far more events than a real plan; a high limit keeps that warning out of the way.
  hawk.api.knobs.workspace = { isBlocked: false,
    eventsLimit: 2_000_000_000,
    billingPeriodEventsCount: 0 };
  cleanups.push(async () => hawk.close());

  return hawk;
}

/**
 * Starts the serve on a fake Hawk and a fake bot, with real clocks and short intervals.
 * @param options Differences from the defaults.
 * @param hawk Fake Hawk to use; a new one by default.
 * @returns The serve with its parts.
 */
async function launch(options: LaunchOptions = {}, hawk?: FakeHawk): Promise<Harness> {
  const fake = hawk ?? await hawkFor();
  const bot = await startFakeNotify(options.answer);
  const database = await tempDatabase();
  const logger = memoryLogger();
  const exit = vi.fn<(code: number) => void>();
  const { deps } = createTestDeps(fake, { env: { RECEIVER_SECRET: TEST_RECEIVER_SECRET,
    TUNNEL_METRICS_URL: 'http://127.0.0.1:9100',
    ...options.env } });
  const config: Config = { ...deps.config,
    shutdownTimeoutMs: options.shutdownTimeoutMs ?? 1000,
    internal: { host: '127.0.0.1',
      port: 0 },
    notifications: { ...deps.config.notifications,
      receiverPort: options.receiverPort ?? 0 },
    timeouts: { ...deps.config.timeouts,
      ...options.timeouts },
    monitoring: { ...deps.config.monitoring,
      scenarios: options.scenarios ?? [SEND],
      intervalMs: options.intervalMs ?? 700,
      staggerMs: options.staggerMs ?? 0,
      databasePath: database.path,
      ...deps.config.monitoring.alertDelivery === 'metrics' ? {} : { alertNotifyUrl: bot.url },
      alertRetryMs: 1000,
      ...options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat },
      ...options.watchdogGraceMs === undefined ? {} : { watchdogGraceMs: options.watchdogGraceMs },
      ...options.probeIntervalMs === undefined
        ? {}
        : { probe: { ...deps.config.monitoring.probe,
            intervalMs: options.probeIntervalMs } },
      manual: { ...options.runToken === undefined ? {} : { token: options.runToken },
        minIntervalMs: 0 } } };

  if (options.seed !== undefined) {
    const history = createHistory(openDatabase(database.path));

    options.seed(history);
    history.close();
  }

  const handle = await startServe({ config,
    logger,
    exit,
    ...options.identity === undefined ? {} : { identity: options.identity },
    ...options.clock === undefined ? {} : { clock: options.clock },
    overrides: { api: options.wrapApi?.(deps.api) ?? deps.api,
      collector: deps.collector,
      pollScheduleMs: [20, 40],
      ...options.runners === undefined ? {} : { runners: options.runners },
      ...options.addressPollMs === undefined ? {} : { addressPollMs: options.addressPollMs },
      ...options.sweepFirstDelayMs === undefined ? {} : { sweepFirstDelayMs: options.sweepFirstDelayMs },
      ...options.resolveAddress === undefined ? {} : { resolveAddress: async () => resolveFor(options.resolveAddress, options.receiverPort ?? 0) } } });

  cleanups.push(async () => {
    await handle.stop();
    await bot.close();
    await database.remove();
  });

  return { handle,
    hawk: fake,
    bot,
    logger,
    config,
    exit,
    database };
}

/**
 * Makes a clock that skips the wait for a twin lease and records it; every other sleep is real.
 * @param waits Receives the length of each skipped wait.
 * @param onWait Runs during the skipped wait.
 * @returns Clock for `startServe`.
 */
function twinWaitClock(waits: number[], onWait?: () => void): Clock {
  return { ...systemClock,
    sleep: async (ms, signal) => {
      if (ms !== LEASE_REFRESH_MS + LEASE_TWIN_MARGIN_MS) {
        return systemClock.sleep(ms, signal);
      }

      waits.push(ms);
      onWait?.();

      return Promise.resolve();
    } };
}

/**
 * Reads the database of a serve through a second, read-only connection.
 * @param harness Running serve.
 * @param read What to read.
 * @returns What `read` returned.
 */
function inspect<T>(harness: Harness, read: (history: History) => T): T {
  const history = createHistory(openDatabase(harness.database.path, { readOnly: true }));

  try {
    return read(history);
  } finally {
    history.close();
  }
}

/**
 * Takes the finished rows of a scenario, oldest first.
 * @param harness Running serve.
 * @param scenario Scenario whose rows are read.
 * @returns Rows that are not running.
 */
function finishedRows(harness: Harness, scenario: typeof NOTIFY | typeof PROBE | typeof SEND = SEND): RunRow[] {
  return inspect(harness, history => history.list({ scenario,
    limit: 100 })).filter(row => row.status !== 'running')
    .toReversed();
}

/**
 * Fetches a path of the internal server.
 * @param harness Running serve.
 * @param path Path with the query.
 * @returns Response.
 */
async function get(harness: Harness, path: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(harness.handle.port)}${path}`);
}

/**
 * Takes the first words in bold of the messages the bot received.
 * @param bot Fake bot.
 * @returns Titles in arrival order.
 */
function titles(bot: FakeNotify): string[] {
  return bot.requests.map(request => /<b>([^<]+)<\/b>/u.exec(request.form.message ?? '')?.[1] ?? '');
}

describe('serve: scheduled runs and the history routes', () => {
  it('keeps the legacy sequence when the oldest run is pruned at startup', async () => {
    const oldRunId = 'rlllllllllllllll';
    const startedAt = new Date(Date.now() - 172_800_000).toISOString();
    const harness = await launch({ intervalMs: 60_000,
      env: { HISTORY_RETENTION_DAYS: '1',
        TRANSPORT_MODE: 'alternate' },
      seed: (history) => {
        history.startRun({ runId: oldRunId,
          scenario: SEND,
          sequence: 7,
          trigger: 'schedule',
          startedAt });
        history.finishRun(oldRunId, { status: 'ok',
          finishedAt: startedAt,
          durationMs: 10,
          degraded: [] });
        history.deleteKv(runSequenceKey(SEND));
      } });

    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'ok')).toBe(true);
    }, WAIT);

    const [row] = finishedRows(harness);
    const saved = await (await get(harness, `/runs/${row?.runId ?? ''}`)).json() as RunWithResult;

    expect(saved).toMatchObject({ sequence: 8,
      result: { transport: 'ws' } });
    expect((await get(harness, `/runs/${oldRunId}`)).status).toBe(404);
  });

  it('runs the scenario twice, stores both runs and serves them through the routes', async () => {
    const harness = await launch();

    await vi.waitFor(() => {
      expect(finishedRows(harness).filter(row => row.status === 'ok')).toHaveLength(2);
    }, WAIT);

    const [first, second] = finishedRows(harness);
    const list = await (await get(harness, '/runs')).json() as RunRow[];

    expect([first?.sequence, second?.sequence]).toEqual([1, 2]);
    expect(list.map(row => row.runId)).toContain(first?.runId);
    expect((list[0]?.startedAt ?? '') >= (list.at(-1)?.startedAt ?? '')).toBe(true);

    const one = await get(harness, `/runs/${first?.runId ?? ''}`);
    const body = await one.json() as RunWithResult;

    expect(one.status).toBe(200);
    expect(one.headers.get('cache-control')).toBe('no-store');
    expect(body.result?.runId).toBe(first?.runId);
    expect(body.stages.length).toBeGreaterThan(0);

    const stats = await (await get(harness, '/stats')).json() as StatsBody;

    expect(stats.scenarios[0]).toMatchObject({ scenario: SEND });
    expect(stats.scenarios[0]?.last24h.ok).toBeGreaterThanOrEqual(2);
    expect(stats).toMatchObject({ storageFailures: 0,
      sweepFailures: 0,
      alertRejected: 0,
      alertBacklogAgeMs: null });
    expect(typeof stats.generatedAt).toBe('string');
    expect(harness.bot.requests).toHaveLength(0);
  });

  it('masks the password, the token and the receiver secret in the stored result of a failed run', async () => {
    const hawk = await hawkFor();
    const leak = `${hawk.password} ${hawk.token} ${TEST_RECEIVER_SECRET}`;
    const harness = await launch({ wrapApi: api => ({ ...api,
      findEvents: async () => Promise.reject(new CheckError('api_error', { detail: `rejected: ${leak}` })) }) }, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'failed')).toBe(true);
    }, WAIT);

    const failed = finishedRows(harness).find(row => row.status === 'failed');
    const response = await get(harness, `/runs/${failed?.runId ?? ''}`);
    const text = await response.text();
    const body = JSON.parse(text) as RunWithResult;

    expect(response.status).toBe(200);
    expect(body.result?.stages.find(stage => stage.name === 'event_visible')).toMatchObject({ status: 'failed',
      details: { pollOutcome: 'api_error' } });
    expect(text).toContain('rejected: ***');
    expect(text).not.toContain(hawk.password);
    expect(text).not.toContain(hawk.token);
    expect(text).not.toContain(TEST_RECEIVER_SECRET);
  });

  it('does not warn about the quota when the monitor sends many events but uses almost none of it', async () => {
    const hawk = await hawkFor();

    hawk.api.knobs.workspace = { isBlocked: false,
      eventsLimit: 1000,
      billingPeriodEventsCount: 0 };

    const harness = await launch({}, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness).filter(row => row.status === 'ok')).toHaveLength(2);
    }, WAIT);
    expect(finishedRows(harness).map(row => row.degraded)).toEqual([[], []]);
    expect(harness.bot.requests).toHaveLength(0);
  });

  it('warns once with DEGRADED when the quota of the plan is nearly used', async () => {
    const hawk = await hawkFor();

    hawk.api.knobs.workspace = { isBlocked: false,
      eventsLimit: 1000,
      billingPeriodEventsCount: 950 };

    const harness = await launch({}, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness).filter(row => row.status === 'ok')).toHaveLength(2);
    }, WAIT);
    expect(finishedRows(harness)[0]?.degraded).toEqual(['quota_usage']);
    await vi.waitFor(() => {
      expect(titles(harness.bot)).toEqual(['DEGRADED']);
    }, WAIT);
    expect(harness.bot.requests[0]?.form.message).toContain('degraded: quota_usage');
    expect(harness.bot.requests[0]?.form.message).toContain('Event quota is almost used: 950/1000');
  });

  it('filters and limits /runs and rejects bad parameters with a text', async () => {
    const harness = await launch();

    await vi.waitFor(() => {
      expect(finishedRows(harness)).not.toHaveLength(0);
    }, WAIT);

    expect(((await (await get(harness, `/runs?scenario=${SEND}&limit=1`)).json()) as RunRow[])).toHaveLength(1);
    expect(((await (await get(harness, `/runs?scenario=${NOTIFY}`)).json()) as RunRow[])).toHaveLength(0);

    for (const query of ['limit=0', 'limit=501', 'limit=abc', 'scenario=nope']) {
      const response = await get(harness, `/runs?${query}`);
      const body = await response.json() as ErrorBody;

      expect(response.status).toBe(400);
      expect(body.error).toBe('bad_request');
      expect(body.message).not.toBe('');
    }
  });

  it('answers 404 for an unknown run', async () => {
    const harness = await launch();
    const response = await get(harness, '/runs/rzzzzzzzzzzzzzzzz');

    expect(response.status).toBe(404);
  });

  it('answers 404 without an error line for a run id that is not valid percent-encoding', async () => {
    const harness = await launch();
    const response = await get(harness, '/runs/%');

    expect(response.status).toBe(404);
    expect(harness.logger.lines.filter(line => line.level === 'error')).toEqual([]);
  });

  it('writes no secret of the bot into the log', async () => {
    const hawk = await hawkFor();

    hawk.collector.knobs.health = { status: 500,
      redis: false,
      mongo: true };

    const harness = await launch({ answer: { status: 404,
      body: 'no chat' } }, hawk);

    await vi.waitFor(() => {
      expect(harness.bot.requests.length).toBeGreaterThan(0);
    }, WAIT);
    expect(JSON.stringify(harness.logger.lines)).not.toContain(harness.bot.token);
    expect(JSON.stringify(harness.logger.lines)).not.toContain(harness.bot.url);
  });
});

/** One sample line of the metrics text. */
interface Sample {
  /** Printed name, with `_bucket`, `_sum` or `_count` for a histogram. */
  name: string;
  /** Labels as printed, empty without any. */
  labels: string;
  /** Number the line ends with. */
  value: number;
}

/** Samples of a metrics text and the metric names that have a `# TYPE` line. */
interface ParsedMetrics {
  /** Sample lines. */
  samples: Sample[];
  /** Names with a `# TYPE` line. */
  typed: Set<string>;
}

/**
 * Splits the text of `/metrics` into sample lines and the metrics that have a `# TYPE` line.
 * @param text Body of the answer.
 * @returns Samples and the typed names.
 */
function parseMetrics(text: string): ParsedMetrics {
  const typed = new Set<string>();
  const samples: Sample[] = [];

  for (const line of text.split('\n')) {
    const type = /^# TYPE (\S+) /u.exec(line);
    const sample = /^([A-Za-z_:][\w:]*)(\{.*\})? (\S+)$/u.exec(line);

    if (type?.[1] !== undefined) {
      typed.add(type[1]);
    } else if (sample?.[1] !== undefined && !line.startsWith('#')) {
      samples.push({ name: sample[1],
        labels: sample[2] ?? '',
        value: Number(sample[3]) });
    }
  }

  return { samples,
    typed };
}

describe('serve: metrics', () => {
  it('exports only enabled incidents over HTTP and keeps the direct sender idle', async () => {
    const hawk = await hawkFor();

    hawk.collector.knobs.health = { status: 500,
      redis: false,
      mongo: true };
    const harness = await launch({ env: { ALERT_DELIVERY: 'metrics' } }, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'failed')).toBe(true);
    }, WAIT);
    const text = await (await get(harness, '/metrics')).text();

    expect(text.split('\n').filter(line => line.startsWith('hawk_e2e_incident_level{'))).toEqual([
      `hawk_e2e_incident_level{scenario="${SEND}"} 2`,
    ]);
    expect(text).toContain('hawk_e2e_alert_storage_failing 0');
    delete hawk.collector.knobs.health;
    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'ok')).toBe(true);
    }, WAIT);
    const recovered = await (await get(harness, '/metrics')).text();

    expect(recovered).toContain(`hawk_e2e_incident_level{scenario="${SEND}"} 0`);
    expect(inspect(harness, history => history.unsentAlerts(1))).toEqual([]);
    expect(harness.logger.lines.some(line => line.msg === 'alert')).toBe(false);
    expect(harness.bot.requests).toHaveLength(0);
  });

  it('prints the Prometheus text with a TYPE line for every hawk_e2e metric and counts the runs', async () => {
    const harness = await launch();

    await vi.waitFor(() => {
      expect(finishedRows(harness).filter(row => row.status === 'ok')).toHaveLength(2);
    }, WAIT);

    const response = await get(harness, '/metrics');
    const { samples, typed } = parseMetrics(await response.text());

    expect(typed.has('hawk_e2e_incident_level')).toBe(false);
    expect(typed.has('hawk_e2e_alert_storage_failing')).toBe(false);
    const labelled = (name: string, fragment: string): Sample | undefined => samples.find(sample => sample.name === name && sample.labels.includes(fragment));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/plain; version=0\.0\.4/u);
    expect(response.headers.get('cache-control')).toBe('no-store');

    const own = samples.filter(sample => sample.name.startsWith('hawk_e2e_'));

    expect(own.length).toBeGreaterThan(10);

    for (const sample of own) {
      const base = sample.name.replace(/_(bucket|sum|count)$/u, '');

      expect(typed.has(sample.name) || typed.has(base), `${sample.name} has a TYPE line`).toBe(true);
    }

    expect(labelled('hawk_e2e_runs_total', `scenario="${SEND}",status="ok",trigger="schedule"`)?.value).toBeGreaterThanOrEqual(2);
    expect(labelled('hawk_e2e_runs_total', `scenario="${SEND}",status="failed",trigger="manual"`)?.value).toBe(0);
    expect(labelled('hawk_e2e_last_status', SEND)?.value).toBe(1);
    expect(labelled('hawk_e2e_scenario_interval_seconds', SEND)?.value).toBe(0.7);
    expect(labelled('hawk_e2e_stage_duration_seconds_count', 'stage="collector_availability"')?.value).toBeGreaterThanOrEqual(2);
    expect(labelled('hawk_e2e_build_info', 'version="0.1.0"')?.value).toBe(1);
  });

  it('restores last_status and the timestamp of the earlier process and starts the counters at zero', async () => {
    const finishedAt = new Date(Date.now() - 60_000).toISOString();
    const harness = await launch({ intervalMs: 600_000,
      seed: (history) => {
        history.startRun({ runId: 'rfffffffffffffff',
          scenario: SEND,
          sequence: 1,
          trigger: 'schedule',
          startedAt: new Date(Date.now() - 65_000).toISOString() });
        history.finishRun('rfffffffffffffff', { status: 'failed',
          finishedAt,
          durationMs: 5000,
          degraded: [],
          errorClass: 'event_not_found',
          culprit: 'hawk',
          failedStage: 'event_visible' });
      } });
    const { samples } = parseMetrics(await (await get(harness, '/metrics')).text());
    const labelled = (name: string, fragment: string): Sample | undefined => samples.find(sample => sample.name === name && sample.labels.includes(fragment));

    expect(labelled('hawk_e2e_last_status', SEND)?.value).toBe(0);
    expect(labelled('hawk_e2e_last_run_timestamp_seconds', SEND)?.value).toBe(Date.parse(finishedAt) / 1000);
    expect(labelled('hawk_e2e_runs_total', `scenario="${SEND}",status="ok",trigger="schedule"`)?.value).toBe(0);
    expect(labelled('hawk_e2e_scenario_interval_seconds', SEND)?.value).toBe(600);
  });
});

describe('serve: heartbeat', () => {
  const PING_MS = 100;

  /**
   * Starts a fake heartbeat service that is closed after the test.
   * @returns The fake.
   */
  async function healthchecks(): Promise<Awaited<ReturnType<typeof startFakeHealthchecks>>> {
    const fake = await startFakeHealthchecks();

    cleanups.push(async () => fake.close());

    return fake;
  }

  it('pings while the monitor is healthy, also after a failed run, and keeps the address out of the log', async () => {
    const fake = await healthchecks();
    const hawk = await hawkFor();
    const harness = await launch({ intervalMs: 500,
      heartbeat: { url: fake.url,
        intervalMs: PING_MS } }, hawk);

    await vi.waitFor(() => {
      expect(fake.pings).toBeGreaterThanOrEqual(2);
    }, WAIT);
    await hawk.collector.close();
    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'failed')).toBe(true);
    }, WAIT);

    const before = fake.pings;

    await vi.waitFor(() => {
      expect(fake.pings).toBeGreaterThan(before);
    }, WAIT);
    expect(JSON.stringify(harness.logger.lines)).not.toContain(fake.key);
  });

  it('counts a ping the service refuses and does not touch the runs', async () => {
    const fake = await healthchecks();

    fake.setStatus(500);

    const harness = await launch({ intervalMs: 500,
      heartbeat: { url: fake.url,
        intervalMs: PING_MS } });

    await vi.waitFor(() => {
      expect(fake.pings).toBeGreaterThanOrEqual(2);
    }, WAIT);
    await vi.waitFor(() => {
      expect(finishedRows(harness).filter(row => row.status === 'ok')).toHaveLength(2);
    }, WAIT);

    const { samples } = parseMetrics(await (await get(harness, '/metrics')).text());

    expect(samples.find(sample => sample.name === 'hawk_e2e_heartbeat_failures_total')?.value).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(harness.logger.lines)).not.toContain(fake.key);
  });

  /**
   * Seeds a notify message that is too old for a healthy direct delivery.
   * @param history Store used by the next process.
   * @param scenario Scenario that raised the alert.
   */
  function seedOldAlert(history: History, scenario: ScenarioName): void {
    const at = new Date(Date.now() - 31 * 60_000).toISOString();

    history.saveAlert({ scenario,
      state: 'failing',
      failureStreak: 1,
      episodeFailures: 1,
      degraded: [],
      open: [],
      announced: true,
      reported: [],
      updatedAt: at }, { text: 'old alert',
      at });
  }

  it('keeps the paused notify queue visible without blocking readiness or heartbeat in metrics mode', async () => {
    const fake = await healthchecks();
    const harness = await launch({ env: { ALERT_DELIVERY: 'metrics' },
      heartbeat: { url: fake.url,
        intervalMs: PING_MS },
      seed: history => seedOldAlert(history, 'telegram-delivery') });
    const stats = await (await get(harness, '/stats')).json() as StatsBody;
    const { samples } = parseMetrics(await (await get(harness, '/metrics')).text());

    expect(stats.alertBacklogAgeMs).toBeGreaterThan(30 * 60_000);
    expect(samples.filter(sample => sample.name === 'hawk_e2e_incident_level').map(sample => sample.labels)).toEqual([`{scenario="${SEND}"}`]);
    expect.soft(samples.find(sample => sample.name === 'hawk_e2e_alert_backlog_seconds')?.value).toBeGreaterThan(1800);
    expect.soft((await get(harness, '/readyz')).status).toBe(200);
    await vi.waitFor(() => {
      expect(fake.pings).toBeGreaterThan(0);
    }, WAIT);
    expect(inspect(harness, history => history.unsentAlerts(1))).toMatchObject([{ attempts: 0,
      text: 'old alert' }]);
    await harness.handle.scheduler.stop();
    await vi.waitFor(() => {
      expect(harness.logger.lines.some(line => line.msg === 'heartbeat is not sent: scheduler unhealthy')).toBe(true);
    }, WAIT);
  });

  it('stays silent while alerts are not delivered for over 30 minutes', async () => {
    const fake = await healthchecks();
    const harness = await launch({ intervalMs: 500,
      answer: { status: 500 },
      heartbeat: { url: fake.url,
        intervalMs: PING_MS },
      seed: history => seedOldAlert(history, SEND) });

    expect((await get(harness, '/readyz')).status).toBe(503);
    await vi.waitFor(() => {
      expect(harness.logger.lines.some(line => line.level === 'warn' && String(line.msg).includes('alerts are not delivered'))).toBe(true);
    }, WAIT);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5 * PING_MS);
    });
    expect(fake.pings).toBe(0);
    expect(harness.logger.lines.filter(line => String(line.msg).includes('alerts are not delivered'))).toHaveLength(1);
  });

  it('stops pinging when the serve stops', async () => {
    const fake = await healthchecks();
    const harness = await launch({ heartbeat: { url: fake.url,
      intervalMs: PING_MS } });

    await vi.waitFor(() => {
      expect(fake.pings).toBeGreaterThanOrEqual(1);
    }, WAIT);
    await harness.handle.stop();

    const stopped = fake.pings;

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5 * PING_MS);
    });
    expect(fake.pings).toBe(stopped);
  });

  it('does not ping without an address', async () => {
    const fake = await healthchecks();

    await launch();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 3 * PING_MS);
    });
    expect(fake.pings).toBe(0);
  });
});

describe('serve: the probe', () => {
  it('runs on its own interval, stores its stages and sends no event', async () => {
    const hawk = await hawkFor();
    const harness = await launch({ scenarios: [PROBE],
      intervalMs: 600_000,
      probeIntervalMs: 300 }, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness, PROBE).filter(row => row.status === 'ok')).toHaveLength(3);
    }, WAIT);

    const [first] = finishedRows(harness, PROBE);

    expect(first?.stages.map(stage => stage.name)).toEqual(['collector_availability', 'api_availability']);
    expect(hawk.collector.posts).toBe(0);
    expect(hawk.store.all(hawk.projectId)).toEqual([]);
    expect(hawk.collector.wsMessages).toBeGreaterThanOrEqual(3);
    expect(harness.exit).not.toHaveBeenCalled();
  });

  it('fails the run and records the class when the collector is closed', async () => {
    const hawk = await hawkFor();
    const harness = await launch({ scenarios: [PROBE],
      intervalMs: 600_000,
      probeIntervalMs: 300 }, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness, PROBE).some(row => row.status === 'ok')).toBe(true);
    }, WAIT);
    await hawk.collector.close();
    await vi.waitFor(() => {
      expect(finishedRows(harness, PROBE).some(row => row.status === 'failed')).toBe(true);
    }, WAIT);
    expect(finishedRows(harness, PROBE).find(row => row.status === 'failed')).toMatchObject({ failedStage: 'collector_availability' });
  });
});

/**
 * Stores a finished `ok` run that started some days ago.
 * @param history History to write to.
 * @param runId Id given to the run.
 * @param scenario Scenario the run belongs to.
 * @param daysAgo Age of the run.
 */
function seedRun(history: History, runId: string, scenario: typeof NOTIFY | typeof PROBE | typeof SEND, daysAgo: number): void {
  const startedAt = new Date(Date.now() - daysAgo * 86_400_000).toISOString();

  history.startRun({ runId,
    scenario,
    sequence: 1,
    trigger: 'schedule',
    startedAt });
  history.finishRun(runId, { status: 'ok',
    finishedAt: startedAt,
    durationMs: 10,
    degraded: [] });
}

describe('serve: the probe in the history', () => {
  it('GET /runs leaves the probe out unless it is named', async () => {
    const harness = await launch({ intervalMs: 600_000,
      seed: (history) => {
        seedRun(history, 'rsendsendsendsend', SEND, 0.01);
        seedRun(history, 'rprobeprobeprobep', PROBE, 0.005);
      } });

    await vi.waitFor(() => {
      expect(finishedRows(harness)).not.toHaveLength(0);
    }, WAIT);

    const all = await (await get(harness, '/runs')).json() as RunRow[];
    const probes = await (await get(harness, `/runs?scenario=${PROBE}`)).json() as RunRow[];

    expect(all.map(row => row.scenario)).not.toContain(PROBE);
    expect(all.map(row => row.runId)).toContain('rsendsendsendsend');
    expect(probes.map(row => row.runId)).toEqual(['rprobeprobeprobep']);
  });

  it('keeps the probe for its own retention and the other scenarios for theirs, pruning at the start', async () => {
    const harness = await launch({ intervalMs: 600_000,
      seed: (history) => {
        seedRun(history, 'rprobeoldoldoldo', PROBE, 8);
        seedRun(history, 'rprobenewnewnewn', PROBE, 3);
        seedRun(history, 'rsendeightdayold', SEND, 8);
        seedRun(history, 'rsendfortydayold', SEND, 40);
      } });
    const kept = inspect(harness, history => ['rprobeoldoldoldo', 'rprobenewnewnewn', 'rsendeightdayold', 'rsendfortydayold']
      .filter(runId => history.get(runId) !== undefined));

    expect(kept).toEqual(['rprobenewnewnewn', 'rsendeightdayold']);
  });

  it('expires the rows of a scenario that is no longer known with the global retention', async () => {
    const harness = await launch({ intervalMs: 600_000,
      seed: (history) => {
        seedRun(history, 'rgoneoldoldoldol', 'removed-scenario' as typeof SEND, 40);
        seedRun(history, 'rgonenewnewnewne', 'removed-scenario' as typeof SEND, 10);
      } });
    const kept = inspect(harness, history => ['rgoneoldoldoldol', 'rgonenewnewnewne'].filter(runId => history.get(runId) !== undefined));

    expect(kept).toEqual(['rgonenewnewnewne']);
  });
});

describe('serve: manual runs', () => {
  const RUN_TOKEN = 'serve-run-token-0123456789-0123456789';
  const bearer = Object.fromEntries([['authorization', `Bearer ${RUN_TOKEN}`]]);

  /**
   * Posts to the manual run route.
   * @param harness Running serve.
   * @param path Path with the query.
   * @param headers Request headers.
   * @returns Response.
   */
  async function post(harness: Harness, path: string, headers: Record<string, string> = bearer): Promise<Response> {
    return fetch(`http://127.0.0.1:${String(harness.handle.port)}${path}`, { method: 'POST',
      headers });
  }

  it('has no route without a token', async () => {
    const harness = await launch({ intervalMs: 600_000 });

    expect((await post(harness, `/runs/${SEND}`)).status).toBe(404);
    expect((await post(harness, `/runs/${SEND}`, {})).status).toBe(404);
  });

  it('refuses a request without the token and starts nothing', async () => {
    const harness = await launch({ intervalMs: 600_000,
      runToken: RUN_TOKEN });

    await vi.waitFor(() => {
      expect(finishedRows(harness)).toHaveLength(1);
    }, WAIT);

    const response = await post(harness, `/runs/${SEND}`, Object.fromEntries([['authorization', 'Bearer nope']]));

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(finishedRows(harness)).toHaveLength(1);
  });

  it('answers 409 while the scheduled run is going, then 202 and stores the run with the trigger manual and counts it', async () => {
    const harness = await launch({ intervalMs: 600_000,
      runToken: RUN_TOKEN });

    expect((await post(harness, `/runs/${SEND}`)).status).toBe(409);
    await vi.waitFor(() => {
      expect(finishedRows(harness)).toHaveLength(1);
    }, WAIT);

    const accepted = await post(harness, `/runs/${SEND}`);
    const { runId } = await accepted.json() as RunRow;

    expect(accepted.status).toBe(202);
    await vi.waitFor(() => {
      expect(inspect(harness, history => history.get(runId))?.status).toBe('ok');
    }, WAIT);
    expect(inspect(harness, history => history.get(runId))?.trigger).toBe('manual');

    const { samples } = parseMetrics(await (await get(harness, '/metrics')).text());

    expect(samples.find(sample => sample.name === 'hawk_e2e_runs_total' && sample.labels.includes('status="ok",trigger="manual"'))?.value).toBe(1);
    expect(samples.find(sample => sample.name === 'hawk_e2e_runs_total' && sample.labels.includes('status="ok",trigger="schedule"'))?.value).toBe(1);
  });

  it('with ?wait=true answers 200 with the finished run and its result', async () => {
    const harness = await launch({ intervalMs: 600_000,
      runToken: RUN_TOKEN });

    await vi.waitFor(() => {
      expect(finishedRows(harness)).toHaveLength(1);
    }, WAIT);

    const response = await post(harness, `/runs/${SEND}?wait=true`);
    const body = await response.json() as RunWithResult;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ scenario: SEND,
      trigger: 'manual',
      status: 'ok' });
    expect(body.result?.runId).toBe(body.runId);
    expect(body.stages.length).toBeGreaterThan(0);
  });
});

describe('serve: heartbeat with a hung scenario', () => {
  it('send-and-receive hangs, the probe keeps running, and the pings stop with the reason logged once', async () => {
    const fake = await startFakeHealthchecks();

    cleanups.push(async () => fake.close());

    const hawk = await hawkFor();
    const harness = await launch({ scenarios: [SEND, PROBE],
      intervalMs: 700,
      probeIntervalMs: 300,
      watchdogGraceMs: 1000,
      timeouts: { run: 300,
        cleanup: 100 },
      // The send scenario never ends and ignores its signal, as a runner stuck in a call would.
      runners: { [SEND]: async () => new Promise<RunResult>(() => undefined) },
      heartbeat: { url: fake.url,
        intervalMs: 100 } }, hawk);

    await vi.waitFor(() => {
      expect(fake.pings).toBeGreaterThanOrEqual(1);
    }, WAIT);
    await vi.waitFor(() => {
      expect(harness.logger.lines.some(line => String(line.msg).includes(`${SEND} has no verdict`))).toBe(true);
    }, WAIT);

    const pings = fake.pings;
    const probeRows = finishedRows(harness, PROBE).length;

    await vi.waitFor(() => {
      expect(finishedRows(harness, PROBE).length).toBeGreaterThanOrEqual(probeRows + 3);
    }, WAIT);
    expect(fake.pings).toBe(pings);

    const notSent = harness.logger.lines.filter(line => String(line.msg).startsWith('heartbeat is not sent')).map(line => line.msg);

    expect(new Set(notSent).size).toBe(notSent.length);
    expect(notSent.filter(text => String(text).includes('has no verdict'))).toHaveLength(1);
  });
});

describe('serve: sweep of leftover events', () => {
  it('leaves a hung removal for the next sweep and finishes within the Compose grace period', async () => {
    const hawk = await hawkFor();
    const { deps } = createTestDeps(hawk);
    const { shutdownTimeoutMs } = deps.config;
    const removal = Promise.withResolvers<string>();
    const hung = Promise.withResolvers<boolean>();

    cleanups.push(async () => {
      hung.resolve(false);
      await Promise.resolve();
    });
    const harness = await launch({ intervalMs: 600_000,
      shutdownTimeoutMs,
      timeouts: { cleanup: 2 * shutdownTimeoutMs },
      wrapApi: api => ({ ...api,
        removeEvent: async (_projectId, eventId) => {
          removal.resolve(eventId);

          return hung.promise;
        } }) }, hawk);

    const eventId = await removal.promise;
    const beganStopping = systemClock.monotonicMs();

    await harness.handle.stop();
    const shutdownMs = systemClock.monotonicMs() - beganStopping;

    expect(shutdownMs).toBeGreaterThanOrEqual(shutdownTimeoutMs - 20);
    expect(shutdownMs).toBeLessThan(15_000);
    expect(finishedRows(harness).at(-1)).toMatchObject({ status: 'aborted',
      errorClass: 'monitor_stopped' });
    expect(hawk.store.get(hawk.projectId, eventId)).toBeDefined();
    expect(harness.bot.requests).toHaveLength(0);

    const foreign = hawk.store.ingest(hawk.projectId, 'errors/nodejs', { title: `[e2e:${FAKE_ID}] rtttttttttttttta ${SEND}`,
      context: { runId: 'rtttttttttttttta',
        instanceId: 'other' } });
    const restarted = await startServe({ config: harness.config,
      logger: memoryLogger(),
      clock: { ...systemClock,
        wallTime: () => new Date(Date.now() + harness.config.monitoring.sweepMinAgeMs + 1000) },
      overrides: { api: deps.api,
        collector: deps.collector,
        sweepFirstDelayMs: 20 } });

    cleanups.push(async () => restarted.stop());
    await vi.waitFor(() => {
      expect(hawk.store.get(hawk.projectId, eventId)).toBeUndefined();
    }, WAIT);
    expect(hawk.store.get(hawk.projectId, foreign.id)).toBeDefined();
  });

  it('removes the event a finished run left behind, on the timer', async () => {
    const hawk = await hawkFor();
    const stored = hawk.store.ingest(hawk.projectId, 'errors/nodejs', { title: `[e2e:${FAKE_ID}] rtttttttttttttta ${SEND}`,
      context: { runId: 'rtttttttttttttta',
        instanceId: FAKE_ID } });

    hawk.store.setTimestamp(hawk.projectId, stored.id, Math.floor(Date.now() / 1000) - 7200);

    await launch({ intervalMs: 600_000,
      sweepFirstDelayMs: 20,
      seed: (history) => {
        const startedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();

        history.startRun({ runId: 'rtttttttttttttta',
          scenario: SEND,
          sequence: 1,
          trigger: 'schedule',
          startedAt });
        history.finishRun('rtttttttttttttta', { status: 'ok',
          finishedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
          durationMs: 1000,
          degraded: [] });
      } }, hawk);

    await vi.waitFor(() => {
      expect(hawk.store.get(hawk.projectId, stored.id)).toBeUndefined();
    }, WAIT);
  });

  it('counts a failed sweep in /stats and keeps the process up', async () => {
    const hawk = await hawkFor();

    hawk.api.knobs.errors = Object.fromEntries([['ProjectDailyEvents', { code: 'INTERNAL_SERVER_ERROR',
      message: 'search is down' }]]);

    const harness = await launch({ intervalMs: 600_000,
      sweepFirstDelayMs: 20 }, hawk);

    await vi.waitFor(async () => {
      const stats = await (await get(harness, '/stats')).json() as StatsBody;

      expect(stats.sweepFailures).toBeGreaterThanOrEqual(1);
    }, WAIT);
    expect((await get(harness, '/healthz')).status).toBe(200);
    expect(harness.exit).not.toHaveBeenCalled();
  });
});

describe('serve: independence from Hawk', () => {
  it('a closed collector fails the run, FAILED goes out, and a reopened one recovers it with RECOVERED', async () => {
    const hawk = await hawkFor();
    const harness = await launch({ intervalMs: 500 }, hawk);
    const port = Number(new URL(hawk.collector.url).port);

    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'ok')).toBe(true);
    }, WAIT);
    await hawk.collector.close();
    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'failed')).toBe(true);
    }, WAIT);

    const failed = finishedRows(harness).find(row => row.status === 'failed');

    expect(failed).toMatchObject({ failedStage: 'collector_availability' });
    expect(['collector_unavailable', 'dns_error']).toContain(failed?.errorClass);
    await vi.waitFor(() => {
      expect(titles(harness.bot)).toContain('FAILED');
    }, WAIT);

    const reopened: FakeCollector = await startFakeCollector({ store: hawk.store,
      projectId: hawk.projectId,
      validTokenKey: decodeTokenKey(hawk.token) ?? '',
      port });

    cleanups.push(async () => reopened.close());
    await vi.waitFor(() => {
      expect(titles(harness.bot)).toContain('RECOVERED');
    }, WAIT);
    expect(titles(harness.bot)).toEqual(['FAILED', 'RECOVERED']);
    expect(finishedRows(harness).at(-1)?.status).toBe('ok');
    expect(harness.exit).not.toHaveBeenCalled();
  });

  it('an API that answers 503 fails the run with api_unavailable and the process stays up', async () => {
    const hawk = await hawkFor();

    hawk.api.knobs.down = true;

    const harness = await launch({}, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'failed')).toBe(true);
    }, WAIT);
    expect(finishedRows(harness)[0]).toMatchObject({ failedStage: 'api_availability',
      errorClass: 'api_unavailable' });
    expect((await get(harness, '/healthz')).status).toBe(200);
  });
});

describe('serve: start and stop', () => {
  it('stops without waiting for the SQLite lock when it cannot release its lease', async () => {
    const harness = await launch({ intervalMs: 600_000 });

    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'ok')).toBe(true);
    }, WAIT);

    const locker = openDatabase(harness.database.path);

    locker.exec('BEGIN IMMEDIATE');

    try {
      const before = performance.now();

      await harness.handle.stop();

      expect(performance.now() - before).toBeLessThan(2500);
      expect(inspect(harness, history => history.getKv(LEASE_KEY))).toBeDefined();
      expect(harness.logger.lines.some(line => line.msg === 'could not free the lease')).toBe(true);
    } finally {
      locker.close();
    }
  });

  it('turns runs left in running by an earlier process into aborted monitor_restarted', async () => {
    const harness = await launch({ intervalMs: 600_000,
      seed: (history) => {
        history.startRun({ runId: 'rsssssssssssssss',
          scenario: SEND,
          sequence: 7,
          trigger: 'schedule',
          startedAt: new Date(Date.now() - 3_600_000 * 2).toISOString() });
      } });

    expect(inspect(harness, history => history.get('rsssssssssssssss'))).toMatchObject({ status: 'aborted',
      errorClass: 'monitor_restarted' });

    const { samples } = parseMetrics(await (await get(harness, '/metrics')).text());

    expect(samples.find(sample => sample.name === 'hawk_e2e_runs_total' && sample.labels.includes(`scenario="${SEND}",status="monitor_abort",trigger="schedule"`))?.value).toBe(1);
    await vi.waitFor(() => {
      expect(finishedRows(harness).some(row => row.status === 'ok')).toBe(true);
    }, WAIT);
    expect(finishedRows(harness).find(row => row.status === 'ok')?.sequence).toBe(8);
  });

  it('keeps its lease while it runs and gives it up on stop; a second serve with another process is refused', async () => {
    const harness = await launch({ identity: { hostname: 'box-a',
      pid: 1 } });

    expect(inspect(harness, history => history.getKv(LEASE_KEY))).toContain('"pid":1');

    const second = startServe({ config: harness.config,
      logger: memoryLogger(),
      identity: { hostname: 'box-a',
        pid: 2 } });

    await expect(second).rejects.toBeInstanceOf(StartupError);
    await expect(second).rejects.toThrow(`Another serve (pid 1) is running for DATABASE_PATH ${harness.config.monitoring.databasePath}`);

    await harness.handle.stop();
    expect(inspect(harness, history => history.getKv(LEASE_KEY))).toBeUndefined();
  });

  it('frees the lease before the process exits after three hung runs, so the next serve starts at once', async () => {
    const harness = await launch({ intervalMs: 100,
      watchdogGraceMs: 50,
      timeouts: { run: 100,
        cleanup: 50 },
      identity: { hostname: 'box-a',
        pid: 1 },
      // The runner never ends and ignores its signal, as one stuck in a call would.
      runners: { [SEND]: async () => new Promise<RunResult>(() => undefined) } });
    const leaseAtExit: Array<string | undefined> = [];

    harness.exit.mockImplementation(() => {
      leaseAtExit.push(inspect(harness, history => history.getKv(LEASE_KEY)));
    });

    await vi.waitFor(() => {
      expect(harness.exit).toHaveBeenCalledWith(1);
    }, WAIT);
    expect(leaseAtExit[0]).toBeUndefined();

    const second = await startServe({ config: harness.config,
      logger: memoryLogger(),
      identity: { hostname: 'box-b',
        pid: 2 } });

    await second.stop();
  });

  it('frees the lease on request of the process and ignores a repeated request', async () => {
    const harness = await launch({ identity: { hostname: 'box-a',
      pid: 1 } });

    expect(inspect(harness, history => history.getKv(LEASE_KEY))).toContain('"pid":1');
    harness.handle.releaseLease();
    harness.handle.releaseLease();
    expect(inspect(harness, history => history.getKv(LEASE_KEY))).toBeUndefined();
  });

  it('waits one renewal period for a lease of the same host and process id, then takes it over when it did not move', async () => {
    const waits: number[] = [];
    const harness = await launch({ identity: { hostname: 'box-a',
      pid: 1,
      nonce: 'this-start' },
    clock: twinWaitClock(waits),
    seed: (history) => {
      writeLease(history, { pid: 1,
        hostname: 'box-a',
        nonce: 'previous-start',
        at: new Date().toISOString() });
    } });

    expect(waits).toEqual([LEASE_REFRESH_MS + LEASE_TWIN_MARGIN_MS]);
    expect(harness.logger.lines).toContainEqual(expect.objectContaining({ level: 'warn',
      msg: 'a lease with the same pid and hostname exists; waiting one renewal period' }));
    expect(inspect(harness, history => history.getKv(LEASE_KEY))).toContain('"nonce":"this-start"');
  });

  it('stops cleanly when a stop signal comes during the wait for a twin lease, and leaves the lease alone', async () => {
    const hawk = await hawkFor();
    const database = await tempDatabase();
    const { deps } = createTestDeps(hawk);
    const stop = new AbortController();
    let waiting: () => void = () => undefined;
    const reachedWait = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const clock: Clock = { ...systemClock,
      sleep: async (ms, signal) => {
        if (ms !== LEASE_REFRESH_MS + LEASE_TWIN_MARGIN_MS) {
          return systemClock.sleep(ms, signal);
        }

        waiting();

        return systemClock.sleep(ms, signal);
      } };
    const seededAt = new Date().toISOString();

    cleanups.push(async () => database.remove());
    seedLease(database.path, { pid: 1,
      hostname: 'box-a',
      nonce: 'twin',
      at: seededAt });

    const started = startServe({ config: { ...deps.config,
      monitoring: { ...deps.config.monitoring,
        databasePath: database.path } },
    logger: memoryLogger(),
    clock,
    signal: stop.signal,
    identity: { hostname: 'box-a',
      pid: 1,
      nonce: 'this-start' } });

    await reachedWait;
    stop.abort();

    await expect(started).rejects.toBeInstanceOf(StartupError);
    await expect(started).rejects.toThrow('stopped while waiting for the lease of an earlier process');

    const history = createHistory(openDatabase(database.path));

    expect(history.getKv(LEASE_KEY)).toContain('"nonce":"twin"');
    history.close();
  });

  it('reads the time again after the twin wait, for aborting earlier runs', async () => {
    const before = new Date('2026-03-10T12:00:00.000Z');
    const after = new Date(before.getTime() + LEASE_REFRESH_MS + LEASE_TWIN_MARGIN_MS);
    let waited = false;
    const clock: Clock = { ...systemClock,
      wallTime: () => waited ? after : before,
      sleep: async (ms, signal) => {
        if (ms !== LEASE_REFRESH_MS + LEASE_TWIN_MARGIN_MS) {
          return systemClock.sleep(ms, signal);
        }

        waited = true;

        return Promise.resolve();
      } };
    const harness = await launch({ identity: { hostname: 'box-a',
      pid: 1,
      nonce: 'this-start' },
    clock,
    intervalMs: 600_000,
    seed: (history) => {
      writeLease(history, { pid: 1,
        hostname: 'box-a',
        nonce: 'previous-start',
        at: before.toISOString() });
      history.startRun({ runId: 'rsssssssssssssss',
        scenario: SEND,
        sequence: 7,
        trigger: 'schedule',
        startedAt: new Date(before.getTime() - 3_600_000).toISOString() });
    } });

    expect(inspect(harness, history => history.get('rsssssssssssssss'))).toMatchObject({ status: 'aborted',
      finishedAt: after.toISOString() });
  });

  it('refuses to start when the lease of the same host and process id renewed during the wait', async () => {
    const hawk = await hawkFor();
    const database = await tempDatabase();
    const { deps } = createTestDeps(hawk);

    cleanups.push(async () => database.remove());
    seedLease(database.path, { pid: 1,
      hostname: 'box-a',
      nonce: 'twin',
      at: new Date().toISOString() });

    const clock = twinWaitClock([], () => {
      const history = createHistory(openDatabase(database.path));

      writeLease(history, { pid: 1,
        hostname: 'box-a',
        nonce: 'twin',
        at: new Date(Date.now() + 1000).toISOString() });
      history.close();
    });

    await expect(startServe({ config: { ...deps.config,
      monitoring: { ...deps.config.monitoring,
        databasePath: database.path } },
    logger: memoryLogger(),
    clock,
    identity: { hostname: 'box-a',
      pid: 1,
      nonce: 'this-start' } })).rejects.toThrow('Another serve (pid 1)');
  });

  it('refuses to start when the lease of another host is alive', async () => {
    const hawk = await hawkFor();
    const database = await tempDatabase();
    const { deps } = createTestDeps(hawk);

    cleanups.push(async () => database.remove());
    seedLease(database.path, { pid: 9,
      hostname: 'other-box',
      at: new Date().toISOString() });

    await expect(startServe({ config: { ...deps.config,
      monitoring: { ...deps.config.monitoring,
        databasePath: database.path } },
    logger: memoryLogger(),
    identity: { hostname: 'box-a',
      pid: 1 } })).rejects.toThrow('Another serve (pid 9)');
  });

  it.each(['UPDATE', 'DELETE'])('releases its lease when recovery writes fail during startup (%s)', async (operation) => {
    const hawk = await hawkFor();
    const database = await tempDatabase();
    const { deps } = createTestDeps(hawk);
    const db = openDatabase(database.path);
    const history = createHistory(db);
    const previous = 'raaaaaaaaaaaaaaaa';

    cleanups.push(async () => {
      history.close();
      await database.remove();
    });
    history.startRun({ runId: previous,
      scenario: SEND,
      sequence: 1,
      trigger: 'schedule',
      startedAt: '2025-01-01T00:00:00.000Z' });

    if (operation === 'DELETE') {
      history.finishRun(previous, { status: 'ok',
        finishedAt: '2025-01-01T00:00:01.000Z',
        durationMs: 1000,
        degraded: [] });
    }

    db.exec(`CREATE TRIGGER recovery_fails BEFORE ${operation} ON runs BEGIN SELECT RAISE(ABORT, 'recovery write failed'); END`);

    const config: Config = { ...deps.config,
      internal: { host: '127.0.0.1',
        port: 0 },
      monitoring: { ...deps.config.monitoring,
        scenarios: [SEND],
        databasePath: database.path } };

    await expect(startServe({ config,
      logger: memoryLogger(),
      identity: { hostname: 'original',
        pid: 1 } })).rejects.toThrow('recovery write failed');
    db.exec('DROP TRIGGER recovery_fails');

    const restarted = await startServe({ config,
      logger: memoryLogger(),
      identity: { hostname: 'restarted',
        pid: 2 } });

    cleanups.push(async () => restarted.stop());
    expect(history.getKv(LEASE_KEY)).toContain('"hostname":"restarted"');
  });

  it('keeps the original startup error when releasing the lease also fails', async () => {
    const hawk = await hawkFor();
    const database = await tempDatabase();
    const { deps } = createTestDeps(hawk);
    const db = openDatabase(database.path);
    const history = createHistory(db);
    const logger = memoryLogger();

    cleanups.push(async () => {
      history.close();
      await database.remove();
    });
    history.startRun({ runId: 'raaaaaaaaaaaaaaaa',
      scenario: SEND,
      sequence: 1,
      trigger: 'schedule',
      startedAt: '2025-01-01T00:00:00.000Z' });
    db.exec('CREATE TRIGGER recovery_fails BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, \'recovery write failed\'); END');
    db.exec('CREATE TRIGGER release_fails BEFORE DELETE ON kv BEGIN SELECT RAISE(ABORT, \'lease release failed\'); END');

    await expect(startServe({ config: { ...deps.config,
      monitoring: { ...deps.config.monitoring,
        databasePath: database.path } },
    logger })).rejects.toThrow('recovery write failed');
    expect(logger.lines).toContainEqual(expect.objectContaining({ msg: 'could not free the lease' }));
  });

  it('lets the startup lease release wait out a transient SQLite writer and restarts immediately', async () => {
    const hawk = await hawkFor();
    const database = await tempDatabase();
    const { deps } = createTestDeps(hawk);
    const config: Config = { ...deps.config,
      internal: { host: '127.0.0.1',
        port: 0 },
      monitoring: { ...deps.config.monitoring,
        scenarios: [SEND],
        databasePath: database.path } };
    const original = createHistory;
    const writer = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const recoveryError = new Error('startup recovery exhausted its lock wait');
    const releaseDelayMs = 40;

    cleanups.push(async () => database.remove());

    const injectLock = vi.spyOn(historyModule, 'createHistory').mockImplementationOnce((db) => {
      const history = original(db);
      let recoveryFailed = false;

      return { ...history,
        seedSequences: () => {
          recoveryFailed = true;
          throw recoveryError;
        },
        updateKv: (key, decide) => {
          if (recoveryFailed && key === LEASE_KEY) {
            // The writer outlasted the recovery write, and can leave during the release's busy wait.
            const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout ?? 0);

            if (timeout < releaseDelayMs) {
              throw new Error('database is locked');
            }

            Atomics.wait(writer, 0, 0, releaseDelayMs);
          }

          return history.updateKv(key, decide);
        } };
    });

    try {
      await expect(startServe({ config,
        logger: memoryLogger(),
        identity: { hostname: 'original',
          pid: 1 } })).rejects.toBe(recoveryError);
    } finally {
      injectLock.mockRestore();
    }

    const restarted = await startServe({ config,
      logger: memoryLogger(),
      identity: { hostname: 'restarted',
        pid: 2 } });

    cleanups.push(async () => restarted.stop());
  });

  it('names the path when the database cannot be opened', async () => {
    const hawk = await hawkFor();
    const database = await tempDatabase();
    const { deps } = createTestDeps(hawk);

    cleanups.push(async () => database.remove());
    // A file stands where the directory of the database should be.
    await writeFile(join(dirname(database.path), 'blocker'), 'x');

    const path = join(dirname(database.path), 'blocker', 'monitor.db');

    await expect(startServe({ config: { ...deps.config,
      monitoring: { ...deps.config.monitoring,
        databasePath: path } },
    logger: memoryLogger() })).rejects.toThrow(`Cannot open DATABASE_PATH ${path}: `);
  });

  it('stop aborts a run that is going, records monitor_stopped and can be called twice', async () => {
    const hawk = await hawkFor();

    // The event never shows up, so the run waits in event_visible.
    hawk.collector.knobs.dropEvents = true;

    const harness = await launch({}, hawk);

    await vi.waitFor(() => {
      expect(inspect(harness, history => history.list({ limit: 5 })).some(row => row.status === 'running')).toBe(true);
    }, WAIT);

    const first = harness.handle.stop();

    expect(harness.handle.stop()).toBe(first);
    await first;

    const rows = inspect(harness, history => history.list({ limit: 5 }));

    expect(rows[0]).toMatchObject({ status: 'aborted',
      errorClass: 'monitor_stopped' });
    expect(inspect(harness, history => history.getKv(LEASE_KEY))).toBeUndefined();
  });

  it.each([SEND, NOTIFY] as const)('waits for the %s scenario to remove its event after cancellation', async (scenario) => {
    const port = await reservedPort();
    const releaseRemoval = Promise.withResolvers<void>();
    let mainWaiting = false;
    let removalWaiting = false;

    const harness = await launch({ scenarios: [scenario],
      intervalMs: 600_000,
      receiverPort: port,
      resolveAddress: async () => Promise.resolve(httpAddress(port)),
      env: { RULE_CACHE_WARMUP_MS: '50' },
      wrapApi: api => ({ ...api,
        findEvents: async (...args) => {
          if (!mainWaiting) {
            mainWaiting = true;

            return new Promise((_resolve, reject) => {
              args[2].addEventListener('abort', () => {
                reject(args[2].reason as unknown);
              }, { once: true });
            });
          }

          return api.findEvents(...args);
        },
        removeEvent: async (...args) => {
          removalWaiting = true;
          await releaseRemoval.promise;

          return api.removeEvent(...args);
        } }) });

    await vi.waitFor(() => {
      expect(mainWaiting).toBe(true);
      expect(harness.hawk.store.all(harness.hawk.projectId)).toHaveLength(1);
    }, WAIT);

    const stop = harness.handle.stop();
    let endedBeforeCleanup;

    try {
      await vi.waitFor(() => {
        expect(removalWaiting).toBe(true);
      }, WAIT);
      endedBeforeCleanup = await Promise.race([stop.then(() => true), systemClock.sleep(100).then(() => false)]);
    } finally {
      releaseRemoval.resolve();
    }

    await stop;
    expect(endedBeforeCleanup).toBe(false);
    expect(harness.hawk.store.all(harness.hawk.projectId)).toHaveLength(0);
    expect(finishedRows(harness, scenario).at(-1)).toMatchObject({ status: 'aborted',
      errorClass: 'monitor_stopped' });
    expect(harness.bot.requests).toHaveLength(0);
  });

  it('/healthz is 503 once the scheduler is stopped, /readyz tells what is ready', async () => {
    const harness = await launch();

    expect((await get(harness, '/healthz')).status).toBe(200);
    expect((await get(harness, '/readyz')).status).toBe(200);
    await harness.handle.scheduler.stop();

    const response = await get(harness, '/healthz');

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'fail',
      failed: ['scheduler'] });
  });
});

describe('serve: notifications', () => {
  /**
   * Posts a body to a channel of the receiver the way Hawk would.
   * @param harness Running serve.
   * @param body Raw body.
   * @returns Response.
   */
  async function postWebhook(harness: Harness, body: string): Promise<Response> {
    return fetch(`http://127.0.0.1:${String(harness.handle.receiverPort)}/hooks/webhook/${TEST_RECEIVER_SECRET}`, { method: 'POST',
      body });
  }

  /**
   * Stores a finished failed run of the notification scenario.
   * @param history History to write to.
   */
  function seedFinished(history: History): void {
    history.startRun({ runId: 'rkkkkkkkkkkkkkkk',
      scenario: NOTIFY,
      sequence: 1,
      trigger: 'schedule',
      startedAt: new Date(Date.now() - 3_600_000).toISOString() });
    history.finishRun('rkkkkkkkkkkkkkkk', { status: 'failed',
      finishedAt: new Date(Date.now() - 3_000_000).toISOString(),
      durationMs: 1000,
      degraded: [] });
  }

  it('marks a late notification of a finished run, and a repeat of it as a duplicate', async () => {
    const harness = await launch({ scenarios: [SEND, NOTIFY],
      staggerMs: 3_600_000,
      seed: seedFinished });
    const title = `[e2e:${FAKE_ID}] rkkkkkkkkkkkkkkk ${NOTIFY}`;

    expect(harness.handle.receiverPort).toBeGreaterThan(0);
    expect((await postWebhook(harness, JSON.stringify({ title }))).status).toBe(200);
    await vi.waitFor(() => {
      expect(inspect(harness, history => history.get('rkkkkkkkkkkkkkkk'))?.lateNotificationAt).toBeDefined();
    }, WAIT);
    expect(inspect(harness, history => history.get('rkkkkkkkkkkkkkkk'))?.lateNotificationChannel).toBe('webhook');

    await postWebhook(harness, JSON.stringify({ title }));
    await vi.waitFor(() => {
      expect(inspect(harness, history => history.get('rkkkkkkkkkkkkkkk'))?.lateDuplicateNotificationAt).toBeDefined();
    }, WAIT);
  });

  it('ignores a notification of another instance and one with an unknown run id', async () => {
    const harness = await launch({ scenarios: [SEND, NOTIFY],
      staggerMs: 3_600_000,
      seed: seedFinished });

    await postWebhook(harness, JSON.stringify({ title: `[e2e:other] rkkkkkkkkkkkkkkk ${NOTIFY}` }));
    await postWebhook(harness, JSON.stringify({ title: `[e2e:${FAKE_ID}] rnnnnnnnnnnnnnnn ${NOTIFY}` }));
    await vi.waitFor(() => {
      expect(harness.logger.lines.filter(line => line.msg === 'late notification')).toHaveLength(2);
    }, WAIT);
    expect(inspect(harness, history => history.get('rkkkkkkkkkkkkkkk'))?.lateNotificationAt).toBeUndefined();
  });

  it('has no receiver when the notification scenario is off', async () => {
    const harness = await launch();

    expect(harness.handle.receiverPort).toBeUndefined();
  });

  /**
   * Provisions the rule the way an earlier process did, so a run sees no change of its own.
   * @param hawk Fake Hawk.
   * @param config Configuration of the serve.
   * @param port Port of the receiver.
   * @returns Resolves when the rule is in place.
   */
  async function preProvision(hawk: FakeHawk, config: Config, port: number): Promise<void> {
    const { deps } = createTestDeps(hawk);
    const provisioner = createProvisioner({ api: deps.api,
      clock: deps.clock,
      projectId: hawk.projectId,
      instanceId: config.instanceId,
      secret: TEST_RECEIVER_SECRET,
      loop: true,
      warmupMs: 65_000 });

    await provisioner.provision(httpAddress(port), AbortSignal.timeout(5000));
  }

  it('takes the warmup of the last rule change from the database, so the first run is skipped', async () => {
    const hawk = await hawkFor();
    const port = await reservedPort();
    const { deps } = createTestDeps(hawk, { env: { RECEIVER_SECRET: TEST_RECEIVER_SECRET,
      TUNNEL_METRICS_URL: 'http://127.0.0.1:9100' } });

    await preProvision(hawk, deps.config, port);

    const harness = await launch({ scenarios: [NOTIFY],
      receiverPort: port,
      env: { RULE_CACHE_WARMUP_MS: '65000' },
      resolveAddress: async receiverPort => Promise.resolve(httpAddress(receiverPort)),
      seed: (history) => {
        history.setKv(MATCH_CHANGED_KEY, new Date(Date.now() - 10_000).toISOString());
      } }, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness, NOTIFY)).not.toHaveLength(0);
    }, WAIT);

    const [row] = finishedRows(harness, NOTIFY);

    expect(row).toMatchObject({ status: 'skipped',
      skipReason: 'rule_cache_warmup' });

    const stage = inspect(harness, history => history.get(row?.runId ?? ''))?.result?.stages.find(item => item.name === 'notification_formed');
    const remaining = stage?.details?.warmupRemainingMs;

    expect(remaining).toBeGreaterThan(40_000);
    expect(remaining).toBeLessThanOrEqual(55_000);
  });

  it('never waits longer than the warmup when the stored time is in the future', async () => {
    const hawk = await hawkFor();
    const port = await reservedPort();
    const { deps } = createTestDeps(hawk, { env: { RECEIVER_SECRET: TEST_RECEIVER_SECRET,
      TUNNEL_METRICS_URL: 'http://127.0.0.1:9100' } });

    await preProvision(hawk, deps.config, port);

    const harness = await launch({ scenarios: [NOTIFY],
      receiverPort: port,
      env: { RULE_CACHE_WARMUP_MS: '65000' },
      resolveAddress: async receiverPort => Promise.resolve(httpAddress(receiverPort)),
      seed: (history) => {
        history.setKv(MATCH_CHANGED_KEY, new Date(Date.now() + 600_000).toISOString());
      } }, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness, NOTIFY)).not.toHaveLength(0);
    }, WAIT);

    const [row] = finishedRows(harness, NOTIFY);
    const stage = inspect(harness, history => history.get(row?.runId ?? ''))?.result?.stages.find(item => item.name === 'notification_formed');

    expect(row?.status).toBe('skipped');
    expect(stage?.details?.warmupRemainingMs).toBeLessThanOrEqual(65_000);
  });

  describe('after the tunnel address changed', () => {
    const servers: Server[] = [];

    afterEach(async () => {
      for (const server of servers.splice(0)) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    });

    /**
     * Starts a proxy that does not answer the first requests and then forwards to the receiver.
     * @param receiverPort Port the receiver listens on.
     * @param silentHits How many first requests get a wrong answer.
     * @returns The port of the proxy and the number of requests it saw.
     */
    async function lateProxy(receiverPort: number, silentHits: number): Promise<Proxy> {
      let hits = 0;
      const server = createServer((req, res) => {
        hits += 1;

        const chunks: Buffer[] = [];

        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          if (hits <= silentHits) {
            res.statusCode = 200;
            res.end('not the receiver');

            return;
          }

          const headers = new Headers();

          for (const [name, value] of Object.entries(req.headers)) {
            if (typeof value === 'string' && !['connection', 'content-length', 'host'].includes(name)) {
              headers.set(name, value);
            }
          }

          fetch(`http://127.0.0.1:${String(receiverPort)}${req.url ?? '/'}`, { method: req.method ?? 'GET',
            headers,
            ...req.method === 'POST' ? { body: Buffer.concat(chunks) } : {} }).then(async (answer) => {
            res.statusCode = answer.status;
            res.end(await answer.text());
          })
            .catch(() => {
              res.destroy();
            });
        });
      });

      servers.push(server);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });

      return { port: (server.address() as AddressInfo).port,
        hits: () => hits };
    }

    it('waits for the new address to answer before it changes the rule, and the next run is ok', async () => {
      const hawk = await hawkFor();
      const receiverPort = await reservedPort();
      const { deps } = createTestDeps(hawk, { env: { RECEIVER_SECRET: TEST_RECEIVER_SECRET,
        TUNNEL_METRICS_URL: 'http://127.0.0.1:9100',
        RULE_CACHE_WARMUP_MS: '50' } });

      await preProvision(hawk, deps.config, receiverPort);

      const proxy = await lateProxy(receiverPort, 2);
      let current = receiverPort;
      const harness = await launch({ scenarios: [NOTIFY],
        receiverPort,
        intervalMs: 1500,
        addressPollMs: 20,
        env: { RULE_CACHE_WARMUP_MS: '50' },
        resolveAddress: async () => Promise.resolve(httpAddress(current)) }, hawk);

      await vi.waitFor(() => {
        expect(finishedRows(harness, NOTIFY).some(row => row.status === 'ok')).toBe(true);
      }, WAIT);

      // The tunnel restarted under a new address; the proxy stands for it.
      current = proxy.port;
      await vi.waitFor(() => {
        expect(finishedRows(harness, NOTIFY).filter(row => row.status === 'ok')).toHaveLength(2);
      }, WAIT);
      expect(proxy.hits()).toBeGreaterThanOrEqual(3);
    });
  });
  it('a manual run during the warmup of the rule cache answers 200 with the status skipped', async () => {
    const hawk = await hawkFor();
    const port = await reservedPort();
    const { deps } = createTestDeps(hawk, { env: { RECEIVER_SECRET: TEST_RECEIVER_SECRET,
      TUNNEL_METRICS_URL: 'http://127.0.0.1:9100' } });

    await preProvision(hawk, deps.config, port);

    const harness = await launch({ scenarios: [NOTIFY],
      receiverPort: port,
      intervalMs: 600_000,
      runToken: 'serve-run-token-0123456789-0123456789',
      env: { RULE_CACHE_WARMUP_MS: '65000' },
      resolveAddress: async receiverPort => Promise.resolve(httpAddress(receiverPort)),
      seed: (history) => {
        history.setKv(MATCH_CHANGED_KEY, new Date(Date.now() - 10_000).toISOString());
      } }, hawk);

    await vi.waitFor(() => {
      expect(finishedRows(harness, NOTIFY)).toHaveLength(1);
    }, WAIT);

    const response = await fetch(`http://127.0.0.1:${String(harness.handle.port)}/runs/${NOTIFY}?wait=true`, { method: 'POST',
      headers: Object.fromEntries([['authorization', 'Bearer serve-run-token-0123456789-0123456789']]) });
    const body = await response.json() as RunRow;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: 'skipped',
      skipReason: 'rule_cache_warmup',
      trigger: 'manual' });
  });
});
