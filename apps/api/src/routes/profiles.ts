import { contextConfigOverridesSchema, poolTagSchema, PROFILE_STATUSES } from "@pw-session-pool/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { notFound } from "../errors.js";
import { pageShape, readBody, readId, readQuery } from "../validation.js";

const DEFAULT_COOLDOWN_SEC = 15 * 60;
const MAX_COOLDOWN_SEC = 365 * 24 * 60 * 60;

const label = z.string().trim().max(200);
const proxyId = z.string().min(1).max(128).nullable();

const createBody = z.strictObject({
  externalKey: z.string().trim().min(1).max(200).nullable().optional(),
  label: label.optional(),
  proxyId: proxyId.optional(),
  proxyPoolTag: poolTagSchema.optional(),
  requireProxy: z.boolean().optional(),
  contextConfig: contextConfigOverridesSchema.optional(),
});

const patchBody = z
  .strictObject({
    status: z.enum(["idle", "disabled", "cooldown"]).optional(),
    /** Only with `status: "cooldown"`. */
    cooldownSec: z.int().min(1).max(MAX_COOLDOWN_SEC).optional(),
    label: label.optional(),
    /** `null` unbinds the proxy, so the next run picks one from the profile's pool. */
    proxyId: proxyId.optional(),
    contextConfig: contextConfigOverridesSchema.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field")
  .refine((patch) => patch.cooldownSec === undefined || patch.status === "cooldown", {
    path: ["cooldownSec"],
    message: 'is only allowed with status "cooldown"',
  });

const listQuery = z.strictObject({
  ...pageShape,
  status: z.enum(PROFILE_STATUSES).optional(),
  pool_tag: poolTagSchema.optional(),
});

/** Responses come from `Profile`, which has metadata about the saved session but not its content. */
export function profileRoutes({ store, clock = Date.now }: AppDependencies): Hono {
  return new Hono()
    .post("/", async (c) => c.json(await store.createProfile(await readBody(c, createBody)), 201))
    .get("/", async (c) => {
      const { pool_tag: poolTag, ...filter } = readQuery(c, listQuery);
      return c.json(await store.listProfiles({ ...filter, poolTag }));
    })
    .get("/:id", async (c) => {
      const id = readId(c);
      const profile = await store.getProfile(id);
      if (profile === null) throw notFound("Profile", id);
      return c.json(profile);
    })
    .patch("/:id", async (c) => {
      const id = readId(c);
      const { cooldownSec = DEFAULT_COOLDOWN_SEC, ...patch } = await readBody(c, patchBody);
      const cooldownUntil = patch.status === "cooldown" ? Math.floor(clock() / 1_000) + cooldownSec : undefined;
      const profile = await store.updateProfile(id, { ...patch, cooldownUntil });
      if (profile === null) throw notFound("Profile", id);
      return c.json(profile);
    })
    .delete("/:id", async (c) => {
      const id = readId(c);
      if (!(await store.deleteProfile(id))) throw notFound("Profile", id);
      return c.json({ id, deleted: true });
    });
}
