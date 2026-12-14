export { applyPathMap, mergePathMaps, normalizeSourcePath, type NormalizePathOptions } from './paths.js';
export { extractSourceMapRef, loadSourceMap, fileUrlOf, type LoadedMap, type MapIO, type SourceMapRef } from './sourcemap.js';
export { addLine, emptyLineCoverage, mergeCoverage, type CoverageByPath, type LineCoverage } from './lines.js';
export { lineStarts, functionDepth, offsetStates, v8ToLines, type V8ConvertOptions, type V8Script } from './v8.js';
export { parseCoberturaXml, parseCoveragePyJson, parseJacocoXml, parseLcov, type ResolvePath } from './reports.js';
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
export { readJvmPackage, resolveJvmSourceByPackage } from './jvmpaths.js';
