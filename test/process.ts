import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', 'tmp');

export function makeTestDirectory(prefix: string): string {
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, prefix));
}

export const PROCESS_LIMITS = {
  timeout: 15_000,
  maxBuffer: 1024 * 1024,
  windowsHide: true,
};
