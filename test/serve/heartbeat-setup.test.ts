import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/load.js';
import { scenarioSettings } from '../../src/config/scenario.js';
import { createRedactor } from '../../src/errors/redact.js';
import { createScheduler } from '../../src/scheduler/scheduler.js';
import { createServeHeartbeat } from '../../src/serve/heartbeat-setup.js';
import { openDatabase } from '../../src/storage/database.js';
import { createHistory } from '../../src/storage/history.js';
import type { History } from '../../src/storage/history.js';
import { heartbeatFirstDueKey, heartbeatFirstSeenKey } from '../../src/storage/keys.js';
import { testConfig } from '../support/config.js';
import { createFakeClock } from '../support/fake-clock.js';
import type { FakeClock } from '../support/fake-clock.js';
import { startFakeHealthchecks } from '../support/fake-healthchecks.js';
import type { FakeHealthchecks } from '../support/fake-healthchecks.js';
import { memoryLogger } from '../support/logger.js';
import type { MemoryLogger } from '../support/logger.js';
import { runResultFixture } from '../support/run-result.js';

const SEND = 'send-and-receive-event' as const;
const PROBE = 'endpoints-probe' as const;
const T = new Date('2026-03-10T12:00:00.000Z');
const SECOND_MS = 1000;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

/** One process of the monitor as far as the heartbeat sees it. */
interface Process {
  /** Clock of the process. */
  clock: FakeClock;
  /** Log of the heartbeat. */
  logger: MemoryLogger;
  /** Makes one beat. */
  beat: () => Promise<string>;
  /** Stops the scheduler. */
  stop: () => Promise<void>;
}

/**
 * Builds the heartbeat of a process that starts at a given moment.
 * @param history History shared by the processes, the home of `kv`.
 * @param url Address to ping.
 * @param startAt Wall-clock moment the process starts.
 * @param firstDelayMs Delay before the first planned run.
 * @returns The clock, the log and a beat function.
 */
function processAt(history: History, url: string, startAt: Date, firstDelayMs = 0): Process {
  const clock = createFakeClock({ wall: startAt });
  const logger = memoryLogger();
  const base = testConfig();
  // The test config allows a ping 100 ms, which a loaded machine misses.
  const config: Config = { ...base,
    httpTimeoutMs: 5000,
    monitoring: { ...base.monitoring,
      scenarios: [PROBE, SEND],
      staggerMs: firstDelayMs,
      heartbeat: { url,
        intervalMs: 10_000 } } };
  const awaitStop = async (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
    signal.addEventListener('abort', () => {
      resolve();
    }, { once: true });
  });
  const unexpectedRun = async (): Promise<never> => Promise.reject(new Error('The gate should prevent this run'));
  const scheduler = createScheduler({ config,
    clock,
    history,
    logger,
    redact: createRedactor([]),
    runners: {
      [PROBE]: async ({ runId, sequence }) => Promise.resolve(runResultFixture({ runId,
        sequence,
        scenario: PROBE })),
      [SEND]: unexpectedRun,
    },
    beforeFirstRun: { [SEND]: awaitStop },
    exit: () => undefined });
  const alerter = { health: () => ({ backlogAgeMs: null,
    rejectedInRow: 0,
    storageFailing: false }) };

  scheduler.start();
  cleanups.push(async () => scheduler.stop());

  const heartbeat = createServeHeartbeat({ config,
    clock,
    logger,
    redact: createRedactor([]),
    scheduler,
    alerter,
    metrics: { heartbeatFailed: () => undefined } });

  if (heartbeat === undefined) {
    throw new Error('heartbeat expected');
  }

  return { clock,
    logger,
    beat: async () => heartbeat.beatOnce(new AbortController().signal),
    stop: async () => scheduler.stop() };
}

/**
 * Gives how long a verdict stays fresh.
 * @returns Interval plus watchdog of the scenario.
 */
function freshnessMs(): number {
  const settings = scenarioSettings(testConfig(), SEND);

  return settings.intervalMs + settings.watchdogMs;
}

describe('createServeHeartbeat: first sighting of a scenario', () => {
  it('keeps heartbeat before the first planned run and detects a restart loop after it', async () => {
    const history = createHistory(openDatabase(':memory:'));
    const check = await startFakeHealthchecks();
    const delay = 30 * 60 * SECOND_MS;
    const fresh = freshnessMs();

    cleanups.push(async () => check.close());
    await processAt(history, check.url, T, delay).stop();

    const restartAt = T.getTime() + delay - SECOND_MS;
    const second = processAt(history, check.url, new Date(restartAt), delay);

    expect(await second.beat()).toBe('sent');
    await second.clock.advance(SECOND_MS + fresh);
    expect(await second.beat()).toBe('sent');
    await second.clock.advance(1);
    expect(await second.beat()).toBe('skipped');

    await second.stop();

    const third = processAt(history, check.url, second.clock.wallTime(), delay);

    expect(await third.beat()).toBe('skipped');
    expect(check.pings).toBe(2);
  });

  it('keeps the remaining time scheduled from a legacy first sighting when upgrading', async () => {
    const history = createHistory(openDatabase(':memory:'));
    const check = await startFakeHealthchecks();
    const delay = 30 * 60 * SECOND_MS;

    cleanups.push(async () => check.close());
    history.setKv(heartbeatFirstSeenKey(SEND), T.toISOString());

    const restartAt = T.getTime() + delay - SECOND_MS;
    const process = processAt(history, check.url, new Date(restartAt), delay);

    expect(await process.beat()).toBe('sent');
    await process.clock.advance(SECOND_MS + freshnessMs() + 1);
    expect(await process.beat()).toBe('skipped');
  });

  it('keeps counting from the first start when the process restarts, so a crash loop goes stale', async () => {
    const history = createHistory(openDatabase(':memory:'));
    const fresh = freshnessMs();

    await processAt(history, 'http://127.0.0.1:9/ping/x', T).stop();

    const second = processAt(history, 'http://127.0.0.1:9/ping/x', new Date(T.getTime() + fresh - 10 * SECOND_MS));

    await second.clock.advance(11 * SECOND_MS);
    expect(await second.beat()).toBe('skipped');
    expect(second.logger.lines.some(line => line.msg === `heartbeat is not sent: ${SEND} has no verdict`)).toBe(true);
  });

  it('is not stale before the window of the first start has passed', async () => {
    const history = createHistory(openDatabase(':memory:'));
    const check: FakeHealthchecks = await startFakeHealthchecks();

    cleanups.push(async () => check.close());
    await processAt(history, check.url, T).stop();

    const second = processAt(history, check.url, new Date(T.getTime() + freshnessMs() - 10 * SECOND_MS));

    expect(await second.beat()).toBe('sent');
  });

  it('ignores the stored sighting once a verdict exists, and deletes it', async () => {
    const history = createHistory(openDatabase(':memory:'));
    const check = await startFakeHealthchecks();
    const fresh = freshnessMs();

    cleanups.push(async () => check.close());
    await processAt(history, check.url, T).stop();
    history.saveFinishedRun({ runId: 'earlier-verdict',
      scenario: SEND,
      sequence: 1,
      trigger: 'schedule',
      startedAt: T.toISOString() }, { status: 'failed',
      errorClass: 'collector_unavailable',
      finishedAt: new Date(T.getTime() + 5 * SECOND_MS).toISOString(),
      durationMs: 5 * SECOND_MS,
      degraded: [] });

    const second = processAt(history, check.url, new Date(T.getTime() + fresh - 10 * SECOND_MS));

    await second.clock.advance(11 * SECOND_MS);
    expect(await second.beat()).toBe('sent');
    expect(history.getKv(heartbeatFirstDueKey(SEND))).toBeUndefined();
  });

  it('removes the stored sighting of a scenario that is no longer configured', () => {
    const history = createHistory(openDatabase(':memory:'));

    history.setKv(heartbeatFirstSeenKey('check-notification'), T.toISOString());
    history.setKv(heartbeatFirstDueKey('check-notification'), T.toISOString());
    processAt(history, 'http://127.0.0.1:9/ping/x', T);
    expect(history.getKv(heartbeatFirstSeenKey('check-notification'))).toBeUndefined();
    expect(history.getKv(heartbeatFirstDueKey('check-notification'))).toBeUndefined();
    expect(history.getKv(heartbeatFirstDueKey(SEND))).toBe(T.toISOString());
  });

  it('falls back to the start of the process when kv cannot be used', async () => {
    const real = createHistory(openDatabase(':memory:'));
    const history: History = { ...real,
      setKv: () => {
        throw new Error('disk full');
      } };
    const check = await startFakeHealthchecks();

    cleanups.push(async () => check.close());

    const only = processAt(history, check.url, T);

    expect(await only.beat()).toBe('sent');
    expect(only.logger.lines.some(line => line.level === 'warn')).toBe(true);
  });
});
