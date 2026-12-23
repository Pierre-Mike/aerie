// The earlier path of the disk and memory adapters, now `aerie/storage/fs` and `aerie/storage`.

// Node and Bun only. Needs @types/node installed (@types/bun brings it).
/// <reference types="node" />
export { fsStorage, type FsStorageOpts } from "../storage/fs.ts";
export { memoryStorage, type MemoryStorageOpts } from "../storage/memory.ts";
