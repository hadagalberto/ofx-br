/**
 * Improvement P2-11 (2026-12): `summarize`. Expected totals are summed by
 * hand from the TRNAMT values written in each inline statement.
 */
import { describe, expect, it } from 'vitest';
import { parse, summarize } from '../src/index.js';

const HEADER = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n';

function bank(rows: readonly string[], extra = ''): string {
  return (
    `${HEADER}<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL` +
    '<BANKACCTFROM><BANKID>341<ACCTID>111</BANKACCTFROM>' +
    `<BANKTRANLIST><DTSTART>20240101<DTEND>20240131${rows.join('')}</BANKTRANLIST>` +
    `</STMTRS></STMTTRNRS></BANKMSGSRSV1>${extra}</OFX>`
  );
}

function row(fitid: string, amount: string, name = 'PADARIA'): string {
  return `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>20240110<TRNAMT>${amount}<FITID>${fitid}<NAME>${name}</STMTTRN>`;
}

describe('P2-11: summarize', () => {
  it('sums -10.00, -5.50 and 100.00 into credits 100.00, debits -15.50, net 84.50', () => {
    const [summary] = summarize(
      parse(bank([row('A', '-10.00'), row('B', '-5.50'), row('C', '100.00')])),
    );
    expect(summary?.credits).toEqual({ cents: 10000n, currency: 'BRL' });
    expect(summary?.debits).toEqual({ cents: -1550n, currency: 'BRL' });
    // 100.00 - 10.00 - 5.50 = 84.50
    expect(summary?.net).toEqual({ cents: 8450n, currency: 'BRL' });
    expect(summary?.count).toBe(3);
    expect(summary?.period).toEqual({ start: '2024-01-01', end: '2024-01-31' });
    expect(summary?.kind).toBe('bank');
    expect(summary?.accountId).toBe('111');
  });

  it('returns zero totals for a statement without transactions', () => {
    const [summary] = summarize(parse(bank([])));
    expect(summary?.credits.cents).toBe(0n);
    expect(summary?.debits.cents).toBe(0n);
    expect(summary?.net.cents).toBe(0n);
    expect(summary?.count).toBe(0);
  });

  it('does not sum balance lines moved out of the transactions', () => {
    // The 2500.00 "Saldo Anterior" row has no FITID: it is a balance line.
    const text = bank([
      '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20240101<TRNAMT>2500.00<FITID></FITID><NAME>Saldo Anterior</STMTTRN>',
      row('A', '-40.00'),
    ]);
    const [summary] = summarize(parse(text));
    expect(summary?.count).toBe(1);
    expect(summary?.net.cents).toBe(-4000n);
    const [kept] = summarize(parse(text, { keepBalanceLines: true }));
    // 2500.00 - 40.00 = 2460.00 when the balance line is kept as a row.
    expect(kept?.net.cents).toBe(246000n);
  });

  it('returns one summary per statement, in document order', () => {
    const card =
      '<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD<CCACCTFROM><ACCTID>CARD</CCACCTFROM>' +
      '<BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240105<TRNAMT>-7.25<FITID>K1<MEMO>LOJA</STMTTRN>' +
      '</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>';
    const summaries = summarize(parse(bank([row('A', '1.00')], card)));
    expect(summaries.map((s) => [s.kind, s.accountId, s.currency, s.net.cents])).toEqual([
      ['bank', '111', 'BRL', 100n],
      ['creditcard', 'CARD', 'USD', -725n],
    ]);
  });
});
