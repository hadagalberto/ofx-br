/**
 * CLI implementation (Node-only I/O, per SPEC: the core has no Node APIs).
 *
 * `ofx-br <files...> [--format json|csv|ndjson] [--out file] [--strict]
 * [--tz -03:00] [--merge] [--dedupe] [--quiet] [--locale pt-BR]
 * [--delimiter ;] [--bom] [--help]`
 *
 * Exit codes: 0 ok, 1 parse/file errors, 2 usage errors. Warnings go to
 * stderr unless `--quiet`; the serialized document(s) go to stdout unless
 * `--out` is given.
 */
import { readFileSync, writeFileSync } from 'node:fs';

import { parseTimeZoneOffset } from '../datetime.js';
import { OfxParseError } from '../errors.js';
import type { Balance, OfxDocument, Statement, Transaction } from '../model.js';
import { parseBuffer } from '../parse.js';
import { toCsv, toJson, UTF8_BOM, validateDelimiter, type CsvLocale } from '../serialize.js';
import type { ParseWarning } from '../types.js';

/** Output formats accepted by `--format`. */
export type CliFormat = 'json' | 'csv' | 'ndjson';

/** Parsed command-line arguments. */
export interface CliArgs {
  files: string[];
  format: CliFormat;
  out?: string;
  /** `true`: fail on error-severity problems; `'all'`: fail on any problem. */
  strict: boolean | 'all';
  tz?: string;
  merge: boolean;
  dedupe: boolean;
  keepBalanceLines: boolean;
  allowEmpty: boolean;
  quiet: boolean;
  locale: CsvLocale;
  delimiter: string;
  bom: boolean;
  help: boolean;
}

export type CliArgsResult = { ok: true; value: CliArgs } | { ok: false; error: string };

export const CLI_USAGE =
  'usage: ofx-br <files...|-> [--format json|csv|ndjson] [--out file] [--strict[=all]] ' +
  '[--tz -03:00] [--merge] [--dedupe] [--keep-balance-lines] [--allow-empty] [--quiet] [--locale pt-BR] ' +
  '[--delimiter ;] [--bom] [--help]';

export const CLI_HELP = `${CLI_USAGE}

Parse OFX 1.x/2.x bank and credit-card statements into a normalized model.
Use '-' as a file name to read the document from stdin.

Options:
  --format FMT   Output format: json (default), csv or ndjson.
  --out FILE     Write output to FILE instead of stdout.
  --strict       Fail (exit 1) on the first error-severity problem: data that
                 would reach the output may be wrong or missing.
  --strict=all   Fail on the first problem of any severity.
  --tz OFFSET    Default offset for dates without one (default -03:00);
                 decimals such as +5.5 mean +05:30. Invalid values exit 2.
  --merge        Combine all files into one document, one statement per account (implies --dedupe).
  --dedupe       Drop rows an earlier file already lists (account + FITID + amount +
                 date; account + date + amount + description without a FITID).
                 Rows inside one file are never dropped; repeats get a
                 possible-duplicate warning.
  --keep-balance-lines
                 Keep bank balance lines ("Saldo Anterior", "Saldo do dia" rows
                 without a FITID) as transactions instead of moving them aside.
  --allow-empty  Exit 0 even when a file yields no statement because its only
                 message sets are unsupported (e.g. investment statements).
  --quiet        Do not print warnings to stderr.
  --locale LOC   CSV amount format: en (-1234.56, default) or pt-BR (-1.234,56).
  --delimiter C  CSV field separator (default ','); e.g. --delimiter ';'.
  --bom          Prefix output with a UTF-8 BOM (Excel-friendly).
  --help         Show this help.

Exit codes: 0 ok, 1 parse/file error, 2 usage error.
Warnings are printed to stderr unless --quiet. JSON output writes bigint
cents as exact decimal strings; CSV has one row per transaction.`;

/** A flag with an optional inline `=value`. */
function splitOption(arg: string): { name: string; value?: string } {
  const equals = arg.indexOf('=');
  if (equals < 0) {
    return { name: arg };
  }
  return { name: arg.slice(0, equals), value: arg.slice(equals + 1) };
}

/** Parses `ofx-br` arguments. Flags may appear before or after file names. */
export function parseCliArgs(argv: readonly string[]): CliArgsResult {
  const files: string[] = [];
  const args: CliArgs = {
    files,
    format: 'json',
    strict: false,
    merge: false,
    dedupe: false,
    keepBalanceLines: false,
    allowEmpty: false,
    quiet: false,
    locale: 'en',
    delimiter: ',',
    bom: false,
    help: false,
  };
  let onlyFiles = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (onlyFiles) {
      files.push(arg);
      continue;
    }
    if (arg === '--') {
      onlyFiles = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      args.help = true;
      continue;
    }
    if (arg === '--strict') {
      args.strict = true;
      continue;
    }
    if (arg === '--merge') {
      args.merge = true;
      continue;
    }
    if (arg === '--dedupe') {
      args.dedupe = true;
      continue;
    }
    if (arg === '--keep-balance-lines') {
      args.keepBalanceLines = true;
      continue;
    }
    if (arg === '--allow-empty') {
      args.allowEmpty = true;
      continue;
    }
    if (arg === '--quiet') {
      args.quiet = true;
      continue;
    }
    if (arg === '--bom') {
      args.bom = true;
      continue;
    }
    // A lone '-' is the conventional stdin placeholder, not an option.
    if (arg === '-') {
      files.push(arg);
      continue;
    }
    if (!arg.startsWith('-')) {
      files.push(arg);
      continue;
    }

    const { name, value: inline } = splitOption(arg);
    /** Consumes an inline value or the next argv entry (even if it starts with `-`, e.g. `--tz -03:00`). */
    const takeValue = (setter: (value: string) => void): boolean => {
      if (inline !== undefined) {
        setter(inline);
        return true;
      }
      const next = argv[i + 1];
      if (next === undefined) {
        return false;
      }
      setter(next);
      i++;
      return true;
    };

    switch (name) {
      case '--strict': {
        // `--strict` alone is handled above; only `--strict=all` has a value.
        if (inline !== 'all') {
          return {
            ok: false,
            error: `invalid strict mode '${inline ?? ''}' (expected --strict=all)`,
          };
        }
        args.strict = 'all';
        break;
      }
      case '--format': {
        let raw = '';
        if (
          !takeValue((value) => {
            raw = value;
          })
        ) {
          return { ok: false, error: '--format requires a value' };
        }
        if (raw !== 'json' && raw !== 'csv' && raw !== 'ndjson') {
          return { ok: false, error: `invalid format '${raw}' (expected json, csv or ndjson)` };
        }
        args.format = raw;
        break;
      }
      case '--out': {
        let raw = '';
        if (
          !takeValue((value) => {
            raw = value;
          })
        ) {
          return { ok: false, error: '--out requires a value' };
        }
        args.out = raw;
        break;
      }
      case '--tz': {
        let raw = '';
        if (
          !takeValue((value) => {
            raw = value;
          })
        ) {
          return { ok: false, error: '--tz requires a value' };
        }
        // Reject garbage at argument-parse time: usage errors must exit 2,
        // never silently fall back inside the parser.
        if (parseTimeZoneOffset(raw) === undefined) {
          return { ok: false, error: `invalid timezone '${raw}' (expected e.g. -03:00 or +5.5)` };
        }
        args.tz = raw;
        break;
      }
      case '--locale': {
        let raw = '';
        if (
          !takeValue((value) => {
            raw = value;
          })
        ) {
          return { ok: false, error: '--locale requires a value' };
        }
        if (raw !== 'en' && raw !== 'pt-BR') {
          return { ok: false, error: `invalid locale '${raw}' (expected en or pt-BR)` };
        }
        args.locale = raw;
        break;
      }
      case '--delimiter': {
        let raw = '';
        if (
          !takeValue((value) => {
            raw = value;
          })
        ) {
          return { ok: false, error: '--delimiter requires a value' };
        }
        try {
          validateDelimiter(raw);
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        args.delimiter = raw;
        break;
      }
      default:
        return { ok: false, error: `unknown option '${name}'` };
    }
  }

  if (files.length === 0 && !args.help) {
    return { ok: false, error: 'no input files given' };
  }
  return { ok: true, value: args };
}

/** Injectable I/O so the CLI logic is testable without spawning processes. */
export interface CliIO {
  readFile(path: string): Uint8Array;
  /** Optional so lightweight test doubles need not implement stdin. */
  readStdin?(): Uint8Array;
  writeFile(path: string, text: string): void;
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Real filesystem/stdout/stderr implementation. */
export function createNodeCliIO(): CliIO {
  return {
    readFile: (path) => new Uint8Array(readFileSync(path)),
    readStdin: () => new Uint8Array(readFileSync(0)),
    writeFile: (path, text) => {
      writeFileSync(path, text, 'utf8');
    },
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

/** A successfully parsed file, kept with its label for warning messages. */
interface ParsedFile {
  file: string;
  document: OfxDocument;
}

/** A warning together with the label of the file it came from. */
interface WarningEntry {
  file: string;
  warning: ParseWarning;
}

interface TransformResult {
  files: ParsedFile[];
  warnings: WarningEntry[];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Statements describing the same account are one dedupe/merge group. */
function accountKey(statement: Statement): string {
  const account = statement.account;
  return JSON.stringify([
    statement.kind,
    statement.currency,
    account.bankId ?? '',
    account.branchId ?? '',
    account.accountId,
  ]);
}

/**
 * Match key for `--dedupe`/`--merge` (improvement P1-1, 2026-12).
 *
 * - A row with an emitted FITID matches on account + FITID + exact amount +
 *   posted date. The FITID alone is not enough: Brazilian exporters reuse it
 *   for unrelated rows (two cheques, a purchase and its IOF, month files that
 *   restart at 1), so the amount and date must agree too.
 * - A row without a FITID matches on account + posted date + exact amount +
 *   description.
 *
 * The emitted `transaction.fitid` is used, never the `#2`-suffixed `id`.
 * Content alone is not a key either: two same-day, same-amount rides with the
 * same memo but different FITIDs are two real transactions.
 */
function transactionKey(statement: Statement, transaction: Transaction): string {
  const account = accountKey(statement);
  const cents = transaction.amount.cents.toString();
  if (transaction.fitid !== undefined) {
    return JSON.stringify(['fitid', account, transaction.fitid, cents, transaction.postedAt]);
  }
  return JSON.stringify(['content', account, transaction.postedAt, cents, transaction.description]);
}

function duplicateWarning(file: string, id: string): WarningEntry {
  return {
    file,
    warning: {
      code: 'duplicate-transaction-dropped',
      message: `Duplicate transaction '${id}' dropped: an earlier file already lists it`,
    },
  };
}

function possibleDuplicateWarning(file: string, id: string): WarningEntry {
  return {
    file,
    warning: {
      code: 'possible-duplicate',
      message:
        `Transaction '${id}' repeats an earlier row of the same file (same account, ` +
        `FITID or description, amount and date); it was kept, because a file lists each ` +
        `movement once`,
    },
  };
}

/**
 * Multiset-union dedupe across files, in file order. Within one file nothing
 * is dropped: the k-th copy of a key (k ≥ 2) only gets a
 * `possible-duplicate` warning. Across files the k-th copy of a key in a file
 * is dropped when earlier files already kept at least k copies, so a key that
 * appears N times in file A and M times in file B is kept max(N, M) times.
 */
function dedupeFiles(files: readonly ParsedFile[]): TransformResult {
  /** Copies of each key kept so far, across all earlier files. */
  const kept = new Map<string, number>();
  const result: TransformResult = { files: [], warnings: [] };

  for (const parsed of files) {
    /** Copies of each key seen in this file so far. */
    const inFile = new Map<string, number>();
    const fileWarnings: WarningEntry[] = [];
    const statements: Statement[] = [];
    for (const statement of parsed.document.statements) {
      const transactions: Transaction[] = [];
      for (const transaction of statement.transactions) {
        const key = transactionKey(statement, transaction);
        const occurrence = (inFile.get(key) ?? 0) + 1;
        inFile.set(key, occurrence);
        if (occurrence >= 2) {
          fileWarnings.push(possibleDuplicateWarning(parsed.file, transaction.id));
        }
        const alreadyKept = kept.get(key) ?? 0;
        if (occurrence <= alreadyKept) {
          fileWarnings.push(duplicateWarning(parsed.file, transaction.id));
          continue;
        }
        kept.set(key, alreadyKept + 1);
        transactions.push(transaction);
      }
      statements.push({ ...statement, transactions });
    }
    for (const warning of fileWarnings) {
      result.warnings.push(warning);
    }
    result.files.push(
      fileWarnings.length === 0
        ? parsed
        : {
            file: parsed.file,
            document: {
              ...parsed.document,
              statements,
              warnings: [
                ...parsed.document.warnings,
                ...fileWarnings.map((entry) => entry.warning),
              ],
            },
          },
    );
  }
  return result;
}

/** Picks the balance attached to the statement with the latest period end. */
function latestBalance<T extends Balance>(
  statements: readonly Statement[],
  pick: (statement: Statement) => T | undefined,
): T | undefined {
  let best: T | undefined;
  let bestEnd = Number.NEGATIVE_INFINITY;
  for (const statement of statements) {
    const balance = pick(statement);
    if (balance === undefined) {
      continue;
    }
    const rawEnd = statement.period.end ?? balance.date;
    const end = rawEnd === undefined ? Number.NEGATIVE_INFINITY : Date.parse(rawEnd);
    if (best === undefined || end > bestEnd) {
      best = balance;
      bestEnd = end;
    }
  }
  return best;
}

/** Merges statements for one account across files into a single statement. */
function mergeGroup(group: readonly Statement[]): Statement {
  const first = group[0];
  if (first === undefined) {
    throw new Error('mergeGroup: empty group');
  }
  let start: string | undefined;
  let end: string | undefined;
  for (const statement of group) {
    const from = statement.period.start;
    const to = statement.period.end;
    if (from !== undefined && (start === undefined || Date.parse(from) < Date.parse(start))) {
      start = from;
    }
    if (to !== undefined && (end === undefined || Date.parse(to) > Date.parse(end))) {
      end = to;
    }
  }
  const balanceLines = group.flatMap((statement) => statement.balanceLines ?? []);
  return {
    ...first,
    period: { start, end },
    ledgerBalance: latestBalance(group, (statement) => statement.ledgerBalance),
    availableBalance: latestBalance(group, (statement) => statement.availableBalance),
    transactions: group.flatMap((statement) => statement.transactions),
    ...(balanceLines.length > 0 ? { balanceLines } : {}),
  };
}

/** Combines all files into one document; overlapping periods are deduped by {@linkcode dedupeFiles}. */
function mergeFiles(files: readonly ParsedFile[]): TransformResult {
  const { files: deduped, warnings } = dedupeFiles(files);

  const groups = new Map<string, Statement[]>();
  for (const parsed of deduped) {
    for (const statement of parsed.document.statements) {
      const key = accountKey(statement);
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, [statement]);
      } else {
        group.push(statement);
      }
    }
  }
  const statements: Statement[] = [];
  for (const group of groups.values()) {
    statements.push(mergeGroup(group));
  }

  const header: Record<string, string> = {};
  let version: OfxDocument['version'] = 'unknown';
  let encoding = 'unknown';
  let signOn: OfxDocument['signOn'];
  const allWarnings: ParseWarning[] = [];
  for (const parsed of deduped) {
    Object.assign(header, parsed.document.header);
    if (version === 'unknown' && parsed.document.version !== 'unknown') {
      version = parsed.document.version;
    }
    if (encoding === 'unknown') {
      encoding = parsed.document.encoding;
    }
    signOn ??= parsed.document.signOn;
    for (const warning of parsed.document.warnings) {
      allWarnings.push(warning);
    }
  }

  return {
    files: [
      {
        file: '<merged>',
        document: {
          header,
          version,
          encoding,
          ...(signOn === undefined ? {} : { signOn }),
          statements,
          warnings: allWarnings,
        },
      },
    ],
    warnings,
  };
}

/** Serializes documents according to the CLI options. */
function render(documents: readonly OfxDocument[], args: CliArgs): string {
  let text: string;
  switch (args.format) {
    case 'csv':
      text = toCsv(documents, {
        delimiter: args.delimiter,
        locale: args.locale,
        bom: args.bom,
      });
      break;
    case 'ndjson':
      text = `${documents.map((document) => toJson(document, { pretty: false })).join('\n')}\n`;
      break;
    case 'json':
      text = toJson(documents);
      break;
  }
  if (args.bom && args.format !== 'csv') {
    text = `${UTF8_BOM}${text}`;
  }
  if (!text.endsWith('\n')) {
    text += '\n';
  }
  return text;
}

/**
 * Runs the CLI with the given arguments and I/O; returns the process exit
 * code: 0 success, 1 file/parse errors, 2 usage errors.
 */
export function runCli(argv: readonly string[], io: CliIO): number {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    io.stderr(`ofx-br: ${parsed.error}\n${CLI_USAGE}\n`);
    return 2;
  }
  const args = parsed.value;
  if (args.help) {
    io.stdout(`${CLI_HELP}\n`);
    return 0;
  }

  const files: ParsedFile[] = [];
  let failed = false;
  for (const file of args.files) {
    let bytes: Uint8Array;
    try {
      // '-' is stdin; every other argument is a path.
      bytes = file === '-' ? (io.readStdin?.() ?? new Uint8Array()) : io.readFile(file);
    } catch (error) {
      io.stderr(`ofx-br: cannot read '${file}': ${errorMessage(error)}\n`);
      failed = true;
      continue;
    }
    try {
      files.push({
        file,
        document: parseBuffer(bytes, {
          strict: args.strict,
          tz: args.tz,
          keepBalanceLines: args.keepBalanceLines,
        }),
      });
    } catch (error) {
      const where =
        error instanceof OfxParseError && error.line !== undefined && error.column !== undefined
          ? ` (line ${error.line}, column ${error.column})`
          : '';
      const code = error instanceof OfxParseError ? `[${error.code}] ` : '';
      io.stderr(`ofx-br: ${file}: ${code}${errorMessage(error)}${where}\n`);
      failed = true;
    }
  }

  if (files.length === 0) {
    return failed ? 1 : 0;
  }

  // A file whose only content is an unsupported message set (investment
  // statements, bill pay…) must not pass as an empty statement (P1-5).
  if (!args.allowEmpty) {
    for (const parsedFile of files) {
      const document = parsedFile.document;
      if (
        document.statements.length === 0 &&
        document.warnings.some((warning) => warning.code === 'unsupported-message-set')
      ) {
        io.stderr(
          `ofx-br: ${parsedFile.file}: no supported statement found (only unsupported message ` +
            `sets); use --allow-empty to accept it
`,
        );
        failed = true;
      }
    }
  }

  const warningLog: WarningEntry[] = [];
  for (const parsedFile of files) {
    for (const warning of parsedFile.document.warnings) {
      warningLog.push({ file: parsedFile.file, warning });
    }
  }

  let transformed = files;
  if (args.merge || args.dedupe) {
    const result = args.merge ? mergeFiles(files) : dedupeFiles(files);
    transformed = result.files;
    for (const warning of result.warnings) {
      warningLog.push(warning);
    }
  }

  const output = render(
    transformed.map((entry) => entry.document),
    args,
  );
  if (args.out === undefined) {
    io.stdout(output);
  } else {
    try {
      io.writeFile(args.out, output);
    } catch (error) {
      io.stderr(`ofx-br: cannot write '${args.out}': ${errorMessage(error)}\n`);
      return 1;
    }
  }

  if (!args.quiet) {
    for (const { file, warning } of warningLog) {
      const location =
        warning.line === undefined || warning.column === undefined
          ? ''
          : ` (line ${warning.line}, column ${warning.column})`;
      io.stderr(`ofx-br: ${file}: [${warning.code}] ${warning.message}${location}\n`);
    }
  }

  return failed ? 1 : 0;
}
