/**
 * Improvement P2-11 (2026-12): `toOfx` writes OFX that reads back to the same
 * transactions. The oracle is the parser's reading of the original fixture:
 * re-reading the written text must give the same ids, amounts, posting dates
 * and memos, in both OFX 1.02 SGML and OFX 2.2 XML.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, parseBuffer, toOfx } from '../src/index.js';
import type { OfxDocument, ParseOptions } from '../src/index.js';
import { isoToOfxDate } from '../src/writer.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');

function optionsOf(file: string): ParseOptions {
  const expected = JSON.parse(
    readFileSync(join(FIXTURES, file.replace(/\.ofx$/, '.expected.json')), 'utf8'),
  ) as { options?: ParseOptions };
  return expected.options ?? {};
}

/** The compared view; the writer groups bank statements before card statements. */
function view(document: OfxDocument): unknown {
  return ['bank', 'creditcard'].flatMap((kind) =>
    document.statements
      .filter((statement) => statement.kind === kind)
      .map((statement) => ({
        kind: statement.kind,
        balanceLines: statement.balanceLines?.length ?? 0,
        transactions: statement.transactions.map((t) => ({
          id: t.id,
          cents: t.amount.cents,
          postedAt: t.postedAt,
          memo: t.memo,
        })),
      })),
  );
}

const FILES = readdirSync(FIXTURES)
  .filter((file) => file.endsWith('.ofx'))
  .sort()
  .filter(
    (file) =>
      parseBuffer(readFileSync(join(FIXTURES, file)), optionsOf(file)).statements.length > 0,
  );

describe('P2-11: toOfx round trip over the fixture corpus', () => {
  it('covers most of the corpus', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(25);
  });

  describe.each(['102', '220'] as const)('OFX %s', (version) => {
    it.each(FILES)('%s reads back to the same transactions', (file) => {
      const options = optionsOf(file);
      const original = parseBuffer(readFileSync(join(FIXTURES, file)), options);
      const written = toOfx(original, { version });
      const reread = parse(written, options);
      expect(view(reread)).toEqual(view(original));
      expect(reread.version).toBe(version === '102' ? '1' : '2');
    });
  });
});

describe('P2-11: toOfx output', () => {
  const doc = parse(
    'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL' +
      '<BANKACCTFROM><BANKID>0341<ACCTID>1</BANKACCTFROM><BANKTRANLIST>' +
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110083000[-3:BRT]<TRNAMT>-15.90<FITID>A1<MEMO>PADARIA &amp; CAFE</STMTTRN>' +
      '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
  );

  it('writes the 1.02 SGML header and unclosed leaves', () => {
    const text = toOfx(doc);
    expect(text.startsWith('OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n')).toBe(true);
    expect(text).toContain('\n<TRNAMT>-15.90\n');
    expect(text).toContain('\n<DTPOSTED>20240110083000[-3]\n');
    // The account type the source omitted is written as CHECKING (required by OFX).
    expect(text).toContain('\n<ACCTTYPE>CHECKING\n');
    expect(text).toContain('\n<MEMO>PADARIA &amp; CAFE\n');
  });

  it('writes the 2.2 XML header and closed leaves', () => {
    const text = toOfx(doc, { version: '220' });
    expect(
      text.startsWith(
        '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<?OFX OFXHEADER="200" VERSION="220"',
      ),
    ).toBe(true);
    expect(text).toContain('<TRNAMT>-15.90</TRNAMT>');
    expect(text).toContain('<BANKID>0341</BANKID>');
  });

  it('converts ISO dates back to OFX dates', () => {
    expect(isoToOfxDate('2024-01-05')).toBe('20240105');
    expect(isoToOfxDate('2024-01-05T08:30:00-03:00')).toBe('20240105083000[-3]');
    expect(isoToOfxDate('2024-01-05T08:30:00.250+05:30')).toBe('20240105083000.250[+5.5]');
    expect(isoToOfxDate('2024-01-05T08:30:00+05:45')).toBe('20240105083000[+5.75]');
    expect(isoToOfxDate('2024-01-05T08:30:00+00:00')).toBe('20240105083000[0]');
    expect(isoToOfxDate('not a date')).toBeUndefined();
  });

  it('skips investment statements', () => {
    const investment: OfxDocument = {
      ...doc,
      statements: doc.statements.map((statement) => ({
        ...statement,
        kind: 'investment' as const,
        trades: [],
      })),
    };
    expect(investment.statements).toHaveLength(1);
    expect(toOfx(investment)).not.toContain('STMTRS');
  });
});
