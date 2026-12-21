import { parseProxyUrl, poolTagSchema, PROXY_STATUSES, proxyInputSchema } from "@pw-session-pool/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { notFound } from "../errors.js";
import { pageShape, readBody, readId, readQuery } from "../validation.js";

const label = z.string().trim().max(200);

const proxyUrlBody = z.strictObject({
  /** `http://user:pass@host:port`, the format most providers hand out. */
  url: z.string().max(4_096),
  label: label.optional(),
  poolTag: poolTagSchema.optional(),
});

const patchBody = z
  .strictObject({
    label: label.optional(),
    poolTag: poolTagSchema.optional(),
    status: z.enum(["healthy", "disabled"]).optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field");

const listQuery = z.strictObject({
  ...pageShape,
  status: z.enum(PROXY_STATUSES).optional(),
  pool_tag: poolTagSchema.optional(),
});

/** Responses come from `ProxyRecord`, which has no field for credentials. */
export function proxyRoutes({ store, proxyManager }: AppDependencies): Hono {
  return new Hono()
    .post("/", async (c) => {
      const hasUrl = "url" in (await readBody(c, z.looseObject({})));
      const input = hasUrl ? expandUrl(await readBody(c, proxyUrlBody)) : await readBody(c, proxyInputSchema);
      return c.json(await store.createProxy(input), 201);
    })
    .get("/", async (c) => {
      const { pool_tag: poolTag, ...filter } = readQuery(c, listQuery);
      return c.json(await store.listProxies({ ...filter, poolTag }));
    })
    .patch("/:id", async (c) => {
      const id = readId(c);
      const proxy = await store.updateProxy(id, await readBody(c, patchBody));
      if (proxy === null) throw notFound("Proxy", id);
      return c.json(proxy);
    })
    .post("/:id/probe", async (c) => c.json(await proxyManager.probeProxy(readId(c))))
    .post("/:id/reset", async (c) => {
      const id = readId(c);
      const proxy = await proxyManager.resetProxy(id);
      if (proxy === null) throw notFound("Proxy", id);
      return c.json(proxy);
    })
    .delete("/:id", async (c) => {
      const id = readId(c);
      const deleted = await store.deleteProxy(id);
      if (deleted === null) throw notFound("Proxy", id);
      return c.json({ id, deleted: true, unboundProfiles: deleted.unboundProfiles });
    });
}

function expandUrl({ url, ...rest }: z.output<typeof proxyUrlBody>) {
  return { ...parseProxyUrl(url), ...rest };
}
