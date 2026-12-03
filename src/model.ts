/**
 * The normalized document model (SPEC.md "Normalized model").
 *
 * Mapping (milestone 3) fills every structural field; memo enrichment
 * (categories, counterparties, installments) is declared here and populated
 * by the enrichment pass.
 */
import type { Money } from './money.js';
import type { ParseWarning } from './types.js';

/**
 * Account kind a statement covers. `'investment'` statements are mapped only
 * with `includeInvestments: true` (improvement P2-11).
 */
export type StatementKind = 'bank' | 'creditcard' | 'investment';

/** Whether a transaction moves money in (`credit`) or out (`debit`). */
export type TransactionDirection = 'credit' | 'debit';

/**
 * Category detected from Brazilian memo patterns (Pix, TED, DOC, boleto,
 * tarifa, IOF, juros, salário, rendimento, investimento, estorno, saque,
 * card purchase, generic transfer, tributo, cheque, depósito, convênio).
 */
export type PixCategory =
  | 'pix'
  | 'ted'
  | 'doc'
  | 'boleto'
  | 'tarifa'
  | 'iof'
  | 'juros'
  | 'salario'
  | 'rendimento'
  | 'investimento'
  | 'estorno'
  | 'saque'
  | 'card-purchase'
  | 'transfer'
  | 'tributo'
  | 'cheque'
  | 'deposito'
  | 'convenio';

/** Counterparty extracted from memo patterns (`name`, CPF/CNPJ `document`). */
export interface Counterparty {
  name?: string;
  /**
   * CPF/CNPJ when detectable, including masked forms (`***.123.456-**`).
   * Mask characters are normalized to `*`: Nubank's `•••.123.456-••` (U+2022
   * bullets) is reported as `***.123.456-**`. A fully masked document
   * (`***.***.***-**`) carries no information and is omitted.
   */
  document?: string;
}

/** Credit-card installment plan detected from patterns like `PARC 02/10`. */
export interface Installment {
  /** 1-based installment now being charged. */
  current: number;
  /** Total number of installments. */
  total: number;
}

/** `SIGNONMSGSRSV1/SONRS` mapped: login status, server date, FI identifiers. */
export interface SignOn {
  /** `STATUS/CODE`; `0` when missing or not numeric (warned). */
  statusCode: number;
  /** `STATUS/SEVERITY` raw value (`'INFO'`, `'ERROR'`, …). */
  severity: string;
  /** `DTSERVER` as ISO 8601. */
  serverDate?: string;
  /** `FI/ORG`. */
  org?: string;
  /** `FI/FID`. */
  fid?: string;
}

/** Account a statement refers to. */
export interface Account {
  /**
   * OFX `BANKID` as emitted. A bare 1–3 digit code is zero-padded to 3 digits
   * (`41` → `041`); a 4-digit zero-padded code (`0341`) is kept verbatim.
   */
  bankId?: string;
  /** Resolved from the embedded COMPE/ISPB table, when the bank is Brazilian. */
  bankName?: string;
  /** `BRANCHID` (agência). */
  branchId?: string;
  /** `ACCTID` — empty string (warned) when the export omits it. */
  accountId: string;
  /** `ACCTTYPE` raw (`'CHECKING'`, `'SAVINGS'`). */
  accountType?: string;
  /** `BROKERID` of an investment account (`INVACCTFROM`). */
  brokerId?: string;
}

/** `BANKTRANLIST` period, ISO 8601. */
export interface StatementPeriod {
  /** `DTSTART`. */
  start?: string;
  /** `DTEND`. */
  end?: string;
}

/** A balance as of a date. */
export interface Balance {
  /** Balance amount, exact cents. */
  amount: Money;
  /** `DTASOF` as ISO 8601. */
  date?: string;
}

/**
 * A balance line some banks list inside `BANKTRANLIST` as if it were a
 * transaction (Banco do Brasil: "Saldo Anterior", "Saldo do dia"). It carries
 * the account balance, not a movement, so it is kept out of
 * {@linkcode Statement.transactions} by default.
 */
export interface BalanceLine {
  /** `DTPOSTED` as ISO 8601; `''` when missing or unparsable (warned). */
  date: string;
  /** The balance, exact cents. */
  amount: Money;
  /** The `NAME` (or `MEMO`) that identified the row, cleaned (`'Saldo do dia'`). */
  label: string;
}

/** Investment transaction aggregates mapped into {@linkcode Trade}s. */
export type TradeType = 'BUYSTOCK' | 'SELLSTOCK' | 'BUYMF' | 'SELLMF' | 'INCOME' | 'REINVEST';

/**
 * One security trade or income event of an investment statement
 * (`INVTRANLIST/BUYSTOCK`, `SELLSTOCK`, `BUYMF`, `SELLMF`, `INCOME`,
 * `REINVEST`). Units and prices are kept as the exact decimal strings the
 * file holds; only the cash total is converted to {@linkcode Money}.
 */
export interface Trade {
  /** The aggregate the trade came from. */
  type: TradeType;
  /** `INVTRAN/FITID`. */
  fitid?: string;
  /** `INVTRAN/DTTRADE` as ISO 8601; `''` when missing or unparsable (warned). */
  tradeDate: string;
  /** `INVTRAN/MEMO`, cleaned. */
  memo?: string;
  /** `SECID/UNIQUEID` (an ISIN, CUSIP or ticker). */
  securityId?: string;
  /** `SECID/UNIQUEIDTYPE` (`'ISIN'`, `'CUSIP'`, …). */
  securityIdType?: string;
  /** `UNITS`, verbatim (trimmed). Absent for `INCOME`. */
  units?: string;
  /** `UNITPRICE`, verbatim (trimmed). Absent for `INCOME`. */
  unitPrice?: string;
  /** `TOTAL`: the cash effect, exact cents (negative for a purchase). */
  total: Money;
  /** `INCOMETYPE` of `INCOME`/`REINVEST` (`'DIV'`, `'INTEREST'`, …). */
  incomeType?: string;
}

/**
 * One statement: bank (`STMTTRNRS/STMTRS`), credit card
 * (`CCSTMTTRNRS/CCSTMTRS`) or, with `includeInvestments: true`, investment
 * (`INVSTMTTRNRS/INVSTMTRS`).
 */
export interface Statement {
  /**
   * `'bank'` from `BANKMSGSRSV1`, `'creditcard'` from `CREDITCARDMSGSRSV1`,
   * `'investment'` from `INVSTMTMSGSRSV1`.
   */
  kind: StatementKind;
  /** `CURDEF` (ISO 4217); `'XXX'` when the export omits it (warned). */
  currency: string;
  /** The account the statement belongs to. */
  account: Account;
  /** Transaction period, when the export declares one. */
  period: StatementPeriod;
  /** `LEDGERBAL`, when present and parsable. */
  ledgerBalance?: Balance;
  /**
   * `AVAILBAL`, when present and parsable. For an investment statement:
   * `INVBAL/AVAILCASH`, dated by `DTASOF`.
   */
  availableBalance?: Balance;
  /**
   * Transactions in document order. For an investment statement: the cash
   * movements (`INVBANKTRAN/STMTTRN`).
   */
  transactions: Transaction[];
  /** Investment statements only: trades and income events, in document order. */
  trades?: Trade[];
  /**
   * Balance lines moved out of `transactions` (rows with no FITID whose
   * `NAME`/`MEMO` is exactly "Saldo Anterior", "Saldo do dia" or "Saldo"),
   * in document order. Present only when at least one was moved; set
   * `keepBalanceLines: true` to keep them as transactions instead.
   */
  balanceLines?: BalanceLine[];
}

/** One `STMTTRN`, fully normalized. */
export interface Transaction {
  /**
   * Unique, deterministic transaction id: the `FITID` when present, `#2`, `#3`
   * … suffixes for duplicated FITIDs (warned), or `hash-<hex>` when the FITID
   * is missing entirely.
   */
  id: string;
  /** Raw `FITID`, when the export provided one. */
  fitid?: string;
  /** `TRNTYPE` raw value (`'DEBIT'`, `'CREDIT'`, `'XFER'`, …); `''` when missing (warned). */
  type: string;
  /** Money in (`credit`) or out (`debit`); from `TRNTYPE`, else from the amount sign. */
  direction: TransactionDirection;
  /** Exact amount. For credit-card purchases/refunds this is the normalized
   * "purchases are debits" value; the value as emitted by the bank is kept in
   * {@linkcode rawAmount} and every rewrite emits a `card-sign-normalized`
   * warning. Bank statements keep the emitted sign in `amount` untouched. */
  amount: Money;
  /** Amount exactly as emitted in `TRNAMT`, before card-sign normalization.
   * Present only when normalization rewrote the sign. */
  rawAmount?: Money;
  /** `DTPOSTED` as ISO 8601 with offset (default `-03:00`); `''` when missing (warned). */
  postedAt: string;
  /** `DTUSER` as ISO 8601, when present and parsable. */
  userDate?: string;
  /** `NAME` and `MEMO` merged and cleaned (whitespace runs collapsed). */
  description: string;
  /** `NAME`, cleaned. */
  name?: string;
  /** `MEMO`, cleaned. */
  memo?: string;
  /** `CHECKNUM`. */
  checkNumber?: string;
  /** `REFNUM`. */
  refNumber?: string;
  /** Detected Brazilian category (enrichment). */
  category?: PixCategory;
  /** Counterparty extracted from the memo (enrichment). */
  counterparty?: Counterparty;
  /** Installment plan for card purchases (enrichment). */
  installment?: Installment;
}

/** Top-level parse result: the whole normalized OFX document. */
export interface OfxDocument {
  /** OFX header keys, uppercased (empty when the header was missing/garbage). */
  header: Record<string, string>;
  /** OFX major version. */
  version: '1' | '2' | 'unknown';
  /** `SIGNONMSGSRSV1/SONRS`, when the file has one. */
  signOn?: SignOn;
  /** Every statement in the file, in document order. */
  statements: Statement[];
  /** Every repair or oddity found, in pipeline order, with code + location. */
  warnings: ParseWarning[];
  /** Encoding used to decode the bytes: from `parseBuffer`, or `'unknown'` for text input. */
  encoding: string;
}
