// Cloudflare Workers entry point.

import { buildApp } from "./engine/build.ts";
import { cloudflarePlatform } from "./adapters/cloudflare.ts";
import { buildConfig, type DB } from "./config.ts";

export { createStore } from "./engine/store.ts";
export { defineConfig, defineEntity } from "./engine/entity.ts";
export type { DbOfList, Entity, EntityConfig } from "./engine/entity.ts";
export type { InputOf } from "./engine/types.ts";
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
  Where,
} from "./engine/store.ts";

export interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  FILES?: R2Bucket;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const cfg = buildConfig(env.JWT_SECRET);
    const platform = cloudflarePlatform<DB>(env.DB, env.FILES);
    const app = buildApp(cfg, platform);
    return app.fetch(req);
  },
};
