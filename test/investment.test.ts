/**
 * Improvement P2-11 (2026-12): investment statements, mapped only with
 * `includeInvestments: true` (by default they stay an
 * `unsupported-message-set`, improvement P1-5). Expected values are read from
 * the inline document: TRNAMT 1000.00 = 100000 cents, TOTAL -3512.00 =
 * -351200 cents (100 units × 35.12), and so on.
 */
import { describe, expect, it } from 'vitest';
import { OfxParseError, parse, toCsv, toJson } from '../src/index.js';

const HEADER = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n';

function investment(tranList: string, extra = ''): string {
  return (
    `${HEADER}<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>` +
    '<INVSTMTRS><DTASOF>20240131<CURDEF>BRL' +
    '<INVACCTFROM><BROKERID>corretora.example<ACCTID>INV-123</INVACCTFROM>' +
    `<INVTRANLIST><DTSTART>20240101<DTEND>20240131${tranList}</INVTRANLIST>` +
    `<INVBAL><AVAILCASH>488.00<MARGINBALANCE>0<SHORTBALANCE>0</INVBAL>${extra}` +
    '</INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>'
  );
}

const CASH =
  '<INVBANKTRAN><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20240105<TRNAMT>1000.00<FITID>I1' +
  '<MEMO>TED RECEBIDA</STMTTRN><SUBACCTFUND>CASH</INVBANKTRAN>';
const BUY =
  '<BUYSTOCK><INVBUY><INVTRAN><FITID>B1<DTTRADE>20240110<MEMO>COMPRA EXEMPLO3</INVTRAN>' +
  '<SECID><UNIQUEID>BREXMPACNOR1<UNIQUEIDTYPE>ISIN</SECID><UNITS>100<UNITPRICE>35.12' +
  '<TOTAL>-3512.00<SUBACCTSEC>CASH<SUBACCTFUND>CASH</INVBUY><BUYTYPE>BUY</BUYSTOCK>';

describe('P2-11: investment statements', () => {
  it('maps one cash movement and one trade', () => {
    const doc = parse(investment(CASH + BUY), { includeInvestments: true });
    expect(doc.warnings).toEqual([]);
    expect(doc.statements).toHaveLength(1);
    const statement = doc.statements[0];
    expect(statement?.kind).toBe('investment');
    expect(statement?.currency).toBe('BRL');
    expect(statement?.account).toEqual({ accountId: 'INV-123', brokerId: 'corretora.example' });
    expect(statement?.period).toEqual({ start: '2024-01-01', end: '2024-01-31' });

    expect(statement?.transactions).toHaveLength(1);
    expect(statement?.transactions[0]?.amount.cents).toBe(100000n);
    expect(statement?.transactions[0]?.fitid).toBe('I1');

    expect(statement?.trades).toEqual([
      {
        type: 'BUYSTOCK',
        fitid: 'B1',
        tradeDate: '2024-01-10',
        memo: 'COMPRA EXEMPLO3',
        securityId: 'BREXMPACNOR1',
        securityIdType: 'ISIN',
        units: '100',
        unitPrice: '35.12',
        total: { cents: -351200n, currency: 'BRL' },
      },
    ]);
    // INVBAL/AVAILCASH 488.00, as of INVSTMTRS/DTASOF.
    expect(statement?.availableBalance).toEqual({
      amount: { cents: 48800n, currency: 'BRL' },
      date: '2024-01-31',
    });
  });

  it('maps sells, fund trades, income and reinvestment', () => {
    const tranList =
      '<SELLSTOCK><INVSELL><INVTRAN><FITID>S1<DTTRADE>20240111</INVTRAN><SECID><UNIQUEID>AAA<UNIQUEIDTYPE>TICKER</SECID>' +
      '<UNITS>-10<UNITPRICE>20.00<TOTAL>200.00</INVSELL><SELLTYPE>SELL</SELLSTOCK>' +
      '<BUYMF><INVBUY><INVTRAN><FITID>M1<DTTRADE>20240112</INVTRAN><SECID><UNIQUEID>FND<UNIQUEIDTYPE>CNPJ</SECID>' +
      '<UNITS>3.5<UNITPRICE>2.00<TOTAL>-7.00</INVBUY><BUYTYPE>BUY</BUYMF>' +
      '<SELLMF><INVSELL><INVTRAN><FITID>M2<DTTRADE>20240113</INVTRAN><SECID><UNIQUEID>FND<UNIQUEIDTYPE>CNPJ</SECID>' +
      '<UNITS>-1<UNITPRICE>2.10<TOTAL>2.10</INVSELL><SELLTYPE>SELL</SELLMF>' +
      '<INCOME><INVTRAN><FITID>D1<DTTRADE>20240115</INVTRAN><SECID><UNIQUEID>AAA<UNIQUEIDTYPE>TICKER</SECID>' +
      '<INCOMETYPE>DIV<TOTAL>12.34<SUBACCTSEC>CASH<SUBACCTFUND>CASH</INCOME>' +
      '<REINVEST><INVTRAN><FITID>R1<DTTRADE>20240116</INVTRAN><SECID><UNIQUEID>AAA<UNIQUEIDTYPE>TICKER</SECID>' +
      '<INCOMETYPE>DIV<TOTAL>-5.00<SUBACCTSEC>CASH<UNITS>0.25<UNITPRICE>20.00</REINVEST>';
    const trades = parse(investment(tranList), { includeInvestments: true }).statements[0]?.trades;
    expect(
      trades?.map((t) => [t.type, t.fitid, t.units, t.unitPrice, t.total.cents, t.incomeType]),
    ).toEqual([
      ['SELLSTOCK', 'S1', '-10', '20.00', 20000n, undefined],
      ['BUYMF', 'M1', '3.5', '2.00', -700n, undefined],
      ['SELLMF', 'M2', '-1', '2.10', 210n, undefined],
      ['INCOME', 'D1', undefined, undefined, 1234n, 'DIV'],
      ['REINVEST', 'R1', '0.25', '20.00', -500n, 'DIV'],
    ]);
  });

  it('skips a trade whose TOTAL is unparsable and reports invalid-amount', () => {
    const bad = BUY.replace('<TOTAL>-3512.00', '<TOTAL>abc');
    const doc = parse(investment(bad), { includeInvestments: true });
    expect(doc.statements[0]?.trades).toEqual([]);
    expect(doc.warnings.map((w) => w.code)).toEqual(['invalid-amount']);
    expect(() => parse(investment(bad), { includeInvestments: true, strict: true })).toThrow(
      OfxParseError,
    );
  });

  it('reports missing dates and cash records in investment responses', () => {
    // OFX 2.2 §13.9.2.3–4.1 requires STMTTRN in INVBANKTRAN and DTTRADE in INVTRAN.
    // https://financialdataexchange.org/common/Uploaded%20files/OFX%20files/OFX%202.2.pdf#page=478
    const noDate = BUY.replace('<DTTRADE>20240110', '');
    const options = { includeInvestments: true } as const;
    const source = investment(noDate + '<INVBANKTRAN><SUBACCTFUND>CASH</INVBANKTRAN>');
    const doc = parse(source, options);
    expect(doc.statements[0]?.transactions).toEqual([]);
    expect(doc.statements[0]?.trades).toMatchObject([
      { type: 'BUYSTOCK', tradeDate: '', total: { cents: -351200n } },
    ]);
    expect(doc.warnings.map(({ code }) => code)).toEqual([
      'missing-dttrade',
      'missing-investment-transaction',
    ]);
    expect(() => parse(source, { ...options, strict: true })).toThrow(
      expect.objectContaining({ code: 'missing-dttrade' }),
    );
    const invalid = investment(BUY.replace('20240110', '20240199'));
    expect(() => parse(invalid, { ...options, strict: true })).toThrow(
      expect.objectContaining({ code: 'date-clamped' }),
    );
    const status = investment(CASH).replace('<CODE>0', '<CODE>2000');
    expect(parse(status, options).warnings.map(({ code }) => code)).toEqual([
      'statement-status-error',
    ]);
  });

  it('reports a missing account id and an INVSTMTTRNRS without INVSTMTRS', () => {
    const noAccount = investment(CASH).replace('<ACCTID>INV-123', '');
    expect(parse(noAccount, { includeInvestments: true }).warnings.map((w) => w.code)).toEqual([
      'missing-account-id',
    ]);
    const empty = `${HEADER}<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><TRNUID>1</INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>`;
    const doc = parse(empty, { includeInvestments: true });
    expect(doc.statements).toEqual([]);
    expect(doc.warnings.map((w) => w.code)).toEqual(['statement-error']);
  });

  it('keeps the default: without includeInvestments the set is unsupported', () => {
    const doc = parse(investment(CASH + BUY));
    expect(doc.statements).toEqual([]);
    expect(doc.warnings.map((w) => w.code)).toEqual(['unsupported-message-set']);
    expect(doc.warnings[0]?.message).toContain('includeInvestments');
  });

  it('serializes trades to JSON and the cash movements to CSV', () => {
    const doc = parse(investment(CASH + BUY), { includeInvestments: true });
    const json = JSON.parse(toJson(doc)) as {
      statements: { kind: string; trades: { total: { cents: string } }[] }[];
    };
    expect(json.statements[0]?.kind).toBe('investment');
    // bigint cents become exact decimal strings, as for transactions.
    expect(json.statements[0]?.trades[0]?.total.cents).toBe('-351200');
    // CSV has one row per transaction: the header plus the 1000.00 cash row.
    const rows = toCsv(doc).trimEnd().split('\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain('1000.00');
  });
});
