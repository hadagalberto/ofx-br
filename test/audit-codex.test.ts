import { describe, expect, it } from 'vitest';
import {
  decodeOfx,
  detectMemoCategory,
  extractCounterparty,
  parse,
  parseAmountToCents,
  parseOfxDateTime,
  parseSgml,
  parseTimeZoneOffset,
  toCsv,
  toOfx,
} from '../src/index.js';
import { runCli, type CliIO } from '../src/node/cli.js';

const header = 'OFXHEADER:100\nVERSION:102\n\n';
const xml = '<?xml version="1.0"?><?OFX OFXHEADER="200" VERSION="220"?>';

function transaction(fitid: string, suffix = ''): string {
  return (
    '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240229120000<TRNAMT>-12.34' +
    `<FITID>${fitid}</FITID>${suffix}</STMTTRN>`
  );
}

function body(rows: string, branch = '0001', account = 'fixture'): string {
  return (
    '<STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>001' +
    `<BRANCHID>${branch}<ACCTID>${account}</BANKACCTFROM><BANKTRANLIST>${rows}</BANKTRANLIST></STMTRS>`
  );
}

function statement(rows: string, branch?: string, account?: string): string {
  return `${header}<OFX><BANKMSGSRSV1><STMTTRNRS>${body(rows, branch, account)}</STMTTRNRS></BANKMSGSRSV1></OFX>`;
}

describe('independent OFX audit', () => {
  // OFX 2.2 §3.2.8.1–2 uses numeric calendar fields and an optional bracketed
  // GMT offset. https://www.financialdataexchange.org/common/Uploaded%20files/OFX%20files/OFX%202.2.pdf#page=91
  it.each(['2024AA01', '2024-201', '20240229120000.'])('rejects malformed date %s', (raw) => {
    expect(parseOfxDateTime(raw)).toMatchObject({ warnings: [{ code: 'invalid-date' }] });
    expect(parseOfxDateTime(raw).iso).toBeUndefined();
  });

  it.each(['[-3junk]', '[-3:BRT', '[-3:BRT]tail', '[003]', '[-3:]'])(
    'reports a malformed offset %s and uses the supplied default',
    (suffix) => {
      expect(parseOfxDateTime(`20240229120000${suffix}`, 120)).toMatchObject({
        iso: '2024-02-29T12:00:00+02:00',
        warnings: [{ code: 'time-offset-invalid' }],
      });
    },
  );

  it('handles long decimal offsets without floating-point overflow', () => {
    // Precisely half an hour. An integral number of trailing zeros has no effect.
    const offset = `+5.5${'0'.repeat(400)}`;
    expect(parseTimeZoneOffset(offset)).toBe(330);
    expect(parseOfxDateTime(`20240229120000[${offset}:IST]`).iso).toBe('2024-02-29T12:00:00+05:30');
    expect(parseTimeZoneOffset('+04:99')).toBeUndefined(); // RFC 3339 §5.6 requires 00–59.
    expect(parseTimeZoneOffset('+04:59')).toBe(299);
  });

  it('rounds a long fractional amount using only the digits relevant to cents', () => {
    // 7.995 rounds up to 8.00, and the same tie rounds away from zero for -7.995.
    const suffix = '0'.repeat(100_000);
    expect(parseAmountToCents(`7.995${suffix}`)).toBe(800n);
    expect(parseAmountToCents(`-7.995${suffix}`)).toBe(-800n);
    const warnings: string[] = [];
    expect(parseAmountToCents(`7.990${suffix}1`, ({ code }) => warnings.push(code))).toBe(799n);
    expect(warnings).toEqual(['amount-precision-lost']);
  });

  it('limits the integer side while retaining more than OFX requires', () => {
    // OFX 2.2 §3.2.9.1 specifies A-32. Nonstandard exports may use up to
    // 256 integer digits here. 1 followed by 255 zeros is exactly 10^255.
    const boundary = `1${'0'.repeat(255)}`;
    expect(parseAmountToCents(boundary)).toBe(10n ** 257n);
    const over = `${boundary}0`;
    expect(parseAmountToCents(over)).toBeUndefined();
    const input = statement(transaction('A')).replace('-12.34', over);
    expect(parse(input).statements[0]?.transactions).toEqual([]);
    expect(parse(input).warnings.map(({ code }) => code)).toEqual(['invalid-amount']);
    expect(parse(input).warnings[0]?.message.length).toBeLessThan(220);
  });

  it('keeps ISO offsets finite with an invalid default and warns on broken date-only suffixes', () => {
    // An ISO offset has whole minutes bounded by the project timezone policy.
    expect(parseOfxDateTime('20240229120000', Number.NaN)).toMatchObject({
      iso: '2024-02-29T12:00:00-03:00',
      warnings: [{ code: 'time-offset-invalid' }],
    });
    expect(parseOfxDateTime('20240229[bad')).toMatchObject({
      iso: '2024-02-29',
      warnings: [{ code: 'time-offset-invalid' }],
    });
  });

  it('reports header processing-instruction repairs in strict all', () => {
    // XML 1.0 §2.6 requires ?>. Repairing a lone > lets the adjacent body survive.
    const input = '<?OFX OFXHEADER="200" VERSION="220"><OFX/>';
    expect(parse(input).warnings).toMatchObject([
      { code: 'header-unterminated', line: 1, column: 1 },
    ]);
    expect(() => parse(input, { strict: 'all' })).toThrow(
      expect.objectContaining({ code: 'header-unterminated', line: 1, column: 1 }),
    );
  });

  it('reports NUL bytes removed before the body', () => {
    // XML 1.0 §2.2 excludes NUL. The project's strict policy also rejects it in SGML.
    const source = `\0${header}<OFX/>`;
    expect(parse(source).warnings).toMatchObject([{ code: 'nul-byte', line: 1, column: 1 }]);
    expect(() => parse(source, { strict: true })).toThrow(
      expect.objectContaining({ code: 'nul-byte' }),
    );
  });

  it('reports a header with only unknown fields', () => {
    // OFX 2.2 §2.2–2.3 specifies recognized envelope fields. An extension
    // by itself carries no format information, but can still be returned.
    const source = 'EXAMPLE:fixture\n\n<OFX/>';
    expect(parse(source)).toMatchObject({
      version: 'unknown',
      header: { EXAMPLE: 'fixture' },
      warnings: [{ code: 'missing-header' }],
    });
    expect(() => parse(source, { strict: true })).toThrow(
      expect.objectContaining({ code: 'missing-header' }),
    );
  });

  it('reports CR-only line numbers consistently across parse stages', () => {
    // XML 1.0 §2.11 treats CR, LF, and CRLF as a single logical line break.
    const source = statement(transaction('A'))
      .replace('<TRNAMT>-12.34', '\r<TRNAMT>bad')
      .replaceAll('\n', '\r');
    expect(parse(source).warnings).toMatchObject([{ code: 'invalid-amount', line: 5, column: 1 }]);
    expect(() => parse(source, { strict: true })).toThrow(
      expect.objectContaining({ code: 'invalid-amount', line: 5, column: 1 }),
    );
    expect(parseSgml('<OFX>\r\n</NOPE>\r</OFX>').warnings).toMatchObject([
      { code: 'stray-close-tag', line: 2, column: 1 },
    ]);
  });

  it('keeps known SGML leaves as siblings even when a value is empty', () => {
    // OFX 1.02 permits omitted leaf end tags. The empty FITID must not wrap MEMO.
    const row = transaction('A', '<MEMO>MODELO').replace('<FITID>A</FITID>', '<FITID>');
    expect(parse(statement(row)).statements[0]?.transactions[0]).toMatchObject({ memo: 'MODELO' });
    expect(parse(statement(row)).warnings).toMatchObject([{ code: 'missing-fitid' }]);
  });

  it('reports XML leaves without closing tags even when empty', () => {
    // XML 1.0 §3.1 requires an end tag or the explicit empty-element syntax.
    expect(parse(`${xml}<OFX><MEMO></OFX>`).warnings).toMatchObject([{ code: 'unclosed-leaf' }]);
    expect(parse(`${xml}<OFX><MEMO/></OFX>`, { strict: 'all' }).warnings).toEqual([]);
  });

  it('recovers a ledger balance after an unclosed transaction list', () => {
    // OFX banking STMTRS has BANKTRANLIST and LEDGERBAL as siblings.
    const source = statement(transaction('A')).replace(
      '</BANKTRANLIST>',
      '<LEDGERBAL><BALAMT>50.01<DTASOF>20240229</LEDGERBAL>',
    );
    const document = parse(source);
    expect(document.statements[0]?.ledgerBalance).toEqual({
      amount: { cents: 5001n, currency: 'BRL' },
      date: '2024-02-29',
    });
    expect(document.warnings.map(({ code }) => code)).toContain('unclosed-aggregate');
    expect(() => parse(`${header}<OFX>`, { strict: true })).toThrow(
      expect.objectContaining({ code: 'unclosed-aggregate' }),
    );
  });

  it('ignores XML declaration contents without treating them as statement markup', () => {
    // XML 1.0 §2.8: the internal subset ends at ]>, outside quoted declarations.
    // The custom entity remains literal. This parser has no DTD resolver.
    const source = `${xml}<!DOCTYPE OFX [<!ENTITY synthetic "A > B">]><OFX><MEMO>&synthetic;</MEMO></OFX>`;
    const result = parseSgml(source, { flavor: 'xml' });
    expect(result.root.children).toHaveLength(1);
    expect(result.root.children[0]?.children[0]?.text).toBe('&synthetic;');
    expect(result.warnings.map(({ code }) => code)).toEqual(['unknown-entity']);
  });

  it('warns on XML numeric references to forbidden code points', () => {
    // XML 1.0 §2.2 and §4.1 exclude U+FFFE and U+FFFF, but allow U+FFFD
    // and supplementary characters such as U+1F600.
    const result = parseSgml('<MEMO>&#xFFFE;&#xFFFF;&#xFFFD;&#x1F600;</MEMO>', { flavor: 'xml' });
    expect(result.root.children[0]?.text).toBe('���😀');
    expect(result.warnings.map(({ code, column }) => [code, column])).toEqual([
      ['invalid-entity', 7],
      ['invalid-entity', 15],
    ]);
  });

  it('preserves XML text surrounding a processing instruction with a greater-than sign', () => {
    // XML 1.0 §2.6 allows a literal > inside a PI. Only ?> ends that PI.
    const source = '<MEMO>before<?sample 2 > 1?> after</MEMO>';
    const document = parseSgml(source, { flavor: 'xml', strict: true });
    expect(document.root.children[0]?.text).toBe('before after');
    expect(document.warnings).toEqual([]);
    expect(
      parseSgml('<MEMO>before<?sample > after</MEMO>', { flavor: 'xml' }).warnings,
    ).toMatchObject([{ code: 'unterminated-tag' }]);
  });

  it('replaces isolated UTF-16 surrogates but keeps a valid pair', () => {
    // WHATWG Encoding Standard §14.2: an unpaired surrogate is a decoding error.
    const result = decodeOfx(
      Uint8Array.of(0xff, 0xfe, 0, 0xd8, 0x41, 0, 0x3d, 0xd8, 0, 0xde, 0, 0xdc),
    );
    expect(result.text).toBe('�A😀�');
    expect(result.warnings.map(({ code }) => code)).toEqual(['invalid-utf16']);
  });

  it('keeps sign-on status finite for an overlong numeric field', () => {
    // OFX 2.2 §3.2.6 defines integer status codes. A 400-digit number cannot
    // represent a valid status or a finite JavaScript number.
    const input = (code: string): string =>
      `${header}<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>${code}<SEVERITY>INFO</STATUS></SONRS></SIGNONMSGSRSV1></OFX>`;
    expect(parse(input('1')).signOn?.statusCode).toBe(1);
    const invalid = parse(input('9'.repeat(400)));
    expect(invalid.signOn?.statusCode).toBe(0);
    expect(invalid.warnings.map(({ code }) => code)).toEqual(['invalid-status-code']);
  });

  it('recognizes decomposed Portuguese words without losing accents in a name', () => {
    // Unicode UAX #15 §1.1: a decomposed sequence and its NFC form are canonically equivalent.
    expect(detectMemoCategory('DEPO\u0301SITO EM DINHEIRO')).toBe('deposito');
    expect(extractCounterparty('Transfere\u0302ncia enviada - Come\u0301rcio Modelo')).toEqual({
      name: 'Comércio Modelo',
    });
  });

  it('preserves a large batch of sibling statement responses', () => {
    // A single wrapper with repeated statement bodies is tolerated. 130,000
    // entries exceed V8's spread-call argument limit, but each body is tiny.
    const source = `${header}<OFX><STMTTRNRS>${body('').repeat(130_000)}</STMTTRNRS></OFX>`;
    const document = parse(source);
    expect(document.statements).toHaveLength(130_000);
    expect(document.statements.at(-1)?.account.accountId).toBe('fixture');
  }, 30_000);

  it('keeps deterministic duplicate suffixes without overwriting literal FITIDs', () => {
    // OFX 2.2 §3.2.3 allows opaque FITIDs. Existing literal suffixes occupy
    // an id just as generated suffixes do.
    const document = parse(statement(transaction('A#2') + transaction('A').repeat(1500)));
    const rows = document.statements[0]?.transactions ?? [];
    expect(rows).toHaveLength(1501);
    expect(rows.slice(0, 3).map(({ id }) => id)).toEqual(['A#2', 'A', 'A#3']);
    expect(rows.at(-1)?.id).toBe('A#1501');
    expect(document.warnings.at(-1)?.code).toBe('warnings-truncated');
  });

  it('preserves a large warning list when merging files', () => {
    // 2,099 later files repeat 62 distinct rows each. The multiset union has
    // exactly 62 rows and 130,138 drops, beyond V8's spread-call argument limit.
    const rows = Array.from({ length: 62 }, (_, i) => transaction(`T${i}`)).join('');
    const bytes = new TextEncoder().encode(statement(rows));
    let output = '';
    const io: CliIO = {
      readFile: () => bytes,
      writeFile: () => undefined,
      stdout: (text) => {
        output = text;
      },
      stderr: () => undefined,
    };
    expect(runCli(['--merge', '--quiet', ...Array<string>(2100).fill('synthetic.ofx')], io)).toBe(
      0,
    );
    const merged = JSON.parse(output) as {
      statements: { transactions: unknown[] }[];
      warnings: { code: string }[];
    }[];
    expect(merged[0]?.statements[0]?.transactions).toHaveLength(62);
    expect(merged[0]?.warnings).toHaveLength(130_138);
    expect(merged[0]?.warnings.at(-1)?.code).toBe('duplicate-transaction-dropped');
  }, 30_000);

  it.each(['--merge', '--dedupe'])('%s treats delimiters in account ids as data', (flag) => {
    // These are distinct (branch, account) tuples, despite the same flattened string.
    const input = [
      statement(transaction('A'), 'a|b', 'c'),
      statement(transaction('A'), 'a', 'b|c'),
    ];
    let output = '';
    const io: CliIO = {
      readFile: (name) => new TextEncoder().encode(input[Number(name)] ?? ''),
      writeFile: () => undefined,
      stdout: (text) => {
        output = text;
      },
      stderr: () => undefined,
    };
    expect(runCli([flag, '0', '1'], io)).toBe(0);
    const docs = JSON.parse(output) as {
      statements: { account: { accountId: string }; transactions: unknown[] }[];
    }[];
    expect(
      docs.flatMap(({ statements }) =>
        statements.map((s) => [s.account.accountId, s.transactions.length]),
      ),
    ).toEqual([
      ['c', 1],
      ['b|c', 1],
    ]);
  });

  it('merges balance lines from both files and orders period bounds by instant', () => {
    // 11:00+02:00 is 09:00 UTC, earlier than 10:00 UTC. Both balance lines
    // describe separate exports and neither is part of the transaction sum.
    const input = ['20240229120000[0]', '20240229130000[+2]'].map((end, i) =>
      statement(transaction('', '<NAME>Saldo do dia'))
        .replace(
          '<BANKTRANLIST>',
          `<BANKTRANLIST><DTSTART>${i === 0 ? '20240229100000[0]' : '20240229110000[+2]'}<DTEND>${end}`,
        )
        .replace('</STMTRS>', `<LEDGERBAL><BALAMT>${i + 1}.00</LEDGERBAL></STMTRS>`),
    );
    let output = '';
    expect(
      runCli(['--merge', '0', '1'], {
        readFile: (name) => new TextEncoder().encode(input[Number(name)] ?? ''),
        writeFile: () => undefined,
        stdout: (text) => {
          output = text;
        },
        stderr: () => undefined,
      }),
    ).toBe(0);
    expect(JSON.parse(output)).toMatchObject([
      {
        statements: [
          {
            period: { start: '2024-02-29T11:00:00+02:00', end: '2024-02-29T12:00:00+00:00' },
            ledgerBalance: { amount: { cents: '100' } },
            transactions: [],
            balanceLines: [
              { label: 'Saldo do dia', amount: { cents: '-1234' } },
              { label: 'Saldo do dia', amount: { cents: '-1234' } },
            ],
          },
        ],
      },
    ]);
  });

  it('quotes custom separators in the CSV header and guards full-width formula leads', () => {
    // RFC 4180 §2.6 and OWASP CSV Injection. The custom delimiter occurs
    // inside "kind" and "bankId". Full-width equals is a formula lead.
    const document = parse(statement(transaction('A', '<MEMO>＝1+1')));
    expect(toCsv(document, { delimiter: 'k' }).split('\r\n')[0]).toContain(
      '"kind"kcurrencyk"bankId"',
    );
    expect(toCsv(document)).toContain(",'＝1+1,");
    expect(toCsv(document, { escapeFormulas: false })).toContain(',＝1+1,');
  });

  it('keeps a control-prefixed value with separators and quotes in one text cell', () => {
    // RFC 4180 §2.6–7 requires quotes around a delimiter and doubled quotes.
    // OWASP includes a leading tab among prefixes that require neutralization.
    const document = parse(statement(transaction('A')));
    const row = document.statements[0]?.transactions[0];
    if (row === undefined) {
      throw new Error('The synthetic transaction is missing');
    }
    row.memo = '\tMODELO,"texto"';
    expect(toCsv(document)).toContain(`,"'\tMODELO,""texto""",`);
    expect(toCsv(document, { escapeFormulas: false })).toContain(`,"\tMODELO,""texto""",`);
  });

  it('round-trips Unicode, escaped text and an offset with repeating decimal hours', () => {
    // XML 1.0 §2.4 and OFX 2.2 §3.2.8. One minute west of UTC is -00:01.
    const before = parse(
      statement(transaction('A', '<MEMO>Å 😀 &amp; &lt; modelo')).replace(
        '120000',
        '120000[-0:01]',
      ),
    );
    for (const version of ['102', '220'] as const) {
      expect(parse(toOfx(before, { version })).statements[0]?.transactions[0]).toMatchObject({
        id: 'A',
        amount: { cents: -1234n },
        postedAt: '2024-02-29T12:00:00-00:01',
        memo: 'Å 😀 & < modelo',
      });
    }
  });
});
