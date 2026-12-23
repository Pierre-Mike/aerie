// The app's config: merges the entity files and routes. Entities live with
// their features in this folder's features/.

import { defineConfig } from "../../src/engine/entity.ts";
import type { Cfg, DbOf } from "../../src/engine/types.ts";
import { users } from "./features/users/users.ts";
import { posts } from "./features/posts/posts.ts";
import { health } from "./routes/health.ts";
import { echo } from "./routes/echo.ts";
import { download, upload } from "./routes/upload.ts";

function appConfig(secret: string) {
  return defineConfig({
    jwt: { secret, userIdClaim: "sub", roleClaim: "role" },
    entities: [users, posts],
    routes: [health, echo, upload, download],
  });
}

export function buildConfig(secret: string): Cfg {
  return appConfig(secret);
}

export type AppConfig = ReturnType<typeof appConfig>;
export type DB = DbOf<AppConfig>;
//   ^? { users: {...}; posts: {...} }
