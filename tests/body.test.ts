// Unusable request bodies on the CRUD routes: 400 with a JSON error, never 500.
// Policy and not-found checks still come first.

import { describe, it, expect, beforeEach } from "vitest";
import { setup, token, bearer } from "./helpers.ts";

const MALFORMED = '{"title": ';
const NOT_OBJECTS = ["[1,2]", '"text"', "42", "null"];

describe("CRUD request bodies", () => {
  let app: ReturnType<typeof setup>;
  let alice: HeadersInit;
  let bob: HeadersInit;
  let postId: string;

  beforeEach(async () => {
    app = setup();
    alice = bearer(await token({ sub: "alice", role: "user" }));
    bob = bearer(await token({ sub: "bob", role: "user" }));
    const res = await app.request("/api/posts", {
      method: "POST",
      body: JSON.stringify({ title: "T", body: "B", authorId: "alice" }),
      headers: alice,
    });
    postId = ((await res.json()) as { id: string }).id;
  });

  const send = (method: string, path: string, body: string, headers?: HeadersInit) =>
    app.request(path, { method, body, ...(headers && { headers }) });

  it("POST with malformed JSON is 400", async () => {
    const res = await send("POST", "/api/posts", MALFORMED, alice);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid JSON body" });
  });

  it("POST with an empty body is 400", async () => {
    const res = await send("POST", "/api/posts", "", alice);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid JSON body" });
  });

  it.each(NOT_OBJECTS)("POST with %s (JSON, but not an object) is 400", async (body) => {
    const res = await send("POST", "/api/posts", body, alice);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "body must be a JSON object" });
  });

  it("PATCH with malformed JSON is 400 and leaves the row alone", async () => {
    const res = await send("PATCH", `/api/posts/${postId}`, MALFORMED, alice);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid JSON body" });
    const row = (await (await app.request(`/api/posts/${postId}`)).json()) as { title: string };
    expect(row.title).toBe("T");
  });

  it.each(NOT_OBJECTS)("PATCH with %s (JSON, but not an object) is 400", async (body) => {
    const res = await send("PATCH", `/api/posts/${postId}`, body, alice);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "body must be a JSON object" });
  });

  it("a denied caller gets 403 before the body is read", async () => {
    const anon = await send("POST", "/api/posts", MALFORMED);
    expect(anon.status).toBe(403);
    expect(await anon.json()).toEqual({ error: "unauthenticated" });

    const guest = bearer(await token({ sub: "alice", role: "guest" }));
    expect((await send("POST", "/api/posts", "null", guest)).status).toBe(403);
  });

  it("PATCH on a missing id is 404 before the body is read", async () => {
    const res = await send("PATCH", "/api/posts/nope", MALFORMED, alice);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });

  it("PATCH on someone else's row is 403 before the body is read", async () => {
    const res = await send("PATCH", `/api/posts/${postId}`, MALFORMED, bob);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });
});
