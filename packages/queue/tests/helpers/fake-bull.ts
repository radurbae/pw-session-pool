import { DelayedError, UnrecoverableError } from "bullmq";
import {
  type BullWorker,
  type BullWorkerFactory,
  type EnqueueInput,
  enqueueInputSchema,
  type ProcessableJob,
  type SessionJobState,
} from "../../src/index.js";

type Process = Parameters<BullWorkerFactory>[1];

interface FakeJob extends ProcessableJob {
  id: string;
  state: SessionJobState;
  maxAttempts: number;
  dueAt: number;
  error: string | null;
  result: unknown;
}

const RETRY_DELAY_MS = 20;

/**
 * The job states of BullMQ without Redis, so worker tests run anywhere. The scenarios that use
 * it also run against real BullMQ when REDIS_URL is set, which keeps this copy honest.
 */
export class FakeBullQueue {
  readonly #jobs: FakeJob[] = [];
  readonly #workers = new Set<FakeBullWorker>();

  add(input: EnqueueInput): string {
    const { attempts = 3, delayMs = 0, ...data } = enqueueInputSchema.parse(input);
    const job: FakeJob = {
      id: `job-${this.#jobs.length + 1}`,
      data,
      state: delayMs > 0 ? "delayed" : "waiting",
      attemptsMade: 0,
      maxAttempts: attempts,
      dueAt: Date.now() + delayMs,
      error: null,
      result: null,
      moveToDelayed: async (timestamp) => {
        if (job.state !== "active") throw new Error(`Job ${job.id} is not active`);
        this.#delay(job, timestamp);
      },
      updateData: async (next) => {
        job.data = next;
      },
    };
    this.#jobs.push(job);
    this.#wakeWorkers(delayMs);
    return job.id;
  }

  get(id: string): Readonly<FakeJob> {
    const job = this.#jobs.find((candidate) => candidate.id === id);
    if (job === undefined) throw new Error(`unknown job ${id}`);
    return job;
  }

  readonly createWorker: BullWorkerFactory = (_queueName, process, options) => {
    const worker = new FakeBullWorker(this, process, options.concurrency ?? 1);
    this.#workers.add(worker);
    return worker;
  };

  take(): FakeJob | undefined {
    const job = this.#jobs.find(({ state, dueAt }) => (state === "waiting" || state === "delayed") && dueAt <= Date.now());
    if (job !== undefined) job.state = "active";
    return job;
  }

  settle(job: FakeJob, outcome: { result: unknown } | { error: unknown }): void {
    if ("result" in outcome) {
      job.state = "completed";
      job.result = outcome.result;
      return;
    }
    const { error } = outcome;
    if (error instanceof DelayedError) {
      if (job.state !== "delayed") throw new Error("DelayedError without moveToDelayed leaves the job stuck");
      return;
    }
    job.attemptsMade += 1;
    job.error = error instanceof Error ? error.message : String(error);
    if (error instanceof UnrecoverableError || job.attemptsMade >= job.maxAttempts) job.state = "failed";
    else this.#delay(job, Date.now() + RETRY_DELAY_MS);
  }

  #delay(job: FakeJob, timestamp: number): void {
    job.state = "delayed";
    job.dueAt = timestamp;
    this.#wakeWorkers(timestamp - Date.now());
  }

  #wakeWorkers(delayMs: number): void {
    setTimeout(() => {
      for (const worker of this.#workers) worker.poll();
    }, Math.max(0, delayMs) + 1).unref();
  }
}

class FakeBullWorker implements BullWorker {
  readonly #queue: FakeBullQueue;
  readonly #process: Process;
  readonly #concurrency: number;
  readonly #active = new Set<Promise<void>>();
  #running = false;

  constructor(queue: FakeBullQueue, process: Process, concurrency: number) {
    this.#queue = queue;
    this.#process = process;
    this.#concurrency = concurrency;
  }

  async run(): Promise<void> {
    this.#running = true;
    this.poll();
  }

  on(): void {}

  async close(): Promise<void> {
    this.#running = false;
    while (this.#active.size > 0) await Promise.all(this.#active);
  }

  poll(): void {
    while (this.#running && this.#active.size < this.#concurrency) {
      const job = this.#queue.take();
      if (job === undefined) return;
      const work = this.#run(job).finally(() => {
        this.#active.delete(work);
        this.poll();
      });
      this.#active.add(work);
    }
  }

  async #run(job: FakeJob): Promise<void> {
    try {
      this.#queue.settle(job, { result: await this.#process(job, "token") });
    } catch (error) {
      this.#queue.settle(job, { error });
    }
  }
}
