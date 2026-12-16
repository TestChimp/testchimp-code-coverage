import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** `.testchimp/coverage.json`. See §4 of plans/code-coverage.md. */

const buildShaSchema = z.discriminatedUnion('from', [
  z.object({ from: z.literal('head') }),
  z.object({ from: z.literal('env'), var: z.string().min(1) }),
  z.object({ from: z.literal('url'), url: z.string().url(), jsonPath: z.string().optional() }),
  z.object({ from: z.literal('meta') }),
]);

const sourceMapsSchema = z.discriminatedUnion('from', [
  z.object({ from: z.literal('served') }),
  z.object({ from: z.literal('inline') }),
  z.object({ from: z.literal('disk'), dir: z.string().min(1) }),
]);

const pathMapSchema = z.record(z.string().min(1), z.string());

const base = {
  buildSha: buildShaSchema.optional(),
  pathMap: pathMapSchema.optional(),
};

const jacocoCollectorSchema = z
  .object({
    type: z.literal('jacoco-tcp'),
    endpoint: z.string().min(1),
    classesDir: z.string().min(1).optional(),
    classesDirs: z.array(z.string().min(1)).min(1).optional(),
    container: z.string().min(1).optional(),
    containerClassesPath: z.string().min(1).optional(),
    containerIncludeJars: z.array(z.string().min(1)).optional(),
    ...base,
  })
  .superRefine((val, ctx) => {
    const hasHost = !!val.classesDir || !!val.classesDirs?.length;
    const hasContainer = !!(val.container && val.containerClassesPath);
    if (!hasHost && !hasContainer) {
      ctx.addIssue({
        code: 'custom',
        message: 'jacoco-tcp needs "classesDir", "classesDirs" or both "container" and "containerClassesPath"',
      });
    }
    if ((val.container && !val.containerClassesPath) || (!val.container && val.containerClassesPath)) {
      ctx.addIssue({
        code: 'custom',
        message: 'jacoco-tcp "container" and "containerClassesPath" must be set together',
      });
    }
  });

const dotnetCollectorSchema = z
  .object({
    type: z.literal('dotnet-coverage'),
    mode: z.enum(['live', 'deferred']).default('live'),
    sessionId: z.string().min(1).optional(),
    container: z.string().min(1).optional(),
    reportPath: z.string().min(1).optional(),
    ...base,
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'deferred') {
      if (!val.reportPath) {
        ctx.addIssue({ code: 'custom', message: 'dotnet-coverage mode "deferred" needs "reportPath"' });
      }
    } else if (!val.sessionId) {
      ctx.addIssue({ code: 'custom', message: 'dotnet-coverage mode "live" needs "sessionId"' });
    }
  });

const goCoverCollectorSchema = z
  .object({
    type: z.literal('go-cover'),
    mode: z.enum(['live', 'deferred']).default('live'),
    endpoint: z.string().min(1).optional(),
    coverDir: z.string().min(1).optional(),
    container: z.string().min(1).optional(),
    containerCoverDir: z.string().min(1).optional(),
    ...base,
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'deferred') {
      if (!val.coverDir) ctx.addIssue({ code: 'custom', message: 'go-cover mode "deferred" needs "coverDir"' });
    } else if (!val.endpoint) {
      ctx.addIssue({ code: 'custom', message: 'go-cover mode "live" needs "endpoint"' });
    }
    if (!val.container !== !val.containerCoverDir) {
      ctx.addIssue({ code: 'custom', message: 'go-cover "container" and "containerCoverDir" must be set together' });
    }
  });

const rustLlvmCovCollectorSchema = z
  .object({
    type: z.literal('rust-llvm-cov'),
    mode: z.enum(['live', 'deferred']).default('live'),
    endpoint: z.string().min(1).optional(),
    profileDir: z.string().min(1).optional(),
    binary: z.string().min(1).optional(),
    container: z.string().min(1).optional(),
    containerBinaryPath: z.string().min(1).optional(),
    containerProfileDir: z.string().min(1).optional(),
    ...base,
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'deferred') {
      if (!val.profileDir) ctx.addIssue({ code: 'custom', message: 'rust-llvm-cov mode "deferred" needs "profileDir"' });
    } else if (!val.endpoint) {
      ctx.addIssue({ code: 'custom', message: 'rust-llvm-cov mode "live" needs "endpoint"' });
    }
    if (!val.binary && !(val.container && val.containerBinaryPath)) {
      ctx.addIssue({ code: 'custom', message: 'rust-llvm-cov needs "binary", or "container" together with "containerBinaryPath"' });
    }
    if (val.containerProfileDir && !val.container) {
      ctx.addIssue({ code: 'custom', message: 'rust-llvm-cov "containerProfileDir" needs "container"' });
    }
  });

export const collectorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('browser'), sourceMaps: sourceMapsSchema.optional(), ...base }),
  z.object({
    type: z.literal('node-inspector'),
    endpoints: z.array(z.string().min(1)).min(1),
    sourceMaps: sourceMapsSchema.optional(),
    ...base,
  }),
  jacocoCollectorSchema,
  dotnetCollectorSchema,
  goCoverCollectorSchema,
  rustLlvmCovCollectorSchema,
  z.object({
    type: z.literal('coverage-py'),
    mode: z.literal('deferred').default('deferred'),
    dataDir: z.string().min(1),
    container: z.string().min(1).optional(),
    containerDataDir: z.string().min(1).optional(),
    reportFormat: z.enum(['json', 'xml']).optional(),
    ...base,
  }),
]);

const testReportLayerSchema = z.enum(['unit', 'integration']);

/** Unit and integration reports. Kept off `collectors` so older libraries still accept the config. */
export const testReportSchema = z
  .object({
    layers: z.array(testReportLayerSchema).min(1),
    format: z.enum(['jacoco-exec', 'istanbul', 'lcov', 'coverage-py-json', 'cobertura', 'go-coverprofile']),
    path: z.string().min(1),
    classesDirs: z.array(z.string().min(1)).optional(),
    baseDir: z.string().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.format === 'jacoco-exec' && !val.classesDirs?.length) {
      ctx.addIssue({ code: 'custom', message: 'jacoco-exec needs "classesDirs"' });
    }
  });

export const componentSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9._-]+$/, 'use letters, digits, ".", "_" or "-"'),
  language: z.enum(['typescript', 'javascript', 'java', 'python', 'csharp', 'go', 'rust', 'kotlin']).optional(),
  framework: z.enum(['next', 'react', 'angular', 'node', 'express', 'nest', 'spring', 'django', 'fastapi', 'flask', 'aspnet', 'gin', 'chi', 'echo', 'fiber', 'axum', 'actix', 'ktor']).optional(),
  sourceRoots: z.array(z.string()).min(1),
  exclude: z.array(z.string()).default([]),
  pathMap: pathMapSchema.optional(),
  collectors: z.array(collectorSchema).default([]),
  testReports: z.array(testReportSchema).default([]),
});

export const codeCoverageConfigSchema = z.object({
  schemaVersion: z.literal(1),
  threshold: z.number().min(1).max(100).default(50),
  useDefaultExcludes: z.boolean().default(true),
  components: z.array(componentSchema).min(1),
});

export type CodeCoverageConfig = z.infer<typeof codeCoverageConfigSchema>;
export type ComponentConfig = z.infer<typeof componentSchema>;
export type CollectorConfig = z.infer<typeof collectorSchema>;
export type TestReportConfig = z.infer<typeof testReportSchema>;
export type TestReportLayer = z.infer<typeof testReportLayerSchema>;

export const DEFAULT_CONFIG_PATH = '.testchimp/coverage.json';

export class ConfigError extends Error {}

export function parseCodeCoverageConfig(json: unknown, source = DEFAULT_CONFIG_PATH): CodeCoverageConfig {
  const r = codeCoverageConfigSchema.safeParse(json);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new ConfigError(`Invalid ${source}:\n${lines.join('\n')}`);
  }
  const names = new Set<string>();
  for (const c of r.data.components) {
    if (names.has(c.name)) throw new ConfigError(`Invalid ${source}: duplicate component name "${c.name}"`);
    names.add(c.name);
  }
  return r.data;
}

/** Load `.testchimp/coverage.json` from a repo root. Returns null when the file does not exist. */
export function loadCodeCoverageConfig(repoRoot: string, file = DEFAULT_CONFIG_PATH): CodeCoverageConfig | null {
  let text: string;
  try {
    text = readFileSync(join(repoRoot, file), 'utf8');
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`Invalid ${file}: ${(e as Error).message}`);
  }
  return parseCodeCoverageConfig(json, file);
}
