// `aerie/storage`: the contract, the memory adapter and the handler for its
// signed URLs. Imports nothing from the database side. The disk adapter is
// `aerie/storage/fs` and the R2 one `aerie/storage/r2`.

export { memoryStorage } from "./memory.ts";
export type { MemoryStorageOpts } from "./memory.ts";
export { storageHandler } from "./signed.ts";
export type {
  FileInfo,
  FilePage,
  FileSummary,
  ListOpts,
  PutBody,
  PutOpts,
  SignDownloadOpts,
  SignPartOpts,
  SignUploadOpts,
  SignedDownload,
  SignedUpload,
  Storage,
  StorageError,
  StorageErrorKind,
  StorageOpts,
  StorageResult,
  StoredFile,
  UploadPart,
} from "./storage.ts";
