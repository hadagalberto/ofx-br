/**
 * Improvement P2-7 (2026-12): `strict: true` throws only on problems that
 * can make output data wrong or missing (severity `error`); harmless repairs
 * that real exports trigger on every file (Bradesco's all-zero DTSERVER, BB's
 * empty FITID, a reused FITID) no longer reject the file. `strict: 'all'`
 * keeps the old "throw on any problem" behaviour.
 *
 * Expected outcomes are read from the inline documents: one valid
 * transaction each, plus exactly the defect named in each test.
 */
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROCESS_LIMITS, makeTestDirectory } from './process.js';
import { OfxParseError, parse, WARNING_SEVERITY, warningSeverity } from '../src/index.js';
import type { WarningCode } from '../src/index.js';

const HEADER = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nENCODING:USASCII\nCHARSET:1252\n\n';

function document(options: { dtserver?: string; fitid?: string; trnamt?: string }): string {
  return (
    `${HEADER}<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS>` +
    `<DTSERVER>${options.dtserver ?? '20240115120000'}<LANGUAGE>POR</SONRS></SIGNONMSGSRSV1>\n` +
    '<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>' +
    '<STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>0237<BRANCHID>1234<ACCTID>12345-6</BANKACCTFROM>\n' +
    '<BANKTRANLIST><DTSTART>20240101<DTEND>20240131\n' +
    `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>${options.trnamt ?? '-15.90'}` +
    `<FITID>${options.fitid ?? 'A1'}</FITID><MEMO>PADARIA</STMTTRN>\n` +
    '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>\n'
  );
}

function strictError(text: string, strict: true | 'all'): OfxParseError | undefined {
  try {
    parse(text, { strict });
  } catch (error) {
    if (error instanceof OfxParseError) {
      return error;
    }
    throw error;
  }
  return undefined;
}

const ZERO_DTSERVER = document({ dtserver: '00000000000000' });

describe('P2-7: strict throws only on error-severity problems', () => {
  it('accepts an all-zero DTSERVER (Bradesco) and returns its 1 transaction', () => {
    const doc = parse(ZERO_DTSERVER, { strict: true });
    expect(doc.statements[0]?.transactions).toHaveLength(1);
    // The repair is still reported.
    expect(doc.warnings.map((w) => w.code)).toEqual(['invalid-date']);
  });

  it('accepts an empty <FITID></FITID> (Banco do Brasil)', () => {
    const doc = parse(document({ fitid: '' }), { strict: true });
    expect(doc.statements[0]?.transactions).toHaveLength(1);
    expect(doc.warnings.map((w) => w.code)).toEqual(['missing-fitid']);
  });

  it('throws on an unparsable TRNAMT', () => {
    expect(strictError(document({ trnamt: 'abc' }), true)?.code).toBe('invalid-amount');
  });

  it('throws on an unparsable DTPOSTED, but not on the same value in DTSERVER', () => {
    const badPosted = document({}).replace('<DTPOSTED>20240110', '<DTPOSTED>00000000');
    expect(strictError(badPosted, true)?.code).toBe('invalid-date');
    expect(strictError(ZERO_DTSERVER, true)).toBeUndefined();
  });

  it("throws on the all-zero DTSERVER with strict: 'all' (the old behaviour)", () => {
    const error = strictError(ZERO_DTSERVER, 'all');
    expect(error?.code).toBe('invalid-date');
    // 5 header lines and a blank line precede the <OFX> line holding DTSERVER.
    expect(error?.line).toBe(7);
  });

  it('throws on a file truncated mid-aggregate, but not on an aggregate closed implicitly', () => {
    const truncated = document({}).slice(0, document({}).indexOf('</BANKTRANLIST>'));
    expect(strictError(truncated, true)?.code).toBe('unclosed-aggregate');
    // <SONRS> never closed, but </SIGNONMSGSRSV1> closes it: no data lost.
    const repaired = document({}).replace('</SONRS>', '');
    const doc = parse(repaired, { strict: true });
    expect(doc.statements[0]?.transactions).toHaveLength(1);
    expect(doc.warnings.map((w) => w.code)).toContain('unclosed-aggregate');
  });
});

describe('P2-7: WARNING_SEVERITY', () => {
  it('classifies every exported warning code', () => {
    const codes = Object.keys(WARNING_SEVERITY) as WarningCode[];
    expect(codes.length).toBeGreaterThanOrEqual(45);
    for (const code of codes) {
      expect(['info', 'warning', 'error']).toContain(WARNING_SEVERITY[code]);
      expect(warningSeverity(code)).toBe(WARNING_SEVERITY[code]);
    }
  });

  it('marks the plan-listed data-loss codes as errors and the harmless repairs as non-errors', () => {
    for (const code of ['invalid-amount', 'missing-dtposted', 'unsupported-message-set'] as const) {
      expect(WARNING_SEVERITY[code]).toBe('error');
    }
    for (const code of [
      'invalid-date',
      'missing-fitid',
      'duplicate-fitid',
      'mojibake-repaired',
      'card-sign-normalized',
    ] as const) {
      expect(WARNING_SEVERITY[code]).not.toBe('error');
    }
  });

  it('treats an unknown code as a warning', () => {
    expect(warningSeverity('no-such-code')).toBe('warning');
  });

  it('covers every code the parser emitted on the whole fixture corpus', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { parseBuffer } = await import('../src/index.js');
    const dir = join(import.meta.dirname, 'fixtures');
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ofx'))) {
      for (const warning of parseBuffer(readFileSync(join(dir, file))).warnings) {
        expect(Object.keys(WARNING_SEVERITY), `${file}: ${warning.code}`).toContain(warning.code);
      }
    }
  });
});

describe('P2-7: CLI --strict and --strict=all', () => {
  const CLI = join(import.meta.dirname, '..', 'dist', 'cli.js');

  it('exits 0 with --strict and 1 with --strict=all on the all-zero DTSERVER file', () => {
    const dir = makeTestDirectory('ofx-br-strict-');
    try {
      writeFileSync(join(dir, 'bradesco.ofx'), ZERO_DTSERVER);
      const run = (flag: string): number =>
        spawnSync(process.execPath, [CLI, 'bradesco.ofx', flag], {
          ...PROCESS_LIMITS,
          cwd: dir,
          encoding: 'utf8',
        }).status ?? -1;
      expect(run('--strict')).toBe(0);
      expect(run('--strict=all')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P2-7: --strict argument parsing', () => {
  it('accepts --strict and --strict=all, and rejects any other value', async () => {
    const { parseCliArgs } = await import('../src/node/cli.js');
    const strictOf = (flag: string): unknown => {
      const result = parseCliArgs(['a.ofx', flag]);
      return result.ok ? result.value.strict : result.error;
    };
    expect(strictOf('--strict')).toBe(true);
    expect(strictOf('--strict=all')).toBe('all');
    expect(strictOf('--strict=yes')).toContain('invalid strict mode');
  });
});
