# D1 のマイグレーションで `PRAGMA foreign_keys=OFF` が効かない件の切り分け

2026-12-14 に調べた。対象のバージョンは void 1.12.1（ソースは voidzero-dev/void の `0829e7347`）、drizzle-kit 0.31.11、drizzle-orm 0.45.4、wrangler 4.173.1、better-sqlite3 13.2.0。

## 何が起きるか

drizzle-kit がテーブルの作り直し（`__new_xxx` を作って入れ替える）を出したとき、作り直すテーブルを外部キーで指している行が 1 行でもあると、マイグレーションが `FOREIGN KEY constraint failed` で失敗する。子の外部キーが `ON DELETE CASCADE` なら失敗せず、子の行が全部消えたままマイグレーションが通る。

実例は void-trial-circle-ledger の `db/migrations/20261128063354_condemned_harry_osborn.sql`（`collections` を作り直すマイグレーション）。

## 結論

原因は **D1 の仕様** と、それを考えずに SQLite 一般向けの SQL を出す **drizzle-kit** の 2 つ。Void は原因ではないが、Void が案内している回避策（`defer_foreign_keys` に書き換える）は、親テーブルの作り直しでは使えない。

| どこ | 何が起きているか | 原因か |
|---|---|---|
| D1 | `PRAGMA foreign_keys=OFF` を受け付けるが、値は 1 のまま変わらない。1 文だけ送っても同じ | 原因（仕様） |
| drizzle-kit | D1 向けでも `PRAGMA foreign_keys=OFF` で囲んだ作り直しを出す | 原因 |
| drizzle-orm の D1 用 migrator | 全部を 1 回の `batch`（1 トランザクション）で送る | D1 では関係ない（D1 は OFF 自体を受け付けない） |
| Void のローカル（`vp dev`・`void db migrate`） | ファイルごとに `BEGIN IMMEDIATE` の中で `exec` する。SQLite はトランザクションの中の `PRAGMA foreign_keys` を無視する | 原因ではない（D1 と同じ動きになっているだけ） |
| Void のデプロイ | Void のプラットフォームでは `batch`、`--backend cloudflare` では `wrangler d1 migrations apply` | 原因ではない |
| Void の案内 | エラーメッセージと AGENTS.md で「`defer_foreign_keys` に書き換える」と案内している | 親テーブルの作り直しでは失敗する |

## 根拠

### ドキュメント

- D1 は外部キーを常に有効にしていて、利用者は変えられない。「By default, D1 enforces that foreign key constraints are valid within all queries and migrations.」「Because D1 runs every query inside an implicit transaction, user queries cannot change this during a query or migration.」（https://developers.cloudflare.com/d1/sql-api/foreign-keys/ ）
- D1 のマイグレーションで外部キーを一時的に外したいときは `PRAGMA defer_foreign_keys = true` を使うよう案内している（https://developers.cloudflare.com/d1/reference/migrations/ ）
- `defer_foreign_keys` を使っても `ON DELETE CASCADE` は動く。「Deferring checks does not disable `ON DELETE CASCADE`.」「Dropping a parent table can still delete child rows.」（同じく foreign-keys のページ）
- `defer_foreign_keys = off` をトランザクションの途中で送ると、残っている違反を報告せずに捨ててコミットする（同じく foreign-keys のページ、https://www.sqlite.org/pragma.html#pragma_defer_foreign_keys ）
- SQLite の `PRAGMA foreign_keys` は「This pragma is a no-op within a transaction」（https://www.sqlite.org/pragma.html#pragma_foreign_keys ）。テーブルを作り直す手順も、外部キーを外す（手順 1）のはトランザクションを始める（手順 2）前（https://www.sqlite.org/lang_altertable.html の 8 章）

### コード

- drizzle-kit 0.31.11 の `SQLiteRecreateTableConvertor`（`bin.cjs`）は、作り直しの前後に必ず `PRAGMA foreign_keys=OFF;` と `PRAGMA foreign_keys=ON;` を足す。D1 かどうかで分けていない
- drizzle-orm 0.45.4 の `d1/migrator.js` は、未適用のマイグレーションの文を全部 1 回の `db.session.batch()` で送る
- Void のローカル用ランナー `packages/void/src/migrations/runner.ts` の `runMigrations` は、ファイルごとに `db.transaction(() => { db.exec(migration.sql); ... }).immediate()` で流す。ファイル全体が 1 トランザクションで、1 文ずつではない（void 1.12.1 の dist `runner-*.mjs` も同じ）
- Void のデプロイ用ハンドラ `packages/void/src/runtime/db/migrations/d1-handler.ts` の `executeMigrationPlan` は、ファイルの文をすべて 1 回の `db.batch()` で送る
- Void の `packages/void/src/cli/deploy-migrations.ts` は、`wrangler d1 migrations apply` が失敗したときに「D1 always enforces foreign_keys=ON — a Drizzle table-rebuild using PRAGMA foreign_keys=OFF must use PRAGMA defer_foreign_keys instead.」と出す。Void の `AGENTS.md` にも同じ案内がある

### 再現（このディレクトリ）

テーブル `parent` と、それを外部キーで指す `child` に 1 行ずつ入れておき（`sql/0001_base.sql`）、`parent` に列を足して作り直す。

- `sql/0002_rebuild_foreign_keys_off.sql`：drizzle-kit が出すのと同じ形
- `sql/0002_rebuild_defer.sql`：`foreign_keys=OFF` を `defer_foreign_keys=ON` に書き換えた形（Void と Cloudflare が案内している形）
- `sql/0002_rebuild_workaround.sql`：circle-ledger で使った形。`child` を退避して消し、`parent` を作り直してから `child` を戻す

```sh
pnpm install
node run.mjs            # SQLite・ローカルの D1・Void のランナー（Node 22.12 以上）
VOID_RUNNER=<void の dist の runner-*.mjs のパス> node run.mjs   # Void の runMigrations も試す
./run-wrangler.sh       # wrangler d1 migrations apply / d1 execute（ローカル）
```

結果（2026-12-14、ローカルのみ。リモートの D1 では試していない）:

| 流し方 | foreign_keys=OFF | defer_foreign_keys=ON | 回避策 |
|---|---|---|---|
| SQLite、トランザクションの外で `exec` | 成功（child 1 行） | – | – |
| SQLite、トランザクションの中で `exec` | 失敗 | 失敗 | 成功（child 1 行） |
| SQLite、トランザクションの中、子が `ON DELETE CASCADE` | – | **成功するが child が 0 行になる** | – |
| D1、`PRAGMA foreign_keys=OFF` を 1 文だけ送る | 送ったあとも `foreign_keys` は 1 | – | – |
| D1、1 文ずつ `prepare().run()` | 失敗 | – | – |
| D1、`batch` | 失敗 | 失敗（`internal error`） | 成功（child 1 行） |
| D1、`batch`、子が `ON DELETE CASCADE` | – | **成功するが child が 0 行になる** | – |
| D1、`batch`、`defer_foreign_keys` で子を先に入れて親をあとで入れる | – | 成功 | – |
| Void の `runMigrations`（void 1.12.1） | 失敗 | 失敗 | 成功（child 1 行） |
| `wrangler d1 migrations apply --local` | 失敗 | – | – |
| `wrangler d1 execute --local --file` | 失敗 | – | – |
| `wrangler d1 execute --local --command "PRAGMA foreign_keys=OFF; PRAGMA foreign_keys;"` | 2 文目が 1 を返す | – | – |

ここからわかること:

- D1 は、トランザクションの外でも中でも、`foreign_keys=OFF` を受け付けない。適用の仕方（Void・drizzle・wrangler）を変えても直らない
- `defer_foreign_keys` は「あとで違反が解消される」場合にしか使えない。親テーブルを `DROP` すると、そのとき子の行が違反として数えられ、`RENAME` で同じ名前のテーブルが戻っても違反の数は減らないので、コミットで失敗する。子が `ON DELETE CASCADE` なら、`DROP` の時点で子の行が消えるので失敗しない（データが消える）
- circle-ledger のマイグレーションのコメントにある「Void はローカルで 1 文ずつ流すので `defer_foreign_keys` にも頼れない」は事実と違う。Void はファイル全体を 1 トランザクションで流している。`defer_foreign_keys` が使えない理由は上のとおり、親テーブルの `DROP` で違反が残るから

## 回避策の候補

1. **作り直すテーブルを指している子テーブルを先に退避して消し、作り直してから戻す**（circle-ledger で使った形、`sql/0002_rebuild_workaround.sql`）。D1・Void のローカル・Void のデプロイのどれでも通る。`ON DELETE CASCADE` でも子が消えない。手で書くので、子テーブルの列やインデックスを書き漏らしやすい。子の子がある場合は、それも同じように退避する必要がある
2. **作り直しを避けられるスキーマの変更にする**。列を足すだけなら `ALTER TABLE ... ADD COLUMN` で済む。外部キーや NOT NULL を後から足すときに作り直しが出るので、テーブルを作るときに外部キーまで決めておく
3. **外部キーで指されていないテーブルなら、drizzle-kit の出力から `PRAGMA foreign_keys` の 2 行を消すだけでよい**。指している行が無ければ `DROP` で違反は出ない
4. `defer_foreign_keys` に書き換えるのは、子テーブルの作り直し（親は消さない）のときだけ使える。親テーブルの作り直しでは使えない。子が `ON DELETE CASCADE` のときは、失敗せずに子の行が消えるので使ってはいけない（推測: `ON DELETE SET NULL` も同じく、失敗せずに子の列が NULL になる。試していない）

推測: Void の `void db generate` のあとに、D1 向けのマイグレーションで「外部キーで指されているテーブルの作り直し」を見つけて止める確認を入れれば、データが消える前に気づける。Void はすでにマイグレーションを分類していて（`migrations/plan.ts`）、`-- void:allow-destructive` が無い破壊的な変更を止めているので、置き場所はある。

## 上流に報告するなら

### drizzle-team/drizzle-orm

新しく issue を立てる必要は無い。同じ問題がすでに報告されている（2026-12-14 時点ですべて OPEN）。

- #3065 `PRAGMA defer_foreign_keys` for SQLite migrations（D1 向けの生成を変えてほしいという要望）
- #4089 Cloudflare D1 FOREIGN KEY constraint failed
- #4938・#5782 作り直しで `ON DELETE CASCADE` の子が消える

足すとしたら #4089 か #3065 へのコメントで、「`defer_foreign_keys` に書き換えても、親テーブルの作り直しで子の行があると D1 でも失敗する（DROP で数えた違反が RENAME で減らない）。`ON DELETE CASCADE` なら子が消える。D1 向けには子テーブルの退避と復元まで生成する必要がある」という最小の再現（このディレクトリの `sql/` と結果の表）を添える。

### voidzero-dev/void

issue を立てるなら、Void の案内（`cli/deploy-migrations.ts` のエラーメッセージと `AGENTS.md`）を直してもらう内容にする。

- タイトル案: D1: suggesting `PRAGMA defer_foreign_keys` does not fix drizzle table rebuilds of a referenced table
- 本文に書くこと
  - drizzle-kit の作り直しを `defer_foreign_keys` に書き換えても、作り直すテーブルを指す行があると `FOREIGN KEY constraint failed` で失敗する（ローカルの D1・Void の `runMigrations` で再現。最小の SQL を添える）
  - 子が `ON DELETE CASCADE` だと失敗せずに子の行が消える（Cloudflare のドキュメントにも書いてある）
  - 提案: メッセージを「指している子テーブルを退避してから作り直す」案内に変える。できれば `void db generate` か `void db migrate` で、指されているテーブルの作り直しを見つけて警告する
