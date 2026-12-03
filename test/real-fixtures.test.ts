/**
 * Improvement P1-6 (2026-12): fixtures that copy the structure of real
 * Brazilian bank exports — header lines, encoding, line endings, tag-closing
 * style, BANKID format, date and amount formats, memo templates, empty or
 * reused FITIDs, balance lines — with every name, document, account number
 * and amount invented. See `test/fixtures/real/PROVENANCE.md`.
 *
 * Each `.expected.json` was written by hand from the fixture's own text and
 * the documented rules (the `notes` key says how each value group was
 * derived); none was produced by running ofx-br. The comparison projects the
 * parsed document onto the fields the expected files list.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBuffer } from '../src/index.js';
import type { OfxDocument, ParseOptions } from '../src/index.js';

const REAL_DIR = join(import.meta.dirname, 'fixtures', 'real');

interface RealExpected {
  notes: Record<string, string>;
  options?: ParseOptions;
  document: unknown;
}

/** Drops `undefined` values so a hand-written file only lists present fields. */
function compact<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

function project(document: OfxDocument): unknown {
  return compact({
    encoding: document.encoding,
    serverDate: document.signOn?.serverDate,
    statements: document.statements.map((statement) =>
      compact({
        kind: statement.kind,
        currency: statement.currency,
        account: compact({ ...statement.account }),
        period: compact({ ...statement.period }),
        ledgerBalance:
          statement.ledgerBalance === undefined
            ? undefined
            : {
                cents: statement.ledgerBalance.amount.cents.toString(),
                date: statement.ledgerBalance.date,
              },
        balanceLines: statement.balanceLines?.map((line) => ({
          date: line.date,
          cents: line.amount.cents.toString(),
          label: line.label,
        })),
        transactions: statement.transactions.map((transaction) =>
          compact({
            id: transaction.id,
            fitid: transaction.fitid,
            type: transaction.type,
            direction: transaction.direction,
            cents: transaction.amount.cents.toString(),
            postedAt: transaction.postedAt,
            name: transaction.name,
            memo: transaction.memo,
            checkNumber: transaction.checkNumber,
            category: transaction.category,
            counterparty: transaction.counterparty,
            installment: transaction.installment,
          }),
        ),
      }),
    ),
    warningCodes: document.warnings.map((warning) => warning.code),
  });
}

const FILES = readdirSync(REAL_DIR)
  .filter((file) => file.endsWith('.ofx'))
  .sort();

describe('P1-6: real-structure fixtures', () => {
  it('holds at least 8 fixtures, each with a hand-written expected document', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(8);
    const expected = readdirSync(REAL_DIR)
      .filter((file) => file.endsWith('.expected.json'))
      .map((file) => file.replace(/\.expected\.json$/, ''))
      .sort();
    expect(FILES.map((file) => file.replace(/\.ofx$/, ''))).toEqual(expected);
  });

  it('lists every fixture in PROVENANCE.md', () => {
    const provenance = readFileSync(join(REAL_DIR, 'PROVENANCE.md'), 'utf8');
    for (const file of FILES) {
      expect(provenance, file).toContain(`\`${file}\``);
    }
  });

  it.each(FILES)('%s parses to its expected document', (file) => {
    const stem = file.replace(/\.ofx$/, '');
    const expected = JSON.parse(
      readFileSync(join(REAL_DIR, `${stem}.expected.json`), 'utf8'),
    ) as RealExpected;
    expect(Object.keys(expected.notes).length).toBeGreaterThan(0);
    const document = parseBuffer(readFileSync(join(REAL_DIR, file)), expected.options ?? {});
    expect(project(document)).toEqual(expected.document);
  });
});
