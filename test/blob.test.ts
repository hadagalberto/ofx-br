/**
 * Improvement P2-11 (2026-12): `parseBlob` reads a Blob exactly like
 * `parseBuffer` reads the same bytes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlob, parseBuffer } from '../src/index.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');

describe('P2-11: parseBlob', () => {
  it.each(['01-itau-sgml-1252.ofx', '03-nubank-card-xml.ofx', '20-utf16le-bom.ofx'])(
    '%s: parseBlob deep-equals parseBuffer',
    async (file) => {
      const bytes = readFileSync(join(FIXTURES, file));
      const fromBlob = await parseBlob(new Blob([bytes]));
      expect(fromBlob).toEqual(parseBuffer(bytes));
      expect(fromBlob.statements.length).toBeGreaterThan(0);
    },
  );

  it('passes options through', async () => {
    const bytes = readFileSync(join(FIXTURES, '22-amount-conventions.ofx'));
    const options = { amountGrouping: 'heuristic' } as const;
    expect(await parseBlob(new Blob([bytes]), options)).toEqual(parseBuffer(bytes, options));
  });
});
