import { defineEntity } from "../../../../src/engine/entity.ts";

export const posts = defineEntity("posts", {
  fields: {
    title: "string",
    body: "string",
    authorId: "string",
  },
  policies: {
    create: { roles: ["user", "admin"] },
    read: "public",
    update: { rule: "row.authorId == auth.userId" },
    delete: { roles: ["admin"] },
  },
  relations: {
    author: { kind: "belongsTo", target: "users", fk: "authorId" },
  },
});
