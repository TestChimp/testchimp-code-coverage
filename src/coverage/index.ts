export { applyPathMap, mergePathMaps, normalizeSourcePath, type NormalizePathOptions } from './paths.js';
export { extractSourceMapRef, loadSourceMap, fileUrlOf, type LoadedMap, type MapIO, type SourceMapRef } from './sourcemap.js';
export { addLine, emptyLineCoverage, mergeCoverage, type CoverageByPath, type LineCoverage } from './lines.js';
export { lineStarts, functionDepth, offsetStates, v8ToLines, type V8ConvertOptions, type V8Script } from './v8.js';
export {
  applyFunctionHits,
  mergeFunctionHits,
  parseCoberturaXml,
  parseCoveragePyJson,
  parseIstanbulJson,
  parseJacocoXml,
  parseLcov,
  parseLcovReport,
  type FunctionHit,
  type ParsedReport,
  type ResolvePath,
} from './reports.js';
export {
  freshReportFiles,
  jacocoXmlSourcePaths,
  readTestReport,
  reportPathResolver,
  type ReadTestReportOptions,
  type TestReportEntry,
  type TestReportFormat,
} from './testReports.js';
export {
  buildEvidence,
  buildFileEvidence,
  mergeEvidence,
  type EvidenceSide,
  type FileEvidence,
  type UnitEvidence,
} from './evidence.js';
export { buildTestBitsets, decodeBitset, encodeBitset, orderedFunctionIds, type TestBitsets } from './bitset.js';
export { makeGoImportPathResolver, parseGoCoverProfile, readGoModules, type GoModule } from './goprofile.js';
export { readRustCrates, type RustCrate } from './rustcrates.js';
export { createJvmPackageIndex, readJvmPackage, resolveJvmSourceByPackage, type JvmPackageIndex } from './jvmpaths.js';
