/**
 * Improvement P1-3 (2026-12): Banco do Brasil exports list "Saldo Anterior"
 * and "Saldo do dia" balance lines inside `<BANKTRANLIST>` as ordinary
 * CREDIT `<STMTTRN>` rows with an empty `<FITID></FITID>`. They are balances,
 * not movements, and must not inflate credits.
 *
 * Fixture 39 (written by `test/fixtures/generate.mjs`) holds five rows in
 * this order — every expected value below is read from that list:
 *   1. Saldo Anterior        1000.00  empty FITID
 *   2. Pix - Recebido          50.00  FITID X1
 *   3. Saldo do dia          1050.00  empty FITID
 *   4. Pagamento de Boleto    -20.00  FITID X2
 *   5. Saldo do dia          1030.00  empty FITID
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROCESS_LIMITS } from './process.js';
import { parse, parseBuffer } from '../src/index.js';

const FIXTURE = join(import.meta.dirname, 'fixtures', '39-bb-balance-lines.ofx');

function codes(warnings: readonly { code: string }[], code: string): number {
  return warnings.filter((warning) => warning.code === code).length;
}

describe('P1-3: BB balance lines are moved out of the transactions', () => {
  it('moves the 3 balance lines aside by default', () => {
    const doc = parseBuffer(readFileSync(FIXTURE));
    const statement = doc.statements[0];
    expect(doc.statements).toHaveLength(1);
    expect(statement?.transactions.map((t) => t.amount.cents)).toEqual([5000n, -2000n]);
    expect(statement?.transactions.map((t) => t.fitid)).toEqual(['X1', 'X2']);
    expect(statement?.balanceLines?.map((line) => line.amount.cents)).toEqual([
      100000n,
      105000n,
      103000n,
    ]);
    expect(statement?.balanceLines?.map((line) => line.label)).toEqual([
      'Saldo Anterior',
      'Saldo do dia',
      'Saldo do dia',
    ]);
    expect(statement?.balanceLines?.[0]?.date).toBe('2026-01-05T00:00:00-03:00');
    expect(statement?.balanceLines?.[0]?.amount.currency).toBe('BRL');
    expect(codes(doc.warnings, 'balance-line-moved')).toBe(3);
    // A moved row never becomes a transaction, so no FITID warning for it.
    expect(codes(doc.warnings, 'missing-fitid')).toBe(0);
    const moved = doc.warnings.filter((warning) => warning.code === 'balance-line-moved');
    for (const warning of moved) {
      expect(warning.line).toBeGreaterThan(0);
      expect(warning.column).toBeGreaterThan(0);
    }
  });

  it('keeps all 5 rows as transactions with keepBalanceLines: true', () => {
    const doc = parseBuffer(readFileSync(FIXTURE), { keepBalanceLines: true });
    const statement = doc.statements[0];
    expect(statement?.transactions.map((t) => t.amount.cents)).toEqual([
      100000n,
      5000n,
      105000n,
      -2000n,
      103000n,
    ]);
    expect(statement?.balanceLines).toBeUndefined();
    expect(codes(doc.warnings, 'balance-line-moved')).toBe(0);
    // Today's behaviour: each FITID-less row is reported.
    expect(codes(doc.warnings, 'missing-fitid')).toBe(3);
  });
});

/** A one-statement SGML body holding the given rows. */
function statementWith(rows: readonly string[]): string {
  return [
    'OFXHEADER:100',
    'DATA:OFXSGML',
    'VERSION:102',
    '',
    '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL',
    '<BANKACCTFROM><BANKID>001<ACCTID>12345-6</BANKACCTFROM>',
    '<BANKTRANLIST><DTSTART>20260101<DTEND>20260131',
    ...rows,
    '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
    '',
  ].join('\n');
}

describe('P1-3: what is not a balance line', () => {
  it('keeps "PIX SALDO DEVEDOR ANA MODELO" (saldo inside a longer text) as a transaction', () => {
    const doc = parse(
      statementWith([
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260110<TRNAMT>-30.00<FITID></FITID><NAME>PIX SALDO DEVEDOR ANA MODELO</STMTTRN>',
      ]),
    );
    expect(doc.statements[0]?.transactions).toHaveLength(1);
    expect(doc.statements[0]?.balanceLines).toBeUndefined();
  });

  it('keeps "Saldo do dia" with a FITID as a transaction', () => {
    const doc = parse(
      statementWith([
        '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260110<TRNAMT>500.00<FITID>F1<NAME>Saldo do dia</STMTTRN>',
      ]),
    );
    expect(doc.statements[0]?.transactions.map((t) => t.fitid)).toEqual(['F1']);
    expect(doc.statements[0]?.balanceLines).toBeUndefined();
  });

  it('folds accents, case and whitespace: "  SALDO   ANTERIOR " in MEMO, and bare "Saldo"', () => {
    const doc = parse(
      statementWith([
        '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260110<TRNAMT>10.00<MEMO>  SALDO   ANTERIOR </STMTTRN>',
        '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260111<TRNAMT>11.00<NAME>Sáldo</STMTTRN>',
        '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260112<TRNAMT>12.00<NAME>SALDO DO DIA</STMTTRN>',
      ]),
    );
    expect(doc.statements[0]?.transactions).toHaveLength(0);
    expect(doc.statements[0]?.balanceLines?.map((line) => line.label)).toEqual([
      'SALDO ANTERIOR',
      'Sáldo',
      'SALDO DO DIA',
    ]);
  });
});

describe('P1-3: --keep-balance-lines CLI flag', () => {
  const CLI = join(import.meta.dirname, '..', 'dist', 'cli.js');

  function csvRows(args: readonly string[]): number {
    const result = spawnSync(process.execPath, [CLI, FIXTURE, '--format', 'csv', ...args], {
      ...PROCESS_LIMITS,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    // Header line + one line per transaction, CRLF-terminated.
    return result.stdout.split('\r\n').filter((line) => line !== '').length - 1;
  }

  it('prints 2 rows by default and 5 with --keep-balance-lines', () => {
    expect(csvRows([])).toBe(2);
    expect(csvRows(['--keep-balance-lines'])).toBe(5);
  });
});
