/**
 * Statement totals (improvement P2-11): credits, debits, net and count per
 * statement, in exact bigint cents.
 */
import type { OfxDocument, StatementKind, StatementPeriod } from './model.js';
import type { Money } from './money.js';

/** Totals of one statement's `transactions`. */
export interface StatementSummary {
  /** Statement kind, as in the document. */
  kind: StatementKind;
  /** `account.accountId` of the statement. */
  accountId: string;
  /** Statement currency (`CURDEF`). */
  currency: string;
  /** The statement's declared period (`DTSTART`/`DTEND`). */
  period: StatementPeriod;
  /** Sum of the positive amounts (≥ 0). */
  credits: Money;
  /** Sum of the negative amounts (≤ 0). */
  debits: Money;
  /** `credits + debits`. */
  net: Money;
  /** Number of transactions summed. */
  count: number;
}

/**
 * Sums each statement's transactions. Amounts are the normalized ones
 * (card purchases are negative). Balance lines moved to
 * `statement.balanceLines` and investment trades are not transactions and
 * are not summed. Statements are returned in document order.
 */
export function summarize(document: OfxDocument): StatementSummary[] {
  return document.statements.map((statement) => {
    let credits = 0n;
    let debits = 0n;
    for (const transaction of statement.transactions) {
      const cents = transaction.amount.cents;
      if (cents > 0n) {
        credits += cents;
      } else {
        debits += cents;
      }
    }
    const currency = statement.currency;
    return {
      kind: statement.kind,
      accountId: statement.account.accountId,
      currency,
      period: { ...statement.period },
      credits: { cents: credits, currency },
      debits: { cents: debits, currency },
      net: { cents: credits + debits, currency },
      count: statement.transactions.length,
    };
  });
}
