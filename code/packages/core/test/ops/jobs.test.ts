import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createIntervalRunner,
  createJobRunner,
  type IntervalRunner,
  type JobEvent,
  type JobRunner,
} from '../../src/ops/index.js';

describe('createJobRunner', () => {
  const runners: JobRunner[] = [];

  afterEach(async () => {
    while (runners.length > 0) {
      const runner = runners.pop()!;
      await runner.stop();
    }
  });

  it('enqueues, runs, tracks status, and emits progress and completion events', async () => {
    const runner = createJobRunner();
    runners.push(runner);

    const events: JobEvent[] = [];
    const unsubscribe = runner.subscribe((event) => {
      events.push(event);
    });

    const job = runner.enqueue(
      async ({ signal, reportProgress }) => {
        expect(signal.aborted).toBe(false);
        reportProgress({ percent: 25, completed: 1, total: 4, message: 'step 1' });
        reportProgress({ percent: 100, completed: 4, total: 4, message: 'done' });
        return { count: 4 };
      },
      { id: 'job-1', name: 'sync-items' },
    );

    expect(job.id).toBe('job-1');
    expect(job.name).toBe('sync-items');
    expect(job.status).toBe('queued');

    const finalInfo = await runner.waitFor('job-1');
    unsubscribe();

    expect(finalInfo.status).toBe('completed');
    expect(finalInfo.result).toEqual({ count: 4 });
    expect(finalInfo.error).toBeUndefined();
    expect(finalInfo.progress).toEqual({
      percent: 100,
      completed: 4,
      total: 4,
      message: 'done',
    });

    expect(runner.getStatus('job-1')).toEqual(finalInfo);
    expect(runner.list()).toHaveLength(1);
    expect(runner.list({ status: 'completed' })).toHaveLength(1);
    expect(runner.list({ status: 'failed' })).toHaveLength(0);

    expect(events.map((e) => e.type)).toEqual([
      'enqueued',
      'started',
      'progress',
      'progress',
      'completed',
    ]);
    expect(events[2]?.progress?.message).toBe('step 1');
  });

  it('supports manual start when autoStart is false', async () => {
    const runner = createJobRunner();
    runners.push(runner);

    let ran = false;
    const job = runner.enqueue(
      async () => {
        ran = true;
        return 'ok';
      },
      { id: 'manual-1', autoStart: false },
    );

    await Promise.resolve();
    expect(ran).toBe(false);
    expect(runner.getStatus(job.id)?.status).toBe('queued');

    await runner.start(job.id);
    expect(ran).toBe(true);
    expect(runner.getStatus(job.id)?.status).toBe('completed');
    expect(runner.getStatus(job.id)?.result).toBe('ok');
  });

  it('cancels a running job via AbortSignal and ignores late progress or resolution', async () => {
    const runner = createJobRunner();
    runners.push(runner);

    const events: JobEvent[] = [];
    runner.subscribe((event) => events.push(event));

    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let observedAbort = false;

    runner.enqueue(
      async ({ signal, reportProgress }) => {
        startedResolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        reportProgress({ percent: 99, message: 'late progress' });
        return 'should-be-ignored';
      },
      { id: 'cancel-1' },
    );

    await started;
    const cancelled = runner.cancel('cancel-1', 'user requested');
    expect(cancelled).toBe(true);
    expect(runner.cancel('cancel-1')).toBe(false);

    const finalInfo = await runner.waitFor('cancel-1');
    expect(observedAbort).toBe(true);
    expect(finalInfo.status).toBe('cancelled');
    expect(finalInfo.result).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(['enqueued', 'started', 'cancelled']);
  });

  it('records failure status and error message when a job throws', async () => {
    const onError = vi.fn();
    const runner = createJobRunner({ onError });
    runners.push(runner);

    const events: JobEvent[] = [];
    runner.subscribe((event) => events.push(event));

    runner.enqueue(
      async () => {
        throw new Error('boom');
      },
      { id: 'fail-1' },
    );

    const finalInfo = await runner.waitFor('fail-1');
    expect(finalInfo.status).toBe('failed');
    expect(finalInfo.error).toBe('boom');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(events.map((e) => e.type)).toEqual(['enqueued', 'started', 'failed']);
    expect(events[2]?.error).toBe('boom');
  });

  it('settles the job when the onError hook throws', async () => {
const rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
rejections.push(reason);
};
process.on('unhandledRejection', onRejection);
try {
const runner = createJobRunner({
onError: () => {
throw new Error('hook failed');
},
});
runners.push(runner);

runner.enqueue(
async () => {
throw new Error('boom');
},
{ id: 'fail-hook-1' },
);

const finalInfo = await Promise.race([
runner.waitFor('fail-hook-1'),
new Promise<never>((_, reject) => {
setTimeout(() => reject(new Error('settled hung after onError threw')), 250);
}),
]);

expect(finalInfo.status).toBe('failed');
expect(finalInfo.error).toBe('boom');

await new Promise((resolve) => setTimeout(resolve, 20));
expect(rejections).toEqual([]);
} finally {
process.off('unhandledRejection', onRejection);
}
});

it('strips internal filesystem paths from job.error', async () => {
const runner = createJobRunner();
runners.push(runner);

const events: JobEvent[] = [];
runner.subscribe((event) => events.push(event));

runner.enqueue(
async () => {
throw new Error('cannot open /var/lib/agent-fabric/data/af.sqlite for writing');
},
{ id: 'path-1' },
);

const finalInfo = await runner.waitFor('path-1');

expect(finalInfo.status).toBe('failed');
expect(finalInfo.error).not.toContain('/var/lib/agent-fabric');
expect(finalInfo.error).toContain('[PATH]');
const failedEvent = events.find((event) => event.type === 'failed');
expect(failedEvent?.error).toBe(finalInfo.error);
expect(runner.getStatus('path-1')?.error).toBe(finalInfo.error);
});

it('redacts database error details from job.error', async () => {
const runner = createJobRunner();
runners.push(runner);

const driverError = Object.assign(
new Error('duplicate key value violates unique constraint "users_email_key" (SQL: insert into users)'),
{ code: '23505' },
);

runner.enqueue(
async () => {
throw driverError;
},
{ id: 'db-1' },
);

const finalInfo = await runner.waitFor('db-1');

expect(finalInfo.status).toBe('failed');
expect(finalInfo.error).toBe('Duplicate value (23505)');
});

it('respects concurrency limits for queued jobs', async () => {
    const runner = createJobRunner({ concurrency: 1 });
    runners.push(runner);

    let active = 0;
    let maxActive = 0;

    const makeTask = (delayMs: number, value: number) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      active -= 1;
      return value;
    };

    runner.enqueue(makeTask(15, 1), { id: 'c-1' });
    runner.enqueue(makeTask(15, 2), { id: 'c-2' });

    const [r1, r2] = await Promise.all([runner.waitFor('c-1'), runner.waitFor('c-2')]);
    expect(maxActive).toBe(1);
    expect(r1.result).toBe(1);
    expect(r2.result).toBe(2);
  });
});

describe('createIntervalRunner', () => {
  const intervalRunners: IntervalRunner[] = [];

  afterEach(async () => {
    while (intervalRunners.length > 0) {
      const runner = intervalRunners.pop()!;
      await runner.stop();
    }
  });

  it('runs periodic tasks and stops cleanly', async () => {
    let ticks = 0;
    const runner = createIntervalRunner({
      intervalMs: 15,
      runImmediately: true,
      task: async ({ signal }) => {
        if (!signal.aborted) {
          ticks += 1;
        }
      },
    });
    intervalRunners.push(runner);

    expect(runner.isRunning()).toBe(false);
    runner.start();
    expect(runner.isRunning()).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 60));
    await runner.stop();

    expect(runner.isRunning()).toBe(false);
    const countAtStop = ticks;
    expect(countAtStop).toBeGreaterThanOrEqual(2);
    expect(runner.getRunCount()).toBe(countAtStop);

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(ticks).toBe(countAtStop);
  });

  it('aborts an in-flight tick and awaits settlement on stop()', async () => {
    let aborted = false;
    let settled = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const runner = createIntervalRunner({
      intervalMs: 100,
      runImmediately: true,
      task: async ({ signal }) => {
        startedResolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              setTimeout(() => {
                settled = true;
                resolve();
              }, 15);
            },
            { once: true },
          );
        });
      },
    });
    intervalRunners.push(runner);

    runner.start();
    await started;
    await runner.stop();

    expect(aborted).toBe(true);
    expect(settled).toBe(true);
  });

  it('forwards tick errors to onError without stopping subsequent ticks', async () => {
    const errors: unknown[] = [];
    let ticks = 0;

    const runner = createIntervalRunner({
      intervalMs: 10,
      runImmediately: true,
      onError: (err) => errors.push(err),
      task: async () => {
        ticks += 1;
        if (ticks === 1) {
          throw new Error('tick failed');
        }
      },
    });
    intervalRunners.push(runner);

    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 45));
    await runner.stop();

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('tick failed');
    expect(ticks).toBeGreaterThanOrEqual(2);
  });

  it('keeps ticking and stops cleanly when the onError hook throws', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      let ticks = 0;
      const runner = createIntervalRunner({
        intervalMs: 10,
        runImmediately: true,
        onError: () => {
          throw new Error('hook failed');
        },
        task: async () => {
          ticks += 1;
          if (ticks === 1) {
            throw new Error('tick failed');
          }
        },
      });
      intervalRunners.push(runner);

      runner.start();
      await new Promise((resolve) => setTimeout(resolve, 45));
      await Promise.race([
        runner.stop(),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('stop hung after onError threw')), 250);
        }),
      ]);

      expect(runner.isRunning()).toBe(false);
      expect(ticks).toBeGreaterThanOrEqual(2);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});
