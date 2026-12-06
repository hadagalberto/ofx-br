// Packaging smoke test (improvement P2-10): packs the library, installs the
// tarball into an empty temporary project and checks the three ways a
// consumer uses it — an ESM import, a CommonJS require and the `ofx-br` bin.
// Run after `npm run build` (packing skips the `prepare` build): `node scripts/pack-smoke.mjs`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const scratch = join(root, 'tmp');
mkdirSync(scratch, { recursive: true });
const work = mkdtempSync(join(scratch, 'ofx-br-pack-'));
const windows = process.platform === 'win32';

/** Runs a command; npm is a .cmd shim on Windows, so it needs a shell there. */
function run(command, args, cwd, batch = false) {
  if (batch) {
    // Batch invocations use fixed commands and repository-relative paths.
    // Check the tokens before composing cmd.exe's single command argument.
    const words = [command, ...args];
    if (words.some((word) => !/^[a-z\d_./\\-]+$/i.test(word))) {
      throw new Error('Unexpected character in packaging smoke command');
    }
    command = 'cmd.exe';
    args = ['/d', '/c', words.join(' ')];
  }
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    windowsVerbatimArguments: batch,
    timeout: 45_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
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
    windows ? 'npm.cmd' : 'npm',
    ['pack', '--offline', '--json', '--ignore-scripts', '--pack-destination', relative(root, work)],
    root,
    windows,
  );
  const jsonStart = packOutput.search(/^\[/m);
  if (jsonStart === -1) {
    throw new Error(`npm pack printed no JSON: ${packOutput}`);
  }
  const packed = JSON.parse(packOutput.slice(jsonStart));
  const tarball = `../${basename(packed[0].filename)}`;
  const files = packed[0].files.map((file) => file.path);
  if (files.some((file) => file.endsWith('.map'))) {
    throw new Error(`the tarball ships source maps: ${files.join(', ')}`);
  }
  console.log(`ok - packed ${packed[0].filename} (${files.length} files, no source maps)`);

  const consumer = join(work, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), '{"name":"consumer","private":true}\n');
  run(
    windows ? 'npm.cmd' : 'npm',
    ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', tarball],
    consumer,
    windows,
  );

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
  const bin = windows ? '.\\node_modules\\.bin\\ofx-br.cmd' : './node_modules/.bin/ofx-br';
  const help = run(bin, ['--help'], consumer, windows);
  check('ofx-br --help', help, '--keep-balance-lines');
} finally {
  rmSync(work, { recursive: true, force: true });
}
