/**
 * Per-test CLIENT evidence is sent as a bitset over a shared, sorted list of functionIds, so each
 * test costs ceil(n/8) bytes instead of n ids. The list is uploaded once per batch.
 */

export function orderedFunctionIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}

/** Base64 bitset: bit i (LSB-first within byte i>>3) is set when `present` contains order[i]. */
export function encodeBitset(order: string[], present: Set<string>): string {
  const bytes = new Uint8Array(Math.ceil(order.length / 8));
  for (let i = 0; i < order.length; i++) {
    if (present.has(order[i])) bytes[i >> 3] |= 1 << (i & 7);
  }
  return Buffer.from(bytes).toString('base64');
}

export function decodeBitset(order: string[], b64: string): Set<string> {
  const bytes = Buffer.from(b64, 'base64');
  const out = new Set<string>();
  for (let i = 0; i < order.length; i++) {
    if (i >> 3 < bytes.length && bytes[i >> 3] & (1 << (i & 7))) out.add(order[i]);
  }
  return out;
}

export interface TestBitsets {
  /** Sorted functionIds the bitsets index into. */
  functionIds: string[];
  /** testId -> base64 bitset of functions that test covered (>= 1 covered line). */
  tests: Record<string, string>;
}

/** `coveredByTest`: testId -> functionIds with at least one covered line in that test. */
export function buildTestBitsets(allFunctionIds: Iterable<string>, coveredByTest: Map<string, Set<string>>): TestBitsets {
  const functionIds = orderedFunctionIds(allFunctionIds);
  const tests: Record<string, string> = {};
  for (const [testId, covered] of coveredByTest) tests[testId] = encodeBitset(functionIds, covered);
  return { functionIds, tests };
}
