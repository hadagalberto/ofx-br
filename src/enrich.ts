/**
 * Memo enrichment (SPEC.md "Transaction enrichment" + "Credit card"):
 * category detection, counterparty/document extraction, installment
 * detection and credit-card sign normalization.
 *
 * All keyword matching runs on a case- and accent-folded copy of the memo
 * ({@linkcode foldPtBr} keeps a strict 1:1 character mapping, so match
 * positions translate back into the original string and extracted names keep
 * their accents). Detection is heuristic and best-effort, modeled after
 * commonly observed Brazilian memo patterns: it never warns, never throws
 * and never drops information — anything it cannot confidently classify is
 * simply left unset.
 *
 * Category priority (first match wins) is chosen so that a fee always beats
 * the operation it belongs to and a refund beats everything:
 *
 *     estorno > tarifa > iof > juros > saque > pix > ted > doc > tributo >
 *     boleto > card-purchase (compra) > transfer > deposito > cheque >
 *     convenio > salario > rendimento > investimento
 *
 * The deposit/cheque/utility and salary/yield/investment labels are
 * fallbacks: an explicit operation ("TED PARA ... CONTA SALARIO", "PIX
 * RECEBIDO DEPOSITO") keeps its own category.
 *
 * Counterparty names are captured after an operation keyword
 * ("Pix enviado - FULANO", "TED BANCO X", "compra cartão MERCADO") and cut
 * before a CPF/CNPJ token; CPF/CNPJ values are recognised in full and masked
 * shapes (`***.123.456-**`) and after the `CPF`/`CNPJ` keywords, including
 * bare-digit forms. Credit-card statements normalize the sign convention to
 * "purchases are debits" (negative): `TRNTYPE` decides, a detected purchase
 * or refund overrides a mislabelled type, and only unambiguous intents are
 * rewritten — bank statements keep amounts exactly as emitted.
 */
import type {
  Counterparty,
  Installment,
  PixCategory,
  StatementKind,
  Transaction,
} from './model.js';

/** Fields {@linkcode enrichMemo} can attach to a transaction. */
export interface MemoEnrichment {
  /** Brazilian operation category detected in the memo, when any rule matches. */
  category?: PixCategory;
  /** Counterparty name and/or CPF/CNPJ extracted from the memo. */
  counterparty?: Counterparty;
  /** Installment plan (`PARC 02/10`-style), when detected. */
  installment?: Installment;
}

/** Options for {@linkcode extractCounterparty} and {@linkcode enrichMemo}. */
export interface ExtractCounterpartyOptions {
  /**
   * The `NAME` leaf, when the caller has one: used as the counterparty name
   * for credit-card statements whose MEMO only carries the bank's operation
   * label ("Compra cartão") — the merchant lives in NAME.
   */
  name?: string;
  /** Statement kind the memo belongs to; changes the NAME-fallback rule. Default `'bank'`. */
  kind?: StatementKind;
}

/** An informational observation made by the enrichment pass. */
export interface EnrichWarning {
  /** Stable machine-readable code. */
  code: 'card-sign-normalized';
  /** Human-readable description of the rewrite (kept in `rawAmount`). */
  message: string;
}

/** Optional sink for {@linkcode EnrichWarning}s, so callers can report rewrites. */
export type EnrichWarningSink = (warning: EnrichWarning) => void;

// ------------------------------------------------------------------- folding

/**
 * Folds a memo for keyword matching: ASCII upper → lower, Latin-1
 * accents → base letters ('Ã'→'a', 'Ç'→'c') and the bullet mask character
 * `•` (U+2022, used by Nubank in `•••.123.456-••`) → `*`. Strictly one output
 * character per input character, so match offsets translate back into the
 * source string and captured names can be sliced from the original text.
 * Documents are read from the folded text, so masks always come out as `*`.
 */
function foldPtBr(text: string): string {
  const length = text.length;
  for (let i = 0; i < length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x41 && code <= 0x5a) || code >= 0xc0) {
      return foldFrom(text, i);
    }
  }
  return text;
}

/** Latin-1 (0xC0–0xFF) fold table; unmapped code points keep themselves. */
const HIGH_FOLD: readonly string[] = buildHighFold();

function buildHighFold(): string[] {
  const table: string[] = [];
  for (let code = 0xc0; code <= 0xff; code++) {
    table[code] = String.fromCharCode(code);
  }
  const ranges: readonly (readonly [number, number, string])[] = [
    [0xc0, 0xc5, 'a'],
    [0xe0, 0xe5, 'a'],
    [0xc7, 0xc7, 'c'],
    [0xe7, 0xe7, 'c'],
    [0xc8, 0xcb, 'e'],
    [0xe8, 0xeb, 'e'],
    [0xcc, 0xcf, 'i'],
    [0xec, 0xef, 'i'],
    [0xd1, 0xd1, 'n'],
    [0xf1, 0xf1, 'n'],
    [0xd2, 0xd6, 'o'],
    [0xf2, 0xf6, 'o'],
    [0xd9, 0xdc, 'u'],
    [0xf9, 0xfc, 'u'],
    [0xdd, 0xdd, 'y'],
    [0xfd, 0xff, 'y'],
  ];
  for (const [from, to, folded] of ranges) {
    for (let code = from; code <= to; code++) {
      table[code] = folded;
    }
  }
  return table;
}

/** Slow path of {@linkcode foldPtBr}: `from` is the first foldable character. */
function foldFrom(text: string, from: number): string {
  let out = text.slice(0, from);
  for (let i = from; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 0x20);
    } else if (code >= 0xc0 && code <= 0xff) {
      out += HIGH_FOLD[code] ?? String.fromCharCode(code);
    } else if (code === 0x2022) {
      out += '*'; // bullet mask → asterisk mask
    } else {
      out += text.charAt(i);
    }
  }
  return out;
}

/** The word-character class JavaScript regex `\b` uses (ASCII letters, digits, `_`). */
function isWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

/** True when `word` occurs in `folded` delimited by non-word characters (or string edges). */
function hasWholeWord(folded: string, word: string): boolean {
  for (let at = folded.indexOf(word); at !== -1; at = folded.indexOf(word, at + 1)) {
    const before = at > 0 ? folded.charCodeAt(at - 1) : 0;
    const end = at + word.length;
    const after = end < folded.length ? folded.charCodeAt(end) : 0;
    if (!isWordCode(before) && !isWordCode(after)) {
      return true;
    }
  }
  return false;
}

/** True when a word of `folded` starts with `prefix` ("cobr" matches "COBR" and "COBRANCA"). */
function hasWordStarting(folded: string, prefix: string): boolean {
  for (let at = folded.indexOf(prefix); at !== -1; at = folded.indexOf(prefix, at + 1)) {
    if (at === 0 || !isWordCode(folded.charCodeAt(at - 1))) {
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ category

/**
 * Instrument words that disambiguate "aplicação" as an investment operation
 * from the PIX-channel label "pix enviado aplicação <name>" (see module doc).
 */
const INVESTMENT_INSTRUMENTS: readonly string[] = [
  'cdb',
  'lci',
  'lca',
  'renda fixa',
  'poupanca',
  'tesouro',
  'fundo',
  'debenture',
  'financeira',
];

/** Category rules in priority order over the folded memo (see module doc). */
function categoryOfFolded(folded: string): PixCategory | undefined {
  if (folded.includes('estorn')) {
    return 'estorno';
  }
  if (folded.includes('tarif')) {
    return 'tarifa';
  }
  if (hasWholeWord(folded, 'iof')) {
    return 'iof';
  }
  if (folded.includes('juro')) {
    return 'juros';
  }
  if (folded.includes('saque')) {
    return 'saque';
  }
  if (hasWholeWord(folded, 'pix')) {
    return 'pix';
  }
  if (hasWholeWord(folded, 'ted')) {
    return 'ted';
  }
  if (hasWholeWord(folded, 'doc')) {
    return 'doc';
  }
  // Tax payments: "PAGTO ELETRONICO TRIBUTO", "DARF - <CNPJ>" (P2-9).
  if (folded.includes('tribut') || hasWholeWord(folded, 'darf')) {
    return 'tributo';
  }
  // Collection slips: "TITULO COBRANCA-IB", "PAG COBR VIA BDN" (P2-9).
  if (
    folded.includes('boleto') ||
    hasWordStarting(folded, 'cobr') ||
    hasWholeWord(folded, 'titulo')
  ) {
    return 'boleto';
  }
  // "RSHOP-<merchant>-<dd/mm>" is Itaú's Redeshop debit-card purchase (P2-9).
  if (
    hasWholeWord(folded, 'compra') ||
    hasWholeWord(folded, 'compras') ||
    hasWholeWord(folded, 'rshop')
  ) {
    return 'card-purchase';
  }
  if (folded.includes('transf')) {
    return 'transfer';
  }
  if (folded.includes('deposito')) {
    return 'deposito';
  }
  if (hasWholeWord(folded, 'cheque')) {
    return 'cheque';
  }
  // Utility/agreement payments: Inter's 'Pagamento efetuado: "<payee>"' and
  // 'Pagamento de Convenio: "<payee>"' (P2-9).
  if (folded.includes('convenio') || folded.includes('pagamento efetuado')) {
    return 'convenio';
  }
  if (folded.includes('salario') || (folded.includes('folha') && folded.includes('pagamento'))) {
    return 'salario';
  }
  // "REND PAGO APLIC AUT" (Itaú) and "CORRECAO POUPANCA" (Caixa) are yields (P2-9).
  if (
    folded.includes('rendimento') ||
    hasWholeWord(folded, 'rend') ||
    (folded.includes('correcao') && folded.includes('poupanca'))
  ) {
    return 'rendimento';
  }
  if (
    folded.includes('resgate') ||
    folded.includes('investimento') ||
    (folded.includes('aplicacao') && INVESTMENT_INSTRUMENTS.some((word) => folded.includes(word)))
  ) {
    return 'investimento';
  }
  return undefined;
}

// --------------------------------------------------------------- installments

/**
 * `PARC 02/10`-style installments. The `parc`/`parcela…` keyword is required
 * so that plain `02/10` (a date fragment) never matches; "parcial" is
 * excluded by the optional `el` branch; a zero-width gap accepts squashed
 * forms like `parc02/10`.
 */
const INSTALLMENT_RE = /\bparc(?:el\w*)?[-\s:.]{0,6}(\d{1,2})\/(\d{1,2})\b/;

/** Largest installment total accepted before the pair is treated as noise. */
const MAX_INSTALLMENT_TOTAL = 48;

function installmentOfFolded(folded: string): Installment | undefined {
  const match = INSTALLMENT_RE.exec(folded);
  if (match === null) {
    return undefined;
  }
  const current = Number.parseInt(match[1] ?? '', 10);
  const total = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isInteger(current) || !Number.isInteger(total)) {
    return undefined;
  }
  if (current < 1 || total < 2 || current > total || total > MAX_INSTALLMENT_TOTAL) {
    return undefined;
  }
  return { current, total };
}

// -------------------------------------------------------------------- documents

/** CPF shape with any positions masked: `123.456.789-09`, `***.123.456-**`. */
const CPF_SHAPED_RE = /[\d*]{3}\.[\d*]{3}\.[\d*]{3}-[\d*]{2}/g;
/** CNPJ shape with any positions masked: `00.000.000/0001-91`, digits optionally replaced by `*`. */
const CNPJ_SHAPED_RE = /[\d*]{2}\.[\d*]{3}\.[\d*]{3}\/[\d*]{4}-[\d*]{2}/g;
/** Bare-digit CPF after the keyword: `CPF 12345678909`. */
const CPF_BARE_RE = /\bcpf[- :.]*\d{11}(?!\d)/;
/** Bare-digit CNPJ after the keyword: `CNPJ 12345678000195`. */
const CNPJ_BARE_RE = /\bcnpj[- :.]*\d{14}(?!\d)/;

/** A CPF/CNPJ token found in a folded memo; offsets index that memo. */
interface DocumentMatch {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

/** Digit or `*` — the characters that cannot touch a shaped document token. */
function isMaskBoundaryCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || code === 0x2a;
}

/** First well-delimited shaped CPF/CNPJ token with at least one visible digit. */
function shapedDocument(folded: string, re: RegExp): DocumentMatch | undefined {
  for (const match of folded.matchAll(re)) {
    const token = match[0];
    if (!/[0-9]/.test(token)) {
      continue; // fully masked ("***.***.***-**") identifies nobody
    }
    const start = match.index;
    const end = start + token.length;
    const before = start > 0 ? folded.charCodeAt(start - 1) : 0;
    if (isMaskBoundaryCode(before)) {
      continue;
    }
    const after = end < folded.length ? folded.charCodeAt(end) : 0;
    if (isMaskBoundaryCode(after)) {
      continue;
    }
    return { value: token, start, end };
  }
  return undefined;
}

/** The bare-digit document after a `CPF`/`CNPJ` keyword. */
function bareDocument(folded: string, re: RegExp, digits: number): DocumentMatch | undefined {
  const match = re.exec(folded);
  if (match === null) {
    return undefined;
  }
  const end = match.index + match[0].length;
  return { value: folded.slice(end - digits, end), start: end - digits, end };
}

/** Earliest CPF/CNPJ token in the memo (full, masked or bare-keyword form). */
function findDocument(folded: string): DocumentMatch | undefined {
  let best: DocumentMatch | undefined;
  for (const candidate of [
    shapedDocument(folded, CPF_SHAPED_RE),
    shapedDocument(folded, CNPJ_SHAPED_RE),
    bareDocument(folded, CPF_BARE_RE, 11),
    bareDocument(folded, CNPJ_BARE_RE, 14),
  ]) {
    if (candidate !== undefined && (best === undefined || candidate.start < best.start)) {
      best = candidate;
    }
  }
  return best;
}

// --------------------------------------------------------------- counterparties

/**
 * Operation keywords whose text may follow a prefix match. Captured names
 * peel these words off their head ("TED EMPRESA X" → "EMPRESA X",
 * "compra parcelada 3/6" → no name at all); words in the middle are kept.
 */
const LEADING_NOISE = new Set([
  'pix',
  'ted',
  'doc',
  'boleto',
  'tarifa',
  'iof',
  'juros',
  'estorno',
  'saque',
  'compra',
  'compras',
  'cartao',
  'transferencia',
  'transf',
  'pagamento',
  'pgto',
  'fatura',
  'faturas',
  'debito',
  'credito',
  'online',
  'enviado',
  'enviada',
  'recebido',
  'recebida',
  // Bank routing markers often glued to the name ("DES: FULANO", "REM: ...").
  'des',
  'rem',
  'descricao',
  'remetente',
  'destinatario',
  'aplicacao',
  'internet',
  'cpf',
  'cnpj',
  'parc',
  'parcela',
  'parcelas',
  'parcelada',
  'parceladas',
  'parcelado',
  'parcelados',
  'parcelamento',
  'via',
  'por',
  'pelo',
  // Caixa writes the connector glued to a slash ("TRANSF.P/ MARIA EXEMPLO").
  'p/',
  'para',
  'de',
  'do',
  'da',
  'no',
  'na',
  'em',
  'pela',
  'app',
  'entre',
  'contas',
  'conta',
  'propria',
  'proprias',
]);

/**
 * Card brands Santander-style card memos put between the operation and the
 * merchant ("COMPRA CARTAO MAESTRO 06/04 MERCHANT"). They are never part of
 * the merchant name. "VISA" is handled separately: only "VISA ELECTRON" is
 * stripped.
 */
const CARD_BRANDS: ReadonlySet<string> = new Set(['maestro', 'mastercard', 'electron']);

/** A leading `dd/mm` or `dd/mm/yy[yy]` token: a posting date, never part of a name. */
const LEADING_DATE_RE = /^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/;

/**
 * Categories that never carry a counterparty: fees, interest and cash
 * withdrawals describe the operation itself, and anything after the keyword
 * ("IOF COMPRA INTERNACIONAL") is not a person or merchant.
 */
const NO_COUNTERPARTY_CATEGORIES = new Set<PixCategory>(['tarifa', 'iof', 'juros', 'saque']);

/** Trailing `CPF`/`CNPJ` keyword (with separators) cut off a name candidate. */
const DOC_TAIL_RE = /[-\s:.|,]*(?:cpf|cnpj)[-\s:.|,]*$/;

/**
 * Prefixes that introduce a counterparty name. Specific phrases first, bare
 * operation words last; for each pattern the *last* match wins, so exports
 * that repeat the bank label in NAME and MEMO ("Pix enviado Pix enviado -
 * FULANO") still yield the person.
 *
 * Each regex is paired with a literal
 * that every match contains, so a prefix whose literal is absent is skipped
 * without running the regex (the 100k-row performance guard runs this per row).
 */
const COUNTERPARTY_PREFIXES: readonly (readonly [string, RegExp])[] = [
  ['pix enviado', /pix enviado(?: para| ao| a| via| por)?\b/g],
  ['pix recebido', /pix recebido(?: de| do| da| via| por)?\b/g],
  ['ted ', /ted (?:enviado(?: para)?|recebido(?: de)?|feito(?: para)?|para|ao|a|de|do|da|via)\b/g],
  ['doc ', /doc (?:enviado(?: para)?|recebido(?: de)?|para|ao|a|de|do|da|via)\b/g],
  [
    'transferencia ',
    /transferencia (?:enviada(?: para| via| por)?|recebida(?: de| via| por)?|para|ao|a|de|do|da)\b/g,
  ],
  ['pix', /pix\b/g],
  ['ted', /ted\b/g],
  ['doc', /doc\b/g],
  ['compra', /compras? (?:no |na |em |pela )?cartao\b/g],
  ['compra', /compras? (?:no|na|em|pela)\b/g],
  ['compra', /compras?\b/g],
  ['boleto', /boleto(?: pago| pagamento)?\b/g],
  ['transf', /transf(?:erencia)?\b/g],
];

/** True when any prefix keyword occurs at all — cheap gate before the scan. */
function hasCounterpartyKeyword(folded: string): boolean {
  return (
    folded.includes('pix') ||
    folded.includes('ted') ||
    folded.includes('doc') ||
    folded.includes('compra') ||
    folded.includes('boleto') ||
    folded.includes('transf')
  );
}

/** Punctuation and quotes banks paste around counterparty names. */
const NAME_EDGE_RE = /^[-\s|:,."'“”‘’]+|[-:\s|,."'“”‘’]+$/g;

/**
 * A trailing date (`15/01`, `15/01/2024`, `2024-01-15`) is metadata, not part
 * of a name. Folding is 1:1, so the match offsets slice the original text.
 */
function stripTrailingDate(text: string): string {
  const match = /\s+\d{1,4}[-/.]\d{1,2}(?:[-/.]\d{2,4})?\s*$/.exec(foldPtBr(text));
  return match === null ? text : text.slice(0, match.index);
}

/**
 * True when a candidate holds an account/document-number-like token. Only
 * long digit runs, leading-zero numbers and numbers following an explicit
 * "number" keyword are rejected: a name may legitimately contain a four-digit
 * token ("PADARIA 2000 LTDA"), which the old `\d{4,}` rule discarded
 * (independent review finding 6).
 */
function hasAccountLikeToken(folded: string): boolean {
  for (const match of folded.matchAll(/\d+/g)) {
    const token = match[0];
    if (token.length >= 5 || (token.length >= 3 && token.startsWith('0'))) {
      return true;
    }
    if (
      token.length === 4 &&
      /\b(?:numero|num|conta|agencia|ag|documento|doc|codigo|cod|ref|lote)\s*[:.-]?\s*$/.test(
        folded.slice(0, match.index),
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Cleans a raw capture into a counterparty name: trims separators/quotes,
 * peels leading operation keywords and DES:/REM: markers, drops trailing
 * dates, and requires the remainder to start with a letter (rejects leftover
 * amounts and masked documents).
 */
function cleanCandidate(raw: string): string | undefined {
  let text = raw.replace(NAME_EDGE_RE, '');
  let folded = foldPtBr(text);
  for (;;) {
    const spaceAt = folded.indexOf(' ');
    const word = spaceAt === -1 ? folded : folded.slice(0, spaceAt);
    // Keywords can carry punctuation ("enviado:", "DES:"): compare the bare
    // word so prefixes are stripped case- and punctuation-insensitively.
    const bare = word.replace(/[-:.|,]+$/, '');
    let skip = 0;
    if (LEADING_NOISE.has(bare) || CARD_BRANDS.has(bare) || LEADING_DATE_RE.test(bare)) {
      skip = 1;
    } else if (bare === 'visa') {
      // Only the "VISA ELECTRON" brand pair is a brand for sure; a lone "VISA"
      // may begin a merchant name.
      const next = spaceAt === -1 ? '' : folded.slice(spaceAt + 1).split(' ', 1)[0];
      skip = next === 'electron' ? 2 : 0;
    }
    if (word === '' || skip === 0) {
      break;
    }
    for (let i = 0; i < skip; i++) {
      const at = folded.indexOf(' ');
      text = at === -1 ? '' : text.slice(at + 1);
      folded = at === -1 ? '' : folded.slice(at + 1);
    }
  }
  text = stripTrailingDate(text).replace(NAME_EDGE_RE, '');
  folded = foldPtBr(text);
  if (text.length < 2) {
    return undefined;
  }
  if (folded.startsWith('r$')) {
    return undefined; // leftover amount ("PIX ENVIADO R$ 100,00 …")
  }
  if (hasAccountLikeToken(folded)) {
    return undefined; // an account/number fragment, not a name ("NUMERO 12345 …")
  }
  const first = folded.charCodeAt(0);
  if (first < 0x61 || first > 0x7a) {
    return undefined; // must start with a letter (names and merchants do)
  }
  return text;
}

/** Extracts the counterparty name from the merged description, best-effort. */
function nameFromPrefixes(
  description: string,
  folded: string,
  document: DocumentMatch | undefined,
  installmentAt: number | undefined,
): string | undefined {
  for (const [literal, prefix] of COUNTERPARTY_PREFIXES) {
    if (!folded.includes(literal)) {
      continue;
    }
    const matches = [...folded.matchAll(prefix)];
    for (let i = matches.length - 1; i >= 0; i--) {
      const match = matches[i];
      if (match === undefined) {
        continue;
      }
      const end = match.index + match[0].length;
      const hasDocAhead = document !== undefined && document.start > end;
      // Never let an installment fragment ("PARC 02/10", "PARC12/48") leak
      // into a counterparty name — it is metadata, not a person or merchant.
      const cut = Math.min(
        hasDocAhead ? document.start : folded.length,
        installmentAt ?? folded.length,
      );
      let tail = folded.slice(end, cut);
      if (hasDocAhead) {
        tail = tail.replace(DOC_TAIL_RE, '');
      }
      if (tail === '') {
        continue;
      }
      const name = cleanCandidate(description.slice(end, end + tail.length));
      if (name !== undefined) {
        return name;
      }
    }
  }
  return undefined;
}

/**
 * Operation segment of the dash-separated Nubank template (folded):
 * "Transferência enviada pelo Pix", "Transferência Recebida", "Pix enviado".
 */
const DASH_OPERATION_RE =
  /^(?:transferencia (?:enviada|recebida)(?: pelo pix)?|pix (?:enviado|recebido))$/;

/** A whole segment that is a CPF or CNPJ: punctuated (digits or `*` masks) or bare digits. */
const DOCUMENT_SEGMENT_RE =
  /^(?:[\d*]{3}\.[\d*]{3}\.[\d*]{3}-[\d*]{2}|[\d*]{2}\.[\d*]{3}\.[\d*]{3}\/[\d*]{4}-[\d*]{2}|\d{11}|\d{14})$/;

/**
 * The dash-separated template Nubank account exports use (improvement P1-4):
 * `<operation> - <name> - <CPF/CNPJ> - <bank> [(<code>)] [Agência: n Conta: n]`.
 * Segment 1 must be a known transfer operation and segment 3 a document
 * (masked or not); otherwise this returns `undefined` and the general rules
 * run. The bank segments are never part of the name, and a fully masked
 * document (`***.***.***-**`) identifies nobody and is omitted.
 */
function dashSeparatedCounterparty(description: string, folded: string): Counterparty | undefined {
  const segments = folded.split(' - ');
  const operation = segments[0];
  const nameSegment = segments[1];
  const documentSegment = segments[2];
  if (operation === undefined || nameSegment === undefined || documentSegment === undefined) {
    return undefined;
  }
  if (!DASH_OPERATION_RE.test(operation.trim())) {
    return undefined;
  }
  const document = documentSegment.trim();
  if (!DOCUMENT_SEGMENT_RE.test(document)) {
    return undefined;
  }
  const nameStart = operation.length + 3;
  const name = cleanCandidate(description.slice(nameStart, nameStart + nameSegment.length));
  if (name === undefined) {
    return undefined;
  }
  const counterparty: Counterparty = { name };
  if (/\d/.test(document)) {
    counterparty.document = document;
  }
  return counterparty;
}

/** Counterparty for one memo (folded) + optional `NAME` leaf + statement kind. */
function counterpartyOf(
  description: string,
  folded: string,
  category: PixCategory | undefined,
  name: string | undefined,
  kind: StatementKind,
): Counterparty | undefined {
  if (folded === '' || (category !== undefined && NO_COUNTERPARTY_CATEGORIES.has(category))) {
    return undefined;
  }
  if (folded.includes(' - ')) {
    const dashed = dashSeparatedCounterparty(description, folded);
    if (dashed !== undefined) {
      return dashed;
    }
  }
  // Documents need dots (shaped forms) or a keyword (bare forms).
  const document =
    folded.includes('.') || folded.includes('cpf') || folded.includes('cnpj')
      ? findDocument(folded)
      : undefined;
  const installmentAt = INSTALLMENT_RE.exec(folded)?.index;
  let counterpartyName: string | undefined;
  if (hasCounterpartyKeyword(folded)) {
    counterpartyName = nameFromPrefixes(description, folded, document, installmentAt);
  }
  if (counterpartyName === undefined && kind === 'creditcard' && name !== undefined) {
    // Card statements carry the operation label in MEMO and the merchant in
    // NAME ("Compra cartão" + "PADARIA PÃO DOCE LTDA"). Installment suffixes
    // sometimes pasted into NAME are metadata, not part of the merchant name.
    const nameFolded = foldPtBr(name);
    const nameInstallmentAt = INSTALLMENT_RE.exec(nameFolded)?.index;
    counterpartyName = cleanCandidate(
      nameInstallmentAt === undefined ? name : name.slice(0, nameInstallmentAt),
    );
  }
  if (counterpartyName === undefined && document === undefined) {
    return undefined;
  }
  const counterparty: Counterparty = {};
  if (counterpartyName !== undefined) {
    counterparty.name = counterpartyName;
  }
  if (document !== undefined) {
    counterparty.document = document.value;
  }
  return counterparty;
}

// ------------------------------------------------------------------- public API

/** Detects the Brazilian operation category of a memo (case/accent-insensitive). */
export function detectMemoCategory(memo: string): PixCategory | undefined {
  return categoryOfFolded(foldPtBr(memo.normalize()));
}

/** Detects a `PARC 02/10`-style installment plan in a memo, when present. */
export function detectInstallment(memo: string): Installment | undefined {
  return installmentOfFolded(foldPtBr(memo));
}

/**
 * Extracts the counterparty (name and/or CPF/CNPJ, masked forms included)
 * from a memo, modeled after commonly observed Brazilian bank patterns:
 * "Pix enviado - FULANO", "TED BANCO X CNPJ 00.000.000/0001-91",
 * "TRANSF … CPF 12345678909". Fee/interest/withdrawal categories carry no
 * counterparty. For credit-card statements the `name` option is used when
 * the memo only carries the operation label.
 */
export function extractCounterparty(
  memo: string,
  options: ExtractCounterpartyOptions = {},
): Counterparty | undefined {
  const normalized = memo.normalize();
  const folded = foldPtBr(normalized);
  return counterpartyOf(
    normalized,
    folded,
    categoryOfFolded(folded),
    options.name,
    options.kind ?? 'bank',
  );
}

/** Everything the enrichment pass can detect in one memo. */
export function enrichMemo(
  description: string,
  options: ExtractCounterpartyOptions = {},
): MemoEnrichment {
  const normalized = description.normalize();
  const folded = foldPtBr(normalized);
  const kind = options.kind ?? 'bank';
  const enrichment: MemoEnrichment = {};
  const category = categoryOfFolded(folded);
  if (category !== undefined) {
    enrichment.category = category;
  }
  const counterparty = counterpartyOf(normalized, folded, category, options.name, kind);
  if (counterparty !== undefined) {
    enrichment.counterparty = counterparty;
  }
  const installment = installmentOfFolded(folded);
  if (installment !== undefined) {
    enrichment.installment = installment;
  }
  return enrichment;
}

/**
 * Enriches one mapped transaction in place: category, counterparty and
 * installment from its description, plus — for credit-card statements —
 * sign normalization ("purchases are debits"): a `DEBIT`/purchase with a
 * positive amount is flipped negative, a `CREDIT`/refund with a negative
 * amount is flipped positive, and the direction follows the intent. Bank
 * statements are never rewritten.
 */
export function enrichTransaction(
  transaction: Transaction,
  kind: StatementKind,
  warn?: EnrichWarningSink,
): void {
  const enrichment = enrichMemo(transaction.description, {
    name: transaction.name,
    kind,
  });
  if (enrichment.category !== undefined) {
    transaction.category = enrichment.category;
  }
  if (enrichment.counterparty !== undefined) {
    transaction.counterparty = enrichment.counterparty;
  }
  if (enrichment.installment !== undefined) {
    transaction.installment = enrichment.installment;
  } else if (kind === 'creditcard') {
    const trailing = trailingInstallment(transaction);
    if (trailing !== undefined) {
      transaction.installment = trailing;
    }
  }
  if (kind === 'creditcard') {
    normalizeCardSign(transaction, warn);
  }
}

/** A bare trailing `N/M` pair, as card statements print installments ("CURSO ONLINE 2/3"). */
const TRAILING_PAIR_RE = /(?:^|\s)(\d{1,2})\/(\d{1,2})\s*$/;

/**
 * Credit-card statements only (improvement P2-9): a trailing `N/M` in the
 * MEMO or NAME with 1 ≤ N ≤ M ≤ 48 and M ≥ 2 is an installment — unless it
 * equals the transaction's own posting day/month (`LOJA 10/01` posted on
 * 10 January is a date). Without a posting date the pair cannot be told
 * apart from a date and is ignored. Never applied to bank statements, where
 * a trailing `dd/mm` is almost always a date.
 */
function trailingInstallment(transaction: Transaction): Installment | undefined {
  const posted = /^\d{4}-(\d{2})-(\d{2})/.exec(transaction.postedAt);
  if (posted === null) {
    return undefined;
  }
  const month = Number.parseInt(posted[1] ?? '', 10);
  const day = Number.parseInt(posted[2] ?? '', 10);
  for (const text of [transaction.memo, transaction.name]) {
    const match = text === undefined ? null : TRAILING_PAIR_RE.exec(text);
    if (match === null) {
      continue;
    }
    const current = Number.parseInt(match[1] ?? '', 10);
    const total = Number.parseInt(match[2] ?? '', 10);
    if (current < 1 || total < 2 || current > total || total > MAX_INSTALLMENT_TOTAL) {
      continue;
    }
    if (current === day && total === month) {
      continue; // the posting date, not an installment
    }
    return { current, total };
  }
  return undefined;
}

/**
 * Credit-card sign convention per the SPEC: purchases are debits. A detected
 * `estorno` outranks the raw `TRNTYPE`, a detected purchase outranks a
 * mislabelled `CREDIT`, and rows with no unambiguous intent are untouched.
 */
function normalizeCardSign(transaction: Transaction, warn?: EnrichWarningSink): void {
  const upperType = transaction.type.toUpperCase();
  let intent: 'credit' | 'debit';
  if (transaction.category === 'estorno') {
    intent = 'credit';
  } else if (upperType === 'DEBIT' || transaction.category === 'card-purchase') {
    intent = 'debit';
  } else if (upperType === 'CREDIT') {
    intent = 'credit';
  } else {
    return;
  }
  const cents = transaction.amount.cents;
  const flips = (intent === 'debit' && cents > 0n) || (intent === 'credit' && cents < 0n);
  if (flips) {
    // Preserve the emitted value and make the rewrite visible: `amount` is a
    // normalized view, not the raw TRNAMT (independent review finding 9).
    transaction.rawAmount = { ...transaction.amount };
    transaction.amount = { cents: -cents, currency: transaction.amount.currency };
    if (warn !== undefined) {
      warn({
        code: 'card-sign-normalized',
        message:
          `Credit-card amount ${cents.toString()} cents was rewritten to ` +
          `${(-cents).toString()} cents to enforce "purchases are debits"; ` +
          `the emitted value is kept in rawAmount`,
      });
    }
  }
  // The direction follows the detected intent even when the amount already
  // had the right sign (e.g. a refund mislabelled `TRNTYPE>DEBIT`).
  transaction.direction = intent;
}
