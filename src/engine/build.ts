// Compose engine pieces into a Hono app. Add custom routes after.

import { Hono } from "hono";
import type { Cfg, Vars } from "./types.ts";
import type { Platform } from "./platform.ts";
import { authMiddleware } from "./middleware.ts";
import { mountCrud } from "./crud.ts";
import { mountRoutes } from "./route.ts";
import { createStore } from "./store.ts";

export type App = Hono<{ Variables: Vars }>;

export type BuildOpts = {
  /**
   * Mount the generated `/api/<entity>` routes. Default true. Turn off when
   * the app keeps its rules in its own functions and reaches entities through
   * the store, so no request can write around them.
   */
  crud?: boolean;
};

export function buildApp<DB>(cfg: Cfg, platform: Platform<DB>, opts: BuildOpts = {}): App {
  const app = new Hono<{ Variables: Vars }>();
  const store = createStore<DB>(cfg, platform);
  app.use("*", authMiddleware(cfg));
  if (opts.crud ?? true) mountCrud(app, store, cfg.entities);
  if (cfg.routes) {
    mountRoutes(app, cfg.routes, { db: platform.db, storage: platform.storage }, store);
  }
  app.get("/", (c) =>
    c.json({
      name: "aerie",
      entities: Object.keys(cfg.entities),
      routes: (cfg.routes ?? []).map((r) => `${r.method} ${r.path}`),
    }),
  );
  return app;
}
