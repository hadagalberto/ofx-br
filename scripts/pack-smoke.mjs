// Packaging smoke test (improvement P2-10): packs the library, installs the
// tarball into an empty temporary project and checks the three ways a
// consumer uses it — an ESM import, a CommonJS require and the `ofx-br` bin.
// Run after `npm run build` (packing skips the `prepare` build): `node scripts/pack-smoke.mjs`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'ofx-br-pack-'));
const windows = process.platform === 'win32';

/** Runs a command; npm is a .cmd shim on Windows, so it needs a shell there. */
function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: windows && command === 'npm',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

function check(label, actual, expected) {
  if (!actual.includes(expected)) {
    throw new Error(
      `${label}: expected output to contain ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
  console.log(`ok - ${label}`);
}

try {
  // Some npm versions still run `prepare` (the build) during `npm pack` and
  // print its log on stdout before the JSON: parse from the JSON array on.
  const packOutput = run(
    'npm',
    ['pack', '--json', '--ignore-scripts', '--pack-destination', work],
    root,
  );
  const jsonStart = packOutput.search(/^\[/m);
  if (jsonStart === -1) {
    throw new Error(`npm pack printed no JSON: ${packOutput}`);
  }
  const packed = JSON.parse(packOutput.slice(jsonStart));
  const tarball = join(work, packed[0].filename);
  const files = packed[0].files.map((file) => file.path);
  if (files.some((file) => file.endsWith('.map'))) {
    throw new Error(`the tarball ships source maps: ${files.join(', ')}`);
  }
  console.log(`ok - packed ${packed[0].filename} (${files.length} files, no source maps)`);

  const consumer = join(work, 'consumer');
  run(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(consumer)})`], work);
  writeFileSync(join(consumer, 'package.json'), '{"name":"consumer","private":true}\n');
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarball], consumer);

  const sample =
    'OFXHEADER:100\\nDATA:OFXSGML\\nVERSION:102\\n\\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL' +
    '<BANKACCTFROM><BANKID>0341<ACCTID>1</BANKACCTFROM><BANKTRANLIST>' +
    '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240110<TRNAMT>-15.90<FITID>A1</STMTTRN>' +
    '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';

  writeFileSync(
    join(consumer, 'esm.mjs'),
    `import { parseBuffer } from 'ofx-br';\n` +
      `const doc = parseBuffer(new TextEncoder().encode('${sample}'));\n` +
      `console.log(doc.statements[0].account.bankName, String(doc.statements[0].transactions[0].amount.cents));\n`,
  );
  check('ESM import', run(process.execPath, ['esm.mjs'], consumer), 'ITAÚ UNIBANCO S.A. -1590');

  writeFileSync(
    join(consumer, 'cjs.cjs'),
    `const { parse } = require('ofx-br');\n` +
      `const doc = parse('${sample}');\n` +
      `console.log(doc.statements[0].account.bankName, String(doc.statements[0].transactions[0].amount.cents));\n`,
  );
  check('CJS require', run(process.execPath, ['cjs.cjs'], consumer), 'ITAÚ UNIBANCO S.A. -1590');

  // Not `npx ofx-br --help`: in an empty project that can print npm's own help.
  const bin = join(consumer, 'node_modules', '.bin', windows ? 'ofx-br.cmd' : 'ofx-br');
  const help = execFileSync(bin, ['--help'], { encoding: 'utf8', shell: windows });
  check('ofx-br --help', help, '--keep-balance-lines');
} finally {
  rmSync(work, { recursive: true, force: true });
}
