/**
 * Warning severities (improvement P2-7, 2026-12).
 *
 * Every warning code the library or the CLI can emit has a severity:
 *
 * - `error`: data that reaches the output may be wrong or missing — an
 *   unparsable amount, a missing or repaired posting date, a file cut off
 *   mid-aggregate, a statement or message set that was skipped. `strict: true`
 *   throws on these.
 * - `warning`: the file deviates from OFX and a value was repaired or left
 *   empty, but no transaction field is guessed.
 * - `info`: a routine, lossless repair (empty FITID, reused FITID, mojibake,
 *   card sign convention, a balance line moved aside).
 *
 * Two codes are escalated to `error` by where they occur, not by their code:
 * a date problem (`invalid-date`, `date-clamped`, `time-offset-invalid`,
 * `time-offset-clamped`) on a transaction's `DTPOSTED`, and an
 * `unclosed-aggregate` still open at the end of the input (a truncated file).
 * Elsewhere — `DTSERVER`, `DTSTART`, an aggregate closed implicitly by its
 * parent — they keep the severity below.
 *
 * This module only holds types and data; it must not import runtime code.
 */
import type { EncodingWarningCode } from './encoding/decode.js';
import type { HeaderWarningCode } from './header.js';
import type { MappingWarningCode } from './mapping.js';
import type { SgmlWarningCode } from './sgml/tree.js';

/** How serious a warning is; `strict: true` throws on `error` only. */
export type WarningSeverity = 'info' | 'warning' | 'error';

/** Warning codes the CLI adds while deduplicating or merging files. */
export type CliWarningCode = 'duplicate-transaction-dropped' | 'possible-duplicate';

/** Every warning code ofx-br emits (library and CLI). */
export type WarningCode =
  | EncodingWarningCode
  | HeaderWarningCode
  | SgmlWarningCode
  | MappingWarningCode
  | 'invalid-tz-option'
  | CliWarningCode;

/**
 * Decides, per problem, whether a parse stage throws instead of recording a
 * warning. `strict: true` is `(code, severity) => severity === 'error'`.
 */
export type StrictPolicy = (code: string, severity: WarningSeverity) => boolean;

/** Default severity of every warning code (see the module comment for escalations). */
export const WARNING_SEVERITY: Readonly<Record<WarningCode, WarningSeverity>> = {
  // Byte-level decoding (never thrown, even in strict mode).
  'mojibake-repaired': 'info',
  'charset-mismatch': 'info',
  'latin1-c1-repaired': 'info',
  'unsupported-charset': 'warning',
  'truncated-utf16': 'warning',
  'invalid-utf16': 'warning',
  'truncated-utf32': 'warning',
  'invalid-utf32': 'warning',
  // Header. Without a header the version and charset are guessed.
  'missing-header': 'error',
  'header-unterminated': 'warning',
  // SGML/XML tree.
  'unclosed-aggregate': 'warning', // `error` when still open at end of input
  'unclosed-leaf': 'info',
  'duplicate-close-tag': 'info',
  'stray-close-tag': 'info',
  'stray-text': 'warning',
  'trailing-garbage': 'info',
  'unknown-entity': 'warning',
  'invalid-entity': 'warning',
  'nul-byte': 'error', // binary corruption: values around it may be damaged
  'unterminated-tag': 'error',
  'unterminated-comment': 'error', // everything after it is swallowed
  'unterminated-cdata': 'error',
  'implicit-sibling-close': 'warning',
  'warnings-truncated': 'warning',
  // Dates (`error` on a transaction's DTPOSTED).
  'invalid-date': 'warning',
  'date-clamped': 'warning',
  'time-offset-invalid': 'warning',
  'time-offset-clamped': 'warning',
  // Mapping.
  'invalid-amount': 'error',
  'amount-ambiguous': 'warning',
  'amount-precision-lost': 'warning',
  'invalid-status-code': 'warning',
  'missing-dtposted': 'error',
  'missing-dttrade': 'error',
  'missing-investment-transaction': 'error',
  'missing-trntype': 'warning',
  'missing-account-id': 'warning',
  'missing-currency': 'warning',
  'duplicate-fitid': 'warning',
  'missing-fitid': 'info',
  'repeated-leaf': 'warning',
  'card-sign-normalized': 'info',
  'statement-error': 'error', // the statement was skipped
  'statement-status-error': 'warning',
  'balance-mismatch': 'error', // only emitted when verifyBalance was asked for
  'balance-line-moved': 'info',
  'unsupported-message-set': 'error',
  // Options.
  'invalid-tz-option': 'warning',
  // CLI.
  'duplicate-transaction-dropped': 'info',
  'possible-duplicate': 'info',
};

/** Severity of a warning code; an unknown code is a `warning`. */
export function warningSeverity(code: string): WarningSeverity {
  return Object.prototype.hasOwnProperty.call(WARNING_SEVERITY, code)
    ? WARNING_SEVERITY[code as WarningCode]
    : 'warning';
}

/**
 * The policy of a stage-level `strict` option (`parseSgml`, `parseOfxHeader`,
 * `mapDocument`): `true` throws on every problem, as those functions always
 * did; a function decides per problem.
 */
export function stagePolicy(strict: boolean | StrictPolicy | undefined): StrictPolicy {
  if (typeof strict === 'function') {
    return strict;
  }
  return strict === true ? () => true : () => false;
}

/** The policy of the `parse`/`parseBuffer` `strict` option: `true` → errors only, `'all'` → everything. */
export function strictPolicy(strict: boolean | 'all' | StrictPolicy | undefined): StrictPolicy {
  if (typeof strict === 'function') {
    return strict;
  }
  if (strict === 'all') {
    return () => true;
  }
  if (strict === true) {
    return (_code, severity) => severity === 'error';
  }
  return () => false;
}
