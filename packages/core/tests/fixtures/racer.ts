// Runs in its own thread with its own database connection, like a separate process would.
// Every racer reports ready, then acts the moment the shared flag flips.
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { CryptoVault, SqliteProfileStore } from "../../src/index.js";

export interface RacerInput {
  path: string;
  masterKey: string;
  owner: string;
  startFlag: Int32Array;
  mode: "open" | "lease";
  profileId?: string;
}

export interface RaceResult {
  error: string | null;
  won: boolean;
}

if (!isMainThread) {
  const input = workerData as RacerInput;
  const open = () => new SqliteProfileStore({ path: input.path, vault: new CryptoVault({ masterKey: input.masterKey }) });
  const waitForStart = () => {
    parentPort?.postMessage("ready");
    Atomics.wait(input.startFlag, 0, 0);
  };
  parentPort?.postMessage(await (input.mode === "open" ? raceToOpen() : raceToLease()));

  async function raceToOpen(): Promise<RaceResult> {
    waitForStart();
    try {
      const store = open();
      await store.createProfile();
      await store.close();
      return { error: null, won: true };
    } catch (error) {
      return { error: String(error), won: false };
    }
  }

  async function raceToLease(): Promise<RaceResult> {
    const store = open();
    waitForStart();
    const result = await store.acquireLease({ profileId: input.profileId ?? "", owner: input.owner, ttlMs: 60_000 });
    await store.close();
    return { error: null, won: result.acquired };
  }
}
