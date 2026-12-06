/**
 * Money and amount parsing.
 *
 * Brazilian exports format amounts in every convention at once: OFX standard
 * dot decimals (`-1234.56`), pt-BR comma decimals (`-1234,56`), grouped pt-BR
 * (`1.234,56`), grouped en-US (`1,234.56`), bare integers (`+10`) and even
 * values carrying currency symbols and stray spaces (`R$ 1.234,56`). All of
 * them parse here to **exact integer cents** — no float is ever involved.
 *
 * Separator rules (default, `grouping: 'spec'` — improvement P2-8, 2026-12):
 *
 * - both separator kinds present → the last one is the decimal point and the
 *   other kind groups thousands (`1.234,56`, `1,234.56`);
 * - one kind, appearing twice or more → every occurrence groups thousands
 *   (`1.234.567` → 1 234 567.00);
 * - one separator, appearing once → **the decimal point**, whatever the digit
 *   count: `10.500` → 10.50, `1,5` → 1.50, `,50` → 0.50, `1234,` → 1234.00.
 *   This is how OFX defines `TRNAMT` and how the established Python parsers
 *   (ofxparse, ofxtools) read it; real Brazilian exports never put a lone
 *   thousands separator in an amount.
 *
 * Fractional digits beyond two (never emitted by real banks, tolerated here)
 * round half away from zero; when a nonzero digit is dropped the sink gets
 * an `amount-precision-lost` warning.
 *
 * `grouping: 'heuristic'` keeps the reading used before 2026-12: a single
 * separator followed by exactly three digits and a non-leading-zero integer
 * part (`10.500`, `2.500`) is a thousands group, reported as
 * `amount-ambiguous`; a leading-zero integer part (`0.125`) is a decimal.
 * That mode never reports `amount-precision-lost`.
 */

import { quoteField } from './text.js';

/** Money as exact integer cents — never floats. */
export interface Money {
  /** Amount in minor units (centavos), exact. */
  cents: bigint;
  /** ISO 4217 code from `CURDEF` (e.g. `'BRL'`); `'XXX'` when absent. */
  currency: string;
}

/** Result of {@linkcode parseAmountToCents}: exact cents, or `undefined` when the value is not an amount. */
export type AmountParseResult = bigint | undefined;

/** How a lone separator is read: as the decimal point (`'spec'`, default) or by digit count (`'heuristic'`). */
export type AmountGrouping = 'spec' | 'heuristic';

/** Options for {@linkcode parseAmountToCents}. */
export interface AmountParseOptions {
  /** Separator reading; see the module comment. Default `'spec'`. */
  grouping?: AmountGrouping;
}

/** A non-fatal observation made while interpreting an amount. */
export interface AmountWarning {
  /** Stable machine-readable code. */
  code: 'amount-ambiguous' | 'amount-precision-lost';
  /** Human-readable description of the interpretation that was chosen. */
  message: string;
}

/** Optional sink for {@linkcode AmountWarning}s raised by amount parsing. */
export type AmountWarningSink = (warning: AmountWarning) => void;

// OFX 2.2 §3.2.9.1 limits the whole amount to 32 characters. Keep a
// generous margin for nonstandard exports while bounding BigInt conversion.
const MAX_INTEGER_DIGITS = 256;

/** Characters stripped from amount values: ASCII whitespace, BOM and the Unicode spaces banks paste in. */
function isAmountNoise(code: number): boolean {
  return (
    code === 0x20 || // space
    code === 0x09 || // tab
    code === 0x0a || // LF
    code === 0x0d || // CR
    code === 0x0b || // VT
    code === 0x0c || // FF
    code === 0x00 || // NUL
    code === 0xfeff || // BOM
    code === 0xa0 || // NBSP
    code === 0x2007 || // figure space
    code === 0x2009 || // thin space
    code === 0x202f // narrow NBSP
  );
}

/** True for the characters that may remain after noise/`R$` removal. */
function isAmountChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x2e /* . */ ||
    code === 0x2c /* , */
  );
}

/**
 * Removes whitespace and `R$` (any case, anywhere in the value) and applies a
 * single leading sign — before or right after the currency prefix
 * (`-R$ 10`, `R$ -10`, `R$-10`). Returns the digits-and-separators body and
 * the sign, or `undefined` when nothing numeric remains.
 */
function stripAmount(raw: string): { digits: string; negative: boolean } | undefined {
  const length = raw.length;
  let body = '';
  let negative = false;
  let seenSign = false;

  for (let i = 0; i < length; i++) {
    const code = raw.charCodeAt(i);
    if (isAmountNoise(code)) {
      continue;
    }
    if (code === 0x52 /* R */ || code === 0x72 /* r */) {
      if (raw.charCodeAt(i + 1) === 0x24 /* $ */) {
        i++; // skip the '$'
        continue;
      }
      return undefined; // a bare 'R' is not part of any amount
    }
    if (code === 0x2b /* + */ || code === 0x2d /* - */) {
      if (seenSign || body !== '') {
        return undefined; // a second sign, or a sign after digits
      }
      seenSign = true;
      negative = code === 0x2d;
      continue;
    }
    if (!isAmountChar(code)) {
      return undefined; // any other character makes the value unparsable
    }
    body += String.fromCharCode(code);
  }
  if (body === '') {
    return undefined;
  }
  return { digits: body, negative };
}

/**
 * Converts unsigned decimal parts to cents. Only the third fractional digit
 * determines rounding. The rest are scanned for a loss warning when needed.
 */
function decimalToCents(integer: string, fraction: string, onLoss?: () => void): bigint {
  const cents = BigInt(integer + fraction.slice(0, 2).padEnd(2, '0'));
  if (onLoss !== undefined && /[1-9]/.test(fraction.slice(2))) {
    onLoss();
  }
  return fraction.charCodeAt(2) >= 0x35 ? cents + 1n : cents;
}

/**
 * Parses an OFX amount to exact integer cents, accepting every format real
 * Brazilian banks emit: `-1234.56`, `-1234,56`, `1.234,56`, `1,234.56`,
 * `+10`, `1.000.000` (grouped thousands), `R$ 1.234,56`, values with stray or
 * NBSP whitespace. A lone separator is the decimal point (`10.500` → 1050
 * cents) unless `options.grouping` is `'heuristic'`. Returns `undefined` when
 * the value is not an amount — the caller reports that as a warning.
 */
export function parseAmountToCents(
  raw: string,
  warn?: AmountWarningSink,
  options: AmountParseOptions = {},
): AmountParseResult {
  const heuristic = options.grouping === 'heuristic';
  // Only the spec reading reports dropped digits (the heuristic mode keeps
  // its pre-2026-12 behaviour exactly).
  const onLoss =
    warn === undefined || heuristic
      ? undefined
      : (): void => {
          warn({
            code: 'amount-precision-lost',
            message:
              `Amount ${quoteField(raw)} has more than two decimal places; it was rounded ` +
              'half away from zero to whole cents',
          });
        };
  const stripped = stripAmount(raw);
  if (stripped === undefined) {
    return undefined;
  }
  const digits = stripped.digits;

  let lastSep = -1;
  let lastSepCode = 0;
  let dots = 0;
  let commas = 0;
  let digitCount = 0;
  for (let i = 0; i < digits.length; i++) {
    const code = digits.charCodeAt(i);
    if (code === 0x2e /* . */) {
      dots++;
      lastSep = i;
      lastSepCode = code;
    } else if (code === 0x2c /* , */) {
      commas++;
      lastSep = i;
      lastSepCode = code;
    } else {
      digitCount++;
    }
  }
  if (digitCount === 0) {
    return undefined; // separators without a single digit (``, `,`, `.,`)
  }
  const isDecimal =
    (dots > 0 && commas > 0) ||
    (dots + commas === 1 &&
      !(heuristic && lastSep > 0 && digits.length - lastSep === 4 && !digits.startsWith('0')));
  const integerDigits = isDecimal ? digitCount - (digits.length - lastSep - 1) : digitCount;
  if (integerDigits > MAX_INTEGER_DIGITS) {
    return undefined;
  }

  // Plain integer (`10`, `+10`) — by far the most common fast path.
  if (dots === 0 && commas === 0) {
    const cents = BigInt(digits) * 100n;
    return stripped.negative ? -cents : cents;
  }

  const otherSepCode = lastSepCode === 0x2e ? 0x2c : 0x2e;
  const intRaw = digits.slice(0, lastSep);
  const fracRaw = digits.slice(lastSep + 1);

  // Both separator kinds present: the last one is the decimal separator and
  // every occurrence of the other kind in the integer part is a group mark.
  // (At least one digit exists at this point, so the BigInt operand below is
  // never empty.)
  if (dots > 0 && commas > 0) {
    let intDigits = '';
    for (let i = 0; i < intRaw.length; i++) {
      const code = intRaw.charCodeAt(i);
      if (code === otherSepCode) {
        continue;
      }
      if (!isAmountChar(code) || code === lastSepCode) {
        return undefined; // a stray separator of the decimal kind in the integer part
      }
      intDigits += String.fromCharCode(code);
    }
    const cents = decimalToCents(intDigits, fracRaw, onLoss);
    return stripped.negative ? -cents : cents;
  }

  // One separator kind. More than one occurrence: all are group separators.
  const occurrences = dots + commas;
  if (occurrences >= 2) {
    let allDigits = '';
    for (let i = 0; i < digits.length; i++) {
      const code = digits.charCodeAt(i);
      if (code !== lastSepCode) {
        allDigits += String.fromCharCode(code);
      }
    }
    const cents = BigInt(allDigits) * 100n;
    return stripped.negative ? -cents : cents;
  }

  // Exactly one separator. Nothing before it: a decimal value (`,50`, `.5`).
  if (intRaw === '') {
    const cents = decimalToCents('', fracRaw, onLoss);
    return stripped.negative ? -cents : cents;
  }

  // Spec reading: the lone separator is the decimal point.
  if (!heuristic) {
    const cents = decimalToCents(intRaw, fracRaw, onLoss);
    return stripped.negative ? -cents : cents;
  }

  // Heuristic reading, exactly one separator with an integer part: digit count decides.
  const fracLength = fracRaw.length;
  if (fracLength === 0 || (fracLength === 3 && !intRaw.startsWith('0'))) {
    // `1234,` or `1.234` / `2.500` — a (possibly trailing) thousands group.
    // A leading-zero integer part (`0.125`) can never be a thousands group and
    // falls through to the decimal-fraction branch below.
    if (fracLength === 3 && warn !== undefined) {
      warn({
        code: 'amount-ambiguous',
        message:
          `Amount ${quoteField(raw)} has exactly three digits after a single ` +
          `separator; it was read as a thousands group (${(BigInt(intRaw + fracRaw) * 100n).toString()} cents). ` +
          `A leading-zero integer part would instead be read as a decimal fraction`,
      });
    }
    const cents = BigInt(intRaw + fracRaw) * 100n;
    return stripped.negative ? -cents : cents;
  }
  // 1, 2 or 4+ digits after the separator (or a leading-zero integer part):
  // a decimal fraction.
  const cents = decimalToCents(intRaw, fracRaw);
  return stripped.negative ? -cents : cents;
}

/** Converts money to a plain `number` of major units. Lossy for values beyond ±2^53 cents — display only. */
export function moneyToNumber(money: Money): number {
  return Number(money.cents) / 100;
}

/** Formats money in the canonical OFX form (`-1234.56`) — exact, and parsable back by {@linkcode parseAmountToCents}. */
export function formatOfxAmount(money: Money): string {
  const negative = money.cents < 0n;
  const magnitude = negative ? -money.cents : money.cents;
  const units = magnitude / 100n;
  const cents = magnitude % 100n;
  const text = `${units.toString()}.${cents.toString().padStart(2, '0')}`;
  return negative ? `-${text}` : text;
}

/** Formats money for display, pt-BR style: `R$ 1.234,56`, `-R$ 1.234,56`. */
export function formatMoney(money: Money): string {
  const negative = money.cents < 0n;
  const magnitude = negative ? -money.cents : money.cents;
  const units = (magnitude / 100n).toString();
  let grouped = '';
  for (let i = 0; i < units.length; i++) {
    if (i > 0 && (units.length - i) % 3 === 0) {
      grouped += '.';
    }
    grouped += units.charAt(i);
  }
  const cents = (magnitude % 100n).toString().padStart(2, '0');
  const body = `${grouped},${cents}`;
  const prefix =
    money.currency === 'BRL' ? 'R$ ' : money.currency === '' ? '' : `${money.currency} `;
  return negative ? `-${prefix}${body}` : `${prefix}${body}`;
}
