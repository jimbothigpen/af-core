import { randomUUID } from 'node:crypto';
import { sanitizeDbError } from '../db/errors.js';
import { errorMessage } from './error-message.js';
import { stripInternalPaths } from './logger.js';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type JobEventType =
  | 'enqueued'
  | 'started'
  | 'progress'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface JobProgress {
  /** Numeric progress (e.g., 0-100 or 0-1). */
  percent?: number;
  /** Completed units of work. */
  completed?: number;
  /** Total units of work. */
  total?: number;
  /** Human-readable progress message. */
  message?: string;
  /** Optional structured metadata. */
  data?: unknown;
}

export interface JobContext {
  /** Aborted when `cancel(id)` or `stop()` is called. */
  signal: AbortSignal;
  /** Emit a progress update for the running job. */
  reportProgress: (progress: JobProgress) => void;
}

export type JobTask<TResult = unknown> = (ctx: JobContext) => Promise<TResult> | TResult;

export interface EnqueueJobOptions {
  /** Optional caller-supplied job ID; defaults to a random UUID. */
  id?: string;
  /** Optional human-readable job name. */
  name?: string;
  /** Whether to start the job automatically on the next microtask. Default: true. */
  autoStart?: boolean;
}

export interface JobInfo<TResult = unknown> {
  id: string;
  name?: string;
  status: JobStatus;
  progress?: JobProgress;
  result?: TResult;
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface JobEvent<TResult = unknown> {
  type: JobEventType;
  jobId: string;
  name?: string;
  status: JobStatus;
  progress?: JobProgress;
  result?: TResult;
  error?: string;
  timestamp: string;
}

export interface JobListFilter {
  status?: JobStatus;
}

export interface JobRunnerOptions {
  /** Maximum number of concurrently running jobs. Default: Infinity. */
  concurrency?: number;
  /** Maximum number of terminal jobs retained in memory. Default: 1000. */
  maxHistory?: number;
  /** Optional error hook invoked when a job fails. */
  onError?: (error: unknown, job: JobInfo) => void;
}

export interface JobRunner {
  enqueue: <TResult = unknown>(
    task: JobTask<TResult>,
    options?: EnqueueJobOptions,
  ) => JobInfo<TResult>;
  start: (id?: string) => Promise<void>;
  cancel: (id: string, reason?: string) => boolean;
  getStatus: <TResult = unknown>(id: string) => JobInfo<TResult> | undefined;
  list: (filter?: JobListFilter) => JobInfo[];
  subscribe: (listener: (event: JobEvent) => void) => () => void;
  waitFor: <TResult = unknown>(id: string) => Promise<JobInfo<TResult>>;
  stop: (reason?: string) => Promise<void>;
}

interface InternalJob<TResult = unknown> {
  id: string;
  name?: string;
  status: JobStatus;
  progress?: JobProgress;
  result?: TResult;
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  eligible: boolean;
  task: JobTask<TResult>;
  controller: AbortController;
  settled: Promise<JobInfo<TResult>>;
  resolveSettled: (info: JobInfo<TResult>) => void;
}

function isTerminalStatus(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/**
 * Reduces a thrown job error to a caller-safe string: database errors become
 * their fixed sanitized text, and internal filesystem paths are stripped.
 */
function sanitizeJobError(error: unknown): string {
  const sanitizedDbError = sanitizeDbError(error);
  if (sanitizedDbError.code !== undefined) {
    return stripInternalPaths(`${sanitizedDbError.message} (${sanitizedDbError.code})`);
  }
  return stripInternalPaths(errorMessage(error));
}

function snapshotJob<TResult>(job: InternalJob<TResult>): JobInfo<TResult> {
  const info: JobInfo<TResult> = {
    id: job.id,
    status: job.status,
    createdAt: job.createdAt,
  };
  if (job.name !== undefined) info.name = job.name;
  if (job.progress !== undefined) info.progress = { ...job.progress };
  if (job.result !== undefined) info.result = job.result;
  if (job.error !== undefined) info.error = job.error;
  if (job.startedAt !== undefined) info.startedAt = job.startedAt;
  if (job.finishedAt !== undefined) info.finishedAt = job.finishedAt;
  return info;
}

/**
 * Create an in-process background job runner with status tracking,
 * progress events, concurrency control, and AbortController cancellation.
 */
export function createJobRunner(options: JobRunnerOptions = {}): JobRunner {
  const concurrency = options.concurrency ?? Number.POSITIVE_INFINITY;
  if (concurrency !== Number.POSITIVE_INFINITY && (!Number.isInteger(concurrency) || concurrency < 1)) {
    throw new RangeError('JobRunner concurrency must be a positive integer or Infinity');
  }

  const maxHistory = options.maxHistory ?? 1000;
  if (maxHistory !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxHistory) || maxHistory < 0)) {
    throw new RangeError('JobRunner maxHistory must be a non-negative integer or Infinity');
  }

  const jobs = new Map<string, InternalJob<unknown>>();
  const queue: string[] = [];
  const inFlight = new Set<Promise<void>>();
  const listeners = new Set<(event: JobEvent) => void>();
  let activeCount = 0;
  let drainScheduled = false;

  const emit = (type: JobEventType, job: InternalJob<unknown>): void => {
    const event: JobEvent = {
      type,
      jobId: job.id,
      status: job.status,
      timestamp: new Date().toISOString(),
    };
    if (job.name !== undefined) event.name = job.name;
    if (job.progress !== undefined) event.progress = { ...job.progress };
    if (job.result !== undefined) event.result = job.result;
    if (job.error !== undefined) event.error = job.error;

    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures so they never break job execution.
      }
    }
  };

  const pruneHistory = (): void => {
    if (maxHistory === Number.POSITIVE_INFINITY) return;
    let terminalCount = 0;
    for (const job of jobs.values()) {
      if (isTerminalStatus(job.status)) terminalCount += 1;
    }
    if (terminalCount <= maxHistory) return;

    for (const [id, job] of jobs) {
      if (terminalCount <= maxHistory) break;
      if (isTerminalStatus(job.status)) {
        jobs.delete(id);
        terminalCount -= 1;
      }
    }
  };

  const launchJob = (job: InternalJob<unknown>): void => {
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    activeCount += 1;
    emit('started', job);

    const ctx: JobContext = {
      signal: job.controller.signal,
      reportProgress: (progress: JobProgress) => {
        if (job.status !== 'running' || job.controller.signal.aborted) return;
        job.progress = { ...progress };
        emit('progress', job);
      },
    };

    const runPromise = Promise.resolve()
      .then(() => job.task(ctx))
      .then(
        (result) => {
          if (job.status !== 'running') return;
          job.status = 'completed';
          job.result = result;
          job.finishedAt = new Date().toISOString();
          emit('completed', job);
          job.resolveSettled(snapshotJob(job));
        },
        (err: unknown) => {
          if (job.status !== 'running') return;
          job.status = 'failed';
          job.error = sanitizeJobError(err);
          job.finishedAt = new Date().toISOString();
          const info = snapshotJob(job);
          emit('failed', job);
          try {
            options.onError?.(err, info);
          } catch {
            // A throwing error hook must not prevent settlement.
          }
          job.resolveSettled(info);
        },
      )
      .finally(() => {
        activeCount -= 1;
        inFlight.delete(runPromise);
        pruneHistory();
        drainQueue();
      });

    inFlight.add(runPromise);
  };

  const drainQueue = (): void => {
    while (activeCount < concurrency && queue.length > 0) {
      const nextIndex = queue.findIndex((id) => {
        const job = jobs.get(id);
        return job !== undefined && job.status === 'queued' && job.eligible;
      });
      if (nextIndex === -1) break;

      const [nextId] = queue.splice(nextIndex, 1);
      if (nextId === undefined) break;
      const job = jobs.get(nextId);
      if (!job || job.status !== 'queued') continue;
      launchJob(job);
    }
  };

  const scheduleDrain = (): void => {
    if (drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      drainQueue();
    });
  };

  const enqueue = <TResult = unknown>(
    task: JobTask<TResult>,
    jobOptions: EnqueueJobOptions = {},
  ): JobInfo<TResult> => {
    const id = jobOptions.id ?? randomUUID();
    if (jobs.has(id)) {
      throw new Error(`Job "${id}" already exists`);
    }

    let resolveSettled!: (info: JobInfo<TResult>) => void;
    const settled = new Promise<JobInfo<TResult>>((resolve) => {
      resolveSettled = resolve;
    });

    const job: InternalJob<TResult> = {
      id,
      name: jobOptions.name,
      status: 'queued',
      createdAt: new Date().toISOString(),
      eligible: jobOptions.autoStart !== false,
      task,
      controller: new AbortController(),
      settled,
      resolveSettled,
    };

    jobs.set(id, job as InternalJob<unknown>);
    queue.push(id);
    emit('enqueued', job as InternalJob<unknown>);

    if (job.eligible) {
      scheduleDrain();
    }

    return snapshotJob(job);
  };

  const start = async (id?: string): Promise<void> => {
    if (id !== undefined) {
      const job = jobs.get(id);
      if (!job) {
        throw new Error(`Unknown job "${id}"`);
      }
      if (job.status === 'queued') {
        job.eligible = true;
        drainQueue();
      }
      await job.settled;
      return;
    }

    const pending: Promise<JobInfo<unknown>>[] = [];
    for (const job of jobs.values()) {
      if (job.status === 'queued') {
        job.eligible = true;
        pending.push(job.settled);
      } else if (job.status === 'running') {
        pending.push(job.settled);
      }
    }
    drainQueue();
    await Promise.all(pending);
  };

  const cancel = (id: string, reason?: string): boolean => {
    const job = jobs.get(id);
    if (!job || isTerminalStatus(job.status)) {
      return false;
    }

    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    if (reason !== undefined) {
      job.error = reason;
    }

    const queueIndex = queue.indexOf(id);
    if (queueIndex !== -1) {
      queue.splice(queueIndex, 1);
    }

    job.controller.abort(reason !== undefined ? new Error(reason) : undefined);
    emit('cancelled', job);
    job.resolveSettled(snapshotJob(job));
    pruneHistory();
    return true;
  };

  const getStatus = <TResult = unknown>(id: string): JobInfo<TResult> | undefined => {
    const job = jobs.get(id);
    return job ? (snapshotJob(job) as JobInfo<TResult>) : undefined;
  };

  const list = (filter?: JobListFilter): JobInfo[] => {
    const result: JobInfo[] = [];
    for (const job of jobs.values()) {
      if (filter?.status !== undefined && job.status !== filter.status) continue;
      result.push(snapshotJob(job));
    }
    return result;
  };

  const subscribe = (listener: (event: JobEvent) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const waitFor = <TResult = unknown>(id: string): Promise<JobInfo<TResult>> => {
    const job = jobs.get(id);
    if (!job) {
      return Promise.reject(new Error(`Unknown job "${id}"`));
    }
    return job.settled as Promise<JobInfo<TResult>>;
  };

  const stop = async (reason = 'JobRunner stopped'): Promise<void> => {
    for (const job of jobs.values()) {
      if (!isTerminalStatus(job.status)) {
        cancel(job.id, reason);
      }
    }
    await Promise.allSettled([...inFlight]);
  };

  return {
    enqueue,
    start,
    cancel,
    getStatus,
    list,
    subscribe,
    waitFor,
    stop,
  };
}

export interface IntervalRunnerContext {
  signal: AbortSignal;
  runCount: number;
}

export interface IntervalRunnerOptions {
  /** Interval in milliseconds between completed ticks (must be > 0). */
  intervalMs: number;
  /** Periodic task to execute. Receives `{ signal, runCount }`. */
  task: (ctx: IntervalRunnerContext) => Promise<void> | void;
  /** Run immediately when `start()` is called before waiting `intervalMs`. Default: false. */
  runImmediately?: boolean;
  /** Optional error handler when a tick throws or rejects. */
  onError?: (error: unknown) => void;
  /** Whether to call `timer.unref()` so the timer does not keep the process alive. Default: false. */
  unref?: boolean;
}

export interface IntervalRunner {
  start: () => void;
  stop: () => Promise<void>;
  isRunning: () => boolean;
  getRunCount: () => number;
}

/**
 * Create a periodic background task runner that avoids overlapping ticks
 * and aborts/awaits any in-flight tick on `stop()`.
 */
export function createIntervalRunner(options: IntervalRunnerOptions): IntervalRunner {
  if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
    throw new RangeError('IntervalRunner intervalMs must be a positive finite number');
  }

  let running = false;
  let runCount = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let inFlight: Promise<void> | null = null;

  const scheduleNext = (): void => {
    if (!running) return;
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      void runTick();
    }, options.intervalMs);
    if (options.unref) {
      timer.unref?.();
    }
  };

  const runTick = async (): Promise<void> => {
    if (!running || controller === null) return;
    runCount += 1;
    const currentSignal = controller.signal;
    const tickPromise = Promise.resolve()
      .then(() => options.task({ signal: currentSignal, runCount }))
      .catch((err: unknown) => {
        try {
          options.onError?.(err);
        } catch {
          // A throwing error hook must not break the tick loop or `stop()`.
        }
      })
      .finally(() => {
        if (inFlight === tickPromise) {
          inFlight = null;
        }
        if (running) {
          scheduleNext();
        }
      });

    inFlight = tickPromise;
    await tickPromise;
  };

  const start = (): void => {
    if (running) return;
    running = true;
    controller = new AbortController();
    if (options.runImmediately) {
      void runTick();
    } else {
      scheduleNext();
    }
  };

  const stop = async (): Promise<void> => {
    running = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    controller?.abort();
    if (inFlight !== null) {
      await inFlight;
    }
  };

  return {
    start,
    stop,
    isRunning: () => running,
    getRunCount: () => runCount,
  };
}
