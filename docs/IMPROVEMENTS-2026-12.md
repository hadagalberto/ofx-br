# Improvements 2026-12

This file records the status of each item in the 2026-12 improvement plan. Score before: **6/10**.

The plan's evidence came from public bank exports. Following the maintainer's privacy rule, none of
those files was downloaded, copied or named here. Every new fixture is synthetic. Each copies only
structure (tags, separators, `BANKID` format, memo patterns) and holds invented names, documents,
accounts and amounts. As a result, no item was re-checked against the original files.

Expected values in new tests come from independent sources:

- the OFX specification;
- Python `ofxparse` 0.21;
- the COMPE bank table;
- hand calculation, explained in comments.

None was copied from ofx-br output.

| Item                                                            | Status  | Tests                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-1 `--dedupe` / `--merge` drop distinct rows                  | DONE    | `test/cli-dedupe-fitid.test.ts`; `test/review-regressions.test.ts`: the within-file dedupe test encoded the bug and now expects both rows plus a `possible-duplicate` warning (comment cites P1-1)                                                    |
| P1-2 zero-padded `BANKID` (`0341`, `0237`, `0104`, `0260`)      | DONE    | `test/banks-zero-padded.test.ts`                                                                                                                                                                                                                      |
| P1-3 BB balance lines counted as credits                        | DONE    | `test/bb-balance-lines.test.ts` (including a spawned CLI run); fixture `39-bb-balance-lines` with a hand-written expected document                                                                                                                    |
| P1-4 wrong counterparties on Nubank, Caixa and Santander memos  | DONE    | `test/counterparty-real-formats.test.ts`                                                                                                                                                                                                              |
| P1-5 unsupported message sets dropped silently                  | DONE    | `test/unsupported-message-set.test.ts` (library, strict mode and CLI exit codes, `--allow-empty`)                                                                                                                                                     |
| P1-6 real-structure fixtures and a differential oracle          | PARTIAL | `test/real-fixtures.test.ts`, `test/oracle.test.ts` (CI job `oracle`). See note 1                                                                                                                                                                     |
| P2-7 `--strict` rejects harmless repairs                        | DONE    | `test/strict-severity.test.ts`; `test/parse.test.ts`: the duplicate-FITID strict test now uses `strict: 'all'` and asserts that `strict: true` does not throw (comment cites P2-7)                                                                    |
| P2-8 single-separator amounts read as thousands                 | DONE    | `test/amount-spec.test.ts`. The old-reading rows of `test/money.test.ts` and `test/review-regressions.test.ts` moved under `amountGrouping: 'heuristic'`, and fixture 22 is pinned to it (comments cite P2-8)                                         |
| P2-9 category and installment coverage                          | DONE    | `test/categories-real-memos.test.ts`. In `test/enrich.test.ts`, "DEPOSITO EM DINHEIRO → undefined" now expects `deposito` (comment cites P2-9). The 8 fixture expected documents with cheque or deposit memos gained the category by hand. See note 2 |
| P2-10 CJS types, package metadata and packaging gate            | PARTIAL | `test/package-exports.test.ts`; CI job `package` (`publint --strict`, `@arethetypeswrong/cli --pack .`, `scripts/pack-smoke.mjs`). See note 3                                                                                                         |
| P2-11 summary, Blob input, investment statements and OFX writer | DONE    | `test/summary.test.ts`, `test/blob.test.ts`, `test/investment.test.ts`, `test/to-ofx.test.ts` (round trip of every non-empty fixture in OFX 1.02 and 2.2). See note 4                                                                                 |
| P3-12 CI and dependency hygiene                                 | DONE    | CI config: one coverage test step, a macOS leg, `npm audit --omit=dev --audit-level=high`, `.github/dependabot.yml`. `npm audit` reports 0 vulnerabilities. See note 5                                                                                |

## Notes

1. **P1-6 is PARTIAL.**
   - `test/fixtures/real/` holds 8 fixtures (BB, Bradesco, Itaú, Caixa, Inter, Nubank account,
     Nubank card, Santander). Each has a hand-written expected projection with a `notes` key.
   - On the first run, 6 of the 8 matched. The `caixa-savings` and `inter-checking` expectations
     were then edited. They had written date-only values with a `T00:00:00-03:00` offset, but the
     parser emits `YYYY-MM-DD` with no offset, as `src/datetime.ts` documents. That is a mistake in
     the expectation, not a parser defect.
   - After the edit, all 8 match.
   - **Deviation from the plan:** `PROVENANCE.md` gives no source URLs or repository names, and
     the fixtures were not diffed byte-by-byte against the originals. They were built from the
     plan's structural descriptions only. So the fixtures are only as faithful as those
     descriptions.
   - The oracle job compares ofx-br with `ofxparse` 0.21 over the synthetic fixtures only.
     `ofxparse` reads 22 of the 39 corpus fixtures and 7 of the 8 real-structure fixtures. It
     cannot read the BB layout. Every file it reads matches, except
     `08-truncated-mid-stmttrn`: `ofxparse` returns no rows for a truncated file. That case is
     listed with its reason in `test/oracle-divergences.json`.
2. **P2-9.** The plan's coverage figure ("125 of 205 bank transactions categorized") was measured
   on the downloaded corpus. It was not re-measured, because that corpus is not used here. Every
   memo template in the plan's table is asserted.
3. **P2-10 is PARTIAL.**
   - **Done:**
     - `exports` uses nested `import` / `require` conditions with their own `types`;
     - `repository`, `homepage` and `bugs` are set;
     - `publint --strict` and `@arethetypeswrong/cli` report no problem;
     - the tarball smoke test passes (ESM import, CJS `require`, `node_modules/.bin/ofx-br --help`);
     - source maps are no longer built (they were 66% of `dist/`; the reason is in CONTRIBUTING.md).
   - **Deviations, by maintainer rule:**
     - The package is not published, and the README still installs from git or source, not from
       npm. A `prepare` script makes `npm install github:hadagalberto/ofx-br` build `dist/`; this
       was verified with a literal `npm install github:hadagalberto/ofx-br` into an empty
       project.
     - `.github/workflows/release.yml` is not tag-triggered. It runs only from a manual
       `workflow_dispatch`, defaults to a dry run, and would need an `NPM_TOKEN` secret that is not
       configured.
4. **P2-11.**
   - Investment mapping is opt-in (`includeInvestments: true`). Without it, `INVSTMTMSGSRSV1` stays
     an `unsupported-message-set`, as P1-5 requires.
   - Securities lists (`SECLISTMSGSRSV1`) and positions (`INVPOSLIST`) are not mapped.
   - The CLI has no flag for investments yet.
   - `toJson` includes `trades`, but `toCsv` writes only the cash movements (one row per
     transaction). Both are tested in `test/investment.test.ts`.
   - `toOfx` writes bank and card statements only. It writes `OTHER` for a missing `TRNTYPE` and
     `CHECKING` for a missing `ACCTTYPE`, because OFX requires both.
5. **P3-12.**
   - With a single coverage run in CI, the performance tests apply their relaxed
     coverage bound there. The strict 2-second bound is now enforced only by local `npm test`
     runs; the test comments say so.
   - Adding `.github/dependabot.yml` made Dependabot open three GitHub Actions update PRs right
     away: `actions/checkout` 7, `actions/setup-node` 6 and `actions/setup-python` 7. They were
     left for the maintainer and are not merged.
   - The `cross-spawn` advisory was cleared by a lockfile update (7.0.6 → 7.1.2 within eslint's
     `^7.0.6` range). No `overrides` entry was needed.
6. **Also done.**
   - A Windows Node 20 runner measured the 100k-row performance guard at 2125 ms against its
     2000 ms bound.
   - The counterparty scan now skips prefix regexes whose keyword is absent. Results are
     unchanged, and the scan is about 15% faster locally.
   - The bound itself was not changed.

## Score after

**8/10.** Every defect the review found on real exports now has a fix and a test. The parser is
checked against an independent implementation in CI, and the package passes publint and
@arethetypeswrong. What keeps it from scoring higher:

- The real-structure fixtures were built from structural notes, not checked against the original
  files.
- The package is not on a registry.
- The CLI cannot output investment statements yet.
