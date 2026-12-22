import { defineEntity } from "../../../../src/engine/entity.ts";

export const users = defineEntity("users", {
  fields: {
    name: "string",
    email: "string",
  },
  policies: {
    create: { roles: ["admin"] },
    read: "public",
    update: { rule: "row.id == auth.userId" },
    delete: { roles: ["admin"] },
  },
  relations: {
    posts: { kind: "hasMany", target: "posts", fk: "authorId" },
  },
});
