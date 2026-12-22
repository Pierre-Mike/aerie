// The `aerie` package root: library code only. It loads no config, routes or
// adapter; a runnable app that uses it is in samples/worker/.

export { createStore, TransactionError } from "./engine/store.ts";
export { buildApp } from "./engine/build.ts";
export type { BuildOpts } from "./engine/build.ts";
export { defineRoute } from "./engine/route.ts";
export { defineConfig, defineEntity } from "./engine/entity.ts";
export type { DbOfList, Entity, EntityConfig } from "./engine/entity.ts";
export type {
  Auth,
  Cfg,
  DbOf,
  EntityDef,
  FieldDef,
  FieldType,
  HookCtx,
  Hooks,
  InputOf,
  Policy,
  Method,
  RelationDef,
  RouteCtx,
  RouteDef,
  RoutePolicy,
  RowOf,
  Validator,
} from "./engine/types.ts";
export type { Platform, Storage } from "./engine/platform.ts";
export type { FieldProblem } from "./engine/validate.ts";
export type {
  AnyStore,
  EntityStore,
  Filter,
  Lazy,
  ListQuery,
  OrderBy,
  Page,
  Result,
  Store,
  StoreAuth,
  StoreError,
  StoreErrorKind,
  StoreListOpts,
  StoreOpts,
  StoreReadOpts,
  TxStore,
  Where,
} from "./engine/store.ts";
