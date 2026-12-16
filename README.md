# ofx-br

Robust TypeScript library + CLI that parses bank and credit-card statements exported by Brazilian
banks (OFX 1.x SGML and OFX 2.x XML) and normalizes them into a clean, typed JSON model. Real
Brazilian exports are broken in many ways; this project is built to parse what banks actually emit,
never crash in the default mode, and report every repair it made.

MIT licensed · [Português](./README.pt-BR.md) · [SPEC](./SPEC.md) ·
[Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md) ·
[SPEC audit](./SPEC-AUDIT.md) · [Independent audit](./docs/AUDIT-CODEX-2026-12.md)

## Features

- **Encoding**: OFX header `CHARSET`/`ENCODING`, BOM, XML prolog, in-house windows-1252 /
  ISO-8859-1 tables, UTF-8/16/32, and mojibake repair when a header lies.
- **Parsing**: tolerant SGML/XML tokenizer for unclosed tags, mixed case, entities and raw `&`,
  stray whitespace, NUL bytes, one-line files, truncated files and trailing garbage. Strict mode
  throws `OfxParseError` with line/column on the first problem that can corrupt the output.
- **Normalized model**: sign-on, multiple bank and credit-card statements, accounts, periods,
  balances and enriched transactions with exact `bigint` cents and ISO 8601 dates.
- **Brazilian specifics**: amount formats (`-1234,56`, `1.234,56`, `1,234.56`, `R$ …`), BRT-aware
  dates with `[-3:BRT]`-style offsets, a 65-institution COMPE/ISPB bank table, 18 Pix/TED/DOC/…
  categories, CPF/CNPJ and masked-document extraction, installments and card sign normalization.
- **Exports**: `toJson`, `toCsv` (RFC 4180) and a full CLI with `json`, `csv` and `ndjson` output.

## Install

Not published to npm. Install from git (the `prepare` script builds `dist/`), Node ≥ 20:

```sh
npm install github:hadagalberto/ofx-br
```

or build from a clone:

```sh
git clone https://github.com/hadagalberto/ofx-br.git
cd ofx-br
npm install
npm run build
```

This produces `dist/index.js` (ESM), `dist/index.cjs` (CJS), bundled type declarations and the
`dist/cli.js` executable.

## CLI

```sh
node dist/cli.js <files...> [--format json|csv|ndjson] [--out file] [--strict[=all]] [--tz -03:00] \
  [--merge] [--dedupe] [--keep-balance-lines] [--allow-empty] [--quiet] [--locale pt-BR]   [--delimiter ';'] [--bom] [--help]
```

| Flag                   | Meaning                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `--format FMT`         | `json` (default): a JSON array of documents. `csv`: one row per transaction. `ndjson`: one compact JSON document per line.    |
| `--out FILE`           | Write to `FILE` instead of stdout.                                                                                            |
| `--strict`             | Exit `1` on the first problem of severity `error` (output data may be wrong or missing). `--strict=all` fails on any problem. |
| `--tz OFFSET`          | Offset used for dates that carry none (default `-03:00`, e.g. `--tz +02:00`).                                                 |
| `--merge`              | Combine all files into one document, one statement per account; implies `--dedupe`.                                           |
| `--dedupe`             | Drop rows that an earlier file already lists (see "Output details"). Rows inside one file are never dropped.                  |
| `--keep-balance-lines` | Keep bank balance lines ("Saldo Anterior", "Saldo do dia") as transactions instead of moving them aside.                      |
| `--allow-empty`        | Exit `0` even when a file yields no statement because it only holds unsupported message sets.                                 |
| `--quiet`              | Do not print warnings to stderr.                                                                                              |
| `--locale LOC`         | CSV amount format: `en` → `-1234.56`; `pt-BR` → `-1.234,56`.                                                                  |
| `--delimiter C`        | CSV field separator (default `,`); use `--delimiter ';'` for pt-BR spreadsheets.                                              |
| `--bom`                | Prefix output with a UTF-8 BOM (Excel-friendly).                                                                              |
| `--help`               | Print usage and exit.                                                                                                         |

Flags may appear before or after file names; `--` ends option parsing. All value flags also accept
`--flag=value`.

Examples:

```sh
# Human-readable parse of one statement (warnings on stderr)
node dist/cli.js extrato.ofx --format json

# One CSV with all transactions, ready for a pt-BR Excel spreadsheet
node dist/cli.js extrato.ofx --format csv --locale pt-BR --delimiter ';' --bom --out extrato.csv

# Fail on problems that can make the output wrong (--strict=all: on any problem);
# apply a custom default timezone
node dist/cli.js a.ofx b.ofx --strict --tz +02:00

# Combine monthly exports without counting the same transaction twice
node dist/cli.js jan.ofx fev.ofx --merge --out consolidate.json
```

**Exit codes:** `0` success, `1` parse/file error (including any error in `--strict` mode), `2`
usage error. Warnings are printed to stderr with a stable code and, when available, line/column;
`--quiet` suppresses them.

**Output details**

- JSON writes `Money.cents` as an exact **decimal string** (JSON has no bigint literal).
- CSV is RFC 4180: quoted fields where needed, doubled quotes, CRLF line endings. Columns (in
  order): `kind,currency,bankId,bankName,branchId,accountId,accountType,periodStart,periodEnd,id,fitid,type,direction,amount,postedAt,userDate,description,name,memo,checkNumber,refNumber,category,counterpartyName,counterpartyDocument,installmentCurrent,installmentTotal`
  (also exported as `CSV_COLUMNS`).
- `--dedupe` and `--merge` never drop a row inside one file: a file lists each movement once. An
  identical repeat inside one file is kept and gets a `possible-duplicate` warning.
- Across files, a row matches an earlier one on the same account when the emitted FITID, the exact
  amount and the posted date all agree. A row without a FITID matches on posted date, amount and
  description. The FITID alone is never enough, because banks reuse it for unrelated rows.
- Matching is a multiset union: a row listed N times in one file and M times in another is kept
  max(N, M) times. Every drop emits a `duplicate-transaction-dropped` warning.
- Merging preserves balance lines from each file. Period bounds and the statement selected for
  each balance are compared by instant when the dates include offsets.
- `tsup` preserves the executable shebang, so `./dist/cli.js` works after `npm run build` on
  POSIX; `npm exec ofx-br -- …` works after linking the package locally.

## Library API

```ts
import {
  detectEncoding,
  decodeOfx,
  parseOfxHeader,
  parseSgml,
  parse,
  parseBuffer,
  parseBlob,
  summarize,
  toJson,
  toCsv,
  toOfx,
  CSV_COLUMNS,
} from 'ofx-br';
```

### Parsing pipeline

```text
detectEncoding(bytes: Uint8Array): EncodingDetection
// { encoding: 'windows-1252', source: 'ofx-header', bom: false,
//   declaredLabel: '1252', declaredEncoding: 'windows-1252' }

decodeOfx(bytes: Uint8Array): DecodeResult
// { text, encoding, detection, warnings: [{ code: 'mojibake-repaired', ... }] }

parseOfxHeader(text: string, opts?: { strict?: boolean }): OfxHeaderResult
// { header: { OFXHEADER: '100', CHARSET: '1252', ... }, version: '1',
//   xmlProlog?, endOffset, warnings }

parseSgml(text: string, opts?: {
  startOffset?: number;
  flavor?: 'sgml' | 'xml';
  strict?: boolean;
}): SgmlParseResult

parse(text: string, opts?: {
  strict?: boolean | 'all'; tz?: string; encoding?: string; verifyBalance?: boolean;
  keepBalanceLines?: boolean; amountGrouping?: 'spec' | 'heuristic'; includeInvestments?: boolean;
}): OfxDocument

parseBuffer(bytes: Uint8Array, opts?: {
  strict?: boolean | 'all'; tz?: string; verifyBalance?: boolean; keepBalanceLines?: boolean;
  amountGrouping?: 'spec' | 'heuristic'; includeInvestments?: boolean;
}): OfxDocument

parseBlob(blob: Blob, opts?): Promise<OfxDocument>  // same options as parseBuffer
```

`parseBlob` reads a browser `File` (from `<input type="file">`), a `fetch` response's `blob()` or a
Node `Blob`. It parses the bytes exactly as `parseBuffer` does.

`parseBuffer` is the usual entry point: it detects and decodes bytes (including mojibake repair),
then runs header, tree and mapping. The result is an `OfxDocument`:

```text
{
  header: { OFXHEADER: '100', /* ... */ },
  version: '1' | '2' | 'unknown',
  encoding: 'windows-1252',
  signOn: { statusCode: 0, severity: 'INFO', serverDate: '2024-01-15T12:00:00-03:00',
            org: 'ITAU UNIBANCO', fid: '341' },
  statements: [{
    kind: 'bank' | 'creditcard', currency: 'BRL',
    account: { bankId: '341', bankName: 'ITAÚ UNIBANCO S.A.', branchId: '1234',
               accountId: '999999999999', accountType: 'CHECKING' },
    period: { start: '2024-01-01', end: '2024-01-31' },
    ledgerBalance: { amount: { cents: 123456n, currency: 'BRL' }, date: '2024-01-31' },
    availableBalance: { amount: { cents: 120056n, currency: 'BRL' }, date: '2024-01-31' },
    transactions: [{
      id: '2024010500001', fitid: '2024010500001', type: 'DEBIT', direction: 'debit',
      amount: { cents: -8990n, currency: 'BRL' },
      postedAt: '2024-01-05T08:30:00-03:00', userDate: undefined,
      description: 'PAGAMENTO BOLETO COMPANHIA ENERGÉTICA',
      name: 'PAGAMENTO BOLETO', memo: 'COMPANHIA ENERGÉTICA',
      category: 'boleto', counterparty: { name: 'COMPANHIA ENERGÉTICA' },
    }],
  }],
  warnings: [{ code: 'unclosed-aggregate', message: '…', line: 12, column: 3 }],
}
```

Notes:

- Default mode is lenient: nothing throws on malformed input; every repair is a warning with a
  stable code and 1-based line/column. With `strict: true` the first problem of severity `error`
  throws `OfxParseError` carrying `code`, `line` and `column`; `strict: 'all'` throws on the first
  header, tree or mapping problem of any severity. Byte-level decoding repairs and an invalid `tz`
  option never throw.
- Every warning code has a severity, exported as `WARNING_SEVERITY` (and `warningSeverity(code)`):
  - `error` — data that reaches the output may be wrong or missing: `invalid-amount`,
    `missing-dtposted`, `missing-dttrade`, `missing-investment-transaction`, `missing-header`,
    `statement-error`, `unsupported-message-set`,
    `balance-mismatch` (only with `verifyBalance`), `nul-byte`, `unterminated-tag`,
    `unterminated-comment`, `unterminated-cdata`. Two codes are escalated to `error` by position: a
    date problem (`invalid-date`, `date-clamped`, `time-offset-*`) on `DTPOSTED` or `DTTRADE`,
    and an `unclosed-aggregate` still open at the end of the file (a truncated file).
  - `warning` — a deviation was repaired or a value left empty, but no transaction field is
    guessed: `invalid-date` on `DTSERVER`/`DTSTART`, `duplicate-fitid`, `amount-ambiguous`,
    `amount-precision-lost`, `missing-account-id`, `missing-trntype`, `unknown-entity`, ….
  - `info` — routine, lossless repairs: `missing-fitid`, `mojibake-repaired`,
    `card-sign-normalized`, `balance-line-moved`, `trailing-garbage`, ….
- `tz` applies to datetimes without an explicit `[offset]` suffix; default `-03:00` (BRT).
- Duplicate FITIDs within one statement keep both rows as `fitid`, `fitid#2`, … (warned); a missing
  FITID gets a deterministic `hash-<16 hex>` id.
- Supported message sets: `SIGNONMSGSRSV1` (sign-on), `BANKMSGSRSV1` (bank statements) and
  `CREDITCARDMSGSRSV1` (credit-card statements). Any other response message set
  (`INVSTMTMSGSRSV1`, `BILLPAYMSGSRSV1`, …) is skipped with an `unsupported-message-set` warning
  that names it; strict mode throws. The CLI exits `1` on a file that yields no statement and has
  such a warning, unless `--allow-empty` is given.
- Amounts: a value with two different separators groups with the first and uses the last as the
  decimal point (`1.234,56`, `1,234.56`); a repeated separator groups (`1.000.000`); a **single
  separator is always the decimal point** (`10.500` → R$ 10,50; `100,000` → R$ 100,00), as OFX
  defines `TRNAMT` and as the Python parsers `ofxparse` and `ofxtools` read it. More than two
  decimals are rounded half away from zero. Discarding any nonzero digits produces an
  `amount-precision-lost` warning.
  `amountGrouping: 'heuristic'` restores the pre-2026-12 reading, where three digits after a single
  separator are a thousands group (`10.500` → R$ 10.500,00, warned `amount-ambiguous`).
  Amounts with more than 256 integer digits are invalid. Excess fractional digits are handled
  without converting them to a bigint.
- Balance lines: exports modeled on Banco do Brasil layouts list "Saldo Anterior" / "Saldo do dia"
  rows inside `BANKTRANLIST` as CREDIT transactions. A row is a balance line only when its FITID is
  missing or empty **and** its NAME or MEMO, after accent/case folding and whitespace collapsing,
  is exactly `saldo anterior`, `saldo do dia` or `saldo`. Such rows are moved to
  `statement.balanceLines` (`{ date, amount, label }[]`) with one `balance-line-moved` warning
  each, so they never inflate credits. A row with a FITID, or with "saldo" inside a longer text
  (`PIX SALDO DEVEDOR ANA MODELO`), stays a transaction. `keepBalanceLines: true` (CLI
  `--keep-balance-lines`) keeps them as transactions.
- `verifyBalance: true` compares each statement's transaction sum with `LEDGERBAL` and reports a
  `balance-mismatch` warning. Enable it only for exports that list every movement since the
  account opening.
- Investment statements: with `includeInvestments: true`, each `INVSTMTMSGSRSV1/INVSTMTRS` becomes
  a statement of `kind: 'investment'`.
  - `account` holds `accountId` and `brokerId`.
  - `transactions` holds the cash movements (`INVBANKTRAN`).
  - `trades` holds one entry per `BUYSTOCK`, `SELLSTOCK`, `BUYMF`, `SELLMF`, `INCOME` and
    `REINVEST`: `{ type, fitid, tradeDate, memo, securityId, securityIdType, units, unitPrice,
total, incomeType }`. `units` and `unitPrice` are the exact decimal strings from the file;
    `total` is `Money`.
  - `availableBalance` is `INVBAL/AVAILCASH`.
  - Securities lists (`SECLISTMSGSRSV1`) and positions (`INVPOSLIST`) are not mapped.
  - `toJson` includes `trades`; `toCsv` writes one row per transaction, so only the cash
    movements. The CLI does not map investment statements.

### Export helpers

```text
toJson(document | documents, opts?: { pretty?: boolean }): string
// bigint cents → exact decimal strings; pretty (2 spaces) by default

toCsv(document | documents, opts?: {
  delimiter?: string;   // default ','
  locale?: 'en' | 'pt-BR';
  bom?: boolean;
  escapeFormulas?: boolean; // default true
}): string
// RFC 4180, CRLF, one row per transaction

summarize(document): StatementSummary[]
// per statement: { kind, accountId, currency, period, credits, debits, net, count }
// credits = sum of positive amounts, debits = sum of negative amounts (Money, bigint cents);
// balance lines and investment trades are not summed

toOfx(document, opts?: { version?: '102' | '220' }): string
// bank and credit-card statements back to OFX 1.02 SGML (default) or OFX 2.2 XML, UTF-8
```

The CSV exporter prefixes potentially formula-like text cells with an apostrophe by default.
Set `escapeFormulas: false` for machine-to-machine exchange that requires the original text.
Spreadsheet applications can change escaping when saving and reopening files.

`toOfx` writes the emitted FITID, or the transaction `id` when the file had none. It writes the
amount as the bank emitted it, and writes balance lines back as FITID-less rows. Reading its
output with `parse` therefore gives the same ids, amounts, dates and memos. A missing `TRNTYPE` is
written as `OTHER`, and a missing `ACCTTYPE` as `CHECKING`. Investment statements are not written.

### Helpers exported piecewise

```text
detectMemoCategory(memo): PixCategory | undefined          // pix, ted, doc, boleto, tarifa, iof,
                                                            // juros, salario, rendimento, investimento, estorno, saque, card-purchase, transfer,
                                                            // tributo, cheque, deposito, convenio
extractCounterparty(memo, opts?): Counterparty | undefined // names, CPF/CNPJ, masked forms
detectInstallment(memo): { current, total } | undefined     // 'PARC 02/10'
// Card statements also read a trailing 'N/M' (1 ≤ N ≤ M ≤ 48) as an installment,
// unless it equals the posting day/month; bank statements never do.
enrichMemo(description, opts?): MemoEnrichment
enrichTransaction(transaction, kind): void

parseAmountToCents(raw, warn?, { grouping? }): bigint | undefined // exact cents, every BR convention
formatOfxAmount(money): string                // '-1234.56'
formatMoney(money): string                    // '-R$ 1.234,56'
moneyToNumber(money): number                  // display only
parseOfxDateTime(raw, defaultOffsetMinutes?): OfxDateTimeResult

BRAZILIAN_BANKS: readonly BrazilianBank[]     // 65 institutions, COMPE + ISPB + names
resolveBank(id), resolveBankByCompe(code), resolveBankByIspb(ispb), normalizeBankId(id)
```

### Detected categories

`detectMemoCategory` (and the `category` field on parsed transactions) is case- and
accent-insensitive. Detection is heuristic, modeled after commonly observed Brazilian memo
patterns; the first matching rule wins in this order:

| Category        | Typical memo                                                        | Notes                                                                                                          |
| --------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `estorno`       | `ESTORNO DE COMPRA`                                                 | refund; beats every other rule                                                                                 |
| `tarifa`        | `TARIFA MENSAL`                                                     | fee; beats the operation it belongs to                                                                         |
| `iof`           | `IOF COMPRA INTERNACIONAL`                                          | whole word                                                                                                     |
| `juros`         | `CRÉDITO JUROS POUPANÇA`                                            | interest                                                                                                       |
| `saque`         | `SAQUE CAIXA 24H`                                                   | cash withdrawal                                                                                                |
| `pix`           | `Pix enviado - FULANO`                                              | whole word                                                                                                     |
| `ted`           | `TED 260 NU PAGAMENTOS`                                             | whole word                                                                                                     |
| `doc`           | `DOC 001`                                                           | whole word                                                                                                     |
| `tributo`       | `PAGTO ELETRONICO TRIBUTO`, `DARF - <CNPJ>`                         | tax payment                                                                                                    |
| `boleto`        | `PAGAMENTO DE BOLETO`, `TITULO COBRANCA`, `PAG COBR`                | `boleto` substring, a word starting with `cobr`, or `titulo`                                                   |
| `card-purchase` | `COMPRA CARTÃO`, `RSHOP-<merchant>-<dd/mm>`                         | `compra`/`compras`/`rshop` (Redeshop debit card), whole word                                                   |
| `transfer`      | `TRANSFERÊNCIA ENTRE CONTAS`                                        | generic transfer fallback                                                                                      |
| `deposito`      | `DEPOSITO EM DINHEIRO`, `Deposito: "<id>"`                          | deposit                                                                                                        |
| `cheque`        | `CHEQUE COMPENSADO`                                                 | whole word                                                                                                     |
| `convenio`      | `Pagamento de Convenio: "<payee>"`, `Pagamento efetuado: "<payee>"` | utility/agreement payment                                                                                      |
| `salario`       | `CREDITO SALARIO`, `SALÁRIO`, `FOLHA DE PAGAMENTO`                  | payroll credit; checked after operation keywords                                                               |
| `rendimento`    | `RENDIMENTO POUPANÇA`, `REND PAGO APLIC AUT`, `CORRECAO POUPANCA`   | yield/return; checked after operation keywords                                                                 |
| `investimento`  | `RESGATE CDB`, `APLICAÇÃO RENDA FIXA`                               | `aplicação` needs an instrument word (`cdb`, `lci`, `renda fixa`, …) so a PIX "aplicação" label is not misread |

Encoding detection order: BOM → UTF-16-without-BOM pattern → OFX header `ENCODING`/`CHARSET` →
XML prolog → heuristic (valid UTF-8 → UTF-8, otherwise windows-1252). Tree building follows OFX
semantics rather than XML theory: leaf end tags are optional in the 1.x DTD, aggregates close
implicitly with a warning, and repeated unclosed `<STMTTRN>` elements become siblings.

## Tests and fixtures

The corpus in `test/fixtures/` contains 39 synthetic OFX files (fake names; CPF/CNPJ check digits
generated and validated by `generate.mjs`) modeled after commonly observed quirks of Brazilian
exports. Each has a complete `.expected.json` plus explicit known-valid/known-invalid assertions in
`test/fixtures.test.ts`; see `test/fixtures/README.md` for the index.

`test/fixtures/real/` holds 8 fixtures modeled on the **structure** of exports from Banco do
Brasil, Bradesco, Itaú, Caixa, Inter, Nubank (account and card) and Santander: header, encoding,
line endings, tag style, `BANKID` format, date and amount formats, memo templates, empty or reused
FITIDs and balance lines. Every name, document, account and amount in them is invented, and their
expected documents were written by hand (`test/fixtures/real/PROVENANCE.md`).

A differential oracle compares ofx-br with Python
[`ofxparse`](https://pypi.org/project/ofxparse/) 0.21 over these synthetic fixtures. The default
suite reads the reviewed offline result. The CI `oracle` job regenerates it. From a POSIX shell:

```sh
pip install ofxparse==0.21
python scripts/oracle_ofxparse.py test/fixtures test/fixtures/real > oracle.json
OFX_ORACLE=1 npx vitest run test/oracle.test.ts
```

Known differences are in `test/oracle-divergences.json`. CLI tests spawn the built `dist/cli.js`.
Fixed-seed fast-check tests cover amount parsing and lenient parsing. The suite checks correctness
on 100,000 transactions by default. Set `OFX_PERF=1` for the 2-second timing check in a plain run.

```sh
npm run lint          # ESLint (typescript-eslint strict), warnings as errors
npm run format:check  # Prettier
npm run typecheck     # tsc --noEmit, strict
npm test              # Vitest
npm run test:coverage # Vitest + ≥90% lines/functions/statements/branches
npm run build         # tsup: ESM + CJS + declarations + CLI
```

CI runs lint, format check, typecheck, the test suite with coverage, the build and
`npm audit --omit=dev --audit-level=high` on Node 20/22/24 on Ubuntu and Windows, and on Node 22 on
macOS. Two more jobs run the `oracle` comparison and the `package` checks (publint,
@arethetypeswrong/cli and an install smoke test of the packed tarball).

## License

[MIT](./LICENSE) © Hadagalberto Junior
