// Config schema and derived types. The single source of truth for an aerie app.

import type { AnyStore } from "./store.ts";

export type FieldType = "string" | "int" | "bool" | "datetime" | "file";

export type FieldDef =
  | FieldType
  | { type: FieldType; required?: boolean; default?: unknown };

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
    signedUrl?: (key: string, ttlSeconds?: number) => Promise<string | null>;
  };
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
      : T extends "datetime"
        ? string
        : never;

export type RowOf<E extends EntityDef> = { id: string } & {
  [K in keyof E["fields"]]: TsType<ResolveType<E["fields"][K]>>;
};

// Map an entire config to its DB type — used by Kysely.
export type DbOf<C extends Cfg> = {
  [K in keyof C["entities"]]: RowOf<C["entities"][K] extends EntityDef ? C["entities"][K] : never>;
};

// Auth context attached to each authenticated request.
export type Auth = {
  userId: string;
  role?: string;
  raw: Record<string, unknown>;
};

// Hono context variables.
export type Vars = {
  auth: Auth | null;
};
