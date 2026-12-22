// Cloudflare Workers entry point of the sample app.
//
//   bun run dev      (wrangler dev with samples/worker/wrangler.jsonc)

import { buildApp } from "../../src/engine/build.ts";
import { cloudflarePlatform } from "../../src/adapters/cloudflare.ts";
import { buildConfig, type DB } from "./config.ts";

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
