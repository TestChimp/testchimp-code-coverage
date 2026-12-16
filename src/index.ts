export * from './types.js';
export { SCANNER_VERSION } from './version.js';
export { functionIdFor, sha32 } from './hash.js';
export { detectLanguage, isGeneratedGo, scanSource, scanRaw, attachPath } from './scan.js';
export { goPackageFor } from './specs/go.js';
export { rustPackageFor } from './specs/rust.js';
export { GitRepo, type TreeEntry, type DiffEntry, type DiffStatus } from './git.js';
export { FileInventoryCache, MemoryInventoryCache, defaultCacheDir, type InventoryCache } from './cache.js';
export { inventoryAtCommit, type ScannedFile, type InventoryOptions } from './inventory.js';
export {
  computeChangeSet,
  type ChangeSet,
  type ChangeSetOptions,
  type ChangedFunction,
  type DeletedFunction,
  type ChangeKind,
} from './changeset.js';
export { DEFAULT_EXCLUDES, makeScope, normalizeRoot, underRoot, type ComponentScope, type ScopeMatch } from './scope.js';
export {
  codeCoverageConfigSchema,
  componentSchema,
  collectorSchema,
  testReportSchema,
  parseCodeCoverageConfig,
  loadCodeCoverageConfig,
  ConfigError,
  DEFAULT_CONFIG_PATH,
  type CodeCoverageConfig,
  type ComponentConfig,
  type CollectorConfig,
  type TestReportConfig,
  type TestReportLayer,
} from './config.js';
export * from './coverage/index.js';
export * from './collectors/index.js';
