import { enqueueInputSchema } from "@pw-session-pool/queue";
import { Hono } from "hono";
import type { AppDependencies } from "../app.js";
import { notFound } from "../errors.js";
import { readBody, readId } from "../validation.js";

export function jobRoutes({ store, queue }: AppDependencies): Hono {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, enqueueInputSchema);
      if ((await store.getProfile(input.profileId)) === null) throw notFound("Profile", input.profileId);
      const { id } = await queue.enqueue(input);
      // Without the payload, which may hold data the client does not want in its own logs.
      return c.json({ id, profileId: input.profileId, jobType: input.jobType }, 202);
    })
    .get("/:id", async (c) => {
      const id = readId(c);
      // Runs stay in the database after Redis has dropped the finished job.
      const [job, runs] = await Promise.all([queue.getJob(id), store.listRuns({ jobId: id })]);
      if (job === null && runs.length === 0) throw notFound("Job", id);
      return c.json({ id, job, runs });
    });
}
