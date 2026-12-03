/**
 * Improvement P1-4 (2026-12): counterparty extraction on the memo templates
 * real Nubank, Caixa and Santander exports use.
 *
 * The memo templates (separators, operation words, mask characters, card
 * brand and date tokens) follow the banks' formats; every name, document,
 * branch and account number is invented. Each expected value is read
 * directly from the memo text:
 * - Nubank: `<operation> - <name> - <CPF/CNPJ, possibly masked> - <bank>…`.
 *   Segment 2 is the name, segment 3 the document; the bank is not part of
 *   the name. `•` (U+2022) masks are normalized to `*`. A fully masked
 *   document identifies nobody and is omitted.
 * - Caixa: `TRANSF.P/ <name>`, `TRANSF.DE <name>` — the connector is not
 *   part of the name.
 * - Santander: `COMPRA CARTAO <brand> <dd/mm> <merchant>` — neither the card
 *   brand nor the date is part of the merchant.
 *
 * `11.222.333/0001-81` is a check-digit-valid test CNPJ (DV1 = 8, DV2 = 1).
 */
import { describe, expect, it } from 'vitest';
import { extractCounterparty, parse } from '../src/index.js';

const VECTORS: readonly (readonly [string, { name?: string; document?: string }])[] = [
  [
    'Transferência enviada pelo Pix - Beltrano Souza - •••.531.208-•• - CAIXA ECONOMICA FEDERAL (0104) Agência: 1111 Conta: 2222-3',
    { name: 'Beltrano Souza', document: '***.531.208-**' },
  ],
  [
    'Transferência recebida pelo Pix - JOSE EXEMPLO - ***.***.***-** - BANCO EXEMPLO S.A. (0756) Agência: 1111 Conta: 2222-3',
    { name: 'JOSE EXEMPLO' },
  ],
  [
    'Transferência enviada pelo Pix - Loja Exemplo LTDA - 11.222.333/0001-81 - CC SICOOB EXEMPLO Agência: 1111 Conta: 22222-2',
    { name: 'Loja Exemplo LTDA', document: '11.222.333/0001-81' },
  ],
  [
    'Transferência Recebida - Ana Modelo - •••.482.917-•• - NU PAGAMENTOS',
    { name: 'Ana Modelo', document: '***.482.917-**' },
  ],
  ['TRANSF.P/ JOAO DA ROCHA', { name: 'JOAO DA ROCHA' }],
  ['TRANSF.DE MARIA DA FONTE', { name: 'MARIA DA FONTE' }],
  ['COMPRA CARTAO MAESTRO 06/04 PADARIA MODELO', { name: 'PADARIA MODELO' }],
];

describe('P1-4: counterparty extraction on real memo templates', () => {
  it.each(VECTORS)('%s', (memo, expected) => {
    expect(extractCounterparty(memo)).toEqual(expected);
  });

  it('strips the VISA ELECTRON and MASTERCARD brands too', () => {
    expect(extractCounterparty('COMPRA CARTAO VISA ELECTRON 12/03 MERCADO BOM PRECO')).toEqual({
      name: 'MERCADO BOM PRECO',
    });
    expect(extractCounterparty('COMPRA CARTAO MASTERCARD 01/02 FARMACIA CENTRAL')).toEqual({
      name: 'FARMACIA CENTRAL',
    });
  });

  it('keeps a lone VISA as part of the merchant (only "VISA ELECTRON" is a brand)', () => {
    expect(extractCounterparty('COMPRA CARTAO VISA VIAGENS')).toEqual({ name: 'VISA VIAGENS' });
  });

  it('falls back to the general rules when the dash template does not match', () => {
    // Segment 3 is not a document: the general prefix rules run and the
    // CPF-less tail is the name, as before this item.
    expect(extractCounterparty('Pix enviado - FULANO EXEMPLO - LOJA')).toEqual({
      name: 'FULANO EXEMPLO - LOJA',
    });
    // Unknown operation word: not the Nubank template.
    expect(
      extractCounterparty('Pagamento recebido - FULANO - 123.456.789-09 - BANCO')?.document,
    ).toBe('123.456.789-09');
    // Segment 2 has no usable name (a number): no guess from the template.
    expect(
      extractCounterparty('Pix enviado - 12345 - ***.531.208-** - BANCO')?.name,
    ).toBeUndefined();
  });

  it('never returns the "pelo Pix" connector as part of a name', () => {
    const result = extractCounterparty(
      'Transferência enviada pelo Pix - Loja Exemplo LTDA - 11.222.333/0001-81 - CC SICOOB EXEMPLO Agência: 1111 Conta: 22222-2',
    );
    expect(result?.name?.startsWith('pelo')).toBe(false);
  });

  it('fills the parsed transaction with the same counterparty and category pix', () => {
    const memo = VECTORS[0]?.[0] ?? '';
    const doc = parse(
      [
        'OFXHEADER:100',
        'DATA:OFXSGML',
        'VERSION:102',
        '',
        '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL',
        '<BANKACCTFROM><BANKID>0260<BRANCHID>0001<ACCTID>1234567-8</BANKACCTFROM>',
        '<BANKTRANLIST><DTSTART>20240101<DTEND>20240131',
        `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-50.00<FITID>N1<MEMO>${memo}</STMTTRN>`,
        '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
        '',
      ].join('\n'),
    );
    const transaction = doc.statements[0]?.transactions[0];
    expect(transaction?.counterparty).toEqual({
      name: 'Beltrano Souza',
      document: '***.531.208-**',
    });
    expect(transaction?.category).toBe('pix');
  });
});
