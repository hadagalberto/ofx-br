/**
 * Improvement P1-6 (2026-12): differential oracle against Python ofxparse.
 *
 * `scripts/oracle_ofxparse.py` dumps what ofxparse 0.21, an independent
 * implementation, reads from every fixture it can parse: per account, each
 * transaction as `[fitid, amount with 2 decimals, YYYY-MM-DD]`. This test
 * reads the same files with ofx-br and compares. Known, explained
 * differences live in `test/oracle-divergences.json`.
 *
 * The default suite reads the checked-in, reviewed output of the Python
 * script. The CI oracle job regenerates it from the same synthetic corpus.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBuffer } from '../src/index.js';
import type { Money, OfxDocument } from '../src/index.js';

type Row = [fitid: string, amount: string, date: string];

const ROOT = join(import.meta.dirname, '..');
const ORACLE_PATH =
  process.env.OFX_ORACLE_JSON ??
  (process.env.OFX_ORACLE === '1'
    ? join(ROOT, 'oracle.json')
    : join(ROOT, 'test', 'oracle-ofxparse-0.21.json'));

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

describe('P1-6: differential oracle (ofxparse 0.21)', () => {
  const oracle = JSON.parse(readFileSync(ORACLE_PATH, 'utf8')) as Record<string, Row[][]>;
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
    if (file === 'test/fixtures/08-truncated-mid-stmttrn.ofx') {
      // The third row has both the amount and date before the break.
      // It has no emitted FITID. All expected rows are read from the fixture.
      expect(oracle[file]).toEqual([[]]);
      expect(actual).toEqual([
        [
          ['NU-1', '1000.00', '2024-01-05'],
          ['NU-2', '-42.10', '2024-01-20'],
          ['', '-42.10', '2024-01-31'],
        ],
      ]);
      return;
    }
    expect(actual).toEqual(oracle[file]);
  });
});
