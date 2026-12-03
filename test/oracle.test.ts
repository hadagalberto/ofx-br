/**
 * Improvement P1-6 (2026-12): differential oracle against Python ofxparse.
 *
 * `scripts/oracle_ofxparse.py` dumps what ofxparse 0.21, an independent
 * implementation, reads from every fixture it can parse: per account, each
 * transaction as `[fitid, amount with 2 decimals, YYYY-MM-DD]`. This test
 * reads the same files with ofx-br and compares. Known, explained
 * differences live in `test/oracle-divergences.json`.
 *
 * Runs only with `OFX_ORACLE=1` and an `oracle.json` produced by the script
 * (the CI `oracle` job does both). Only the repository's synthetic fixtures
 * are compared.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBuffer } from '../src/index.js';
import type { Money, OfxDocument } from '../src/index.js';

type Row = [fitid: string, amount: string, date: string];

const ROOT = join(import.meta.dirname, '..');
const ORACLE_PATH = process.env.OFX_ORACLE_JSON ?? join(ROOT, 'oracle.json');
const enabled = process.env.OFX_ORACLE === '1';

/** `-1250n` cents → `"-12.50"`, the `'%.2f'` form the script prints. */
function twoDecimals(money: Money): string {
  const cents = money.cents;
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const units = abs / 100n;
  const fraction = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${units.toString()}.${fraction}`;
}

function rows(document: OfxDocument): Row[][] {
  return document.statements.map((statement) =>
    statement.transactions.map((transaction): Row => [
      transaction.fitid ?? '',
      // ofxparse never flips card signs: compare the amount as written.
      twoDecimals(transaction.rawAmount ?? transaction.amount),
      transaction.postedAt.slice(0, 10),
    ]),
  );
}

describe.runIf(enabled)('P1-6: differential oracle (ofxparse 0.21)', () => {
  const oracle = enabled
    ? (JSON.parse(readFileSync(ORACLE_PATH, 'utf8')) as Record<string, Row[][]>)
    : {};
  const divergences = JSON.parse(
    readFileSync(join(ROOT, 'test', 'oracle-divergences.json'), 'utf8'),
  ) as Record<string, string>;
  const files = Object.keys(oracle).sort();

  it('ofxparse read at least 20 synthetic fixtures, including real-structure ones', () => {
    expect(files.length).toBeGreaterThanOrEqual(20);
    expect(files.some((file) => file.startsWith('test/fixtures/real/'))).toBe(true);
  });

  it('lists divergences only for fixtures that exist', () => {
    for (const file of Object.keys(divergences)) {
      expect(existsSync(join(ROOT, file)), file).toBe(true);
    }
  });

  it.each(files)('%s: ofx-br reads the same transactions as ofxparse', (file) => {
    // Balance lines are kept: ofxparse returns them as ordinary rows.
    const document = parseBuffer(readFileSync(join(ROOT, file)), { keepBalanceLines: true });
    const actual = rows(document);
    if (Object.prototype.hasOwnProperty.call(divergences, file)) {
      expect(actual, `${file} is listed as a divergence but now matches`).not.toEqual(oracle[file]);
      return;
    }
    expect(actual).toEqual(oracle[file]);
  });
});
