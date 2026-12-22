// CRUD routes: a thin HTTP adapter over the store. Each route reads the
// request, calls the store, and maps the result to a response. The logic
// (policies, validation, hooks, queries) lives in store.ts.

import type { Context, Hono } from "hono";
import type { Cfg, EntityDef, Vars } from "./types.ts";
import type { AnyStore, EntityStore, StoreError } from "./store.ts";
import { parseListQuery } from "./http-query.ts";

type App = Hono<{ Variables: Vars }>;
type Ctx = Context<{ Variables: Vars }>;
type Row = Record<string, unknown>;

const STATUS = {
  denied: 403,
  forbidden: 403,
  "not-found": 404,
  invalid: 400,
  "relation-not-found": 400,
  conflict: 409,
} as const;

const fail = (c: Ctx, { kind, message, fields }: StoreError) =>
  c.json({ error: message, ...(fields && { fields }) }, STATUS[kind]);

function parseIncludes(c: Ctx): string[] {
  const include = new URL(c.req.url).searchParams.get("include");
  if (!include) return [];
  return include.split(",").map((s) => s.trim()).filter(Boolean);
}

class BadBody extends Error {}

// Handed to the store as a function, so the body is read only once the caller
// is allowed: a denied caller still gets 403 and a missing row 404, whatever
// they sent.
const readBody = (c: Ctx) => async (): Promise<Row> => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new BadBody("invalid JSON body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadBody("body must be a JSON object");
  }
  return body as Row;
};

/** Run a store call that reads the body; an unusable body becomes a 400. */
async function withBody(c: Ctx, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof BadBody) return c.json({ error: e.message }, 400);
    throw e;
  }
}

export function mountCrud(app: App, store: AnyStore, entities: Cfg["entities"]): void {
  for (const [name, entity] of Object.entries(store)) {
    mountEntity(app, `/api/${name}`, entity, entities[name]!);
  }
}

function mountEntity(app: App, base: string, entity: EntityStore<Row>, def: EntityDef): void {
  // LIST: `{ rows, nextCursor }`. Query parameters are described in http-query.ts.
  app.get(base, async (c) => {
    const query = parseListQuery(new URL(c.req.url).searchParams, def);
    const res = await entity.list({ ...query, auth: c.get("auth"), include: parseIncludes(c) });
    return res.ok ? c.json(res.value) : fail(c, res.error);
  });

  // GET
  app.get(`${base}/:id`, async (c) => {
    const res = await entity.get(c.req.param("id"), {
      auth: c.get("auth"),
      include: parseIncludes(c),
    });
    return res.ok ? c.json(res.value) : fail(c, res.error);
  });

  // CREATE
  app.post(base, (c) =>
    withBody(c, async () => {
      const res = await entity.create(readBody(c), { auth: c.get("auth") });
      return res.ok ? c.json(res.value, 201) : fail(c, res.error);
    }),
  );

  // UPDATE
  app.patch(`${base}/:id`, (c) =>
    withBody(c, async () => {
      const res = await entity.update(c.req.param("id"), readBody(c), { auth: c.get("auth") });
      return res.ok ? c.json(res.value) : fail(c, res.error);
    }),
  );

  // DELETE
  app.delete(`${base}/:id`, async (c) => {
    const res = await entity.delete(c.req.param("id"), { auth: c.get("auth") });
    return res.ok ? c.body(null, 204) : fail(c, res.error);
  });
}
