// Config schema and derived types. The single source of truth for an aerie app.

// Consumers type-check these sources with their own `lib`. The library uses
// `Object.hasOwn` and `Error`'s `cause`, so ask for those two ES2022 parts.
/// <reference lib="es2022.object" />
/// <reference lib="es2022.error" />

import type { AnyStore } from "./store.ts";
// `dated` marks the datetime columns, where a `Date` may be sent too.
import type { dated, Dated } from "./sent.ts";

export type FieldType = "string" | "int" | "bool" | "datetime" | "file";

export type FieldDef =
  | FieldType
  | {
      type: FieldType;
      required?: boolean;
      default?: unknown;
      /** No two rows hold the same value (nulls aside). The table needs a unique index. */
      unique?: boolean;
    };

export type Policy =
  | "public"
  | "authenticated"
  | { roles: readonly string[] }
  | { rule: string }; // arbitrary expression — see engine/expr.ts

/** Subset of Policy valid for custom routes — no row rules (no row context). */
export type RoutePolicy =
  | "public"
  | "authenticated"
  | { roles: readonly string[] };

export type EntityDef = {
  fields: Record<string, FieldDef>;
  policies: {
    create: Policy;
    read: Policy;
    update: Policy;
    delete: Policy;
  };
  relations?: Record<string, RelationDef>;
  hooks?: Hooks;
  /**
   * Other entities the hooks work with. When set, `ctx.store` holds this entity
   * and these only; when unset, hooks get every entity.
   */
  uses?: readonly { name: string }[];
  /**
   * Fill `createdAt` and `updatedAt` (ISO 8601 strings) on writes. The table
   * must have both columns. Values sent by a caller are ignored.
   */
  timestamps?: boolean;
};

/**
 * - belongsTo: this entity stores `<fk>` referencing `<target>.id`. FK column
 *   must exist as a string field in this entity's `fields`.
 * - hasMany: virtual — no column on this entity. The target entity stores the
 *   FK back to this one. Read with `?include=<relName>`.
 */
export type RelationDef =
  | { kind: "belongsTo"; target: string; fk: string }
  | { kind: "hasMany"; target: string; fk: string };

export type HookCtx<S = AnyStore> = {
  auth: Auth | null;
  /** True when the write came from a store call with `auth: "system"` (then `auth` is null). */
  system: boolean;
  platform: { db: unknown };
  /** Read and write entities without raw queries. Typed in entity files (see `uses`). */
  store: S;
};

export type Hooks<S = AnyStore> = {
  beforeCreate?: (row: Record<string, unknown>, ctx: HookCtx<S>) =>
    | Record<string, unknown>
    | Promise<Record<string, unknown>>;
  afterCreate?: (row: Record<string, unknown>, ctx: HookCtx<S>) => void | Promise<void>;
  beforeUpdate?: (
    patch: Record<string, unknown>,
    prev: Record<string, unknown>,
    ctx: HookCtx<S>,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  afterUpdate?: (
    row: Record<string, unknown>,
    prev: Record<string, unknown>,
    ctx: HookCtx<S>,
  ) => void | Promise<void>;
  beforeDelete?: (row: Record<string, unknown>, ctx: HookCtx<S>) => void | Promise<void>;
  afterDelete?: (row: Record<string, unknown>, ctx: HookCtx<S>) => void | Promise<void>;
};

export type Cfg = {
  /** `issuer` and `audience`, when set, must match the token's `iss` and `aud`. */
  jwt: (
    | { secret: string; algorithm?: "HS256" | "HS384" | "HS512" }
    | { jwksUrl: string }
  ) & { userIdClaim?: string; roleClaim?: string; issuer?: string; audience?: string };
  entities: Record<string, EntityDef>;
  routes?: readonly RouteDefAny[];
};

// ── Custom routes ─────────────────────────────────────────────────────────────
export type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** Anything with a `.parse(unknown) => T` works — Zod, Valibot, hand-rolled. */
export type Validator<T> = { parse: (input: unknown) => T };

export type RouteCtx<B, S = AnyStore> = {
  auth: Auth | null;
  body: B;
  params: Record<string, string>;
  query: URLSearchParams;
  req: Request;
  platform: PlatformLite;
  /** The in-process store. Typed, and limited to `uses`, when the route sets it. */
  store: S;
};

/** Lightweight Platform reference for handlers — kept at type level only here. */
export type PlatformLite = {
  db: unknown;
  storage?: {
    put: (key: string, body: Uint8Array | ArrayBuffer, contentType?: string) => Promise<void>;
    get: (key: string) => Promise<Uint8Array | null>;
    delete: (key: string) => Promise<void>;
    signedUrl?: ((key: string, ttlSeconds?: number) => Promise<string | null>) | undefined;
  } | undefined;
};

export type RouteDef<B = undefined, S = AnyStore> = {
  method: Method;
  path: string;
  auth?: RoutePolicy;
  body?: Validator<B>;
  /** Entities the handler works with. When set, `ctx.store` holds these only. */
  uses?: readonly { name: string }[];
  handler: (ctx: RouteCtx<B, S>) => Promise<unknown> | unknown;
};

/** Erased form for storage in the routes array. */
export type RouteDefAny = RouteDef<any, any>;

// ── Type-level field → TS type mapping ────────────────────────────────────────
type ResolveType<T> = T extends FieldType
  ? T
  : T extends { type: infer U }
    ? U
    : never;

type TsType<T extends FieldType> = T extends "string"
  ? string
  : T extends "int"
    ? number
    : T extends "bool"
      ? boolean
      : T extends "datetime" | "file"
        ? string
        : never;

type FieldValue<F> = TsType<ResolveType<F> & FieldType>;

// Phantom keys on a row type, never present at run time. They let `InputOf`
// tell which columns a caller may leave out (`default`) or never sends
// (`timestamps`).
declare const defaulted: unique symbol;
declare const managed: unique symbol;

type OptionalKeys<F> = {
  [K in keyof F]: [F[K]] extends [{ required: false }] ? K : never;
}[keyof F];
type DefaultedKeys<F> = {
  [K in keyof F]: [F[K]] extends [{ default: {} | null }] ? K : never;
}[keyof F];

type Columns<F> = { [K in keyof F as K extends OptionalKeys<F> ? never : K]: FieldValue<F[K]> } & {
  // Optional columns may be left out on create, and read back as null.
  [K in keyof F as K extends OptionalKeys<F> ? K : never]?: FieldValue<F[K]> | null;
};

type Timestamps<E> = E extends { timestamps?: infer T }
  ? [T] extends [true]
    ? { createdAt: string; updatedAt: string; readonly [managed]?: "createdAt" | "updatedAt" }
    : unknown
  : unknown;

type DatetimeKeys<F> = {
  [K in keyof F]: [ResolveType<F[K]>] extends ["datetime"] ? K : never;
}[keyof F];

/** The datetime columns of an entity, timestamps included. */
type Dates<E extends EntityDef> =
  | DatetimeKeys<E["fields"]>
  | (unknown extends Timestamps<E> ? never : "createdAt" | "updatedAt");

type DateKeys<K> = [K] extends [never] ? unknown : { readonly [dated]?: K };

type Defaults<K> = [K] extends [never] ? unknown : { readonly [defaulted]?: K };

type Flat<T> = { [K in keyof T]: T[K] };

export type RowOf<E extends EntityDef> = Flat<
  { id: string } & Columns<E["fields"]> &
    Timestamps<E> &
    Defaults<DefaultedKeys<E["fields"]>> &
    DateKeys<Dates<E>>
>;

type Marked<R, S extends symbol> = S extends keyof R ? Extract<R[S], keyof R> : never;

type SentAll<R, I> = [Dated<R>] extends [never]
  ? I
  : { [K in keyof I]: K extends Dated<R> ? I[K] | Date : I[K] };

/** What `create` takes for a row type: no `id` or timestamps, defaulted columns optional. */
export type InputOf<R> = SentAll<
  R,
  Omit<
    R,
    "id" | typeof defaulted | typeof managed | typeof dated | Marked<R, typeof defaulted> | Marked<R, typeof managed>
  > &
    Partial<Pick<R, Marked<R, typeof defaulted>>>
>;

// Map an entire config to its DB type — used by Kysely.
export type DbOf<C extends Cfg> = {
  [K in keyof C["entities"]]: RowOf<C["entities"][K] extends EntityDef ? C["entities"][K] : never>;
};

// Auth context attached to each authenticated request.
export type Auth = {
  userId: string;
  role?: string | undefined;
  raw: Record<string, unknown>;
};

// Hono context variables.
export type Vars = {
  auth: Auth | null;
};
