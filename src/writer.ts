/**
 * OFX writer (improvement P2-11): serializes the bank and credit-card
 * statements of a normalized document back to OFX 1.02 SGML or OFX 2.2 XML.
 *
 * Output is UTF-8 text with a canonical layout:
 *
 * - 1.02: the nine-key SGML header (`ENCODING:UTF-8`, `CHARSET:NONE`), one
 *   element per line, leaf tags left unclosed;
 * - 2.2: the XML declaration and `<?OFX ...?>` processing instruction, every
 *   tag closed.
 *
 * What is written for each transaction:
 *
 * - `FITID` is the emitted FITID, or the transaction `id` when the file had
 *   none. Reparsing therefore yields the same ids.
 * - `TRNAMT` is the amount as the bank emitted it (`rawAmount` when card-sign
 *   normalization rewrote it), so reparsing normalizes it the same way.
 * - Dates keep their offset as `[-3]`-style suffixes.
 * - Balance lines moved to `statement.balanceLines` are written back as
 *   FITID-less rows, so a reparse moves them aside again.
 *
 * Fields the model does not keep cannot be written. Two required fields get a
 * value instead: a missing `TRNTYPE` is written as `OTHER`, and a missing
 * `ACCTTYPE` as `CHECKING`. Investment statements are not written.
 */
import type { Balance, BalanceLine, OfxDocument, Statement, Transaction } from './model.js';
import { formatOfxAmount } from './money.js';

/** Options for {@linkcode toOfx}. */
export interface ToOfxOptions {
  /** `'102'` (default): OFX 1.02 SGML. `'220'`: OFX 2.2 XML. */
  version?: '102' | '220';
}

const SGML_HEADER = [
  'OFXHEADER:100',
  'DATA:OFXSGML',
  'VERSION:102',
  'SECURITY:NONE',
  'ENCODING:UTF-8',
  'CHARSET:NONE',
  'COMPRESSION:NONE',
  'OLDFILEUID:NONE',
  'NEWFILEUID:NONE',
  '',
].join('\n');

const XML_HEADER =
  '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n' +
  '<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>';

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?([+-])(\d{2}):(\d{2}))?$/;

/**
 * ISO 8601 as produced by the parser → OFX date/time: `2024-01-05` →
 * `20240105`; `2024-01-05T08:30:00-03:00` → `20240105083000[-3]`;
 * `+05:30` → `[+5.5]`. `undefined` for anything else.
 */
export function isoToOfxDate(iso: string): string | undefined {
  const match = ISO_RE.exec(iso);
  if (match === null) {
    return undefined;
  }
  const [, year, month, day, hour, minute, second, fraction, sign, offsetHours, offsetMinutes] =
    match;
  const date = `${year ?? ''}${month ?? ''}${day ?? ''}`;
  if (hour === undefined) {
    return date;
  }
  const minutes = Number(offsetHours) * 60 + Number(offsetMinutes);
  const hours = minutes / 60;
  // 330 minutes → 5.5; 345 → 5.75; 180 → 3.
  const offset = minutes === 0 ? '0' : `${sign ?? '+'}${String(hours)}`;
  return `${date}${hour}${minute ?? ''}${second ?? ''}${fraction ?? ''}[${offset}]`;
}

/** Escapes the three characters that would break an OFX value. */
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Accumulates elements in either syntax. */
class Emitter {
  readonly lines: string[] = [];

  constructor(private readonly xml: boolean) {}

  open(name: string): void {
    this.lines.push(`<${name}>`);
  }

  close(name: string): void {
    this.lines.push(`</${name}>`);
  }

  /** A leaf with a value; skipped when the value is `undefined`. */
  leaf(name: string, value: string | undefined): void {
    if (value === undefined) {
      return;
    }
    const text = escapeText(value);
    this.lines.push(this.xml ? `<${name}>${text}</${name}>` : `<${name}>${text}`);
  }

  /** A date leaf; skipped when the ISO value is missing or not convertible. */
  date(name: string, iso: string | undefined): void {
    this.leaf(name, iso === undefined ? undefined : isoToOfxDate(iso));
  }
}

function writeSignOn(out: Emitter, document: OfxDocument): void {
  const signOn = document.signOn;
  const fallbackDate =
    document.statements.find((statement) => statement.period.end !== undefined)?.period.end ??
    '1970-01-01';
  out.open('SIGNONMSGSRSV1');
  out.open('SONRS');
  out.open('STATUS');
  out.leaf('CODE', String(signOn?.statusCode ?? 0));
  out.leaf(
    'SEVERITY',
    signOn?.severity !== undefined && signOn.severity !== '' ? signOn.severity : 'INFO',
  );
  out.close('STATUS');
  out.date('DTSERVER', signOn?.serverDate ?? fallbackDate);
  out.leaf('LANGUAGE', 'POR');
  if (signOn?.org !== undefined || signOn?.fid !== undefined) {
    out.open('FI');
    out.leaf('ORG', signOn.org);
    out.leaf('FID', signOn.fid);
    out.close('FI');
  }
  out.close('SONRS');
  out.close('SIGNONMSGSRSV1');
}

function writeTransaction(out: Emitter, transaction: Transaction): void {
  out.open('STMTTRN');
  out.leaf('TRNTYPE', transaction.type !== '' ? transaction.type : 'OTHER');
  out.date('DTPOSTED', transaction.postedAt !== '' ? transaction.postedAt : undefined);
  out.date('DTUSER', transaction.userDate);
  out.leaf('TRNAMT', formatOfxAmount(transaction.rawAmount ?? transaction.amount));
  out.leaf('FITID', transaction.fitid ?? transaction.id);
  out.leaf('CHECKNUM', transaction.checkNumber);
  out.leaf('REFNUM', transaction.refNumber);
  out.leaf('NAME', transaction.name);
  out.leaf('MEMO', transaction.memo);
  out.close('STMTTRN');
}

function writeBalanceLine(out: Emitter, line: BalanceLine): void {
  out.open('STMTTRN');
  out.leaf('TRNTYPE', line.amount.cents < 0n ? 'DEBIT' : 'CREDIT');
  out.date('DTPOSTED', line.date !== '' ? line.date : undefined);
  out.leaf('TRNAMT', formatOfxAmount(line.amount));
  out.leaf('NAME', line.label);
  out.close('STMTTRN');
}

function writeBalance(out: Emitter, name: string, balance: Balance | undefined): void {
  if (balance === undefined) {
    return;
  }
  out.open(name);
  out.leaf('BALAMT', formatOfxAmount(balance.amount));
  out.date('DTASOF', balance.date);
  out.close(name);
}

/** Calendar day of an ISO value, for ordering balance lines among transactions. */
function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

function writeStatement(out: Emitter, statement: Statement): void {
  const card = statement.kind === 'creditcard';
  out.open(card ? 'CCSTMTTRNRS' : 'STMTTRNRS');
  out.leaf('TRNUID', '0');
  out.open('STATUS');
  out.leaf('CODE', '0');
  out.leaf('SEVERITY', 'INFO');
  out.close('STATUS');
  out.open(card ? 'CCSTMTRS' : 'STMTRS');
  out.leaf('CURDEF', statement.currency);
  const account = statement.account;
  if (card) {
    out.open('CCACCTFROM');
    out.leaf('ACCTID', account.accountId);
    out.close('CCACCTFROM');
  } else {
    out.open('BANKACCTFROM');
    out.leaf('BANKID', account.bankId);
    out.leaf('BRANCHID', account.branchId);
    out.leaf('ACCTID', account.accountId);
    out.leaf('ACCTTYPE', account.accountType ?? 'CHECKING');
    out.close('BANKACCTFROM');
  }
  out.open('BANKTRANLIST');
  out.date('DTSTART', statement.period.start);
  out.date('DTEND', statement.period.end);
  // A balance line goes before the first transaction of a later day, which
  // keeps "Saldo do dia" after that day's movements.
  const pending = statement.balanceLines ?? [];
  let nextLine = 0;
  for (const transaction of statement.transactions) {
    let line = pending[nextLine];
    while (line !== undefined && dayOf(line.date) < dayOf(transaction.postedAt)) {
      writeBalanceLine(out, line);
      line = pending[++nextLine];
    }
    writeTransaction(out, transaction);
  }
  for (; nextLine < pending.length; nextLine++) {
    const line = pending[nextLine];
    if (line !== undefined) {
      writeBalanceLine(out, line);
    }
  }
  out.close('BANKTRANLIST');
  writeBalance(out, 'LEDGERBAL', statement.ledgerBalance);
  writeBalance(out, 'AVAILBAL', statement.availableBalance);
  out.close(card ? 'CCSTMTRS' : 'STMTRS');
  out.close(card ? 'CCSTMTTRNRS' : 'STMTTRNRS');
}

/**
 * Writes the document's bank and credit-card statements as OFX text
 * (`version: '102'` SGML by default, or `'220'` XML). Bank statements go in
 * `BANKMSGSRSV1` and card statements in `CREDITCARDMSGSRSV1`, each in
 * document order. Investment statements are not written. Encode the result
 * as UTF-8 when saving it.
 */
export function toOfx(document: OfxDocument, options: ToOfxOptions = {}): string {
  const xml = options.version === '220';
  const out = new Emitter(xml);
  out.open('OFX');
  writeSignOn(out, document);
  const groups: [string, Statement[]][] = [
    ['BANKMSGSRSV1', document.statements.filter((statement) => statement.kind === 'bank')],
    [
      'CREDITCARDMSGSRSV1',
      document.statements.filter((statement) => statement.kind === 'creditcard'),
    ],
  ];
  for (const [messageSet, statements] of groups) {
    if (statements.length === 0) {
      continue;
    }
    out.open(messageSet);
    for (const statement of statements) {
      writeStatement(out, statement);
    }
    out.close(messageSet);
  }
  out.close('OFX');
  return `${xml ? XML_HEADER : SGML_HEADER}\n${out.lines.join('\n')}\n`;
}
