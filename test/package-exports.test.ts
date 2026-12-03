/**
 * Improvement P2-10 (2026-12): package metadata a CommonJS consumer and the
 * registry need. A single top-level `types` made `node16` CJS consumers read
 * the ESM declarations ("Masquerading as ESM"); each condition now has its
 * own. The CI `package` job checks the packed tarball with publint and
 * @arethetypeswrong/cli and runs `scripts/pack-smoke.mjs`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Condition {
  types: string;
  default: string;
}

interface PackageJson {
  exports: Record<string, { import: Condition; require: Condition } | string>;
  files: string[];
  repository?: { type: string; url: string };
  homepage?: string;
  bugs?: { url: string };
  bin: Record<string, string>;
}

const ROOT = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as PackageJson;

describe('P2-10: package.json', () => {
  it('gives the require condition its own CJS declarations', () => {
    const root = pkg.exports['.'];
    expect(typeof root).toBe('object');
    if (typeof root === 'string' || root === undefined) {
      return;
    }
    expect(root.require.types).toBe('./dist/index.d.cts');
    expect(root.require.default).toBe('./dist/index.cjs');
    expect(root.import.types).toBe('./dist/index.d.ts');
    expect(root.import.default).toBe('./dist/index.js');
  });

  it('declares repository, homepage and bugs', () => {
    expect(pkg.repository?.url).toContain('github.com/hadagalberto/ofx-br');
    expect(pkg.homepage).toBeDefined();
    expect(pkg.bugs?.url).toBeDefined();
  });

  it('points every export and the bin at files the build produces', () => {
    const root = pkg.exports['.'];
    if (typeof root === 'string' || root === undefined) {
      throw new Error('exports["."] must be an object');
    }
    for (const target of [
      root.import.types,
      root.import.default,
      root.require.types,
      root.require.default,
    ]) {
      expect(existsSync(join(ROOT, target)), target).toBe(true);
    }
    expect(existsSync(join(ROOT, pkg.bin['ofx-br'] ?? ''))).toBe(true);
  });

  it('builds without source maps, so none can be published', () => {
    // Decision recorded in CONTRIBUTING.md ("Packaging").
    expect(existsSync(join(ROOT, 'dist', 'index.js.map'))).toBe(false);
    expect(existsSync(join(ROOT, 'dist', 'cli.js.map'))).toBe(false);
  });
});
