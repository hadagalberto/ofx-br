# ofx-br

Biblioteca e CLI em TypeScript que analisam extratos bancários e de cartão de crédito exportados
por bancos brasileiros (OFX 1.x SGML e OFX 2.x XML) e os normalizam em um modelo JSON tipado e limpo.
Exports reais do Brasil quebrados de muitas formas: o projeto foi feito para ler o que os bancos
realmente emitem, nunca travar no modo padrão e informar cada correção aplicada.

MIT · [English](./README.md) · [SPEC](./SPEC.md) · [Changelog](./CHANGELOG.md) ·
[Contribuindo](./CONTRIBUTING.md) · [Auditoria da SPEC](./SPEC-AUDIT.md) ·
[Auditoria independente](./docs/AUDIT-CODEX-2026-12.md)

## Recursos

- **Codificação**: cabeçalho OFX `CHARSET`/`ENCODING`, BOM, prologo XML, tabelas próprias de
  windows-1252 / ISO-8859-1, UTF-8/16/32 e reparo de mojibake quando o cabeçalho mente.
- **Análise**: tokenizador SGML/XML tolerante a tags sem fechamento, caixa misturada, entidades e
  `&` cru, espaços soltos, bytes NUL, arquivos de uma linha, arquivos truncados e lixo no fim.
  O modo estrito lança `OfxParseError` com linha/coluna no primeiro problema que pode corromper a
  saída.
- **Modelo normalizado**: sign-on, múltiplos extratos bancários e de cartão, contas, períodos,
  saldos e transações enriquecidas com centavos exatos (`bigint`) e datas ISO 8601.
- **Especificidades brasileiras**: formatos de valor (`-1234,56`, `1.234,56`, `1,234.56`,
  `R$ …`), datas com fuso BRT e sufixos como `[-3:BRT]`, tabela de 65 instituições COMPE/ISPB,
  18 categorias (Pix/TED/DOC/…), extração de CPF/CNPJ inclusive mascarados, parcelas e
  normalização do sinal de compras no cartão.
- **Saída**: `toJson`, `toCsv` (RFC 4180) e CLI completa com `json`, `csv` e `ndjson`.

## Instalação

Não publicamos no npm. Instale a partir do git (o script `prepare` gera o `dist/`), Node ≥ 20:

```sh
npm install github:hadagalberto/ofx-br
```

ou compile a partir de um clone:

```sh
git clone https://github.com/hadagalberto/ofx-br.git
cd ofx-br
npm install
npm run build
```

São gerados `dist/index.js` (ESM), `dist/index.cjs` (CJS), declarações de tipo e o executável
`dist/cli.js`.

## CLI

```sh
node dist/cli.js <arquivos...> [--format json|csv|ndjson] [--out arquivo] [--strict[=all]] [--tz -03:00] \
  [--merge] [--dedupe] [--keep-balance-lines] [--allow-empty] [--quiet] [--locale pt-BR]   [--delimiter ';'] [--bom] [--help]
```

| Opção                  | Significado                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--format FMT`         | `json` (padrão): array JSON de documentos. `csv`: uma linha por transação. `ndjson`: um documento JSON compacto por linha.                          |
| `--out ARQUIVO`        | Escreve em `ARQUIVO` em vez da saída padrão.                                                                                                        |
| `--strict`             | Sai com `1` no primeiro problema de severidade `error` (dados de saída podem estar errados ou faltando). `--strict=all` falha em qualquer problema. |
| `--tz OFFSET`          | Fuso aplicado a datas sem fuso explícito (padrão `-03:00`; ex.: `--tz +02:00`).                                                                     |
| `--merge`              | Combina todos os arquivos em um documento, com um extrato por conta; implica `--dedupe`.                                                            |
| `--dedupe`             | Remove linhas que um arquivo anterior já lista (veja "Detalhes da saída"). Nunca remove linhas dentro de um arquivo.                                |
| `--keep-balance-lines` | Mantém as linhas de saldo ("Saldo Anterior", "Saldo do dia") como transações em vez de separá-las.                                                  |
| `--allow-empty`        | Sai com `0` mesmo quando um arquivo não gera extrato porque só contém conjuntos de mensagens não suportados.                                        |
| `--quiet`              | Não imprime avisos no stderr.                                                                                                                       |
| `--locale LOC`         | Formato de valor no CSV: `en` → `-1234.56`; `pt-BR` → `-1.234,56`.                                                                                  |
| `--delimiter C`        | Separador de campos do CSV (padrão `,`); use `--delimiter ';'` para planilhas pt-BR.                                                                |
| `--bom`                | Prefixa a saída com BOM UTF-8 (compatível com Excel).                                                                                               |
| `--help`               | Mostra a ajuda e encerra.                                                                                                                           |

Opções podem vir antes ou depois dos nomes de arquivo; `--` encerra a análise de opções. Opções com
valor também aceitam `--opcao=valor`.

Exemplos:

```sh
# Leitura legível de um extrato (avisos no stderr)
node dist/cli.js extrato.ofx --format json

# CSV pronto para Excel em pt-BR
node dist/cli.js extrato.ofx --format csv --locale pt-BR --delimiter ';' --bom --out extrato.csv

# Falha em problemas que podem deixar a saída errada (--strict=all: em qualquer problema);
# fuso padrão customizado
node dist/cli.js a.ofx b.ofx --strict --tz +02:00

# Combina exportações mensais sem contar duas vezes a mesma transação
node dist/cli.js jan.ofx fev.ofx --merge --out consolidado.json
```

**Códigos de saída:** `0` sucesso, `1` erro de análise/arquivo (inclusive qualquer erro em
`--strict`), `2` erro de uso. Avisos vão para o stderr com código estável e, quando disponível,
linha/coluna; `--quiet` os suprime.

**Detalhes da saída**

- No JSON, `Money.cents` é escrito como **string decimal exata** (JSON não tem literal bigint).
- O CSV segue RFC 4180: campos entre aspas quando necessário, aspas dobradas, quebras CRLF.
  Colunas, nesta ordem:
  `kind,currency,bankId,bankName,branchId,accountId,accountType,periodStart,periodEnd,id,fitid,type,direction,amount,postedAt,userDate,description,name,memo,checkNumber,refNumber,category,counterpartyName,counterpartyDocument,installmentCurrent,installmentTotal`
  (também exportadas como `CSV_COLUMNS`).
- `--dedupe` e `--merge` nunca removem uma linha dentro de um arquivo: um arquivo lista cada
  movimento uma vez. Uma repetição idêntica no mesmo arquivo é mantida e recebe o aviso
  `possible-duplicate`.
- Entre arquivos, uma linha casa com outra anterior da mesma conta quando o FITID emitido, o valor
  exato e a data de lançamento coincidem. Sem FITID, casam data, valor e descrição. O FITID sozinho
  nunca basta, porque os bancos o reutilizam em linhas diferentes.
- O casamento é uma união de multiconjuntos: uma linha listada N vezes em um arquivo e M vezes em
  outro é mantida max(N, M) vezes. Cada remoção gera o aviso `duplicate-transaction-dropped`.
- A mesclagem mantém as linhas de saldo de cada arquivo. O início e o fim do período e a escolha
  do extrato para cada saldo são comparados pelo instante quando as datas incluem fuso.
- O `tsup` preserva o shebang executável, então `./dist/cli.js` funciona após `npm run build` em
  POSIX.

## API da biblioteca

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

### Pipeline de análise

```text
detectEncoding(bytes: Uint8Array): EncodingDetection
// { encoding: 'windows-1252', source: 'ofx-header', bom: false,
//   declaredLabel: '1252', declaredEncoding: 'windows-1252' }

decodeOfx(bytes: Uint8Array): DecodeResult
// { text, encoding, detection, warnings: [{ code: 'mojibake-repaired', ... }] }

parseOfxHeader(texto: string, opts?: { strict?: boolean }): OfxHeaderResult
// { header: { OFXHEADER: '100', CHARSET: '1252', ... }, version: '1',
//   xmlProlog?, endOffset, warnings }

parseSgml(texto: string, opts?: {
  startOffset?: number;
  flavor?: 'sgml' | 'xml';
  strict?: boolean;
}): SgmlParseResult

parse(texto: string, opts?: {
  strict?: boolean | 'all'; tz?: string; encoding?: string; verifyBalance?: boolean;
  keepBalanceLines?: boolean; amountGrouping?: 'spec' | 'heuristic'; includeInvestments?: boolean;
}): OfxDocument

parseBuffer(bytes: Uint8Array, opts?: {
  strict?: boolean | 'all'; tz?: string; verifyBalance?: boolean; keepBalanceLines?: boolean;
  amountGrouping?: 'spec' | 'heuristic'; includeInvestments?: boolean;
}): OfxDocument

parseBlob(blob: Blob, opts?): Promise<OfxDocument>  // mesmas opções de parseBuffer
```

`parseBlob` lê um `File` do navegador (de um `<input type="file">`), o `blob()` de uma resposta
`fetch` ou um `Blob` do Node. Ele analisa os bytes exatamente como o `parseBuffer`.

`parseBuffer` é a entrada usual: detecta e decodifica os bytes (inclusive repara mojibake) e depois
executa cabeçalho, árvore e mapeamento. O resultado é um `OfxDocument`:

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
      postedAt: '2024-01-05T08:30:00-03:00',
      description: 'PAGAMENTO BOLETO COMPANHIA ENERGÉTICA',
      category: 'boleto', counterparty: { name: 'COMPANHIA ENERGÉTICA' },
    }],
  }],
  warnings: [{ code: 'unclosed-aggregate', message: '…', line: 12, column: 3 }],
}
```

Observações:

- O modo padrão é tolerante: entrada malformada nunca lança exceção; cada reparo vira um aviso com
  código estável e linha/coluna a partir de 1. Com `strict: true`, o primeiro problema de
  severidade `error` lança `OfxParseError` com `code`, `line` e `column`; `strict: 'all'` lança no
  primeiro problema de cabeçalho, árvore ou mapeamento de qualquer severidade. Reparos de
  decodificação de bytes e uma opção `tz` inválida nunca lançam.
- Cada código de aviso tem uma severidade, exportada como `WARNING_SEVERITY` (e
  `warningSeverity(code)`):
  - `error` — dados que chegam à saída podem estar errados ou faltando: `invalid-amount`,
    `missing-dtposted`, `missing-dttrade`, `missing-investment-transaction`, `missing-header`,
    `statement-error`, `unsupported-message-set`,
    `balance-mismatch` (só com `verifyBalance`), `nul-byte`, `unterminated-tag`,
    `unterminated-comment`, `unterminated-cdata`. Dois códigos viram `error` pela posição: um
    problema de data (`invalid-date`, `date-clamped`, `time-offset-*`) em `DTPOSTED` ou `DTTRADE`,
    e um `unclosed-aggregate` ainda aberto no fim do arquivo (arquivo truncado).
  - `warning` — um desvio foi reparado ou um valor ficou vazio, mas nenhum campo de transação é
    adivinhado: `invalid-date` em `DTSERVER`/`DTSTART`, `duplicate-fitid`, `amount-ambiguous`,
    `amount-precision-lost`, `missing-account-id`, `missing-trntype`, `unknown-entity`, ….
  - `info` — reparos rotineiros e sem perda: `missing-fitid`, `mojibake-repaired`,
    `card-sign-normalized`, `balance-line-moved`, `trailing-garbage`, ….
- `tz` define o fuso de datas sem sufixo `[offset]`; padrão `-03:00` (BRT).
- FITIDs repetidos dentro de um extrato geram duas linhas (`fitid`, `fitid#2`, …) e um aviso; FITID
  ausente recebe id determinístico `hash-<16 hex>`.
- Conjuntos de mensagens suportados: `SIGNONMSGSRSV1` (sign-on), `BANKMSGSRSV1` (extratos
  bancários) e `CREDITCARDMSGSRSV1` (faturas de cartão). Qualquer outro conjunto de resposta
  (`INVSTMTMSGSRSV1`, `BILLPAYMSGSRSV1`, …) é ignorado com um aviso `unsupported-message-set` que o
  nomeia; o modo estrito lança erro. O CLI sai com `1` quando um arquivo não gera extrato e tem esse
  aviso, a menos que `--allow-empty` seja usado.
- Valores: com dois separadores diferentes, o primeiro agrupa milhares e o último é a vírgula
  decimal (`1.234,56`, `1,234.56`); um separador repetido agrupa (`1.000.000`); **um separador
  único é sempre o decimal** (`10.500` → R$ 10,50; `100,000` → R$ 100,00), como o OFX define o
  `TRNAMT` e como os parsers Python `ofxparse` e `ofxtools` o leem. Mais de duas casas decimais são
  arredondadas (metade para longe de zero). O descarte de dígitos diferentes de zero gera o aviso
  `amount-precision-lost`.
  `amountGrouping: 'heuristic'` restaura a leitura anterior a 2026-12, em que três dígitos após um
  separador único são um grupo de milhar (`10.500` → R$ 10.500,00, com aviso `amount-ambiguous`).
  Valores com mais de 256 dígitos na parte inteira são inválidos. O parser trata as casas
  decimais excedentes sem convertê-las em bigint.
- Linhas de saldo: extratos modelados no leiaute do Banco do Brasil listam "Saldo Anterior" / "Saldo do
  dia" dentro de `BANKTRANLIST` como transações CREDIT. Uma linha só é de saldo quando o FITID está
  ausente ou vazio **e** o NAME ou MEMO, sem acentos, sem diferença de caixa e com espaços
  colapsados, é exatamente `saldo anterior`, `saldo do dia` ou `saldo`. Essas linhas vão para
  `statement.balanceLines` (`{ date, amount, label }[]`), com um aviso `balance-line-moved` cada,
  e nunca inflam os créditos. Uma linha com FITID, ou com "saldo" dentro de um texto maior
  (`PIX SALDO DEVEDOR ANA MODELO`), continua transação. `keepBalanceLines: true` (CLI
  `--keep-balance-lines`) mantém tudo como transação.
- `verifyBalance: true` compara a soma das transações com `LEDGERBAL` e gera o aviso
  `balance-mismatch`. Ative apenas em exportações que listam todas as movimentações desde a
  abertura da conta.
- Extratos de investimento: com `includeInvestments: true`, cada `INVSTMTMSGSRSV1/INVSTMTRS` vira
  um extrato de `kind: 'investment'`.
  - `account` traz `accountId` e `brokerId`.
  - `transactions` traz as movimentações em dinheiro (`INVBANKTRAN`).
  - `trades` traz uma entrada por `BUYSTOCK`, `SELLSTOCK`, `BUYMF`, `SELLMF`, `INCOME` e
    `REINVEST`: `{ type, fitid, tradeDate, memo, securityId, securityIdType, units, unitPrice,
total, incomeType }`. `units` e `unitPrice` são as strings decimais exatas do arquivo; `total`
    é `Money`.
  - `availableBalance` é o `INVBAL/AVAILCASH`.
  - Listas de títulos (`SECLISTMSGSRSV1`) e posições (`INVPOSLIST`) não são mapeadas.
  - O `toJson` inclui `trades`; o `toCsv` escreve uma linha por transação, ou seja, só as
    movimentações em dinheiro. A CLI não mapeia extratos de investimento.

### Auxiliares de exportação

```text
toJson(documento | documentos, opts?: { pretty?: boolean }): string
// centavos bigint → strings decimais exatas; 2 espaços por padrão

toCsv(documento | documentos, opts?: {
  delimiter?: string;   // padrão ','
  locale?: 'en' | 'pt-BR';
  bom?: boolean;
  escapeFormulas?: boolean; // padrão true
}): string
// RFC 4180, CRLF, uma linha por transação

summarize(documento): StatementSummary[]
// por extrato: { kind, accountId, currency, period, credits, debits, net, count }
// credits = soma dos valores positivos, debits = soma dos negativos (Money, centavos bigint);
// linhas de saldo e operações de investimento não entram na soma

toOfx(documento, opts?: { version?: '102' | '220' }): string
// extratos bancários e de cartão de volta para OFX 1.02 SGML (padrão) ou OFX 2.2 XML, UTF-8
```

Por padrão, o CSV prefixa com apóstrofo as células de texto que podem ser interpretadas como
fórmulas. Use `escapeFormulas: false` em integrações que precisam do texto original. Aplicativos
de planilha podem alterar esse escape ao salvar e reabrir arquivos.

O `toOfx` escreve o FITID emitido, ou o `id` da transação quando o arquivo não tinha FITID. Ele
escreve o valor como o banco o emitiu e devolve as linhas de saldo como linhas sem FITID. Ler a
saída com `parse` dá, portanto, os mesmos ids, valores, datas e memos. Um `TRNTYPE` ausente é
escrito como `OTHER` e um `ACCTTYPE` ausente como `CHECKING`. Extratos de investimento não são
escritos.

### Auxiliares exportados separadamente

```text
detectMemoCategory(memo): PixCategory | undefined          // pix, ted, doc, boleto, tarifa, iof,
                                                            // juros, salario, rendimento, investimento, estorno, saque, card-purchase, transfer,
                                                            // tributo, cheque, deposito, convenio
extractCounterparty(memo, opts?): Counterparty | undefined // nomes, CPF/CNPJ e formas mascaradas
detectInstallment(memo): { current, total } | undefined     // 'PARC 02/10'
// Faturas de cartão também leem um 'N/M' no fim (1 ≤ N ≤ M ≤ 48) como parcela,
// exceto quando é o dia/mês do lançamento; extratos bancários nunca.
enrichMemo(descricao, opts?): MemoEnrichment
enrichTransaction(transacao, kind): void

parseAmountToCents(valor, warn?, { grouping? }): bigint | undefined // centavos exatos, todos os formatos BR
formatOfxAmount(money): string                  // '-1234.56'
formatMoney(money): string                      // '-R$ 1.234,56'
moneyToNumber(money): number                    // apenas para exibição
parseOfxDateTime(valor, defaultOffsetMinutes?): OfxDateTimeResult

BRAZILIAN_BANKS: readonly BrazilianBank[]       // 65 instituições, COMPE + ISPB + nomes
resolveBank(id), resolveBankByCompe(code), resolveBankByIspb(ispb), normalizeBankId(id)
```

### Categorias detectadas

`detectMemoCategory` (e o campo `category` das transações parseadas) ignora maiúsculas e acentos.
A detecção é heurística, modelada após padrões comumente observados em memos brasileiros; a primeira
regra que casa vence, nesta ordem:

| Categoria       | Memo típico                                                                   | Observação                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `estorno`       | `ESTORNO DE COMPRA`                                                           | reembolso; vence todas as outras regras                                                                                     |
| `tarifa`        | `TARIFA MENSAL`                                                               | tarifa; vence a operação à qual pertence                                                                                    |
| `iof`           | `IOF COMPRA INTERNACIONAL`                                                    | palavra inteira                                                                                                             |
| `juros`         | `CRÉDITO JUROS POUPANÇA`                                                      | juros                                                                                                                       |
| `saque`         | `SAQUE CAIXA 24H`                                                             | saque em dinheiro                                                                                                           |
| `pix`           | `Pix enviado - FULANO`                                                        | palavra inteira                                                                                                             |
| `ted`           | `TED 260 NU PAGAMENTOS`                                                       | palavra inteira                                                                                                             |
| `doc`           | `DOC 001`                                                                     | palavra inteira                                                                                                             |
| `tributo`       | `PAGTO ELETRONICO TRIBUTO`, `DARF - <CNPJ>`                                   | pagamento de tributo                                                                                                        |
| `boleto`        | `PAGAMENTO DE BOLETO`, `TITULO COBRANCA`, `PAG COBR`                          | substring `boleto`, palavra iniciada por `cobr` ou `titulo`                                                                 |
| `card-purchase` | `COMPRA CARTÃO`, `RSHOP-<loja>-<dd/mm>`                                       | `compra`/`compras`/`rshop` (cartão de débito Redeshop), palavra inteira                                                     |
| `transfer`      | `TRANSFERÊNCIA ENTRE CONTAS`                                                  | transferência genérica                                                                                                      |
| `deposito`      | `DEPOSITO EM DINHEIRO`, `Deposito: "<id>"`                                    | depósito                                                                                                                    |
| `cheque`        | `CHEQUE COMPENSADO`                                                           | palavra inteira                                                                                                             |
| `convenio`      | `Pagamento de Convenio: "<favorecido>"`, `Pagamento efetuado: "<favorecido>"` | pagamento de convênio/concessionária                                                                                        |
| `salario`       | `CREDITO SALARIO`, `SALÁRIO`, `FOLHA DE PAGAMENTO`                            | crédito de folha; verificado após as operações                                                                              |
| `rendimento`    | `RENDIMENTO POUPANÇA`, `REND PAGO APLIC AUT`, `CORRECAO POUPANCA`             | rendimento; verificado após as operações                                                                                    |
| `investimento`  | `RESGATE CDB`, `APLICAÇÃO RENDA FIXA`                                         | `aplicação` exige palavra de instrumento (`cdb`, `lci`, `renda fixa`, …) para não confundir com o rótulo "aplicação" do Pix |

Ordem de detecção de codificação: BOM → padrão UTF-16 sem BOM → cabeçalho OFX
`ENCODING`/`CHARSET` → prologo XML → heurística (UTF-8 válido → UTF-8, senão windows-1252). A
árvore obedece à semântica OFX, não à teoria XML: tags folha podem ficar sem fechamento no DTD 1.x,
agregados fecham implicitamente com aviso e `<STMTTRN>` repetidos sem fechamento viram irmãos.

## Testes e corpus

O corpus em `test/fixtures/` tem 39 arquivos OFX sintéticos (nomes fictícios; dígitos verificadores
de CPF/CNPJ gerados e validados por `generate.mjs`) modelados após peculiaridades comumente
observadas em exportações brasileiras. Cada um tem `.expected.json` completo e asserções explícitas
de vetores válidos/inválidos em `test/fixtures.test.ts`; veja `test/fixtures/README.md`.

`test/fixtures/real/` tem 8 arquivos modelados na **estrutura** de exportações do Banco do
Brasil, Bradesco, Itaú, Caixa, Inter, Nubank (conta e cartão) e Santander: cabeçalho, codificação,
quebras de linha, estilo das tags, formato do `BANKID`, datas, valores, modelos de memo, FITIDs
vazios ou repetidos e linhas de saldo. Todos os nomes, documentos, contas e valores são fictícios, e
os documentos esperados foram escritos à mão (`test/fixtures/real/PROVENANCE.md`).

Um oráculo diferencial compara o ofx-br com o
[`ofxparse`](https://pypi.org/project/ofxparse/) 0.21 (Python) sobre esses arquivos sintéticos. A
suíte padrão lê o resultado revisado e disponível offline. O job `oracle` da CI o regenera.
Em um shell POSIX:

```sh
pip install ofxparse==0.21
python scripts/oracle_ofxparse.py test/fixtures test/fixtures/real > oracle.json
OFX_ORACLE=1 npx vitest run test/oracle.test.ts
```

Diferenças conhecidas ficam em `test/oracle-divergences.json`. Os testes da CLI executam o
`dist/cli.js` compilado. Os testes de propriedades (fast-check) usam uma semente fixa e cobrem
valores e o modo tolerante. A suíte sempre verifica o resultado para 100 mil transações.
Defina `OFX_PERF=1` para medir o limite de 2 segundos em uma execução sem cobertura.

```sh
npm run lint          # ESLint (typescript-eslint strict), avisos como erro
npm run format:check  # Prettier
npm run typecheck     # tsc --noEmit, strict
npm test              # Vitest
npm run test:coverage # Vitest + ≥90% em linhas/funções/statements/branches
npm run build         # tsup: ESM + CJS + declarações + CLI
```

A CI executa lint, checagem de formatação, typecheck, a suíte de testes com cobertura, o build e
`npm audit --omit=dev --audit-level=high` no Node 20/22/24 em Ubuntu e Windows, e no Node 22 em
macOS. Mais dois jobs rodam a comparação `oracle` e as verificações de `package` (publint,
@arethetypeswrong/cli e um teste de instalação do pacote empacotado).

## Licença

[MIT](./LICENSE) © Hadagalberto Junior
