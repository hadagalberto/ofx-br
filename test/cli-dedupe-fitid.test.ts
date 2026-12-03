/**
 * Improvement P1-1 (2026-12): `--dedupe` / `--merge` must never delete real,
 * distinct transactions.
 *
 * Rule under test (README "Output details"):
 * 1. Within one file nothing is dropped; an extra copy of an identical row
 *    gets a `possible-duplicate` warning.
 * 2. Across files rows match on account + emitted FITID + amount + posted
 *    date (account + date + amount + description when there is no FITID),
 *    as a multiset union: a key seen N times in one file and M times in
 *    another is kept max(N, M) times.
 *
 * Every expected count below is hand-counted from the OFX text written here,
 * never taken from the CLI's own output. These tests spawn the built CLI.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const CLI = join(ROOT, 'dist', 'cli.js');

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
].join('\n');

/** One SGML statement for account 0341/1234/56789-0 holding the given STMTTRN lines. */
function statement(rows: readonly string[], period = ['20240101', '20240131']): string {
  return [
    HEADER,
    '<OFX>',
    '<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20240115120000[-3:BRT]<LANGUAGE>POR</SONRS></SIGNONMSGSRSV1>',
    '<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>',
    '<STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>0341<BRANCHID>1234<ACCTID>56789-0<ACCTTYPE>CHECKING</BANKACCTFROM>',
    `<BANKTRANLIST><DTSTART>${period[0] ?? ''}<DTEND>${period[1] ?? ''}`,
    ...rows,
    '</BANKTRANLIST><LEDGERBAL><BALAMT>100.00<DTASOF>20240131</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
    '',
  ].join('\n');
}

/** The two-Uber-rides file from the plan: same day, amount and memo, different FITIDs. */
const UBER = statement([
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-15.90<FITID>A001<MEMO>UBER *TRIP</STMTTRN>',
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-15.90<FITID>A002<MEMO>UBER *TRIP</STMTTRN>',
]);

/** A FITID-less copy of "20240110, -15.90, UBER *TRIP". */
const NO_FITID_ROW =
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-15.90<MEMO>UBER *TRIP</STMTTRN>';

let dir = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ofx-br-dedupe-'));
  writeFileSync(join(dir, 'uber.ofx'), UBER);
  writeFileSync(join(dir, 'uber-copy.ofx'), UBER);
  writeFileSync(join(dir, 'nofitid-2.ofx'), statement([NO_FITID_ROW, NO_FITID_ROW]));
  writeFileSync(join(dir, 'nofitid-3.ofx'), statement([NO_FITID_ROW, NO_FITID_ROW, NO_FITID_ROW]));
  // January and February statements that both restart their FITIDs at 1.
  writeFileSync(
    join(dir, 'jan.ofx'),
    statement([
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240105<TRNAMT>-10.00<FITID>1<MEMO>PADARIA</STMTTRN>',
    ]),
  );
  writeFileSync(
    join(dir, 'feb.ofx'),
    statement(
      ['<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240205<TRNAMT>-20.00<FITID>1<MEMO>PADARIA</STMTTRN>'],
      ['20240201', '20240229'],
    ),
  );
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface CliRun {
  status: number;
  rows: string[][];
  stderr: string;
}

/** Spawns the built CLI with CSV output and returns the data rows split on ','. */
function runCsv(args: readonly string[]): CliRun {
  const result = spawnSync(process.execPath, [CLI, ...args, '--format', 'csv'], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  const lines = result.stdout.split('\r\n').filter((line) => line !== '');
  const header = (lines[0] ?? '').split(',');
  const idColumn = header.indexOf('id');
  expect(idColumn).toBeGreaterThanOrEqual(0);
  return {
    status: result.status ?? -1,
    rows: lines.slice(1).map((line) => line.split(',')),
    stderr: result.stderr,
  };
}

function ids(run: CliRun): string[] {
  // `id` is the 10th CSV column (CSV_COLUMNS index 9); no field before it
  // contains a comma in these files.
  return run.rows.map((row) => row[9] ?? '');
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('P1-1: --dedupe / --merge keep distinct transactions', () => {
  it('--dedupe keeps both Uber rides (different FITIDs) and drops nothing', () => {
    const run = runCsv(['uber.ofx', '--dedupe']);
    expect(run.status).toBe(0);
    expect(ids(run)).toEqual(['A001', 'A002']);
    expect(run.stderr).not.toContain('duplicate-transaction-dropped');
  });

  it('--merge keeps both Uber rides too', () => {
    const run = runCsv(['uber.ofx', '--merge']);
    expect(run.status).toBe(0);
    expect(ids(run)).toEqual(['A001', 'A002']);
    expect(run.stderr).not.toContain('duplicate-transaction-dropped');
  });

  it('merging a file with an identical copy keeps 2 rows and drops the 2 copies', () => {
    // File A: {A001, A002}; file B: the same two rows. max(1, 1) per key → 2.
    const run = runCsv(['uber.ofx', 'uber-copy.ofx', '--merge']);
    expect(run.status).toBe(0);
    expect(ids(run)).toEqual(['A001', 'A002']);
    expect(count(run.stderr, '[duplicate-transaction-dropped]')).toBe(2);
  });

  it('--dedupe across two files drops the copies from the second file', () => {
    const run = runCsv(['uber.ofx', 'uber-copy.ofx', '--dedupe']);
    expect(run.status).toBe(0);
    expect(ids(run)).toEqual(['A001', 'A002']);
    expect(count(run.stderr, '[duplicate-transaction-dropped]')).toBe(2);
  });

  it('merging FITID-less files is a multiset union: 2 and 3 copies give 3 rows', () => {
    // File 1 lists the row twice, file 2 three times: max(2, 3) = 3.
    const run = runCsv(['nofitid-2.ofx', 'nofitid-3.ofx', '--merge']);
    expect(run.status).toBe(0);
    expect(run.rows).toHaveLength(3);
    // Dropped: the first 2 copies of file 2 (already covered by file 1).
    expect(count(run.stderr, '[duplicate-transaction-dropped]')).toBe(2);
    // Within-file copies are kept and flagged: 1 extra in file 1, 2 in file 2.
    expect(count(run.stderr, '[possible-duplicate]')).toBe(3);
  });

  it('the multiset union is order-independent: 3 then 2 copies also give 3 rows', () => {
    const run = runCsv(['nofitid-3.ofx', 'nofitid-2.ofx', '--merge']);
    expect(run.rows).toHaveLength(3);
    expect(count(run.stderr, '[duplicate-transaction-dropped]')).toBe(2);
  });

  it('keeps January and February rows that both use FITID 1 (different dates and amounts)', () => {
    const run = runCsv(['jan.ofx', 'feb.ofx', '--merge']);
    expect(run.status).toBe(0);
    expect(run.rows).toHaveLength(2);
    expect(run.stderr).not.toContain('duplicate-transaction-dropped');
  });

  it('--dedupe on one file with identical FITID-less rows keeps them and warns', () => {
    const run = runCsv(['nofitid-3.ofx', '--dedupe']);
    expect(run.rows).toHaveLength(3);
    expect(count(run.stderr, '[possible-duplicate]')).toBe(2);
    expect(run.stderr).not.toContain('duplicate-transaction-dropped');
  });
});
