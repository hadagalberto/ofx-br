/**
 * Improvement P2-9 (2026-12): categories and installments for memo templates
 * that real Bradesco, BB, Itaú, Caixa and Inter exports use. The templates
 * (operation words, separators, quoting) follow those exports; the quoted
 * payees and numbers are invented. Expected categories follow the mapping
 * written in the improvement plan:
 *
 * - tributo: electronic tax payments (`TRIBUTO`) and federal tax slips (`DARF`);
 * - rendimento: Itaú's `REND PAGO APLIC AUT` and Caixa's `CORRECAO POUPANCA`;
 * - card-purchase: Itaú's Redeshop debit card (`RSHOP-<merchant>-<dd/mm>`);
 * - cheque: a cleared cheque;
 * - boleto: collection slips (`TITULO COBRANCA`, `PAG COBR`);
 * - convenio: Inter's utility payments;
 * - deposito: Inter's deposits.
 */
import { describe, expect, it } from 'vitest';
import { detectMemoCategory, parse } from '../src/index.js';

describe('P2-9: categories of real memo templates', () => {
  it.each([
    ['PAGTO ELETRONICO TRIBUTO', 'tributo'],
    ['DARF - 11.222.333/0001-81', 'tributo'],
    ['REND PAGO APLIC AUT MAIS', 'rendimento'],
    ['CORRECAO POUPANCA', 'rendimento'],
    ['RSHOP-POSTO MODELO-14/02', 'card-purchase'],
    ['Cheque Compensado', 'cheque'],
    ['TITULO COBRANCA-IB', 'boleto'],
    ['PAG COBR VIA BDN', 'boleto'],
    ['Pagamento efetuado: "ENERGIA EXEMPLO"', 'convenio'],
    ['Pagamento de Convenio: "AGUA EXEMPLO"', 'convenio'],
    ['Deposito: "98765"', 'deposito'],
  ])('%s → %s', (memo, category) => {
    expect(detectMemoCategory(memo)).toBe(category);
  });

  it('keeps the existing priority: an operation keyword beats the new fallbacks', () => {
    expect(detectMemoCategory('PIX RECEBIDO DEPOSITO')).toBe('pix');
    expect(detectMemoCategory('TARIFA CHEQUE DEVOLVIDO')).toBe('tarifa');
    expect(detectMemoCategory('PAGAMENTO DE BOLETO')).toBe('boleto');
  });
});

const HEADER = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n';

function card(rows: readonly string[]): string {
  return [
    HEADER,
    '<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>BRL',
    '<CCACCTFROM><ACCTID>4111-XXXX</CCACCTFROM><BANKTRANLIST>',
    ...rows,
    '</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>',
  ].join('\n');
}

function bank(rows: readonly string[]): string {
  return [
    HEADER,
    '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL',
    '<BANKACCTFROM><BANKID>0341<ACCTID>1</BANKACCTFROM><BANKTRANLIST>',
    ...rows,
    '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
  ].join('\n');
}

describe('P2-9: trailing N/M installments on card statements', () => {
  it('reads "Curso Online Exemplo 2/3" posted on 10/01 as installment 2 of 3', () => {
    const doc = parse(
      card([
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-39.90<FITID>C1<MEMO>Curso Online Exemplo 2/3</STMTTRN>',
      ]),
    );
    expect(doc.statements[0]?.transactions[0]?.installment).toEqual({ current: 2, total: 3 });
  });

  it('does not read "LOJA 10/01" posted on 10/01 as an installment (it is the date)', () => {
    const doc = parse(
      card([
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-12.00<FITID>C2<MEMO>LOJA 10/01</STMTTRN>',
      ]),
    );
    expect(doc.statements[0]?.transactions[0]?.installment).toBeUndefined();
  });

  it('rejects pairs outside 1 ≤ N ≤ M ≤ 48', () => {
    const doc = parse(
      card([
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-1.00<FITID>C3<MEMO>LOJA A 4/3</STMTTRN>',
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-1.00<FITID>C4<MEMO>LOJA B 2/50</STMTTRN>',
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-1.00<FITID>C5<MEMO>LOJA C 0/3</STMTTRN>',
      ]),
    );
    expect(doc.statements[0]?.transactions.map((t) => t.installment)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('never applies the trailing rule on bank statements', () => {
    const doc = parse(
      bank([
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-25.00<FITID>B1<MEMO>RSHOP-LANCHONETE MODELO-03/01</STMTTRN>',
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-25.00<FITID>B2<MEMO>Curso Online Exemplo 2/3</STMTTRN>',
      ]),
    );
    const [rshop, course] = doc.statements[0]?.transactions ?? [];
    expect(rshop?.installment).toBeUndefined();
    expect(rshop?.category).toBe('card-purchase');
    expect(course?.installment).toBeUndefined();
  });
});
