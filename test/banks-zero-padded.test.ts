/**
 * Improvement P1-2 (2026-12): real exports carry the 4-digit zero-padded
 * COMPE code in `BANKID` (`0341`, `0237`, `0104`, `0260`). They must resolve
 * to the same institution as the 3-digit code.
 *
 * Expected COMPE codes come from the BrasilAPI bank list
 * (https://brasilapi.com.br/api/banks/v1): 341 ITAÚ UNIBANCO S.A., 237 BCO
 * BRADESCO S.A., 104 CAIXA ECONOMICA FEDERAL, 260 NU PAGAMENTOS - IP, 33 BCO
 * SANTANDER (BRASIL) S.A., 1 BCO DO BRASIL S.A., 77 BANCO INTER, 756 BANCO
 * SICOOB S.A. — not from the library's own table.
 */
import { describe, expect, it } from 'vitest';
import { normalizeBankId, parse, resolveBank } from '../src/index.js';

describe('P1-2: zero-padded 4-digit BANKID resolves', () => {
  it.each([
    ['0341', '341'],
    ['0237', '237'],
    ['0104', '104'],
    ['0260', '260'],
    ['0033', '033'],
    ['0001', '001'],
    ['0077', '077'],
    ['0756', '756'],
  ])('resolveBank(%j)?.compe === %j', (input, compe) => {
    expect(resolveBank(input)?.compe).toBe(compe);
  });

  it('still resolves an 8-digit ISPB (Itaú 60701190)', () => {
    expect(resolveBank('60701190')?.compe).toBe('341');
  });

  it('normalizes 1–4 digit ids to the 3-digit COMPE code', () => {
    // Strip leading zeros, then left-pad to 3 digits.
    expect(normalizeBankId('0341')).toBe('341');
    expect(normalizeBankId('0001')).toBe('001');
    expect(normalizeBankId('0077')).toBe('077');
    // A 4-digit id without a leading zero is not a COMPE code: kept verbatim.
    expect(normalizeBankId('3410')).toBe('3410');
    expect(resolveBank('3410')).toBeUndefined();
  });

  it('keeps account.bankId exactly as emitted and fills bankName from the resolved bank', () => {
    const doc = parse(
      [
        'OFXHEADER:100',
        'DATA:OFXSGML',
        'VERSION:102',
        '',
        '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL',
        '<BANKACCTFROM><BANKID>0341<BRANCHID>1234<ACCTID>56789-0<ACCTTYPE>CHECKING</BANKACCTFROM>',
        '<BANKTRANLIST><DTSTART>20240101<DTEND>20240131</BANKTRANLIST>',
        '</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
        '',
      ].join('\n'),
    );
    const account = doc.statements[0]?.account;
    expect(account?.bankId).toBe('0341');
    expect(account?.bankName).toBe(resolveBank('341')?.shortName);
    expect(account?.bankName).toBeDefined();
  });
});
