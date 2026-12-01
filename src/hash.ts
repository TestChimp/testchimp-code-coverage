import { createHash } from 'node:crypto';

export function sha32(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 32);
}

export function hashTokens(tokens: string[]): string {
  return sha32(tokens.join('\u0001'));
}

export function functionIdFor(path: string, signature: string): string {
  return sha32(`${path}\n${signature}`);
}
