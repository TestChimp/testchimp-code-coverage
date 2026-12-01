#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { FileInventoryCache, MemoryInventoryCache } from './cache.js';
import { computeChangeSet } from './changeset.js';
import { loadCodeCoverageConfig } from './config.js';
import { GitRepo } from './git.js';
import { inventoryAtCommit } from './inventory.js';
import { scanSource } from './scan.js';
import { makeScope, type ComponentScope } from './scope.js';
import { SCANNER_VERSION } from './version.js';

const HELP = `testchimp-code-coverage (scanner v${SCANNER_VERSION})

Debug tool for TestChimp's code coverage lens. The TestChimp CLI wraps these as
\`testchimp coverage ...\`; use this directly to inspect function identity.

Commands:
  inventory [paths...] [--ref <ref>]     Units in files as committed at <ref> (default HEAD)
  scan-file <file> [--as <repoPath>]     Units in a working-tree file (not from git)
  changeset --head <ref> [--prior <ref>] Changed functions between two commits
                                         (no --prior: first release, everything counts)

Options:
  --config <path>   Config file (default .testchimp/coverage.json; whole repo if absent)
  --json            Print JSON
  --no-cache        Don't use ~/.testchimp/cache/code-inventory
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      ref: { type: 'string', default: 'HEAD' },
      head: { type: 'string' },
      prior: { type: 'string' },
      as: { type: 'string' },
      config: { type: 'string' },
      json: { type: 'boolean', default: false },
      'no-cache': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help) {
    process.stdout.write(HELP);
    return;
  }

  if (cmd === 'scan-file') {
    const file = rest[0];
    if (!file) throw new Error('scan-file needs a file');
    const inv = await scanSource(values.as ?? file, readFileSync(file, 'utf8'));
    print(values.json, inv, () => printUnits(inv?.units ?? []));
    return;
  }

  const repo = await GitRepo.open();
  const config = loadCodeCoverageConfig(repo.root, values.config);
  const components: ComponentScope[] = config?.components ?? [{ name: 'repo', sourceRoots: [''] }];
  const cache = values['no-cache'] ? new MemoryInventoryCache() : new FileInventoryCache();
  const useDefaultExcludes = config?.useDefaultExcludes ?? true;

  if (cmd === 'inventory') {
    const sha = await mustResolve(repo, values.ref!);
    const files = await inventoryAtCommit(repo, sha, {
      scope: makeScope(components, { useDefaultExcludes }),
      cache,
      paths: rest.length ? rest : undefined,
    });
    print(values.json, [...files.values()], () => {
      for (const f of files.values()) {
        console.log(`${f.path}  [${f.componentName}${f.directive ? `, ${f.directive}` : ''}${f.edgeRuntime ? ', edge' : ''}]`);
        printUnits(f.units);
      }
    });
    return;
  }

  if (cmd === 'changeset') {
    if (!values.head) throw new Error('changeset needs --head');
    const headSha = await mustResolve(repo, values.head);
    const priorSha = values.prior ? await mustResolve(repo, values.prior) : null;
    const cs = await computeChangeSet({ repo, headSha, priorSha, components, cache, useDefaultExcludes });
    print(values.json, cs, () => {
      console.log(
        `${cs.firstRelease ? 'First release' : `${cs.priorSha!.slice(0, 8)}..${cs.headSha.slice(0, 8)}`}: ` +
          `${cs.changed.length} changed, ${cs.deleted.length} deleted`,
      );
      for (const c of cs.changed) {
        console.log(`  ${c.changeKind.padEnd(17)} ${c.componentName} › ${c.packageName ?? '-'} › ${c.path}:${c.startLine}  ${c.signature}`);
      }
      for (const d of cs.deleted) console.log(`  ${'DELETED'.padEnd(17)} ${d.path}  ${d.signature}`);
    });
    return;
  }
  throw new Error(`unknown command ${cmd}\n\n${HELP}`);
}

async function mustResolve(repo: GitRepo, ref: string): Promise<string> {
  const sha = await repo.resolveCommit(ref);
  if (sha) return sha;
  if (/^[0-9a-f]{7,40}$/i.test(ref) && (await repo.ensureCommit(ref))) return (await repo.resolveCommit(ref))!;
  throw new Error(`cannot resolve ${ref} to a commit`);
}

function printUnits(units: { kind: string; startLine: number; endLine: number; signature: string; bodyHash: string }[]) {
  for (const u of units) {
    console.log(`  ${u.kind.padEnd(11)} ${`${u.startLine}-${u.endLine}`.padEnd(9)} ${u.signature}  ${u.bodyHash.slice(0, 8)}`);
  }
}

function print(json: boolean | undefined, data: unknown, human: () => void) {
  if (json) process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  else human();
}

main().catch((e) => {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exit(1);
});
