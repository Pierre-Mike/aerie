// The one thing the Bun run takes from "bun:test"; the rest comes through "vitest".
declare module "bun:test" {
  export const mock: { module(path: string, factory: () => unknown): void };
}
