# 10. Postgres への移行

本章は、DB を MySQL 8.4 から **Postgres 18** へ移す設計を定める。
**状態**（2026-12-05）: ✅ **本番を Postgres に切り替えた**（#121・#122。記録は §7.4）。残りは後片付け（§9 の 5。切り替えの 1 週間後）。
ほかの章（[02](./02-architecture.md)・[03](./03-data-model.md) など）は移行後の現状を書いている。

所有者の別のプロジェクト（seseraki）で、同じ構成（drizzle-orm 1.0.0-rc.3・better-auth・node-postgres・Postgres 18）を一度移している。
そこで確かめた事実と踏んだ罠を前提にする。ただし**このリポジトリの形に当てはまるかは、移行本体の実 DB テストで確かめ直す**（§8）。

---

## 1. 目的とスコープ

### 目的

- **DB の側で整合を守る。** 型と CHECK 制約で、アプリの書き忘れや不正な値を DB が弾く（§4）
- 所有者の Postgres に寄せ、**MySQL を運用から外す**（本番の DB を 1 種類にする）
- 途中で失敗したマイグレーションが半分だけ当たる状態を無くす（MySQL の DDL は 1 文ごとに暗黙のコミット。Postgres は DDL もトランザクションに入る）

### 方針

- 🔒 **挙動を変えない差し替えに徹する。** 切り替え後に何か起きたら、原因を「DB の差し替え」に絞れるようにする。
  例外は §4.2 の意味の制約と §3.4 の `UserStates.twitter_id` の幅だけで、どちらも本番データが満たすことを dry-run で確かめてから入れる
- 🔒 **MySQL には一切書かない。** 切り替えに失敗したら、前のイメージに戻すだけで元どおり動く（§7.3）

### スコープ外

- 投票キーの `twitter_id` → `user.id` 移行（[03](./03-data-model.md) §6。保留のまま）
- `server-rs/`（凍結。§9）

## 2. 構成

| 項目 | 内容 |
|---|---|
| 版 | **Postgres 18**（dev・CI・本番とも同じ。公式イメージ） |
| 本番の配置 | **所有者の VPS で seseraki が使っている Postgres のインスタンスに同居する**（別の DATABASE・別のロール）。具体は公開リポジトリに書かない |
| ドライバ | **node-postgres（`pg`）** + `drizzle-orm/node-postgres` |
| ロール | **管理ロール**（DDL。`migrate.js` とデータ移行だけが使う）と **server ロール**（DML のみ。常駐の server）の 2 つ。RLS は使わない |
| locale | DATABASE を **`C.UTF-8`（builtin のロケールプロバイダ）**で作る（§3.3） |

### 2.1 同居の作法

- **ロール名はインスタンス全体で共有される**ので、接頭辞を付けて seseraki のロールと分ける（例: `gsa_admin` / `gsa_server`。具体は所有者が決める）
- 🔒 **`REVOKE CONNECT ON DATABASE … FROM PUBLIC`** を流し、自分のロールにだけ `CONNECT` を付ける。
  既定では全ロールがどの DATABASE にも接続できるので、付けないと seseraki のロールからこの DB に繋がる（逆も同じ）
- DATABASE とロールの作成には superuser が要る。**冪等な TS のエントリ `provision`**（`server-ts/provision.ts`・本体は `src/db/provision.ts`。
  `--check` で現状を表示するだけ）にし、**dev（`pnpm db:provision`）・テスト（`test/globalSetup.ts`）・本番（イメージ同梱の `provision.js`）で同じコードを通す**
  - seseraki はシェルスクリプト（compose の初期化で流す）だった。ここでは TS にして、テストが本番と同じ権限の形（server ロールは DML だけ）で動くようにした
  - 既にあるものは作り直さない。パスワードは env の値に合わせ直す。DATABASE の locale が違えば警告だけ出す（作り直しはデータを消すので人が判断する）
  - 既にあるロールが superuser なら止まる（属性を付け直すと superuser を外してしまうため）
- server ロールには表を作る権限を渡さない。管理ロールが今後作る表への DML 権限は **default privileges** で先に宣言する。
  これで [03](./03-data-model.md) §5.2 の「新しい表を足したら GRANT を忘れずに」（本番だけ errno 1142 で落ちる罠）が無くなる
- **接続数**: インスタンスの `max_connections` を seseraki と分け合う。server のプールの上限を小さく明示する（node-postgres の既定は 10）。
  **既定 5、`PG_POOL_MAX` で変えられる**。本番の値と同居先の配分は所有者と決める
- バックアップは同居先の仕組みにそのまま乗る（具体は所有者の非公開の文書）

### 2.2 環境変数

🔒 **MySQL の頃の変数（`DB_HOST` / `MYSQL_*`）と名前が衝突しないようにする。** 切り替えの前に本番の env へ**両方を並べて置ける**ようにするため（§7）。
並べておけば、自動のデプロイで新しいイメージが入っても、自動の切り戻しで古いイメージに戻っても、どちらも自分の変数を読んで動く。

| 変数 | 用途 |
|---|---|
| `PG_HOST` / `PG_PORT` / `PG_DATABASE` | 接続先（port 既定 5432） |
| `PG_USER` / `PG_PASSWORD` | server ロール（常駐の server） |
| `PG_ADMIN_USER` / `PG_ADMIN_PASSWORD` | 管理ロール（`migrate.js`・データ移行。**常駐の server の env には置かない**） |
| `MYSQL_HOST` ほか | データ移行の読み取り元（§6。移行が済んだら外す） |

- libpq の標準の `PGHOST` などは使わない。node-postgres と psql が**暗黙に読む**ので、設定し忘れても別の値で繋がってしまう
- [07](./07-api.md) §5 の表は移行本体の PR で書き換える

## 3. 型と名前の対応

| MySQL（今） | Postgres | 補足 |
|---|---|---|
| `tinyint unsigned`（`series`・`sort`・`level`） | `smallint` + CHECK | unsigned の代わりに §4.2 の下限の CHECK |
| `int unsigned`（`DailyOshiCount.count`） | `integer` + CHECK | 同上 |
| `date`（`mode: 'string'`） | `date`（`mode: 'string'`） | `'YYYY-MM-DD'` の文字列で往復する。⚠ node-postgres は既定で `date` を `Date` にするので、drizzle の型の解釈で文字列のまま返ることを実 DB テストで確かめる |
| `timestamp(3)`（認証の表） | **`timestamptz(3)`** | 接続の時刻帯に依存しない |
| `varchar(n)` / `text` / `boolean` | 同じ型 | 長さも変えない（§3.4 の 1 列を除く） |

- MySQL の DDL に `ON UPDATE CURRENT_TIMESTAMP` は無い（`updatedAt` は drizzle の `$onUpdate` でアプリが書いている）。
  **トリガーは足さない**（seseraki とは違う。あちらは MySQL の DDL にあった性質を保つためにトリガーにした）
- 自動採番の列は無い（主キーはすべて自然キーか better-auth の文字列 ID）。identity 列・`OVERRIDING SYSTEM VALUE`・採番の合わせ直しは要らない

### 3.1 表名は小文字の snake_case にする

- 🔒 **表名を小文字の snake_case にする**（列名はすでに snake_case）。Postgres は引用符の無い名前を小文字に畳むので、
  PascalCase の表は生 SQL と psql で毎回 `"DailyOshiCount"` と引用符が要る。
  ⚠ 現に `aggregate.ts` の生 SQL（`INSERT INTO DailyOshiCount …`）は、そのままでは `dailyoshicount` を探して落ちる
- 認証の表 `user` は Postgres の予約語なので **`users`** にする。better-auth には `user: { modelName: 'users' }` で伝える（seseraki と同じ）
- **TS 側の名前（`votes`・`latestVotes` など）は変えない**

| 今 | 移行後 |
|---|---|
| `Characters` | `characters` |
| `Votes` | `votes` |
| `LatestVotes` | `latest_votes` |
| `DailyOshiCount` | `daily_oshi_count` |
| `UserStatesMaster` | `user_states_master` |
| `UserStates` | `user_states` |
| `user` | `users` |
| `session` / `account` / `verification` | 変えない |

- ⚠ **インデックス名はスキーマの中で一意**（MySQL は表ごと）。`idx_character_name` のような汎用の名前は `latest_votes_character_name_idx` のように表名を前に付ける

### 3.2 better-auth の ID

- seseraki では **pg 方言の better-auth が `generateId: 'uuid'` の ID を JS 側で振らず、DB の既定値に任せた**（既定値が無いと user の作成が NOT NULL 違反で落ちた）。
  このリポジトリは `generateId` を設定していない
- ✅ **確認済み（2026-12-04・dev）**: ログイン開始の口（`POST /api/auth/sign-in/social`）で better-auth が書いた `verification` の行の ID は
  **32 文字のランダムな文字列**で、JS 側で振られていた。DB の既定値は使われていない
- **ID 列の `default gen_random_uuid()::text` は付けたまま**にする（DB に任せる構成になったときの保険。使われなければ害は無い）
- ⚠ X の OAuth の往復（`users`・`account`・`session` の作成）は dev では通せない（本物の X アカウントが要る）。切り替えの確認（§7.2 の 5）で通す

### 3.3 照合順序と locale

- MySQL の照合順序（大文字小文字・かなの区別をしない）に**頼っているクエリは無い**。キャラ検索の正規化はフロントで行っている（[08](./08-frontend.md) §4）
- 影響を受けるのは**並べ替えの最後の決め手**（`getTimelineData` の `related_chara` の名前順）だけ。
  DATABASE を `C.UTF-8` で作り、**コードポイント順**（JS の文字列比較と同じ順）に固定する。OS の glibc の版や locale の設定で順序が変わる余地を消す
- 名前の等価判定（URL から来たキャラ名との `=`）は**完全一致**になる。MySQL では照合順序で等しいとみなされた表記の揺れが、移行後は一致しなくなる。
  正規の名前で来る限り差は出ないが、移行本体で 404 の経路を確かめる

### 3.4 `UserStates.twitter_id` を varchar(32) にそろえる

[09](./09-roadmap.md) §2.3 H（[03](./03-data-model.md) §6 の負債）を、作り直す 0000 で一緒に直す。広げるだけなので既存の値は必ず入る。

## 4. 制約

### 4.1 移す制約

既存の PK・UNIQUE・FK（`ON UPDATE CASCADE` / `ON DELETE RESTRICT` / `ON DELETE CASCADE`）・NOT NULL・既定値。

### 4.2 足す制約（意味の制約）

🔒 **移行に含める。** データ移行の dry-run（§6.4）で**本番データが満たすことを確かめてから**確定する。
満たさない行があれば、制約を緩めるか、データを直すかをその場で決める（移行の失敗の原因を後から混ぜないため、dry-run で出し切る）。

候補（コードとコメントが前提にしている不変条件）:

| 表 | 制約 | 前提にしている箇所 |
|---|---|---|
| `characters` | `series >= 1`・`sort >= 1`・`name <> ''`・`reading <> ''` | 付録 A（series は 1 始まり・sort は 1 始まり）。`reading` の既定値 `''` は MySQL の後付けの名残なので外す |
| `votes` / `latest_votes` | `level >= 0`・`twitter_id <> ''` | 順位は 0 始まり（[01](./01-domain.md) §2.1） |
| `daily_oshi_count` | `count >= 1`・`oshi <> related_chara` | 集計の SQL は共起した組だけを、自分自身を除いて入れる（[05](./05-analysis.md) §2） |
| `user_states_master` | `sort >= 0` | |
| `user_states` | `series >= 1`・`twitter_id <> ''` | series の妥当性はアプリで検証している（[04](./04-voting.md) §4.2）。DB では下限だけ |

- ⚠ 入れない: `level` の連番性・一意性（同順位を将来許す。[09](./09-roadmap.md) §4）、`series` の上限（GS5 が来る）
- ⚠ `DailyOshiCount` の行は**移したあとも再集計で作り直せる**（`db:backfill`）。制約に当たる行が出たら、まず再集計で消えるかを見る

## 5. コードの変更点（移行本体）

| 箇所 | 変更 |
|---|---|
| `src/db/schema.ts` | `pg-core` へ移植。表名（§3.1）・型（§3）・CHECK（§4.2）・ID の既定値（§3.2） |
| `src/db/index.ts` | node-postgres の `Pool`（上限を明示。§2.1）。接続は `PG_*`（§2.2） |
| `src/index.ts` | 停止のときに閉じるプール（`client.end()` は Promise を返すので包みが要らなくなる。[02](./02-architecture.md) §6.5） |
| `src/lib/auth.ts` | `provider: 'pg'`、`user` の `modelName: 'users'` |
| `src/lib/aggregate.ts` | 生 SQL の表名。**`SELECT ${targetDate}, …` に `::date` を付ける**（INSERT … SELECT の選択リストに置いた型の無い引数は text と推論され、`date` の列に入れると型エラーになる）。引数の型を `NodePgDatabase` に。直列化は §5.1 |
| `src/lib/users.ts` | `onDuplicateKeyUpdate` + `values()` → `onConflictDoUpdate`（`target` は PK、`set` は `excluded.status`）。直列化は §5.1 |
| `src/lib/votes.ts` | `alias` の import 元。直列化は §5.1 |
| `migrate.ts` | `drizzle-orm/node-postgres/migrator`、管理ロールで繋ぐ |
| `drizzle.config.ts` / `package.json` | dialect を `postgresql` に。`db:push` の引数 |
| `test/globalSetup.ts` / `vitest.config.ts` | §8.2 |
| `addTestData.ts` | 接続を node-postgres に |
| 削除 | `drizzle/` の MySQL の 3 世代・`baseline.ts`（`db:baseline`）・`migrations/001_*.sql`（どれも git の履歴に残る） |

### 5.1 書き込みの直列化（DELETE + INSERT の置き換え）

今は **InnoDB のロック**に頼っている（[03](./03-data-model.md) §2「`GET_LOCK` を使わない」・[04](./04-voting.md) §3.1）。
Postgres の既定の分離レベルは **READ COMMITTED**（InnoDB の既定は REPEATABLE READ）で、gap lock も無い。そのままでは振る舞いが変わる:

- **投票**（`insertVotesIfUpdated`）: 同じユーザーの投票が同時に走ると、MySQL では DELETE の gap lock で後の側が待たされた。
  Postgres の DELETE は**今ある行**しかロックしないので、両方が DELETE を通り抜けて INSERT で **PK 違反（23505）＝ 500** になりうる
- **プレイ状態**（`insertUserStatesIfUpdated`）: 行が無いときの `FOR UPDATE` は何も掴まない（gap lock が無い）。
  `ON CONFLICT` があるので PK 違反にはならないが、デッドロックの判定（`ER_LOCK_DEADLOCK`）は Postgres では当たらない（SQLSTATE は `40P01`）
- **日次の集計**（`aggregateOshiCountForDate`）: 同じ日付の行を DELETE してから INSERT … SELECT する、投票と同じ形。
  夜間の cron・`POST /admin/aggregate-day`・`db:backfill` が同じ日付で同時に走ったときの振る舞いは、その日付の行が既にあるかで分かれる:
  - MySQL: 行が既にあれば、後の側の DELETE が待ってから先の側の挿入行まで消して成功する。
    まだ無ければ、両方の DELETE が取る gap lock が互いの INSERT を阻み、**デッドロック（1213）**で片方が失敗する
  - Postgres: 行が既にあれば、後の側の DELETE は先の側が新しく入れた行を対象にせず、INSERT が **PK 違反（23505）**で失敗する。
    まだ無いときも同じく、直列化が無ければ片方が失敗する
  - 失敗した側は rollback されて先の側の結果が残るので、安全側には倒れる。ただ、再実行（行が既にある場合）の振る舞いが変わる

🔒 **3 つとも、トランザクションの先頭で `pg_advisory_xact_lock` を取って直列化する。**

- 投票とプレイ状態は**ユーザー単位**（キーは `twitter_id` から作る）、集計は**日付単位**（キーは `snapshot_date` から作る）
- **キー空間を用途で分ける**: 2 引数版（`pg_advisory_xact_lock(int, int)`）の第 1 引数を用途の番号にする。
  1 引数版に混ぜると、`twitter_id` のハッシュと日付のキーが衝突して無関係に待ち合うことがある。用途の番号はコードの 1 か所に定数で置く
- トランザクションの終わりで自動的に外れる。行の有無に関係なく効くので、初回の申告でも直列化される
- これで `users.ts` の `FOR UPDATE` と、デッドロックを最大 3 回まで流し直すループ（`isDeadlock`）は要らなくなる。
  **どちらも消した**（1 つのトランザクションで取るロックは 1 つだけなので、デッドロックが起きる経路が無い）。「`cause` を辿る」作法は [04](./04-voting.md) §3.1 に残した
- 実装は `server-ts/src/lib/locks.ts`（`lockForWrite`。用途の番号は `LockPurpose`。**値は変えない・使い回さない**）
- ⚠ 直列化は**実 DB を 2 接続で並行に叩くテスト**で確かめる（集計は、同じ日付で 2 接続から並行に呼んで両方が成功し、行数が 1 回分と一致すること）（[04](./04-voting.md) §3.1 のとおり、並行のテストだけでは直っていなくても大半の実行で通る。ロックを外す変異を当てて落ちることを見る）
  - ✅ 2026-12-04: 投票・集計（`postgres.test.ts`）とプレイ状態の lost update（`users.test.ts`）のテストを、それぞれ 10 周重ねる形にした。
    `lockForWrite` を何もしない関数にする変異で、3 つとも 3 回中 3 回落ちることを確かめた（1 周だけだとプレイ状態のテストはロックが無くても通った）

### 5.2 集計の戻り値

⚠ **node-postgres は `bigint`（`count(*)` など）を文字列で返す。** drizzle の `count()` と `$count` は数値に直すが、
`sql` の断片で集計を取るときは `.mapWith(Number)` が要る。取りこぼしは実 DB のテスト（§8.2）で捕まえる。

## 6. データ移行

### 6.1 方式

🔒 **自前の TS スクリプトを本番イメージに同梱するエントリ**（`/app/migrate-from-mysql.js`）にする（seseraki と同じ）。
VPS の上で MySQL から読み、Postgres へ書く。そのイメージだけ MySQL のドライバを一時的に持つ（§9 の後片付けで外す）。

- 汎用の移行ツール（pgloader）は使わない。日時の解釈を自分のコードで握るためと、件数の照合・制約の検査を同じ工程に入れるため
- 🔒 **MySQL には書かない。** 読み取りは `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`（全表を同じ時点で読む）
- **読み取り（MySQL）と書き込み（Postgres）を分けて実装する**。書き込み側は MySQL 無しに行を注入して実 DB テストで確かめる
- 接続: Postgres は**管理ロール**、MySQL は `MYSQL_*`（§2.2）
- 移行先が「**適用済みのマイグレーションが 0000 の 1 本だけ・全表が空**」でなければ**何もせずに中止する**（二重実行・取り違えの防止）

### 6.2 何を移すか

| 扱い | 表 |
|---|---|
| **移す** | `characters`・`user_states_master`・`votes`・`latest_votes`・`daily_oshi_count`・`user_states`・`users`・`account`・`session`（**期限の切れていない行だけ**。基準の時刻は移行の開始時に 1 回だけ決め、件数と行の読み取りで同じ値を使う。別々の「今」で読むと、その間に期限が来た行で件数がずれる） |
| **移さない** | `verification`（OAuth の往復の途中の状態だけ） |

- `session` を移すのは、**利用者全員がログインし直しにならないようにするため**（seseraki は利用者が所有者 1 人だったので移さなかった。ここは公開のサイト）
- 順序は FK に従う: マスタ（`characters`・`user_states_master`）→ 投票・集計・プレイ状態、`users` → `account`・`session`

### 6.3 変換

- **日時**（認証の表の `timestamp`）: 🔴 **MySQL の読み取り接続は、最初の SELECT より前にセッションを UTC（`time_zone = '+00:00'`）に固定する。**
  MySQL の `TIMESTAMP` は内部では UTC で持ち、**接続のセッションの時刻帯で文字列にして返す**。
  セッションを UTC に固定して文字列のまま読み（mysql2 の `dateStrings`）、UTC として解釈すれば、書いたときの接続の設定に関係なく正しい時点になる。
  固定した後に `@@session.time_zone` を読み返し、UTC でなければ**何も書かずに中止する**
  （seseraki はこれを外すと全行が一律に 9 時間ずれる罠として記録している。dev の MySQL のコンテナは `TZ=Asia/Tokyo` で動いている）
- **日付**（`date`）: 文字列のまま運ぶ（`dateStrings`）。時刻帯を通さない
- `tinyint(1)` → `boolean`。`tinyint unsigned` / `int unsigned` → number
- 🔒 **全体を 1 つのトランザクションで入れる。** 途中で失敗したら Postgres は空のまま

### 6.4 検査（既定 dry-run）

- **既定は dry-run**: 同じトランザクションで全部入れてみて、最後に ROLLBACK する。検査は **DB の制約そのもの**（§4.2 の意味の制約に加え、FK・UNIQUE・NOT NULL）で行い、規則をスクリプト側に書き写さない。`MIGRATE_APPLY=1` で COMMIT
- **違反は違反した行で止まらず全件を列挙する**（表・行の PK・制約名・SQLSTATE）。まとめて INSERT し、失敗した束だけ SAVEPOINT まで戻して 1 行ずつ入れ直す
- 書き込みの後（COMMIT の前）に**表ごとの件数を MySQL と照合する**。違反か不一致があれば apply でも ROLLBACK して非 0 で終わる
- 練習は dev で行う（dev の MySQL → dev の Postgres）。本番のデータでも、切り替えの前に dry-run を流して違反が無いことを確かめる（§7.1）
- 🔒 違反の一覧が行を示すのは PK だけ。`users`・`account`・`session` は Postgres のエラーの `detail`（`Key (token)=(…)` のように**値そのもの**を含む）も出さない（トークン・メールアドレスを端末やログに残さない）
- ⚠ MySQL の照合順序（`utf8mb4_0900_ai_ci`）は大文字小文字・かなの違いなどを同一視するので、FK を満たしていた行が Postgres（バイト列で比べる）では満たさないことがありうる。その行は FK の違反として列挙される

### 6.5 実装と練習（2026-12-04）

- 実装: エントリは `server-ts/migrate-from-mysql.ts`（本番イメージでは `/app/migrate-from-mysql.js`）。
  本体は `server-ts/src/mysql-migration/`（`plan.ts` 何をどの順に・`convert.ts` 値の変換・`mysql-source.ts` 読み取り・`write.ts` 書き込みと検査）。
  列と型は Postgres の schema から導き、MySQL の表名だけを `plan.ts` に持つ。schema の表がどれも「移す」か「移さない」に入っていることをテストで確かめる
- テスト: `convert.test.ts`（変換）と `write.test.ts`（実 Postgres。行を注入し、管理ロールのトランザクションの中で流して ROLLBACK する）
- dev の練習の手順（旧 MySQL は profile `mysql` の `database-mysql`。MySQL の頃の volume `db-data` を読む）:
  1. `docker compose --profile mysql up -d database-mysql`
  2. 練習用の空の DATABASE を用意する: `docker compose exec -e PG_DATABASE=gsa_rehearsal server pnpm db:provision`、続けて同じ `-e` で `pnpm db:migrate`
  3. `docker compose exec -e PG_DATABASE=gsa_rehearsal -e MYSQL_HOST=database-mysql server pnpm db:migrate-from-mysql`（dry-run）。`-e MIGRATE_APPLY=1` で COMMIT
- ✅ 練習の結果（dev のデータ。9 表・計 267 行。`session` は全行が期限切れで 0 行）:
  - dry-run・apply とも違反 0 件・件数一致。2 回目は「空ではない」で何も書かずに止まった
  - 認証の表の日時が MySQL（セッションを UTC に固定して読んだ値）とミリ秒まで一致した（9 時間のずれが無い）
  - 移した `daily_oshi_count`（MySQL が集計した 39 日分）を Postgres の集計の SQL で全日付について再計算し、行が完全に一致した
  - 本番イメージに同梱した `provision.js` → `migrate.js` → `migrate-from-mysql.js` の順でも同じ結果になった

## 7. 切り替え

⚠ **このリポジトリは main にマージすると server-ts が数分で本番に出る**（[02](./02-architecture.md) §6.4）。seseraki と違い、**移行本体の PR のマージがそのまま本番の切り替えになる**。
そのため移行本体（§9 の 2）とデータ移行エントリ（§9 の 3）は**どちらも切り替えまでマージしない**。データ移行は **PR の枝のイメージ**（workflow の手動起動で `latest` を動かさずに作る `sha-<40 桁>`）で流す。

🔒 段取りは**所有者と決めてから**行う（[AGENTS.md](../AGENTS.md)「マージの前に必ず読む」。エージェントは VPS に触らず、マージもしない）。

### 7.1 事前（server を止めずにできること）

1. 同居先の Postgres に、DATABASE とロールを作る（§2.1 のスクリプト。superuser）
2. 枝のイメージの `migrate.js` で、空の DATABASE に 0000 を当てる（管理ロール）
3. 枝のイメージの `migrate-from-mysql.js` を **dry-run** で本番の MySQL に当てる。違反 0 件・件数の照合が通ることを確かめる（違反があればここで §4.2 を決め直す）
4. 本番の env に `PG_*` を**足す**（`MYSQL_*` / `DB_HOST` は残す。§2.2）

### 7.2 切り替え（書き込みを止める時間は数分の見込み）

> 📌 実際には、**追従を版の固定（pin）で止めてから先にマージ**し、イメージができてから server を止めた（§7.4）。
> 固定していれば `latest` が動いても入れ替わらないので、止める時間からビルドの待ちを外せる。
> ⚠ 入れ替えのスクリプトは、止めてあるコンテナを「入れ替え前の確認が通らない」として扱わない。止めた後の入れ替えは手で行った（pull → `latest` を付け直す → compose で起動）。
> 固定を外すのは起動の**直前**にする（旧版に固定したまま新版を起動すると、追従が旧版へ戻しに来る）。

1. 本番の server-ts を止め、`latest` の追従も止める（止めている間に移行元へ書かれないように）。
   フロントの ISR のページは配信され続ける。止まるのは投票とログイン
2. MySQL の DB を `mysqldump` でファイルに残す
3. `migrate-from-mysql.js` を dry-run → `MIGRATE_APPLY=1` で流す
4. 移行本体とデータ移行エントリをマージする → 新しいイメージが `latest` になる
5. 追従を戻す（または手で入れ替える）。新しい server-ts が上がったら `GET /version` の `commit` を確かめ、
   ログイン・投票・キャラページ・推移を画面で確かめる。夜間の集計が翌日に `daily_oshi_count` へ書かれることも確かめる

### 7.3 戻し方

- 🔒 MySQL には書かないので、**前のイメージに戻せば元どおり動く**。env の `MYSQL_*` は残してあるので、自動の切り戻し（疎通・版の確認に失敗したとき）でもそのまま動く
- ⚠ **戻すと、切り替え後に Postgres へ書かれた投票は失われる**（公開のサイトなので、利用者の投票が消える）。戻すなら早いうちに判断する
- 戻したあとにやり直すときは、Postgres の DATABASE を作り直して 7.1 の 2 から流す（§6.1 の「空でなければ中止」に当たるため）
- **1 週間ほど普段どおり動いて問題がなければ、MySQL の DB を消す**（dump は手元に残す）

### 7.4 本番での記録

- **2026-12-05 事前（§7.1 の 1〜3）を実施**。枝のイメージで provision → 0000 → 試し実行の順に流した（server は止めていない）
  - 管理ロールの資格情報は、常駐の server とは別の env に置いた（ほかのプロジェクトの管理ロールと同じ扱い。データ移行が済んだら `MYSQL_*` だけ外す）
  - provision の superuser は、DB のコンテナの中からの接続に限った経路で流し、superuser のパスワードを env に置かなかった
- **1 回目の試し実行で違反が出た**。根は 1 行だけで、残りはその連鎖（FK）だった:
  - `characters` の GS1 の 14 番の `reading` が空（`characters_reading_check`）。名簿の原典が「藤井奈津美」と誤っていて、本番の DB（正しく「藤井奈津実」）の行に、
    読みを後付けした MySQL のマイグレーション（`WHERE name = …`）が当たっていなかった。MySQL は 0 行の UPDATE を黙って成功させる
  - そのキャラを指す `votes`・`latest_votes`・`daily_oshi_count` の行が FK の違反として連なった（意味の制約が、MySQL の頃から潜んでいた不整合を見つけた）
  - 対処: 本番の MySQL の、その 1 行の `reading` だけを埋め（`reading = ''` を条件にした UPDATE）、名簿の原典と `charactersMaster.ts` を「奈津実」に直した（[付録 A](./appendix-characters.md)）
  - ⚠ 違反が多いと、束を 1 行ずつ入れ直すため遅くなる（このときは約 25 分）。⚠ 一時コンテナを `--rm` で流すと、終わったときに出力が消える。名前を付けて流し、ログを読んでから消す
- **2 回目の試し実行**: 違反 0 件・全表の件数一致。**所要 42 秒**（当日に書き込みを止める時間の目安）
- **2026-12-05 切り替え（§7.2）を実施**。書き込みが止まったのは **約 1 分半**（server の停止から新版の起動まで）
  1. 追従を今の版に固定し、旧イメージに手元のタグを付けた（切り戻し用）
  2. #122 → #121 の順にマージした。CI がイメージを作り `latest` を動かしたが、固定していたので入れ替わらなかった
  3. server を止め、MySQL を `mysqldump` で残した
  4. 試し実行 → 確定（違反 0 件・件数一致。`daily_oshi_count` 約 67 万行を含めて 1 回 40 秒ほど）
  5. 固定を外し、新しいイメージで起動した
- 確認: `GET /version` が #121 のマージコミットを返した。API（キャラ一覧・共起・推移・プレイ状態の選択肢）が Postgres のデータを返した。
  所有者が画面でログインと投票を確かめ、`session` と `votes` に行が書かれた。server は server ロールで繋いでいる
- 残り: 夜間の集計が翌日に `daily_oshi_count` へ書かれることを確かめる。1 週間ほど様子を見て後片付け（§9 の 5）。MySQL の DB を消すのは後片付けのとき

## 8. dev とテスト

### 8.1 dev

- compose の `database` を Postgres 18（`postgres:18-alpine`・volume `pg-data`）にした。初回は `pnpm db:provision` → `pnpm db:migrate` → `pnpm db:seed`（§2.1）
- MySQL の頃の volume（`db-data`）は消さずに残してある。データ移行の練習（§9 の 3）の間だけ、旧 MySQL を `database-mysql`（その volume・server は使わない・profile `mysql` なので `pnpm dev` では起動しない）として並べた（§6.5）。後片付け（§9 の 5）で外す
- dev のデータは**本番と同じ移行スクリプト**で dev の MySQL から移す（本番の練習を兼ねる）
- DB をホストに publish しない、という今の方針（[02](./02-architecture.md) §4）は Postgres でも保つ

### 8.2 テスト

- 統合テストは**実 Postgres**に対して回す（[05](./05-analysis.md) §7 の考え方は変えない。sqlite や pglite で代替しない）
- CI は `services: postgres:18`。`test/globalSetup.ts` は superuser でテスト用の DATABASE を作り直し、
  **`drizzle-kit push` ではなく `migrate.js` と同じ migrator で 0000 を当てる**（本番に流す SQL そのものを検査するため）
- テストは **server ロール**（DML のみ）で動く。provision も本番と同じコードを通すので、権限の付け忘れもテストで落ちる
- 移行で足したテスト（`src/lib/postgres.test.ts`。✅ 2026-12-04）:
  - 意味の制約（§4.2）が不正な値を弾くこと（SQLSTATE 23514）
  - 同じユーザーの同時書き込みと、同じ日付の同時集計が直列化されること（§5.1）
  - `date` が `'YYYY-MM-DD'` の文字列で往復すること・集計の戻り値が number であること（§3・§5.2）
- データ移行の書き込み・違反の列挙・件数の照合（§6。MySQL 無しに行を注入する）: `src/mysql-migration/write.test.ts`・`convert.test.ts`（✅ 2026-12-04。§6.5）
- ✅ [05](./05-analysis.md) §7.1 の決定性のテスト（2026-12-04 に変異で確認）: 共起ランキングの同票のテストは、Postgres でもタイブレークを外すと落ちる。
  ⚠ 「自分の投票一覧（同じ level の並び）」のテストは、Postgres ではタイブレークを外しても通る（結合の出力が `characters` の物理的な並び＝公式順に従うため）。
  テストの側から崩せないので、限界として [05](./05-analysis.md) §7.1 とテストのコメントに書いた

## 9. PR の分け方

1. **PRD**（本章と、関連する章・AGENTS.md の索引）— ✅ #120（2026-12-04 マージ）
2. **移行本体**: schema・クエリ・直列化・dev の compose・CI・テスト・0000・不要になったスクリプトの削除。**切り替えまでマージしない**（§7）— ✅ #121（2026-12-05 マージ）
3. **データ移行エントリ**（§6）。2 の上に積む。dev で練習する。**切り替えまでマージしない** — ✅ #122（2026-12-05 マージ）
4. 本番の切り替え（§7。PR ではなく作業）。ここで 2 と 3 をマージする — ✅ 2026-12-05（§7.4）
5. **後片付け**（切り替えの 1 週間後）: 移行エントリ（`src/mysql-migration/` とそのテスト、build-push の `paths` の行を含む）と MySQL のドライバ・dev の `database-mysql`・本番の env の `MYSQL_*` を外す。§6.5・§8.2 のテストの記述も外す。
   ほかの章（[02](./02-architecture.md)・[03](./03-data-model.md)・[04](./04-voting.md)・[05](./05-analysis.md)・[07](./07-api.md)）の MySQL の記述は 2 で書き換える

- `server-rs/` は凍結（[02](./02-architecture.md) §7）。MySQL 版のまま触らず、Postgres には追随しない（[02](./02-architecture.md) §7 に書いた）

## 10. 未決

- 本番の `PG_POOL_MAX` と、同居先の `max_connections` の配分（§2.1。所有者と決める）
- 切り替えの日時と段取り（§7。所有者と決める）

### 10.1 移行本体で決めたこと（2026-12-04）

- デッドロックの再実行（`isDeadlock`）は消した（§5.1）
- better-auth は ID を JS 側で振る。DB の既定値は保険として残す（§3.2）
- DATABASE とロールの用意は TS のエントリ `provision` にし、dev・テスト・本番で同じコードを通す（§2.1）
- テストは本番と同じ provision・migrator で用意し、server ロールで動かす（§8.2）
- dev の env の雛形 `server-ts/.env.development.example` を足した（[07](./07-api.md) §5 で課題になっていた）
- ⚠ seed（`addTestData.ts`）はトランザクションの中で `db` を使っていた。プールの上限が 1 の接続では、トランザクションが接続を握ったまま
  中の `db.insert` が空きを待ち続けて止まった（MySQL の頃は単一の接続で、同じ接続の上で流れていた）。`tx` を使うように直した。
  **トランザクションの中では必ず `tx` を使う**
