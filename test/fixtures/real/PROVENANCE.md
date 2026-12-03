# Provenance of the real-structure fixtures

These fixtures copy the **structure** of OFX exports from Brazilian banks:

- header lines, encoding and line endings;
- tag-closing style and indentation;
- the `BANKID` format;
- date and amount formats;
- memo templates;
- empty or reused FITIDs;
- balance lines.

The structure comes from a review of public exports done for improvement P1-6 (2026-12). That review recorded only structural notes: tag layout, separators, `BANKID` shapes and memo patterns. No original file was downloaded for this repository, and none is committed or copied. Those files have unknown licenses and contain personal data.

**Every value is invented.** This covers names, payees, account and branch numbers, FITIDs, amounts, balances and dates. Documents are fictitious:

- `11.444.777/0001-61` is a check-digit-valid example CNPJ.
- The masked CPFs (`•••.456.789-••`) show only invented middle digits.

The expected documents (`*.expected.json`) were written by hand from each fixture's text. The `notes` key in each file says how each value group was derived. None was produced by running ofx-br.

| File                     | Bank                          | Structure copied                                                                                                                                                                                                                                                                                               |
| ------------------------ | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bb-checking.ofx`        | Banco do Brasil (2026 layout) | `ENCODING:UTF-8` / `CHARSET:NONE`; indented, closed leaf tags; LF; `[-3:BRT]` midnight dates; `BANKID` `1`; `NAME` holds the operation and `MEMO` is a single space; balance lines with an empty `<FITID></FITID>` and `NAME` `Saldo Anterior` / `Saldo do dia`; `Cheque Compensado` and `DARF - <CNPJ>` memos |
| `bradesco-checking.ofx`  | Bradesco                      | `USASCII` / `1252` header; CRLF; unclosed leaf tags; `DTSERVER` `00000000000000`; `BANKID` `0237`; `CHECKNUM` repeating the FITID; a FITID reused by two rows; upper-case memos (`PAGTO ELETRONICO TRIBUTO`, `PAG COBR VIA BDN`)                                                                               |
| `itau-checking.ofx`      | Itaú                          | `USASCII` / `1252` header; CRLF; unclosed leaf tags; `[-03:EST]` offsets; `BANKID` `0341`; `RSHOP-<merchant>-<dd/mm>` debit-card memo; `REND PAGO APLIC AUT MAIS` yield memo                                                                                                                                   |
| `caixa-savings.ofx`      | Caixa                         | `USASCII` / `1252` header; CRLF; unclosed leaf tags; date-only `DTPOSTED`; comma decimal amounts; `BANKID` `0104`; `TRANSF.P/` and `TRANSF.DE` memos; `TITULO COBRANCA-IB`; `CORRECAO POUPANCA`                                                                                                                |
| `inter-checking.ofx`     | Inter                         | `UTF-8` / `NONE` header; closed leaf tags; date-only dates; `BANKID` `077`; `<operation>: "<payee>"` memos (`Pagamento efetuado`, `Pagamento de Convenio`, `Deposito`, `Pix enviado`)                                                                                                                          |
| `nubank-checking.ofx`    | Nubank account                | `UTF-8` / `NONE` header; closed leaf tags; `BANKID` `0260`; UUID-shaped FITIDs; the dash-separated `<operation> - <name> - <masked CPF/CNPJ> - <bank> [(<code>)] [Agência: n Conta: n]` memo, with `•` (U+2022) and `*` masks                                                                                  |
| `nubank-card.ofx`        | Nubank credit card            | `CREDITCARDMSGSRSV1`; `CCACCTFROM` with a UUID-shaped `ACCTID` and no `BANKID`; a purchase and its `IOF de "<merchant>"` row sharing one FITID; a trailing `N/M` installment; `<merchant> - Parcela N/M`                                                                                                       |
| `santander-checking.ofx` | Santander                     | `USASCII` / `1252` header; CRLF; unclosed leaf tags; `BANKID` `033`; `CHECKNUM` on every row (`000000` when there is no cheque); a `CHECK` row; the `COMPRA CARTAO <brand> <dd/mm> <merchant>` memo                                                                                                            |
