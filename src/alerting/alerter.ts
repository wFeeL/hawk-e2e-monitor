import type { Config } from '../config/load.js';
import type { RunResult } from '../engine/result.js';
import type { Redactor } from '../errors/redact.js';
import { isCheckError } from '../errors/taxonomy.js';
import type { Logger } from '../log/logger.js';
import type { ScenarioName } from '../scenarios/names.js';
import type { History } from '../storage/history.js';
import { HttpStatus } from '../net/http-status.js';
import type { AlertLevelState, AlertMessage, AlertStateRow, OutboxRow } from '../storage/types.js';
import type { RunRow } from '../storage/types.js';
import type { Clock } from '../time/clock.js';
import { sendNotify } from './notify.js';
import { AVAILABILITY_STAGES, decideAlert, plannedTransport, shareEpisode } from './state.js';
import type { AlertKind } from './state.js';
import { alertText, plainAlertText, storageFailingText } from './text.js';
import type { AlertTextInput } from './text.js';
import { MS_PER_DAY } from '../time/units.js';
import { scenarioSettings } from '../config/scenario.js';

/** Age of the oldest undelivered alert after which the alerts count as not delivered. */
export const ALERT_BACKLOG_LIMIT_MS = 1_800_000;
const FLUSH_BATCH = 50;
const MAX_RETRY_PAUSE_MS = 600_000;
const REJECTED_LOG_EVERY = 3;
const REJECTIONS_BEFORE_SKIP = 3;

/** A send that did not succeed. */
interface SendFailure {
  /** What the send threw. */
  error: unknown;
}

/** A state transition whose write is still pending. */
interface PendingWrite {
  /** State to write with the message. */
  state: AlertStateRow;
  /** Alert to keep until SQLite or the direct sender accepts it. */
  message?: AlertMessage;
  /** Outcome of the direct send, when it was attempted. */
  direct?: 'sending' | 'sent' | 'failed';
}

/** A finished run awaiting the first successful state read. */
interface PendingRun {
  /** Finished run. */
  row: RunRow;
  /** Full result, when available. */
  result: RunResult | undefined;
  /** Time the result reached the alerter. */
  at: string;
}

/** What the alerter needs from outside. */
export interface AlerterDeps {
  /** Store of the alert state and the queue. */
  history: History;
  /** Log of the alerter. */
  logger: Logger;
  /** Time source and sleeper. */
  clock: Clock;
  /** Masks secrets in every text. */
  redact: Redactor;
  /** Configuration: instance id, HTTP time limit and the `monitoring` settings. */
  config: Config;
  /** Replaces `sendNotify`, for tests. */
  send?: typeof sendNotify;
}

/** What a `flush` did. */
export interface FlushResult {
  /** Messages delivered, or logged when there is no URL. */
  sent: number;
  /** Messages whose delivery failed. */
  failed: number;
}

/** Health figures for `/stats` and `/readyz`. */
export interface AlerterHealth {
  /** Age of the oldest message that is neither sent nor dropped; null when none waits. */
  backlogAgeMs: number | null;
  /** Rejections by codex.bot in a row. */
  rejectedInRow: number;
  /** True from a failed storage call until the next successful write. */
  storageFailing: boolean;
}

/** Turns finished runs into alerts and delivers them. */
export interface Alerter {
  /**
   * Reads the current incident for central delivery without querying SQLite.
   * @param scenario Enabled scenario.
   * @returns Announced level, or ok when there is no independent incident.
   */
  incident(scenario: ScenarioName): AlertLevelState;
  /**
   * Checks the cached storage status without blocking a scrape on SQLite.
   * @returns Whether a storage call failed or a write or decision is pending.
   */
  storageFailing(): boolean;
  /**
   * Decides what a finished run means for the alert state and queues the message; never throws.
   * When the storage fails the transition stays in memory and the message can go out directly.
   * @param row Finished run.
   * @param result Full result of the run, when there is one.
   * @returns Kind of the message produced, if any.
   */
  onRunFinished(row: RunRow, result: RunResult | undefined): AlertKind | undefined;
  /**
   * Sends the queued messages that are due, in order, and stops at the first failure; never rejects.
   * @param signal Cancels the sending.
   * @returns How many messages were sent and how many failed.
   */
  flush(signal: AbortSignal): Promise<FlushResult>;
  /** Starts the retry timer; after this, a queued message is also flushed at once. */
  start(): void;
  /**
   * Stops sending and tries to persist pending writes.
   * @returns Resolves after any active send settles and the final write attempt ends.
   */
  stop(): Promise<void>;
  /**
   * Reads the health figures.
   * @param scope Count all queued alerts by default, or only active ones for readiness and heartbeat.
   * @returns Backlog age, rejections in a row and the storage flag.
   */
  health(scope?: 'active' | 'all'): AlerterHealth;
  /**
   * Counts failed storage calls.
   * @returns Number since the start.
   */
  failures(): number;
}

/**
 * Describes a thrown value for a log or a stored error text.
 * @param error Anything thrown.
 * @returns Its message.
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Creates the alerter.
 * @param deps History, logger, clock, redactor, configuration and an optional sender.
 * @returns Alerter that is not started yet.
 */
export function createAlerter(deps: AlerterDeps): Alerter {
  const { history, logger, clock, redact, config } = deps;
  const send = deps.send ?? sendNotify;
  const { monitoring } = config;
  const metricsOnly = monitoring.alertDelivery === 'metrics';
  const stopper = new AbortController();
  // The last state per scenario keeps decisions right while the storage is down.
  const memory = new Map<ScenarioName, AlertStateRow>();
  let started = false;
  let loop: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let flushing: Promise<FlushResult> | undefined;
  let again = false;
  let direct: Promise<void> = Promise.resolve();
  let directActive = false;
  let rejectedInRow = 0;
  let storageFailing = false;
  let storageNoticeSent = false;
  let storageFailures = 0;
  const pendingWrites: PendingWrite[] = [];
  const pendingRuns: PendingRun[] = [];

  // Restore before the first scrape. A read error must not publish a recovery.
  if (metricsOnly) {
    for (const state of history.alertStates()) {
      if (monitoring.scenarios.includes(state.scenario)) {
        memory.set(state.scenario, state);
      }
    }
  }

  const incident: Alerter['incident'] = (scenario) => {
    const state = memory.get(scenario);

    return state?.announced === true ? state.state : 'ok';
  };

  const nowIso = (): string => clock.wallTime().toISOString();
  // A health probe only reads; it raises the flag but is not a failed write, so it stays out of the counter.
  const storageFailed = (error: unknown, what: string, counted = true): void => {
    storageFailing = true;

    if (counted) {
      storageFailures += 1;
    }

    logger.error(`alert storage failed: ${what}`, { error });
  };
  const storageWorked = (): void => {
    storageFailing = false;
    storageNoticeSent = false;
  };

  const queueWrite = (state: AlertStateRow, message?: AlertMessage): void => {
    const last = pendingWrites.findLastIndex(write => write.state.scenario === state.scenario);

    if (last >= 0 && pendingWrites[last]?.message === undefined) {
      pendingWrites.splice(last, 1);
    }

    memory.set(state.scenario, state);
    pendingWrites.push({ state,
      ...message === undefined ? {} : { message } });
  };

  /**
   * Finds the states of the scenarios that may lead an outage for `scenario`: other scenarios of this monitor that run at least as often as `CHECK_INTERVAL_MS`, fail and announced it, and ran recently.
   * @param scenario Scenario the leaders are looked up for.
   * @returns The leading states; empty when the stored states cannot be read, so that nothing is held back.
   */
  const leadersOf = (scenario: ScenarioName): AlertStateRow[] => {
    try {
      // Metrics mode already loaded the enabled states under the serve lease.
      const stored = metricsOnly ? [] : history.alertStates();
      const states = new Map(stored.map(state => [state.scenario, state]));

      for (const [name, state] of memory) {
        states.set(name, state);
      }

      return [...states.values()].filter((state) => {
        if (state.scenario === scenario || !monitoring.scenarios.includes(state.scenario)) {
          return false;
        }

        const { intervalMs, watchdogMs } = scenarioSettings(config, state.scenario);

        return intervalMs <= monitoring.intervalMs && state.state === 'failing' && state.announced
          && Date.parse(nowIso()) - Date.parse(state.updatedAt) <= intervalMs + watchdogMs;
      });
    } catch (error) {
      storageFailed(error, 'read', false);

      return [];
    }
  };

  /**
   * Marks the failing state of a scenario as not announced, so that the next failed run of any scenario announces the outage again.
   * @param scenario Scenario whose message was given up on.
   * @param episode When supplied, only unannounce an alert for the same episode.
   */
  const unannounce = (scenario: ScenarioName, episode?: AlertStateRow): void => {
    try {
      const state = memory.get(scenario) ?? history.alertState(scenario);

      if (state?.state !== 'failing' || !state.announced) {
        return;
      }

      if (episode !== undefined && state.episodeStartedAt !== episode.episodeStartedAt) {
        return;
      }

      queueWrite({ ...state,
        announced: false });
    } catch (error) {
      storageFailed(error, 'save');
    }
  };

  /**
   * Delivers a text now, without the queue; used while the storage is down.
   * @param text HTML text.
   * @param scenario Scenario for the log when there is no URL.
   * @returns Whether the attempt was confirmed; never rejects.
   */
  const sendDirect = async (text: string, scenario: ScenarioName): Promise<boolean> => {
    try {
      if (monitoring.alertNotifyUrl === undefined) {
        logger.warn('alert', { scenario,
          text });
      } else {
        await send(monitoring.alertNotifyUrl, text, { httpTimeoutMs: config.httpTimeoutMs,
          clock }, stopper.signal);
      }

      return true;
    } catch (error) {
      logger.error('alert could not be sent directly', { error: redact(describe(error)) });

      return false;
    }
  };

  const firstUndelivered = (): PendingWrite | undefined => pendingWrites.find(write => write.message !== undefined && write.direct !== 'sent');

  const oldestPending = (): string | undefined => {
    const write = firstUndelivered()?.message?.at;
    const run = pendingRuns[0]?.at;

    return run !== undefined && (write === undefined || run < write) ? run : write;
  };

  const canSendDirect = (at: string): boolean => {
    try {
      const oldest = history.oldestUnsentAlert();

      return oldest === undefined || oldest > at;
    } catch {
      return false;
    }
  };

  const sendAfterStorageFailure = (scenario: ScenarioName, error: unknown): void => {
    if (metricsOnly || stopper.signal.aborted) {
      return;
    }

    const notice = storageNoticeSent
      ? undefined
      : storageFailingText(config.instanceId, describe(error), redact);

    if (notice === undefined && directActive) {
      return;
    }

    storageNoticeSent = true;
    directActive = true;
    direct = direct.then(async () => {
      if (notice !== undefined && !stopper.signal.aborted) {
        await sendDirect(notice, scenario);
      }

      while (!stopper.signal.aborted) {
        const next = firstUndelivered();

        if (next?.message === undefined || next.direct === 'failed' || !canSendDirect(next.message.at)) {
          return;
        }

        next.direct = 'sending';
        next.direct = await sendDirect(next.message.text, next.state.scenario) ? 'sent' : 'failed';
      }
    }).finally(() => {
      directActive = false;
    });
  };

  const writePending = (): void => {
    for (let next = pendingWrites[0]; next !== undefined && next.direct !== 'sending'; next = pendingWrites[0]) {
      try {
        history.saveAlert(next.state, next.direct === 'sent' ? undefined : next.message);
        pendingWrites.shift();
        storageWorked();
      } catch (error) {
        storageFailed(error, 'save');

        if (firstUndelivered() !== undefined) {
          sendAfterStorageFailure(next.state.scenario, error);
        }

        return;
      }
    }
  };

  const isStale = (at: string, now: string): boolean => Date.parse(now) - Date.parse(at) > MS_PER_DAY;

  const expirePending = (now: string): void => {
    for (const write of [...pendingWrites]) {
      const { message, state } = write;

      if (message === undefined || write.direct === 'sent' || write.direct === 'sending' || !isStale(message.at, now)) {
        continue;
      }

      delete write.message;
      unannounce(state.scenario, state);
      logger.error('alert dropped', { scenario: state.scenario,
        runId: message.runId,
        createdAt: message.at });
    }
  };

  // Messages the bot accepted whose "sent" mark could not be written; they are never sent again.
  const delivered = new Set<number>();

  /**
   * Writes the "sent" mark of a message the bot accepted.
   * @param id Message id.
   * @returns False when the write failed, so the caller stops and the mark is retried first on the next flush.
   */
  const markSent = (id: number): boolean => {
    try {
      history.alertAttempt(id, { sentAt: nowIso() });
      delivered.delete(id);

      return true;
    } catch (error) {
      storageFailed(error, 'mark');

      return false;
    }
  };

  /**
   * Sends one message.
   * @param row Message.
   * @param signal Cancels the sending.
   * @returns Undefined when the bot accepted it, otherwise what went wrong.
   */
  const trySend = async (row: OutboxRow, signal: AbortSignal): Promise<SendFailure | undefined> => {
    try {
      await send(monitoring.alertNotifyUrl ?? '', row.text, { httpTimeoutMs: config.httpTimeoutMs,
        clock }, signal);
      rejectedInRow = 0;

      return undefined;
    } catch (error) {
      return { error };
    }
  };

  /**
   * Records a failed delivery and says whether the bot rejected the message itself, which is a 200 without `OK!` or a 400.
   * Every other answer (429, 401, 5xx) and a missing answer only say the bot cannot take messages now.
   * @param row Message.
   * @param error What the send threw.
   * @param now Time of the flush, ISO.
   * @returns True when the message itself was rejected.
   */
  const recordFailure = (row: OutboxRow, error: unknown, now: string): boolean => {
    const pause = Math.min(monitoring.alertRetryMs * 2 ** row.attempts, MAX_RETRY_PAUSE_MS);
    const nextAttemptAt = new Date(Date.parse(now) + pause).toISOString();
    const rejected = isCheckError(error) && error.errorClass === 'alert_rejected';
    const ofMessage = rejected && (error.facts.status === HttpStatus.ok || error.facts.status === HttpStatus.badRequest);
    const reason = redact(describe(error));

    if (ofMessage) {
      history.alertRejected(row.id, nextAttemptAt, reason);
    } else {
      history.alertAttempt(row.id, { nextAttemptAt,
        error: reason });
    }

    rejectedInRow = rejected ? rejectedInRow + 1 : 0;

    if (rejectedInRow > 0 && rejectedInRow % REJECTED_LOG_EVERY === 0) {
      logger.error('codex.bot rejected 3 alerts in a row; check ALERT_NOTIFY_URL', { rejectedInRow });
    }

    logger.warn('alert delivery failed', { scenario: row.scenario,
      error: reason,
      retryInMs: pause });

    return ofMessage;
  };

  /**
   * Drops a message that is too old.
   * @param row Message.
   * @param now Time of the flush, ISO.
   * @returns True when the message was dropped.
   */
  const dropIfStale = (row: OutboxRow, now: string): boolean => {
    if (!isStale(row.createdAt, now)) {
      return false;
    }

    history.alertAttempt(row.id, { droppedAt: now,
      error: 'dropped after 24 hours' });
    unannounce(row.scenario);
    writePending();
    logger.error('alert dropped', { scenario: row.scenario,
      runId: row.runId,
      createdAt: row.createdAt });

    return true;
  };

  const deliver = async (signal: AbortSignal): Promise<FlushResult> => {
    const result = { sent: 0,
      failed: 0 };

    // Outbox rows belong to notify. A scrape cannot acknowledge them.
    if (metricsOnly) {
      return result;
    }

    const now = nowIso();
    const rows = history.unsentAlerts(FLUSH_BATCH);

    for (let index = 0; index < rows.length && !signal.aborted; index += 1) {
      const row = rows[index];

      if (row === undefined) {
        break;
      }

      if (delivered.has(row.id)) {
        if (markSent(row.id)) {
          continue;
        }

        break;
      }

      const waiting = oldestPending();

      if (waiting !== undefined && waiting < row.createdAt) {
        break;
      }

      if (dropIfStale(row, now)) {
        continue;
      }

      if (row.nextAttemptAt > now) {
        break;
      }

      if (monitoring.alertNotifyUrl === undefined) {
        logger.warn('alert', { scenario: row.scenario,
          text: row.text });
        history.alertAttempt(row.id, { sentAt: now });
        result.sent += 1;
        continue;
      }

      const failure = await trySend(row, signal);

      if (failure === undefined) {
        result.sent += 1;
        delivered.add(row.id);

        if (!signal.aborted && markSent(row.id)) {
          continue;
        }

        break;
      }

      if (signal.aborted) {
        break;
      }

      const rejected = recordFailure(row, failure.error, now);

      result.failed += 1;

      if (!rejected || row.rejections + 1 < REJECTIONS_BEFORE_SKIP) {
        break;
      }

      // The head was rejected three times: the bot works only if another message gets through.
      const nextIndex = rows.findIndex((item, at) => at > index && !delivered.has(item.id) && !dropIfStale(item, now));
      const next = rows[nextIndex];

      if (next === undefined || next.nextAttemptAt > now || (waiting !== undefined && waiting < next.createdAt)) {
        break;
      }

      const second = await trySend(next, signal);

      if (second !== undefined) {
        if (!signal.aborted) {
          result.failed += 1;
          recordFailure(next, second.error, now);
        }

        break;
      }

      delivered.add(next.id);
      result.sent += 1;

      if (signal.aborted) {
        break;
      }

      history.alertAttempt(row.id, { droppedAt: now,
        error: 'rejected by codex.bot 3 times' });
      unannounce(row.scenario);
      writePending();
      logger.error('alert dropped after rejections', { scenario: row.scenario,
        runId: row.runId,
        text: row.text });
      index = nextIndex;

      if (!markSent(next.id)) {
        break;
      }
    }

    return result;
  };

  /**
   * Builds the alert text, or a plain one when the full text cannot be built, so a transition is never left without a message.
   * @param kind Kind of the alert.
   * @param input Everything the full text needs.
   * @returns HTML text.
   */
  const textOf = (kind: AlertKind, input: AlertTextInput): string => {
    try {
      return alertText(input, redact);
    } catch (error) {
      logger.error('alert text could not be built', { error: redact(describe(error)) });

      return plainAlertText(kind, input.scenario, config.instanceId);
    }
  };

  const decideRun = ({ row, result, at }: PendingRun, previous: AlertStateRow | undefined): AlertKind | undefined => {
    const first = decideAlert(previous, row, { alertAfterFailures: scenarioSettings(config, row.scenario).alertAfterFailures,
      repeatsOn: config.repeatEveryNRuns > 0,
      transportMode: config.transportMode }, at, { transport: result?.transport ?? plannedTransport(row.scenario, row.sequence, config.transportMode) });
    const heldBack = previous?.state === 'failing' && !previous.announced;
    const outage = row.status !== 'ok' && row.failedStage !== undefined && AVAILABILITY_STAGES.includes(row.failedStage);
    const { state, kind } = shareEpisode(previous, first, row, heldBack || outage ? leadersOf(row.scenario) : []);

    if (state !== previous) {
      const message = metricsOnly || kind === undefined
        ? undefined
        : { text: textOf(kind, { kind,
            instanceId: config.instanceId,
            scenario: row.scenario,
            row,
            state,
            ...result === undefined ? {} : { result },
            now: at }),
          runId: row.runId,
          at };

      queueWrite(state, message);
    } else {
      memory.set(row.scenario, state);
    }

    return kind;
  };

  const processPending = (now: string): AlertKind | undefined => {
    expirePending(now);
    let kind: AlertKind | undefined;

    for (let next = pendingRuns[0]; next !== undefined; next = pendingRuns[0]) {
      const { at, row } = next;

      if (isStale(at, now)) {
        pendingRuns.shift();
        logger.error('deferred alert expired before the state was readable', { scenario: row.scenario,
          runId: row.runId,
          createdAt: at });
        continue;
      }

      let previous: AlertStateRow | undefined;

      try {
        // Metrics mode loaded the full snapshot, so a missing entry means a new scenario.
        previous = memory.get(row.scenario) ?? (metricsOnly ? undefined : history.alertState(row.scenario));
      } catch (error) {
        storageFailed(error, 'read');
        sendAfterStorageFailure(row.scenario, error);
        kind = undefined;
        break;
      }

      kind = decideRun(next, previous);
      pendingRuns.shift();
    }

    writePending();

    return kind;
  };

  const flush = async (signal: AbortSignal): Promise<FlushResult> => {
    if (flushing !== undefined) {
      again = true;

      return flushing;
    }

    const total = { sent: 0,
      failed: 0 };
    const deliverySignal = AbortSignal.any([signal, stopper.signal]);

    if (deliverySignal.aborted) {
      return total;
    }

    flushing = (async (): Promise<FlushResult> => {
      try {
        do {
          again = false;

          await direct;

          if (deliverySignal.aborted) {
            break;
          }

          processPending(nowIso());
          const part = await deliver(deliverySignal);

          total.sent += part.sent;
          total.failed += part.failed;
        } while (again && !deliverySignal.aborted);
      } catch (error) {
        storageFailed(error, 'flush');
      }

      return total;
    })();

    try {
      return await flushing;
    } finally {
      flushing = undefined;
    }
  };

  const requestFlush = (): void => {
    if (started) {
      flush(stopper.signal).catch((error: unknown) => {
        logger.error('alert flush failed', { error });
      });
    }
  };

  const onRunFinished: Alerter['onRunFinished'] = (row, result) => {
    try {
      const at = nowIso();

      pendingRuns.push({ row,
        result,
        at });
      const kind = processPending(at);

      if (kind !== undefined) {
        requestFlush();
      }

      return kind;
    } catch (error) {
      logger.error('alerter failed', { error });

      return undefined;
    }
  };

  const start: Alerter['start'] = () => {
    if (started) {
      return;
    }

    started = true;
    loop = (async (): Promise<void> => {
      for (;;) {
        try {
          await clock.sleep(monitoring.alertRetryMs, stopper.signal);
        } catch {
          return;
        }

        requestFlush();
      }
    })();
  };

  const stop: Alerter['stop'] = () => {
    stopper.abort();
    stopping ??= (async (): Promise<void> => {
      await loop;
      await flushing?.catch(() => undefined);
      await direct;

      if (delivered.size === 0 && pendingRuns.length === 0 && pendingWrites.length === 0) {
        return;
      }

      try {
        history.withoutWaitingForLock(() => {
          for (const id of delivered) {
            if (!markSent(id)) {
              break;
            }
          }

          processPending(nowIso());
        });
      } catch (error) {
        storageFailed(error, 'stop');
      }
    })();

    return stopping;
  };

  const hasPendingStorage = (): boolean => pendingRuns.length > 0 || pendingWrites.length > 0 || delivered.size > 0;
  const isStorageFailing = (): boolean => storageFailing || hasPendingStorage();
  const health: Alerter['health'] = (scope = 'all') => {
    let oldest = oldestPending();
    const now = nowIso();

    try {
      const stored = history.oldestUnsentAlert();
      const includeOutbox = !metricsOnly || scope === 'all';

      if (includeOutbox && stored !== undefined && (oldest === undefined || stored < oldest)) {
        oldest = stored;
      }

      // The outbox probe cannot verify the storage operation that is still pending.
      // The notice flag stays: only a real save ends the episode, so a second notice never goes out within it.
      if (storageFailing && !hasPendingStorage()) {
        history.probeAlertStorage(now);
        storageFailing = false;
      }
    } catch (error) {
      storageFailed(error, 'health', false);
    }

    return { backlogAgeMs: oldest === undefined ? null : Date.parse(now) - Date.parse(oldest),
      rejectedInRow,
      storageFailing: isStorageFailing() };
  };

  return {
    incident,
    storageFailing: isStorageFailing,
    onRunFinished,
    flush,
    start,
    stop,
    health,
    failures: () => storageFailures,
  };
}
