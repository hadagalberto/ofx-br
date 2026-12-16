/**
 * Mapping of the generic SGML element tree to the normalized model
 * (SPEC.md pipeline step 4).
 *
 * Walks the tree leniently and in document order: `SONRS` → sign-on, every
 * `STMTTRNRS/STMTRS` → a bank statement, every `CCSTMTTRNRS/CCSTMTRS` → a
 * credit-card statement, and — with `includeInvestments` — every
 * `INVSTMTTRNRS/INVSTMTRS` → an investment statement; wrapper-less bodies,
 * missing wrappers and repeated message sets all map. Missing leaves are tolerated (with warnings);
 * unparsable amounts skip the transaction (a row without an amount is not a
 * transaction); transaction ids stay unique and deterministic: raw `FITID`,
 * `FITID#2` for duplicates (warned), `hash-<16 hex>` when the FITID is
 * missing.
 *
 * The walk is iterative (never overflows the stack on hostile nesting) and
 * warnings are resolved to line/column in a single ascending pass, so a
 * 100k-transaction file with 100k problems still costs O(text).
 */
import { resolveBank } from './banks.js';
import { parseOfxDateTime } from './datetime.js';
import type { OfxDateWarningCode, OfxDateTimeResult } from './datetime.js';
import { enrichTransaction } from './enrich.js';
import { OfxParseError } from './errors.js';
import { formatOfxAmount, parseAmountToCents } from './money.js';
import type { AmountGrouping, AmountWarning } from './money.js';
import type {
  Account,
  Balance,
  BalanceLine,
  SignOn,
  Statement,
  StatementKind,
  StatementPeriod,
  Trade,
  TradeType,
  Transaction,
  TransactionDirection,
} from './model.js';
import type { Money } from './money.js';
import type { SgmlElement } from './sgml/tree.js';
import { advanceLineColumn, offsetToLineColumn, quoteField } from './text.js';
import type { ParseWarning } from './types.js';
import { stagePolicy, WARNING_SEVERITY } from './warnings.js';
import type { StrictPolicy, WarningSeverity } from './warnings.js';

/** Warning codes emitted by this module (datetime codes are relayed verbatim). */
export type MappingWarningCode =
  | OfxDateWarningCode
  | 'invalid-amount'
  | 'amount-ambiguous'
  | 'amount-precision-lost'
  | 'invalid-status-code'
  | 'missing-dtposted'
  | 'missing-dttrade'
  | 'missing-investment-transaction'
  | 'missing-trntype'
  | 'missing-account-id'
  | 'missing-currency'
  | 'duplicate-fitid'
  | 'missing-fitid'
  | 'repeated-leaf'
  | 'card-sign-normalized'
  | 'statement-error'
  | 'statement-status-error'
  | 'balance-mismatch'
  | 'balance-line-moved'
  | 'unsupported-message-set'
  | 'warnings-truncated';

/** Options for {@linkcode mapDocument}. */
export interface MappingOptions {
  /** The full decoded text; element offsets index into it, so warning locations stay file-global. */
  text: string;
  /** Offset (minutes east of UTC) for datetimes without a timezone suffix. Default: `-03:00`. */
  defaultOffsetMinutes?: number;
  /**
   * `true`: throw `OfxParseError` on the first mapping problem instead of
   * collecting warnings. A {@linkcode StrictPolicy} function decides per
   * problem (code and severity).
   */
  strict?: boolean | StrictPolicy;
  /**
   * Check that the running sum of the statement's transactions equals
   * `LEDGERBAL` and report a mismatch as a `balance-mismatch` warning (in
   * strict mode it throws). Only meaningful when the export lists every
   * movement since the account opening — typical of fresh accounts and
   * full-history credit-card exports. Default: off.
   */
  verifyBalance?: boolean;
  /**
   * Keep balance lines ("Saldo Anterior", "Saldo do dia" rows without a
   * FITID) as ordinary transactions instead of moving them to
   * `statement.balanceLines`. Default: `false`.
   */
  keepBalanceLines?: boolean;
  /** How a lone amount separator is read; see `parseAmountToCents`. Default `'spec'`. */
  amountGrouping?: AmountGrouping;
  /**
   * Map `INVSTMTMSGSRSV1` investment statements (cash movements and trades)
   * instead of reporting them as `unsupported-message-set`. Default `false`.
   */
  includeInvestments?: boolean;
}

/** Result of {@linkcode mapDocument}. */
export interface MappingResult {
  /** `SONRS` contents, when the file has a sign-on message. */
  signOn: SignOn | undefined;
  /** Every statement in the file, in document order. */
  statements: Statement[];
  /** Mapping problems, resolved to 1-based line/column. */
  warnings: ParseWarning[];
}

/** Hard cap on recorded mapping warnings; beyond it repairs still happen but are only counted. */
const MAX_WARNINGS = 1000;

/** A problem recorded with a file-global offset; line/column resolves at the end. */
interface PendingWarning {
  readonly offset: number;
  readonly code: MappingWarningCode;
  readonly message: string;
}

/** Collects mapping problems, or throws on the first one in strict mode. */
class WarningSink {
  private readonly pending: PendingWarning[] = [];
  private suppressed = 0;

  constructor(
    private readonly text: string,
    private readonly strict: StrictPolicy,
  ) {}

  /** Records a problem; `severity` overrides the code's default (DTPOSTED dates). */
  add(
    code: MappingWarningCode,
    message: string,
    offset: number,
    severity: WarningSeverity = WARNING_SEVERITY[code],
  ): void {
    if (this.strict(code, severity)) {
      const { line, column } = offsetToLineColumn(this.text, offset);
      throw new OfxParseError(message, { code, line, column });
    }
    if (this.pending.length >= MAX_WARNINGS) {
      this.suppressed++;
      return;
    }
    this.pending.push({ offset, code, message });
  }

  /** Sorts by offset, resolves line/column in one ascending pass, appends the truncation notice. */
  finish(endOffset: number): ParseWarning[] {
    this.pending.sort((a, b) => a.offset - b.offset);
    const warnings: ParseWarning[] = [];
    const cursor = { scanned: 0, line: 1, lineStart: 0 };
    for (const entry of this.pending) {
      warnings.push({
        code: entry.code,
        message: entry.message,
        ...advanceLineColumn(this.text, entry.offset, cursor),
      });
    }
    if (this.suppressed > 0) {
      warnings.push({
        code: 'warnings-truncated',
        message: `${this.suppressed} further problem(s) were found and repaired, but not reported (warning limit of ${MAX_WARNINGS} reached)`,
        ...advanceLineColumn(this.text, endOffset, cursor),
      });
    }
    return warnings;
  }
}

// ----------------------------------------------------------------- tree helpers

/** First child element with the given name, or `undefined`. */
function firstChild(element: SgmlElement, name: string): SgmlElement | undefined {
  for (const child of element.children) {
    if (child.name === name) {
      return child;
    }
  }
  return undefined;
}

/** All child elements with the given name, in document order. */
function childrenNamed(element: SgmlElement, name: string): SgmlElement[] {
  const out: SgmlElement[] = [];
  for (const child of element.children) {
    if (child.name === name) {
      out.push(child);
    }
  }
  return out;
}

/** Text of the first child with the given name (already edge-trimmed by the tree builder). */
function childText(element: SgmlElement, name: string): string | undefined {
  const child = firstChild(element, name);
  return child?.text;
}

/** Collapses whitespace runs (NBSP included) to single spaces and trims; `undefined` when nothing remains. */
function cleanText(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned === '' ? undefined : cleaned;
}

/** `NAME` first, `MEMO` as detail, deduplicated when the bank repeats one in both. */
function mergeDescription(name: string | undefined, memo: string | undefined): string {
  if (name === undefined) {
    return memo ?? '';
  }
  if (memo === undefined) {
    return name;
  }
  return name === memo ? name : `${name} ${memo}`;
}

/** FNV-1a 64 over UTF-16 code units — deterministic across platforms, used for ids when FITID is missing. */
function fnv64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** Deterministic id for a transaction whose FITID is missing or empty. */
function hashTransaction(stmttrn: SgmlElement): string {
  const raw = [
    childText(stmttrn, 'TRNTYPE') ?? '',
    childText(stmttrn, 'TRNAMT') ?? '',
    childText(stmttrn, 'DTPOSTED') ?? '',
    childText(stmttrn, 'DTUSER') ?? '',
    childText(stmttrn, 'NAME') ?? '',
    childText(stmttrn, 'MEMO') ?? '',
    childText(stmttrn, 'CHECKNUM') ?? '',
    childText(stmttrn, 'REFNUM') ?? '',
  ].join('\u0000');
  return `hash-${fnv64Hex(raw)}`;
}

/** Preserves the smallest available suffix without rescanning used ids. */
class TransactionIds {
  private readonly used = new Set<string>();
  private readonly nextSuffix = new Map<string, number>();

  allocate(base: string): string {
    let id = base;
    if (this.used.has(id)) {
      let suffix = this.nextSuffix.get(base) ?? 2;
      do {
        id = `${base}#${suffix++}`;
      } while (this.used.has(id));
      this.nextSuffix.set(base, suffix);
    }
    this.used.add(id);
    return id;
  }
}

/** Relays amount-interpretation warnings (e.g. `10.500`) into the mapping sink. */
function amountWarnings(sink: WarningSink, offset: number): (warning: AmountWarning) => void {
  return (warning: AmountWarning) => {
    sink.add(warning.code, warning.message, offset);
  };
}

// ------------------------------------------------------------------ date relay

/** Parses an OFX date leaf and relays its warnings into the sink. */
function mapDate(
  raw: string | undefined,
  element: SgmlElement | undefined,
  sink: WarningSink,
  defaultOffsetMinutes: number,
  /** `'error'` for a transaction's DTPOSTED, whose date reaches the output. */
  severity?: WarningSeverity,
): OfxDateTimeResult {
  if (raw === undefined) {
    return { dateOnly: false, warnings: [] };
  }
  const parsed = parseOfxDateTime(raw, defaultOffsetMinutes);
  for (const warning of parsed.warnings) {
    sink.add(warning.code, warning.message, element?.offset ?? 0, severity);
  }
  return parsed;
}

// ------------------------------------------------------------------- sign-on

/** Maps `SONRS`: status, severity, server date and FI identifiers. */
function mapSignOn(sonrs: SgmlElement, sink: WarningSink, defaultOffsetMinutes: number): SignOn {
  const status = firstChild(sonrs, 'STATUS');
  const rawCode = status !== undefined ? childText(status, 'CODE') : undefined;
  const code = rawCode !== undefined && /^\d+$/.test(rawCode) ? Number(rawCode) : NaN;
  const validCode = Number.isSafeInteger(code);
  if (!validCode) {
    sink.add(
      'invalid-status-code',
      `Sign-on status code ${quoteField(rawCode ?? '')} is missing or not a safe integer; used 0`,
      status?.offset ?? sonrs.offset,
    );
  }
  const severitySource = status ?? sonrs;
  const severity = childText(severitySource, 'SEVERITY') ?? '';

  const serverDate = mapDate(
    childText(sonrs, 'DTSERVER'),
    firstChild(sonrs, 'DTSERVER'),
    sink,
    defaultOffsetMinutes,
  );
  const fi = firstChild(sonrs, 'FI');
  const org = fi !== undefined ? cleanText(childText(fi, 'ORG')) : undefined;
  const fid = fi !== undefined ? cleanText(childText(fi, 'FID')) : undefined;

  const signOn: SignOn = { statusCode: validCode ? code : 0, severity };
  if (serverDate.iso !== undefined) {
    signOn.serverDate = serverDate.iso;
  }
  if (org !== undefined) {
    signOn.org = org;
  }
  if (fid !== undefined) {
    signOn.fid = fid;
  }
  return signOn;
}

// ------------------------------------------------------------------ statement

/**
 * `account.bankId` as emitted (trimmed). A bare 1–3 digit COMPE code is
 * zero-padded to 3 digits (`41` → `041`), as it always was; a 4-digit
 * zero-padded code (`0341`) stays exactly as the bank wrote it — only the
 * bank-name resolution strips the extra zero (improvement P1-2).
 */
function formatBankId(raw: string): string {
  const trimmed = raw.trim();
  return /^\d{1,3}$/.test(trimmed) ? trimmed.padStart(3, '0') : trimmed;
}

/** Maps `BANKACCTFROM` (bank) or `CCACCTFROM` (credit card) into the account model. */
function mapAccount(response: SgmlElement, kind: StatementKind, sink: WarningSink): Account {
  const aggregateName = kind === 'bank' ? 'BANKACCTFROM' : 'CCACCTFROM';
  const from = firstChild(response, aggregateName);
  if (from === undefined) {
    sink.add(
      'missing-account-id',
      `No <${aggregateName}> aggregate in the statement; account identifiers are empty`,
      response.offset,
    );
    return { accountId: '' };
  }
  const accountId = childText(from, 'ACCTID') ?? '';
  if (accountId === '') {
    sink.add(
      'missing-account-id',
      '<ACCTID> is missing or empty in the account aggregate',
      from.offset,
    );
  }
  const account: Account = { accountId };

  if (kind === 'bank') {
    const rawBankId = childText(from, 'BANKID');
    if (rawBankId !== undefined && rawBankId !== '') {
      account.bankId = formatBankId(rawBankId);
      const bank = resolveBank(rawBankId);
      if (bank !== undefined) {
        account.bankName = bank.shortName;
      }
    }
    const branchId = cleanText(childText(from, 'BRANCHID'));
    if (branchId !== undefined) {
      account.branchId = branchId;
    }
  }
  const accountType = cleanText(childText(from, 'ACCTTYPE'));
  if (accountType !== undefined) {
    account.accountType = accountType;
  }
  return account;
}

/** Maps `LEDGERBAL`/`AVAILBAL`; `undefined` (warned) when the amount is unparsable. */
function mapBalance(
  element: SgmlElement | undefined,
  currency: string,
  sink: WarningSink,
  defaultOffsetMinutes: number,
  grouping: AmountGrouping,
): Balance | undefined {
  if (element === undefined) {
    return undefined;
  }
  const rawAmount = childText(element, 'BALAMT') ?? '';
  const cents = parseAmountToCents(rawAmount, amountWarnings(sink, element.offset), { grouping });
  if (cents === undefined) {
    sink.add(
      'invalid-amount',
      `Balance amount ${quoteField(rawAmount)} could not be parsed; the balance was skipped`,
      element.offset,
    );
    return undefined;
  }
  const amount: Money = { cents, currency };
  const asOf = mapDate(
    childText(element, 'DTASOF'),
    firstChild(element, 'DTASOF'),
    sink,
    defaultOffsetMinutes,
  );
  const balance: Balance = { amount };
  if (asOf.iso !== undefined) {
    balance.date = asOf.iso;
  }
  return balance;
}

/** Per-statement mapping context threaded through the response → statement walk. */
interface StatementContext {
  readonly kind: StatementKind;
  readonly verifyBalance: boolean;
  readonly keepBalanceLines: boolean;
  readonly amountGrouping: AmountGrouping;
}

/** Labels (folded) that mark a FITID-less row as a balance line. */
const BALANCE_LINE_LABELS: ReadonlySet<string> = new Set([
  'saldo anterior',
  'saldo do dia',
  'saldo',
]);

/** Accent- and case-folds a label and collapses whitespace runs. */
function foldLabel(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Maps a `STMTTRN` that is really a balance line (improvement P1-3): both its
 * FITID is missing/empty and its NAME or MEMO folds to exactly
 * `saldo anterior`, `saldo do dia` or `saldo`. Returns `undefined` for every
 * other row, and for a balance line whose amount is unparsable (the caller
 * then maps it as a transaction, which reports the bad amount).
 */
function mapBalanceLine(
  stmttrn: SgmlElement,
  context: StatementContext,
  currency: string,
  sink: WarningSink,
  defaultOffsetMinutes: number,
): BalanceLine | undefined {
  const fitid = childText(stmttrn, 'FITID');
  if (fitid !== undefined && fitid !== '') {
    return undefined;
  }
  let label: string | undefined;
  for (const leaf of ['NAME', 'MEMO']) {
    const value = cleanText(childText(stmttrn, leaf));
    if (value !== undefined && BALANCE_LINE_LABELS.has(foldLabel(value))) {
      label = value;
      break;
    }
  }
  if (label === undefined) {
    return undefined;
  }
  const amountElement = firstChild(stmttrn, 'TRNAMT');
  const rawAmount = amountElement?.text;
  const cents =
    rawAmount !== undefined
      ? parseAmountToCents(
          rawAmount,
          amountWarnings(sink, amountElement?.offset ?? stmttrn.offset),
          { grouping: context.amountGrouping },
        )
      : undefined;
  if (cents === undefined) {
    return undefined;
  }
  const postedElement = firstChild(stmttrn, 'DTPOSTED');
  const date =
    postedElement?.text !== undefined
      ? (mapDate(postedElement.text, postedElement, sink, defaultOffsetMinutes).iso ?? '')
      : '';
  sink.add(
    'balance-line-moved',
    `Row ${JSON.stringify(label)} has no FITID and is a balance line, not a movement; it was ` +
      'moved to statement.balanceLines (use keepBalanceLines to keep it as a transaction)',
    stmttrn.offset,
  );
  return { date, amount: { cents, currency }, label };
}

/** Maps one `STMTTRN` into a normalized transaction, or `undefined` (warned) when the amount is unparsable. */
function mapTransaction(
  stmttrn: SgmlElement,
  currency: string,
  context: StatementContext,
  sink: WarningSink,
  defaultOffsetMinutes: number,
  ids: TransactionIds,
): Transaction | undefined {
  // A leaf repeated inside one STMTTRN is a broken export: the first value
  // wins, but the discarded copy must be reported instead of silently lost
  // (independent review finding 8).
  const seenLeafNames = new Set<string>();
  for (const child of stmttrn.children) {
    if (seenLeafNames.has(child.name)) {
      sink.add(
        'repeated-leaf',
        `Leaf <${child.name}> appears more than once inside <STMTTRN>; only the first value was kept`,
        child.offset,
      );
    } else {
      seenLeafNames.add(child.name);
    }
  }

  const amountElement = firstChild(stmttrn, 'TRNAMT');
  const rawAmount = amountElement?.text;
  const cents =
    rawAmount !== undefined
      ? parseAmountToCents(
          rawAmount,
          amountWarnings(sink, amountElement?.offset ?? stmttrn.offset),
          { grouping: context.amountGrouping },
        )
      : undefined;
  if (cents === undefined) {
    sink.add(
      'invalid-amount',
      `Transaction amount ${quoteField(rawAmount ?? '')} is missing or could not be parsed; the transaction was skipped`,
      amountElement?.offset ?? stmttrn.offset,
    );
    return undefined;
  }

  const typeElement = firstChild(stmttrn, 'TRNTYPE');
  const type = typeElement?.text ?? '';
  if (type === '') {
    sink.add(
      'missing-trntype',
      'Transaction has no <TRNTYPE>; the type is recorded as empty',
      typeElement?.offset ?? stmttrn.offset,
    );
  }

  const upperType = type.toUpperCase();
  let direction: TransactionDirection;
  if (upperType === 'CREDIT') {
    direction = 'credit';
  } else if (upperType === 'DEBIT') {
    direction = 'debit';
  } else {
    // XFER, CHECK, OTHER, GENERICCODE…: the amount sign decides.
    direction = cents < 0n ? 'debit' : 'credit';
  }

  const postedElement = firstChild(stmttrn, 'DTPOSTED');
  const rawPosted = postedElement?.text;
  let postedAt = '';
  if (rawPosted !== undefined) {
    postedAt = mapDate(rawPosted, postedElement, sink, defaultOffsetMinutes, 'error').iso ?? '';
  } else {
    sink.add(
      'missing-dtposted',
      'Transaction has no <DTPOSTED>; postedAt is recorded as empty',
      postedElement?.offset ?? stmttrn.offset,
    );
  }

  const userElement = firstChild(stmttrn, 'DTUSER');
  const rawUser = userElement?.text;
  const userDate =
    rawUser !== undefined
      ? mapDate(rawUser, userElement, sink, defaultOffsetMinutes).iso
      : undefined;

  const name = cleanText(childText(stmttrn, 'NAME'));
  const memo = cleanText(childText(stmttrn, 'MEMO'));
  const checkNumber = cleanText(childText(stmttrn, 'CHECKNUM'));
  const refNumber = cleanText(childText(stmttrn, 'REFNUM'));

  // Ids: FITID when the export provides one; a deterministic hash otherwise.
  // Collisions get a `#2`, `#3`… suffix; only *FITID* duplicates warn —
  // identical fitid-less rows are separate real transactions (recurring
  // payments) and are made unique silently.
  const rawFitid = childText(stmttrn, 'FITID');
  const fitid = rawFitid !== undefined && rawFitid !== '' ? rawFitid : undefined;
  if (fitid === undefined) {
    // The synthesized id is deterministic, but the caller must know that no
    // bank identifier existed (independent review finding 10).
    sink.add(
      'missing-fitid',
      'Transaction has no <FITID>; a deterministic content hash was used as its id',
      stmttrn.offset,
    );
  }
  const baseId = fitid ?? hashTransaction(stmttrn);
  const id = ids.allocate(baseId);
  if (id !== baseId && fitid !== undefined) {
    sink.add(
      'duplicate-fitid',
      `Duplicate FITID ${quoteField(fitid)} within the statement; the transaction id was made unique as ${quoteField(id)}`,
      stmttrn.offset,
    );
  }

  const transaction: Transaction = {
    id,
    direction,
    type,
    amount: { cents, currency },
    postedAt,
    description: mergeDescription(name, memo),
  };
  if (fitid !== undefined) {
    transaction.fitid = fitid;
  }
  if (userDate !== undefined) {
    transaction.userDate = userDate;
  }
  if (name !== undefined) {
    transaction.name = name;
  }
  if (memo !== undefined) {
    transaction.memo = memo;
  }
  if (checkNumber !== undefined) {
    transaction.checkNumber = checkNumber;
  }
  if (refNumber !== undefined) {
    transaction.refNumber = refNumber;
  }
  // Memo enrichment: category, counterparty, installments and, for credit
  // cards, the "purchases are debits" sign convention. A sign rewrite keeps
  // the emitted amount in `rawAmount` and is reported (review finding 9).
  enrichTransaction(transaction, context.kind, (warning) => {
    sink.add(warning.code, warning.message, stmttrn.offset);
  });
  return transaction;
}

/** `CURDEF`, or `'XXX'` (warned) when the statement omits it. */
function statementCurrency(response: SgmlElement, sink: WarningSink): string {
  const rawCurrency = childText(response, 'CURDEF');
  if (rawCurrency === undefined || rawCurrency === '') {
    sink.add(
      'missing-currency',
      'No <CURDEF> element in the statement; currency recorded as XXX (no currency)',
      response.offset,
    );
    return 'XXX';
  }
  return rawCurrency;
}

/** `DTSTART`/`DTEND` of a `BANKTRANLIST` or `INVTRANLIST`. */
function mapPeriod(
  tranList: SgmlElement | undefined,
  sink: WarningSink,
  defaultOffsetMinutes: number,
): StatementPeriod {
  const period: StatementPeriod = {};
  if (tranList === undefined) {
    return period;
  }
  const start = mapDate(
    childText(tranList, 'DTSTART'),
    firstChild(tranList, 'DTSTART'),
    sink,
    defaultOffsetMinutes,
  );
  const end = mapDate(
    childText(tranList, 'DTEND'),
    firstChild(tranList, 'DTEND'),
    sink,
    defaultOffsetMinutes,
  );
  if (start.iso !== undefined) {
    period.start = start.iso;
  }
  if (end.iso !== undefined) {
    period.end = end.iso;
  }
  return period;
}

/** Maps `STMTRS`/`CCSTMTRS` into a normalized statement. */
function mapStatement(
  response: SgmlElement,
  context: StatementContext,
  sink: WarningSink,
  defaultOffsetMinutes: number,
): Statement {
  const kind = context.kind;
  const currency = statementCurrency(response, sink);
  const account = mapAccount(response, kind, sink);
  const tranList = firstChild(response, 'BANKTRANLIST');
  const period = mapPeriod(tranList, sink, defaultOffsetMinutes);

  const ledgerElement = firstChild(response, 'LEDGERBAL');
  const ledgerBalance = mapBalance(
    ledgerElement,
    currency,
    sink,
    defaultOffsetMinutes,
    context.amountGrouping,
  );
  const availableBalance = mapBalance(
    firstChild(response, 'AVAILBAL'),
    currency,
    sink,
    defaultOffsetMinutes,
    context.amountGrouping,
  );

  const transactions: Transaction[] = [];
  const balanceLines: BalanceLine[] = [];
  if (tranList !== undefined) {
    const ids = new TransactionIds();
    for (const stmttrn of childrenNamed(tranList, 'STMTTRN')) {
      if (!context.keepBalanceLines) {
        const balanceLine = mapBalanceLine(stmttrn, context, currency, sink, defaultOffsetMinutes);
        if (balanceLine !== undefined) {
          balanceLines.push(balanceLine);
          continue;
        }
      }
      const transaction = mapTransaction(
        stmttrn,
        currency,
        context,
        sink,
        defaultOffsetMinutes,
        ids,
      );
      if (transaction !== undefined) {
        transactions.push(transaction);
      }
    }
  }

  // Optional balance check (after enrichment, so card-sign normalization is
  // already applied to the amounts being summed).
  if (context.verifyBalance && ledgerBalance !== undefined) {
    let sum = 0n;
    for (const transaction of transactions) {
      sum += transaction.amount.cents;
    }
    if (sum !== ledgerBalance.amount.cents) {
      const difference = ledgerBalance.amount.cents - sum;
      sink.add(
        'balance-mismatch',
        `Sum of the listed transactions (${formatOfxAmount({ cents: sum, currency })}) does not ` +
          `match the ledger balance (${formatOfxAmount(ledgerBalance.amount)}); difference ` +
          `${formatOfxAmount({ cents: difference, currency })}. verifyBalance assumes the ` +
          `statement lists every movement since the account opening`,
        ledgerElement?.offset ?? response.offset,
      );
    }
  }

  const statement: Statement = { kind, currency, account, period, transactions };
  if (ledgerBalance !== undefined) {
    statement.ledgerBalance = ledgerBalance;
  }
  if (availableBalance !== undefined) {
    statement.availableBalance = availableBalance;
  }
  if (balanceLines.length > 0) {
    statement.balanceLines = balanceLines;
  }
  return statement;
}

/** Finds a statement body and reports response status for each statement type. */
function statementResponses(
  trnrs: SgmlElement,
  responseName: string,
  sink: WarningSink,
): SgmlElement[] {
  const responses = childrenNamed(trnrs, responseName);
  const status = firstChild(trnrs, 'STATUS');
  const rawCode = status !== undefined ? childText(status, 'CODE') : undefined;
  const statusCode =
    rawCode !== undefined && /^\d+$/.test(rawCode) ? Number.parseInt(rawCode, 10) : undefined;

  if (responses.length === 0) {
    const detail = statusCode !== undefined ? ` (transaction status code ${statusCode})` : '';
    sink.add(
      'statement-error',
      `No <${responseName}> aggregate in <${trnrs.name}>${detail}; the statement was skipped`,
      trnrs.offset,
    );
    return [];
  }
  if (statusCode !== undefined && statusCode !== 0) {
    sink.add(
      'statement-status-error',
      `Statement response reports status code ${statusCode} (nonzero means the FI reported a problem)`,
      status?.offset ?? trnrs.offset,
    );
  }
  return responses;
}

/** Maps one `STMTTRNRS`/`CCSTMTTRNRS` into zero or more statements. */
function mapStatementResponse(
  trnrs: SgmlElement,
  context: StatementContext,
  sink: WarningSink,
  defaultOffsetMinutes: number,
): Statement[] {
  const responseName = context.kind === 'bank' ? 'STMTRS' : 'CCSTMTRS';
  return statementResponses(trnrs, responseName, sink).map((response) =>
    mapStatement(response, context, sink, defaultOffsetMinutes),
  );
}

// ---------------------------------------------------------------- investments

/** `INVTRANLIST` children mapped into trades, with the aggregate holding the fields. */
const TRADE_AGGREGATES: Readonly<Record<TradeType, string | undefined>> = {
  BUYSTOCK: 'INVBUY',
  SELLSTOCK: 'INVSELL',
  BUYMF: 'INVBUY',
  SELLMF: 'INVSELL',
  INCOME: undefined, // fields sit directly in INCOME
  REINVEST: undefined, // fields sit directly in REINVEST
};

function isTradeType(name: string): name is TradeType {
  return Object.prototype.hasOwnProperty.call(TRADE_AGGREGATES, name);
}

/** Maps one trade aggregate, or `undefined` (warned) when its `TOTAL` is unparsable. */
function mapTrade(
  element: SgmlElement,
  type: TradeType,
  currency: string,
  context: StatementContext,
  sink: WarningSink,
  defaultOffsetMinutes: number,
): Trade | undefined {
  const innerName = TRADE_AGGREGATES[type];
  const inner = (innerName === undefined ? element : firstChild(element, innerName)) ?? element;
  const totalElement = firstChild(inner, 'TOTAL');
  const rawTotal = totalElement?.text;
  const cents =
    rawTotal !== undefined
      ? parseAmountToCents(rawTotal, amountWarnings(sink, totalElement?.offset ?? element.offset), {
          grouping: context.amountGrouping,
        })
      : undefined;
  if (cents === undefined) {
    sink.add(
      'invalid-amount',
      `Trade total ${quoteField(rawTotal ?? '')} in <${type}> is missing or could not be ` +
        'parsed; the trade was skipped',
      totalElement?.offset ?? element.offset,
    );
    return undefined;
  }
  const invtran = firstChild(inner, 'INVTRAN');
  const dateElement = invtran === undefined ? undefined : firstChild(invtran, 'DTTRADE');
  const rawDate = dateElement?.text;
  if (rawDate === undefined) {
    sink.add(
      'missing-dttrade',
      `Trade <${type}> has no <DTTRADE>; tradeDate is recorded as empty`,
      dateElement?.offset ?? invtran?.offset ?? element.offset,
    );
  }
  const tradeDate = mapDate(rawDate, dateElement, sink, defaultOffsetMinutes, 'error').iso;
  const trade: Trade = { type, tradeDate: tradeDate ?? '', total: { cents, currency } };
  const fitid = invtran === undefined ? undefined : cleanText(childText(invtran, 'FITID'));
  if (fitid !== undefined) {
    trade.fitid = fitid;
  }
  const memo = invtran === undefined ? undefined : cleanText(childText(invtran, 'MEMO'));
  if (memo !== undefined) {
    trade.memo = memo;
  }
  const secid = firstChild(inner, 'SECID');
  const securityId = secid === undefined ? undefined : cleanText(childText(secid, 'UNIQUEID'));
  if (securityId !== undefined) {
    trade.securityId = securityId;
  }
  const securityIdType =
    secid === undefined ? undefined : cleanText(childText(secid, 'UNIQUEIDTYPE'));
  if (securityIdType !== undefined) {
    trade.securityIdType = securityIdType;
  }
  const units = cleanText(childText(inner, 'UNITS'));
  if (units !== undefined) {
    trade.units = units;
  }
  const unitPrice = cleanText(childText(inner, 'UNITPRICE'));
  if (unitPrice !== undefined) {
    trade.unitPrice = unitPrice;
  }
  const incomeType = cleanText(childText(inner, 'INCOMETYPE'));
  if (incomeType !== undefined) {
    trade.incomeType = incomeType;
  }
  return trade;
}

/** Maps `INVSTMTRS` into an investment statement (improvement P2-11). */
function mapInvestmentStatement(
  response: SgmlElement,
  context: StatementContext,
  sink: WarningSink,
  defaultOffsetMinutes: number,
): Statement {
  const currency = statementCurrency(response, sink);

  const from = firstChild(response, 'INVACCTFROM');
  const accountId = from === undefined ? '' : (childText(from, 'ACCTID') ?? '');
  if (accountId === '') {
    sink.add(
      'missing-account-id',
      '<INVACCTFROM>/<ACCTID> is missing or empty in the investment statement',
      from?.offset ?? response.offset,
    );
  }
  const account: Account = { accountId };
  const brokerId = from === undefined ? undefined : cleanText(childText(from, 'BROKERID'));
  if (brokerId !== undefined) {
    account.brokerId = brokerId;
  }

  const tranList = firstChild(response, 'INVTRANLIST');
  const period = mapPeriod(tranList, sink, defaultOffsetMinutes);
  const transactions: Transaction[] = [];
  const trades: Trade[] = [];
  if (tranList !== undefined) {
    const ids = new TransactionIds();
    for (const child of tranList.children) {
      if (child.name === 'INVBANKTRAN') {
        const stmttrn = firstChild(child, 'STMTTRN');
        if (stmttrn === undefined) {
          sink.add(
            'missing-investment-transaction',
            'No <STMTTRN> in <INVBANKTRAN>; the cash movement was skipped',
            child.offset,
          );
          continue;
        }
        const transaction = mapTransaction(
          stmttrn,
          currency,
          context,
          sink,
          defaultOffsetMinutes,
          ids,
        );
        if (transaction !== undefined) {
          transactions.push(transaction);
        }
      } else if (isTradeType(child.name)) {
        const trade = mapTrade(child, child.name, currency, context, sink, defaultOffsetMinutes);
        if (trade !== undefined) {
          trades.push(trade);
        }
      }
    }
  }

  const statement: Statement = { kind: 'investment', currency, account, period, transactions };
  statement.trades = trades;
  const invbal = firstChild(response, 'INVBAL');
  const cash = invbal === undefined ? undefined : firstChild(invbal, 'AVAILCASH');
  if (cash !== undefined) {
    const rawCash = cash.text ?? '';
    const cents = parseAmountToCents(rawCash, amountWarnings(sink, cash.offset), {
      grouping: context.amountGrouping,
    });
    if (cents === undefined) {
      sink.add(
        'invalid-amount',
        `Available cash ${quoteField(rawCash)} could not be parsed; the balance was skipped`,
        cash.offset,
      );
    } else {
      const balance: Balance = { amount: { cents, currency } };
      const asOf = mapDate(
        childText(response, 'DTASOF'),
        firstChild(response, 'DTASOF'),
        sink,
        defaultOffsetMinutes,
      ).iso;
      if (asOf !== undefined) {
        balance.date = asOf;
      }
      statement.availableBalance = balance;
    }
  }
  return statement;
}

/** Maps one `INVSTMTTRNRS` into zero or more investment statements. */
function mapInvestmentResponse(
  trnrs: SgmlElement,
  context: StatementContext,
  sink: WarningSink,
  defaultOffsetMinutes: number,
): Statement[] {
  return statementResponses(trnrs, 'INVSTMTRS', sink).map((response) =>
    mapInvestmentStatement(response, context, sink, defaultOffsetMinutes),
  );
}

// ------------------------------------------------------------------ entry point

/** Response message sets this mapper understands. */
const SUPPORTED_MESSAGE_SETS: readonly string[] = [
  'SIGNONMSGSRSV1',
  'BANKMSGSRSV1',
  'CREDITCARDMSGSRSV1',
];

/** A response message-set aggregate (`…MSGSRSV1`/`…MSGSRSV2`) that is not supported. */
function isUnsupportedMessageSet(name: string): boolean {
  return (
    (name.endsWith('MSGSRSV1') || name.endsWith('MSGSRSV2')) &&
    !SUPPORTED_MESSAGE_SETS.includes(name)
  );
}

/**
 * Maps a parsed element tree to the normalized model pieces handled here:
 * sign-on and statements with their balances and transactions. The document
 * envelope (header, version, encoding) is assembled by the caller.
 */
export function mapDocument(root: SgmlElement, options: MappingOptions): MappingResult {
  const sink = new WarningSink(options.text, stagePolicy(options.strict));
  const defaultOffsetMinutes = options.defaultOffsetMinutes ?? -3 * 60;
  const verifyBalance = options.verifyBalance ?? false;
  const keepBalanceLines = options.keepBalanceLines ?? false;
  const amountGrouping = options.amountGrouping ?? 'spec';
  const includeInvestments = options.includeInvestments ?? false;

  let signOn: SignOn | undefined;
  const statements: Statement[] = [];

  // Iterative pre-order walk: the first SONRS wins, STMTTRNRS/CCSTMTTRNRS
  // subtrees are consumed (never descended into), everything else is walked
  // looking for message sets — including wrapper-less bodies.
  const stack: SgmlElement[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    const child = root.children[i];
    if (child !== undefined) {
      stack.push(child);
    }
  }
  while (stack.length > 0) {
    const element = stack.pop();
    if (element === undefined) {
      continue;
    }
    if (element.name === 'SONRS') {
      // The first sign-on message wins; repeated ones (broken exports) are ignored.
      signOn ??= mapSignOn(element, sink, defaultOffsetMinutes);
      continue;
    }
    if (element.name === 'STMTTRNRS') {
      for (const statement of mapStatementResponse(
        element,
        { kind: 'bank', verifyBalance, keepBalanceLines, amountGrouping },
        sink,
        defaultOffsetMinutes,
      )) {
        statements.push(statement);
      }
      continue;
    }
    if (includeInvestments && element.name === 'INVSTMTTRNRS') {
      for (const statement of mapInvestmentResponse(
        element,
        { kind: 'investment', verifyBalance, keepBalanceLines, amountGrouping },
        sink,
        defaultOffsetMinutes,
      )) {
        statements.push(statement);
      }
      continue;
    }
    if (
      isUnsupportedMessageSet(element.name) &&
      !(includeInvestments && element.name === 'INVSTMTMSGSRSV1')
    ) {
      // Never mapped, never descended into: a statement inside it would be
      // mapped with the wrong semantics (improvement P1-5).
      sink.add(
        'unsupported-message-set',
        `Message set <${element.name}> is not supported and was skipped; ofx-br maps ` +
          SUPPORTED_MESSAGE_SETS.join(', ') +
          (element.name === 'INVSTMTMSGSRSV1'
            ? ' (INVSTMTMSGSRSV1 with includeInvestments: true)'
            : ''),
        element.offset,
      );
      continue;
    }
    if (element.name === 'CCSTMTTRNRS') {
      for (const statement of mapStatementResponse(
        element,
        { kind: 'creditcard', verifyBalance, keepBalanceLines, amountGrouping },
        sink,
        defaultOffsetMinutes,
      )) {
        statements.push(statement);
      }
      continue;
    }
    for (let i = element.children.length - 1; i >= 0; i--) {
      const child = element.children[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }

  return { signOn, statements, warnings: sink.finish(options.text.length) };
}
