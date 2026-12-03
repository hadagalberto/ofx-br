/**
 * Improvement P2-8 (2026-12): a value with exactly one separator reads that
 * separator as the decimal point — the reading of both established Python
 * OFX parsers (ofxparse 0.21 reads `<TRNAMT>10.500` as 10.500, `1.500` as
 * 1.500 and `100,000` as 100.000; ofxtools turns a comma into a decimal
 * point). Grouping is only read from two different separators
 * (`1.234,56`, `1,234.56`) or a repeated one (`1.000.000`).
 *
 * Expected cents follow from that rule by hand: `10.500` = 10.50 reais =
 * 1050 cents, and so on. The old "3 digits after = thousands" reading stays
 * available as `amountGrouping: 'heuristic'`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, parseAmountToCents, parseBuffer } from '../src/index.js';

describe('P2-8: one separator is the decimal point (default)', () => {
  it.each([
    ['10.500', 1050n], // 10.500 reais
    ['1.500', 150n], // 1.500 reais
    ['100,000', 10000n], // 100.000 reais
    ['-99.9', -9990n], // -99.90 reais
    ['1.234,56', 123456n], // two kinds: '.' groups, ',' is the decimal point
    ['1,234.56', 123456n], // two kinds: ',' groups, '.' is the decimal point
    ['1.000.000', 100000000n], // repeated '.': groups → 1 000 000 reais
    ['1.234', 123n], // 1.234 reais → 123.4 cents → 123
    ['0,005', 1n], // 0.005 reais = 0.5 cents → 1 (half away from zero)
    ['1234,', 123400n], // a trailing separator: 1234.00 reais
  ])('%s → %s cents', (raw, cents) => {
    expect(parseAmountToCents(raw)).toBe(cents);
  });

  it('reports a dropped fraction as amount-precision-lost, and nothing for exact values', () => {
    const codes: string[] = [];
    // 12.3456 reais = 1234.56 cents → 1235 (half away from zero); .56 dropped.
    expect(parseAmountToCents('12.3456', (warning) => codes.push(warning.code))).toBe(1235n);
    expect(codes).toEqual(['amount-precision-lost']);

    const exact: string[] = [];
    // 10.500 drops only a zero: nothing is lost, nothing is ambiguous.
    expect(parseAmountToCents('10.500', (warning) => exact.push(warning.code))).toBe(1050n);
    expect(exact).toEqual([]);
  });

  it('keeps the old thousands reading behind amountGrouping: heuristic', () => {
    expect(parseAmountToCents('10.500', undefined, { grouping: 'heuristic' })).toBe(1050000n);
    expect(parseAmountToCents('1,234', undefined, { grouping: 'heuristic' })).toBe(123400n);
    // Unambiguous values read the same in both modes.
    expect(parseAmountToCents('1.234,56', undefined, { grouping: 'heuristic' })).toBe(123456n);
    expect(parseAmountToCents('-99.9', undefined, { grouping: 'heuristic' })).toBe(-9990n);
  });
});

/** A one-transaction statement with the given TRNAMT. */
function statement(trnamt: string): string {
  return [
    'OFXHEADER:100',
    'DATA:OFXSGML',
    'VERSION:102',
    '',
    '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL',
    '<BANKACCTFROM><BANKID>341<ACCTID>1</BANKACCTFROM>',
    `<BANKTRANLIST><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20240110<TRNAMT>${trnamt}<FITID>A</STMTTRN>`,
    '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
    '',
  ].join('\n');
}

describe('P2-8: through the parser', () => {
  it('parses <TRNAMT>12.3456 to 1235 cents with an amount-precision-lost warning', () => {
    const doc = parse(statement('12.3456'));
    expect(doc.statements[0]?.transactions[0]?.amount.cents).toBe(1235n);
    expect(doc.warnings.map((w) => w.code)).toEqual(['amount-precision-lost']);
    // The warning points at the TRNAMT element (line 7 of the document).
    expect(doc.warnings[0]?.line).toBe(7);
  });

  it('parses <TRNAMT>10.500 as 10.50 by default and as 10 500.00 with heuristic grouping', () => {
    expect(parse(statement('10.500')).statements[0]?.transactions[0]?.amount.cents).toBe(1050n);
    const legacy = parse(statement('10.500'), { amountGrouping: 'heuristic' });
    expect(legacy.statements[0]?.transactions[0]?.amount.cents).toBe(1050000n);
    expect(legacy.warnings.map((w) => w.code)).toEqual(['amount-ambiguous']);
  });

  it('reads fixture 22 by the spec rule when the heuristic option is not given', () => {
    // Fixture 22 is pinned to `heuristic` in its expected document; this
    // checks the two rows whose reading differs: " 2.500 " and "1,2345".
    const bytes = readFileSync(join(import.meta.dirname, 'fixtures', '22-amount-conventions.ofx'));
    const cents = parseBuffer(bytes).statements.flatMap((s) =>
      s.transactions.map((t) => t.amount.cents),
    );
    expect(cents).toContain(250n); // 2.500 reais
    expect(cents).not.toContain(250000n);
    expect(cents).toContain(123n); // 1.2345 reais → 123 cents (rounded, warned)
  });
});
