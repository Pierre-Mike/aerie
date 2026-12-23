// Cloudflare Workers entry point of the sample app.
//
//   bun run dev      (wrangler dev with samples/worker/wrangler.jsonc)

import { buildApp } from "../../src/engine/build.ts";
import { cloudflarePlatform } from "../../src/adapters/cloudflare.ts";
import { memoryStorage, storageHandler, type Storage } from "../../src/storage/index.ts";
import { buildConfig, type DB } from "./config.ts";

export interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  FILES?: R2Bucket;
  // The R2 S3 credentials, which sign the upload and download URLs.
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}

// Without an R2 binding (`wrangler dev` as configured here), files live in this
// isolate's memory and the Worker serves the signed URLs itself. The client code
// is the same as with R2.
let local: Storage | undefined;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const cfg = buildConfig(env.JWT_SECRET);
    const platform = cloudflarePlatform<DB>(env.DB, env.FILES, {
      signing: {
        accountId: env.R2_ACCOUNT_ID,
        bucketName: env.R2_BUCKET_NAME,
        accessKeyId: env.R2_ACCESS_KEY_ID,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      },
    });
    const files = env.FILES ? undefined : (local ??= memoryStorage({ baseUrl: "/_storage", secret: env.JWT_SECRET }));
    if (files) platform.storage = files;
    const app = buildApp(cfg, platform);
    if (files) {
      const serve = storageHandler(files);
      app.all("/_storage/*", (c) => serve(c.req.raw));
    }
    return app.fetch(req);
  },
};
