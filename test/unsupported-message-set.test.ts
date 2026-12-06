/**
 * Improvement P1-5 (2026-12): a message set ofx-br does not map (investment
 * statements, bill pay, …) must never vanish silently. Expected counts are
 * hand-counted from the inline documents below.
 */
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROCESS_LIMITS, makeTestDirectory } from './process.js';
import { OfxParseError, parse } from '../src/index.js';

const HEADER = [
  'OFXHEADER:100',
  'DATA:OFXSGML',
  'VERSION:102',
  'SECURITY:NONE',
  'ENCODING:USASCII',
  'CHARSET:1252',
  'COMPRESSION:NONE',
  'OLDFILEUID:NONE',
  'NEWFILEUID:NONE',
  '',
  '',
].join('\n');

const SIGNON =
  '<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20240115</SONRS></SIGNONMSGSRSV1>';

const INVESTMENT = [
  '<INVSTMTMSGSRSV1><INVSTMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><INVSTMTRS><DTASOF>20240131<CURDEF>BRL<INVACCTFROM><BROKERID>xp.com.br<ACCTID>123</INVACCTFROM>',
  '<INVTRANLIST><DTSTART>20240101<DTEND>20240131',
  '<INVBANKTRAN><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20240105<TRNAMT>1000.00<FITID>I1<MEMO>TED RECEBIDA</STMTTRN><SUBACCTFUND>CASH</INVBANKTRAN>',
  '<BUYSTOCK><INVBUY><INVTRAN><FITID>B1<DTTRADE>20240110</INVTRAN><SECID><UNIQUEID>BRPETRACNPR6<UNIQUEIDTYPE>ISIN</SECID><UNITS>100<UNITPRICE>35.12<TOTAL>-3512.00<SUBACCTSEC>CASH<SUBACCTFUND>CASH</INVBUY><BUYTYPE>BUY</BUYSTOCK>',
  '</INVTRANLIST><INVBAL><AVAILCASH>488.00<MARGINBALANCE>0<SHORTBALANCE>0</INVBAL></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1>',
].join('\n');

const BANK = [
  '<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>',
  '<STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>341<ACCTID>56789-0</BANKACCTFROM>',
  '<BANKTRANLIST><DTSTART>20240101<DTEND>20240131',
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-15.90<FITID>A1<MEMO>PADARIA</STMTTRN>',
  '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1>',
].join('\n');

const INV_ONLY = `${HEADER}<OFX>${SIGNON}\n${INVESTMENT}</OFX>\n`;
const BANK_AND_INV = `${HEADER}<OFX>${SIGNON}\n${BANK}\n${INVESTMENT}</OFX>\n`;

describe('P1-5: unsupported message sets are reported', () => {
  it('warns once, naming INVSTMTMSGSRSV1 with its location, and maps nothing', () => {
    const doc = parse(INV_ONLY);
    expect(doc.statements).toHaveLength(0);
    const unsupported = doc.warnings.filter((w) => w.code === 'unsupported-message-set');
    expect(unsupported).toHaveLength(1);
    expect(unsupported[0]?.message).toContain('INVSTMTMSGSRSV1');
    // The aggregate opens at the start of line 12: 9 header key lines, one
    // blank line and the <OFX>…</SIGNONMSGSRSV1> line come before it.
    expect(unsupported[0]?.line).toBe(12);
    expect(unsupported[0]?.column).toBe(1);
  });

  it('throws OfxParseError with code unsupported-message-set in strict mode', () => {
    let caught: unknown;
    try {
      parse(INV_ONLY, { strict: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OfxParseError);
    expect((caught as OfxParseError).code).toBe('unsupported-message-set');
  });

  it('maps the bank statement next to an unsupported set and still warns', () => {
    const doc = parse(BANK_AND_INV);
    expect(doc.statements).toHaveLength(1);
    expect(doc.statements[0]?.kind).toBe('bank');
    expect(doc.warnings.filter((w) => w.code === 'unsupported-message-set')).toHaveLength(1);
  });

  it('also reports a version-2 message set (BILLPAYMSGSRSV2)', () => {
    const doc = parse(`${HEADER}<OFX>${SIGNON}<BILLPAYMSGSRSV2><X>1</X></BILLPAYMSGSRSV2></OFX>`);
    expect(doc.warnings.map((w) => w.code)).toEqual(['unsupported-message-set']);
  });
});

describe('P1-5: the CLI fails on a file whose only content is unsupported', () => {
  const CLI = join(import.meta.dirname, '..', 'dist', 'cli.js');
  let dir = '';

  beforeAll(() => {
    dir = makeTestDirectory('ofx-br-unsupported-');
    writeFileSync(join(dir, 'inv.ofx'), INV_ONLY);
    writeFileSync(join(dir, 'both.ofx'), BANK_AND_INV);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: readonly string[]): { status: number; stderr: string } {
    const result = spawnSync(process.execPath, [CLI, ...args, '--format', 'csv'], {
      ...PROCESS_LIMITS,
      cwd: dir,
      encoding: 'utf8',
    });
    return { status: result.status ?? -1, stderr: result.stderr };
  }

  it('exits 1 on inv.ofx, and 0 with --allow-empty', () => {
    const failing = run(['inv.ofx']);
    expect(failing.status).toBe(1);
    expect(failing.stderr).toContain('unsupported-message-set');
    expect(run(['inv.ofx', '--allow-empty']).status).toBe(0);
  });

  it('exits 0 when the file also holds a bank statement', () => {
    expect(run(['both.ofx']).status).toBe(0);
  });
});
