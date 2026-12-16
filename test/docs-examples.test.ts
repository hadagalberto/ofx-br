import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectMemoCategory } from '../src/index.js';
import { makeTestDirectory, PROCESS_LIMITS } from './process.js';

const root = join(import.meta.dirname, '..');
const cli = join(root, 'dist', 'cli.js');
const docs = ['README.md', 'README.pt-BR.md'].map(
  (file) => [file, readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')] as const,
);

const synthetic =
  'OFXHEADER:100\nVERSION:102\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL' +
  '<BANKACCTFROM><BANKID>001<ACCTID>EXAMPLE</BANKACCTFROM><BANKTRANLIST>' +
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240301120000<TRNAMT>-1234.56<FITID>A<MEMO>MODELO</STMTTRN>' +
  '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';

describe.each(docs)('%s examples', (_file, readme) => {
  const commands = [...readme.matchAll(/^node dist\/cli\.js (?!<)(.+)$/gm)].map(
    (match) => match[1] ?? '',
  );

  it('runs each CLI example from the README against synthetic monthly exports', () => {
    expect(commands).toHaveLength(4);
    const dir = makeTestDirectory('docs-');
    try {
      for (const file of ['extrato.ofx', 'a.ofx', 'b.ofx', 'jan.ofx', 'fev.ofx']) {
        writeFileSync(join(dir, file), synthetic);
      }
      for (const [index, command] of commands.entries()) {
        const args = command.replaceAll("'", '').split(/ +/);
        const run = spawnSync(process.execPath, [cli, ...args], {
          ...PROCESS_LIMITS,
          cwd: dir,
          encoding: 'utf8',
        });
        expect(run.error, command).toBeUndefined();
        expect(run.status, run.stderr).toBe(0);
        const name = args[args.indexOf('--out') + 1];
        const result =
          args.includes('--out') && name !== undefined
            ? readFileSync(join(dir, name), 'utf8')
            : run.stdout;
        if (index === 1) {
          // RFC 4180 §2. Format -1234.56 with pt-BR punctuation and CRLF.
          expect(result.startsWith('\uFEFFkind;currency;bankId;')).toBe(true);
          expect(result.split('\r\n')).toHaveLength(3);
          expect(result).toContain(';debit;-1.234,56;2024-03-01T12:00:00-03:00;');
        } else {
          // The same emitted FITID, date and amount dedupe across identical files.
          const count = index === 2 ? 2 : 1;
          const date = index === 2 ? '2024-03-01T12:00:00+02:00' : '2024-03-01T12:00:00-03:00';
          expect(JSON.parse(result)).toMatchObject(
            Array.from({ length: count }, () => ({
              statements: [
                { transactions: [{ id: 'A', amount: { cents: '-123456' }, postedAt: date }] },
              ],
            })),
          );
          expect(JSON.parse(result) as unknown[]).toHaveLength(count);
          if (index === 3) {
            expect(run.stderr).toContain('[duplicate-transaction-dropped]');
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('imports the documented library API from the built package', () => {
    const snippet = /\x60\x60\x60ts\n(import \{[\s\S]*?from 'ofx-br';)\n\x60\x60\x60/.exec(
      readme,
    )?.[1];
    expect(snippet).toBeDefined();
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `${snippet}\nconst d = parseBuffer(new TextEncoder().encode(${JSON.stringify(synthetic)}));\nconsole.log(summarize(d)[0].net.cents.toString());`,
      ],
      { ...PROCESS_LIMITS, cwd: root, encoding: 'utf8' },
    );
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    // One debit of 1234 reais and 56 centavos.
    expect(run.stdout.trim()).toBe('-123456');
  });

  it('classifies each typical memo in the documented category table', () => {
    const table = readme.split(/### (?:Detected categories|Categorias detectadas)/)[1] ?? '';
    const rows = Array.from(table.matchAll(/^\| `([^\x60]+)`\s+\|([^|]+)\|/gm));
    expect(rows).toHaveLength(18);
    for (const [, category, examples] of rows) {
      for (const [memo] of examples?.matchAll(/`[^\x60]+`/g) ?? []) {
        const sample = memo.slice(1, -1).replaceAll(/<[^>]+>/g, 'MODELO');
        expect(detectMemoCategory(sample), sample).toBe(category);
      }
    }
  });
});
