// Holds the write lock of a database that is not in WAL mode yet, then lets go.
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

const { path, holdMs } = workerData as { path: string; holdMs: number };
const db = new Database(path);
db.exec("BEGIN IMMEDIATE");
parentPort?.postMessage("locked");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
db.exec("COMMIT");
db.close();
