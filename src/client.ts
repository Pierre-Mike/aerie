// Typed RPC-style client. Types derive from `DB` (the config-derived row map),
// not from Hono's runtime app — same end-to-end safety, works through our
// mutation-based mounting.
//
// Example:
//   import type { DB } from "./config.ts";
//   const c = createClient<DB>("http://localhost:8787", { token });
//   const post = await c.posts.create({ title: "hi", body: "x", authorId: "alice" });
//                                       // ^ typed body, typed return

import type { InputOf } from "./engine/types.ts";
import type { ListQuery, Page } from "./engine/list-options.ts";

export type { Filter, ListQuery, OrderBy, Page, Where } from "./engine/list-options.ts";

export type EntityClient<R extends Record<string, unknown>> = {
  list: (opts?: ListQuery<R> & { include?: string[] }) => Promise<Page<R>>;
  get: (id: string, opts?: { include?: string[] }) => Promise<R | null>;
  create: (body: InputOf<R>) => Promise<R>;
  update: (id: string, patch: Partial<InputOf<R>>) => Promise<R>;
  delete: (id: string) => Promise<void>;
};

/**
 * Thrown for any response that is not a success. `status` is the HTTP status,
 * `error` the server's message, and `fields` names each bad field on a 400
 * (invalid) or 409 (conflict).
 */
export class ClientError extends Error {
  constructor(
    what: string,
    readonly status: number,
    readonly error?: string,
    readonly fields?: { name: string; problem: string }[],
  ) {
    super(`${what} failed: ${status}${error ? ` ${error}` : ""}`);
    this.name = "ClientError";
  }
}

/** Build the error for a failed response; a body that is not ours leaves it bare. */
async function failure(what: string, res: Response): Promise<ClientError> {
  const body: unknown = await res.json().catch(() => null);
  const { error, fields } = (body ?? {}) as { error?: unknown; fields?: unknown };
  return new ClientError(
    what,
    res.status,
    typeof error === "string" ? error : undefined,
    Array.isArray(fields) ? fields : undefined,
  );
}

export type Client<DB> = {
  [K in keyof DB & string]: DB[K] extends Record<string, unknown> ? EntityClient<DB[K]> : never;
};

// Spelled through `RequestInit`: `bun init`'s types have no `HeadersInit`.
type HeaderInput = NonNullable<RequestInit["headers"]>;

export type ClientOpts = {
  token?: string;
  /** Override fetch (for tests; defaults to globalThis.fetch). */
  fetch?: (input: Request | string | URL, init?: RequestInit) => Promise<Response>;
};

/** Write the list options as the query parameters the routes read. */
function addListParams(params: URLSearchParams, query: ListQuery<Record<string, unknown>>): void {
  const { where = {}, orderBy, limit, cursor } = query;
  for (const [field, filter] of Object.entries(where)) addFilter(params, `where[${field}]`, filter);
  if (orderBy !== undefined) params.set("orderBy", orderBy);
  if (limit !== undefined) params.set("limit", String(limit));
  if (cursor !== undefined && cursor !== null) params.set("cursor", cursor);
}

/** A `Date` goes as ISO text; an invalid one as text the server refuses. */
const asText = (value: unknown) =>
  value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : String(value);

function addFilter(params: URLSearchParams, key: string, filter: unknown): void {
  if (filter === undefined) return;
  if (filter === null) return params.set(`${key}[null]`, "true");
  if (typeof filter !== "object" || filter instanceof Date) return params.set(key, asText(filter));
  for (const [op, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    const values: unknown[] = Array.isArray(value) ? value : [value];
    // As text, null would be read as the string "null".
    if (values.includes(null)) throw new TypeError(`${key}[${op}] cannot take null`);
    // No parameters at all would mean no filter, so an empty list has its own.
    if (values.length === 0) params.set(`${key}[none]`, "true");
    for (const item of values) params.append(`${key}[${op}]`, asText(item));
  }
}

export function createClient<DB>(baseUrl: string, opts: ClientOpts = {}): Client<DB> {
  type FetchFn = NonNullable<ClientOpts["fetch"]>;
  const f: FetchFn = opts.fetch ?? ((u, i) => fetch(u as Request | string, i));
  const headers = (extra: HeaderInput = {}): HeaderInput => ({
    "Content-Type": "application/json",
    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    ...extra,
  });

  function urlFor(name: string, path: string, q?: { include?: string[] }): string {
    const u = new URL(`/api/${name}${path}`, baseUrl);
    if (q?.include?.length) u.searchParams.set("include", q.include.join(","));
    return u.toString();
  }

  function entity(name: string): EntityClient<Record<string, unknown>> {
    return {
      list: async (q = {}) => {
        const url = new URL(urlFor(name, "", q));
        addListParams(url.searchParams, q);
        const res = await f(url.toString(), { headers: headers() });
        if (!res.ok) throw await failure(`list ${name}`, res);
        return (await res.json()) as Page<Record<string, unknown>>;
      },
      get: async (id, q) => {
        const res = await f(urlFor(name, `/${id}`, q), { headers: headers() });
        if (res.status === 404) return null;
        if (!res.ok) throw await failure(`get ${name}/${id}`, res);
        return (await res.json()) as Record<string, unknown>;
      },
      create: async (body) => {
        const res = await f(urlFor(name, ""), {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(body),
        });
        if (!res.ok) throw await failure(`create ${name}`, res);
        return (await res.json()) as Record<string, unknown>;
      },
      update: async (id, patch) => {
        const res = await f(urlFor(name, `/${id}`), {
          method: "PATCH",
          headers: headers(),
          body: JSON.stringify(patch),
        });
        if (!res.ok) throw await failure(`update ${name}/${id}`, res);
        return (await res.json()) as Record<string, unknown>;
      },
      delete: async (id) => {
        const res = await f(urlFor(name, `/${id}`), {
          method: "DELETE",
          headers: headers(),
        });
        if (!res.ok) throw await failure(`delete ${name}/${id}`, res);
      },
    };
  }

  return new Proxy({} as Client<DB>, {
    get(_, prop) {
      if (typeof prop !== "string") return undefined;
      return entity(prop);
    },
  });
}
