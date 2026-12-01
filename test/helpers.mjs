import assert from 'node:assert/strict';
import { scanSource } from '../dist/index.js';

export async function scan(path, src) {
  const inv = await scanSource(path, src);
  assert.ok(inv, `no inventory for ${path}`);
  return inv;
}

/** Signatures (with kind) in source order. */
export async function sigs(path, src) {
  return (await scan(path, src)).units.map((u) => `${u.kind} ${u.signature}`);
}

export async function unitBy(path, src, signature) {
  const inv = await scan(path, src);
  const u = inv.units.find((x) => x.signature === signature);
  assert.ok(u, `no unit "${signature}" in ${path}; have:\n  ${inv.units.map((x) => x.signature).join('\n  ')}`);
  return u;
}

/** Same functionId and same bodyHash (formatting-only change). */
export async function assertSame(path, a, b, signature) {
  const ua = await unitBy(path, a, signature);
  const ub = await unitBy(path, b, signature);
  assert.equal(ua.functionId, ub.functionId, `functionId changed for ${signature}`);
  assert.equal(ua.bodyHash, ub.bodyHash, `bodyHash changed for ${signature}`);
}

/** Same functionId, different bodyHash (real change). */
export async function assertBodyChanged(path, a, b, signature) {
  const ua = await unitBy(path, a, signature);
  const ub = await unitBy(path, b, signature);
  assert.equal(ua.functionId, ub.functionId, `functionId changed for ${signature}`);
  assert.notEqual(ua.bodyHash, ub.bodyHash, `bodyHash did not change for ${signature}`);
}

/** Different functionId (identity change). */
export async function assertIdChanged(path, a, sigA, b, sigB) {
  const ua = await unitBy(path, a, sigA);
  const ub = await unitBy(path, b, sigB);
  assert.notEqual(ua.functionId, ub.functionId);
}

/** Golden comparison, order-independent. */
export async function assertSigs(path, src, expected) {
  assert.deepEqual([...(await sigs(path, src))].sort(), [...expected].sort());
}
