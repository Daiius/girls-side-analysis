# 03. データモデル

本章は DB スキーマ（Postgres 18 / Drizzle）を定める。**本章がスキーマの原典**であり、
実装 [`server-ts/src/db/schema.ts`](../server-ts/src/db/schema.ts) は本章に従う（食い違えば本章が正しい）。
ドメイン定義は [01](./01-domain.md)、書き込み規則は [04](./04-voting.md)、集計は [05](./05-analysis.md) を参照。

> 2026-12 に MySQL 8.4 から移した。移行の設計・型の対応・切り替えの記録は [10](./10-postgres.md)。
> 表名は小文字の snake_case（TS 側の名前は `characters` / `votes` / `latestVotes` / `dailyOshiCount` / `userStatesMaster` / `userStates` / `user`）。

---

## 1. テーブル一覧

| テーブル | 役割 | 書き込み主体 |
|---|---|---|
| `characters` | キャラクターマスタ（61 件）。公式順 `(series, sort)` の定義元 | seed / マイグレーションのみ |
| `votes` | **投票履歴の不変ログ**（日単位） | 投票時（当日分を置換） |
| `latest_votes` | **ユーザーごとの現在の推し set** | 投票時（per-user で全置換） |
| `daily_oshi_count` | **過去日の pair 集計 snapshot** | 夜間 cron / 手動 backfill |
| `user_states_master` | プレイ状態の選択肢マスタ（3 件） | seed |
| `user_states` | ユーザー × シリーズ × 日 のプレイ状態 | 投票時（upsert） |
| `users` / `session` / `account` / `verification` | better-auth 管理の認証テーブル（`users` は better-auth のモデル名 `user`） | better-auth |

本章の以下の節では、読みやすさのため表を `Votes` / `LatestVotes` / `DailyOshiCount` のような概念の名前で呼ぶことがある。
DB の上の名前は上の表のとおり。

## 2. 3 テーブル設計（Votes / LatestVotes / DailyOshiCount）

このアプリは **read >> write**（閲覧は常時、投票は稀）である。にもかかわらず旧実装は
「毎 read で `Votes` 全体を走査して各ユーザーの最新投票を計算し直す」構造で、トップページは
**全 61 キャラ × その重いクエリ**、キャラページは **30 日分 × 同クエリ**を走らせていた。

これを役割分担で解いたのが現行の 3 テーブル構成である（経緯: [`docs/vote-aggregation-redesign.md`](../docs/vote-aggregation-redesign.md)）。

| 判断 | 理由 |
|---|---|
| 履歴（`Votes`）と現在状態（`LatestVotes`）を分ける | 現在状態を毎 read で計算するのが無駄。write 時に 1 回書けばよい |
| `LatestVotes` は **pair 形にせず per-user の推し set** で持つ | 将来 triple / n-tuple 分析を入れてもスキーマ変更が要らない |
| `DailyOshiCount` は**過去日のみ**（今日を含めない） | 今日分は `LatestVotes` の self-join で十分軽い。書き込み負荷を最小化 |
| 集計元は `LatestVotes` ではなく **`Votes` の as-of 参照** | 過去日の backfill・再計算を同じ関数でできる（[05](./05-analysis.md) §2） |
| Redis 等のキャッシュ層を持たない | `LatestVotes` は小さく、DB の集計で足りる。後から追加できる |
| 書き込みはユーザー単位の advisory lock で直列化する | per-user の DELETE+INSERT。Postgres には gap lock が無いので、まだ無い行への同時の書き込みを明示的に順番待ちさせる（[10](./10-postgres.md) §5.1。MySQL の頃は InnoDB のロックに頼っていた） |

**read パスの対応表**:

| 表示 | データ源 |
|---|---|
| 自分の投票（プロフィール） | `LatestVotes` を直引き |
| 今日の pair 集計 | `LatestVotes` の self-join |
| 過去 29 日の pair 集計 | `DailyOshiCount` を SELECT |
| 将来の higher-order 分析（今日） | `LatestVotes` を多段 self-join |
| 将来の higher-order 分析（過去） | `Votes` の ad-hoc 集計（遅くてよい） |

## 3. テーブル定義

### 3.1 `Characters`

| カラム | 型 | 備考 |
|---|---|---|
| `series` | smallint NOT NULL CHECK `>= 1` | 1〜4 |
| `sort` | smallint NOT NULL CHECK `>= 1` | シリーズ内の公式順（1 始まり） |
| `name` | varchar(20) NOT NULL UNIQUE CHECK `<> ''` | **ドメイン識別子**。他テーブルの FK 参照先 |
| `reading` | varchar(40) NOT NULL CHECK `<> ''` | ひらがな読み（検索用）。MySQL の頃の後付けの既定値 `''` は外した |

- PK: `(series, sort)`。`name` は UNIQUE（FK 参照先として必要）。
- 名前の比較は**完全一致**（DATABASE の locale は `C.UTF-8`。大文字小文字・かなの揺れを同一視しない。[10](./10-postgres.md) §3.3）。
- 全テーブルの FK は `ON UPDATE CASCADE, ON DELETE RESTRICT`。**キャラの改名には追随し、削除は拒否する**。

### 3.2 `Votes`（投票履歴の不変ログ）

| カラム | 型 | 備考 |
|---|---|---|
| `twitter_id` | varchar(32) NOT NULL CHECK `<> ''` | X のユーザー ID（`users.twitter_id`。[06](./06-auth-and-privacy.md) §2） |
| `voted_date` | date NOT NULL | JST の `'YYYY-MM-DD'`（§4） |
| `character_name` | varchar(20) NOT NULL → `characters.name` | |
| `level` | smallint NOT NULL CHECK `>= 0` | 順位（0 始まり。[01](./01-domain.md) §2.1） |

- PK: `(twitter_id, voted_date, character_name)` — **「1 ユーザー・1 日・1 キャラ」に 1 行**。
- 追加インデックスは持たない。PK が必要なクエリをすべてカバーする。
- 同日の再投票は当日分を DELETE してから INSERT する（[04](./04-voting.md) §2）。

### 3.3 `LatestVotes`（現在の推し set）

| カラム | 型 | 備考 |
|---|---|---|
| `twitter_id` | varchar(32) NOT NULL CHECK `<> ''` | |
| `voted_date` | date NOT NULL | この set が確定した日 |
| `character_name` | varchar(20) NOT NULL → `characters.name` | |
| `level` | smallint NOT NULL CHECK `>= 0` | |

- PK: `(twitter_id, character_name)` / index: `latest_votes_character_name_idx(character_name)`。
- **`Votes` の派生であり、真実は `Votes` にある**。壊れた場合は各ユーザーの `MAX(voted_date)` の行から再構築できる。

### 3.4 `DailyOshiCount`（過去日の pair 集計）

| カラム | 型 | 備考 |
|---|---|---|
| `snapshot_date` | date NOT NULL | **その日の終了時点**の集計 |
| `oshi` | varchar(20) NOT NULL → `characters.name` | |
| `related_chara` | varchar(20) NOT NULL → `characters.name` | `oshi` と異なる（CHECK `oshi <> related_chara`） |
| `count` | integer NOT NULL CHECK `>= 1` | 「`oshi` を推す人のうち `related_chara` も推す人数」 |

- PK: `(snapshot_date, oshi, related_chara)` / index: `daily_oshi_count_oshi_date_idx(oshi, snapshot_date)`。
- **今日の行は存在しない**（read 時に `LatestVotes` から計算する）。
- 同一日の再集計は **その日の行を DELETE してから INSERT**（冪等）。同じ日付の集計どうしは日付単位の advisory lock で直列化する（[10](./10-postgres.md) §5.1）。

### 3.5 `UserStatesMaster` / `UserStates`

`user_states_master`: `state` varchar(20) PK / `sort` smallint NOT NULL CHECK `>= 0`（値は [01](./01-domain.md) §4）。

`user_states`:

| カラム | 型 | 備考 |
|---|---|---|
| `twitter_id` | varchar(32) NOT NULL CHECK `<> ''` | MySQL の頃は varchar(20) だった。移行で他の表にそろえた（[10](./10-postgres.md) §3.4） |
| `recorded_date` | date NOT NULL | JST |
| `series` | smallint NOT NULL CHECK `>= 1` | 妥当な値は `characters` の DISTINCT `series`（現在 1〜4）。FK は無いので**アプリ側で検証する**（[04](./04-voting.md) §4.2）。上限は付けない（GS5） |
| `status` | varchar(20) NOT NULL → `user_states_master.state` | |

- PK: `(twitter_id, recorded_date, series)`。
- **補完により行の集合が日をまたいでも変わらない**ので（[04](./04-voting.md) §3.1）、同日再申告は
  DELETE+INSERT ではなく `INSERT ... ON CONFLICT (PK) DO UPDATE`（status のみ）で吸収する。
- ⚠️ 補完は read-modify-write なので、書き込みはユーザー単位の advisory lock を先頭で取る
  トランザクションで行う（[04](./04-voting.md) §3.1）。
- 「現在の状態」テーブル（`LatestUserStates` 相当）は**作らない**。更新頻度が低く `MAX(recorded_date)` で十分軽い。

### 3.6 認証テーブル（better-auth）

`users` / `session` / `account` / `verification`。`@better-auth/cli` 生成の雛形を `schema.ts` に同居させている。

- 表 `user` は Postgres の予約語なので `users` にした。better-auth には `user.modelName: 'users'` で伝える（[10](./10-postgres.md) §3.1）。
- 日時は `timestamptz(3)`。ID は better-auth が JS 側で振る 32 文字の文字列（2026-12-04 に dev で確認）。
  ID 列の既定値 `gen_random_uuid()::text` は、DB に任せる構成になったときの保険で、今は使われない（[10](./10-postgres.md) §3.2）。
- `users.twitter_id` varchar(32) UNIQUE — **better-auth の `additionalFields` で足した独自カラム**。
  `account` 作成後フックで、`providerId === 'twitter'` の `accountId` を書き戻す。
- `user.email` は NOT NULL UNIQUE。X から email が取れない場合は `${username ?? id}@twitter.local` を充てる。
- 詳細は [06](./06-auth-and-privacy.md)。

## 4. 日付とタイムゾーン

- 日付列はすべて **`DATE` 型 + Drizzle `mode: 'string'`**。アプリは `'YYYY-MM-DD'` 文字列としてのみ扱う。
  `TIMESTAMP` を避けるのは、**ドライバとプロセスの TZ 解釈を設計から排除する**ため。
  （node-postgres は既定で `date` を `Date` にするが、drizzle の `mode: 'string'` で文字列のまま返る。テストで確かめている）
- 「今日」「昨日」「30 日窓の境界」はすべて **luxon で `setZone('Asia/Tokyo')` を明示**して求める。
- 旧スキーマは `voted_time TIMESTAMP` / `recorded_time TIMESTAMP`（UTC）だった。
  `DATE`(JST) への移行は `CONVERT_TZ` で行い、同日重複は最新の 1 行を残して削除した
  （`server-ts/migrations/001_vote_aggregation_redesign.sql`。Postgres への移行で作業ツリーから消した。git の履歴に残る）。

## 5. マイグレーション運用

| 用途 | コマンド | 対象 |
|---|---|---|
| DATABASE とロールの用意 | `pnpm db:provision`（本番はイメージ同梱の `provision.js`。superuser で。冪等） | 管理ロール・server ロール・DATABASE・権限（[10](./10-postgres.md) §2.1） |
| **本番・テスト** | `pnpm db:generate` で生成 → `db:migrate`（本番は**イメージ同梱の `migrate.js`** を使い捨てコンテナで。[02](./02-architecture.md) §6.3） | `server-ts/drizzle/*` にバージョン管理。管理ロールで流す |
| dev の使い捨て DB | `pnpm db:push`（`drizzle-kit push --force`） | 履歴を残さず強制同期。テストと本番では使わない |

- **Postgres は DDL もトランザクションに入る。** 途中で失敗したマイグレーションは丸ごと戻る（MySQL は 1 文ごとに暗黙のコミットだった）。
- テストは `push` ではなく migrator で当てる（本番に流す SQL そのものを検査するため。[05](./05-analysis.md) §7）。
- `drizzle/` の現在の内容:
  1. `20261204141848_postgres` — 全テーブルの CREATE（Postgres の 0000）
  - MySQL の頃の 3 世代（`complex_wild_child` / `same_sleeper` / `backfill_readings`）と、既存 DB を管理下に載せる `db:baseline`、
    generate 導入前に手で流した `migrations/001_*.sql` は、移行で作業ツリーから消した（git の履歴に残る）。
    Postgres の DB は空から 0000 で作り、データはデータ移行（[10](./10-postgres.md) §6）で運ぶ。
  - 採番は **drizzle-kit 1.0 系のタイムスタンプ形式**（`0000_` のような連番は付かない）。適用順は名前の昇順。

### 5.1 マイグレーションは**フォルダごと**コミットする

**`drizzle/<name>/` には `snapshot.json` と `migration.sql` の 2 つが要る。両方をコミットする。**

- ⚠️ **`migration.sql` が無いフォルダを migrator は黙って読み飛ばす**
  （`readMigrationFiles` が `existsSync` で filter する）。
  結果、`db:migrate` は**何も流さずに成功メッセージを出す**。
- 実際に踏んだ（MySQL の頃）: ルート `.gitignore` の `*.sql`（DB ダンプ避け）が生成 SQL まで巻き込み、
  `snapshot.json` だけが入った状態で 3 世代分がコミットされていた。
  `.gitignore` に `!server-ts/drizzle/**/*.sql` の除外解除を置いてある。**消さないこと**。
- 検算は「テーブルが実際にできたか」で行う。**成功メッセージは根拠にならない**。
  空 DB に `db:migrate` → `drizzle-kit push --explain`（流さずに差分だけ出す）が `No changes detected` を返せばスキーマ一致
  （2026-12-04 に Postgres の 0000 で確認）。

#### `__drizzle_migrations.hash` は `migration.sql` の sha256 そのもの

**適用済み DB の記録と、手元のファイルの `sha256sum` を突き合わせられる。**
migrator は `crypto.createHash('sha256').update(<ファイル全文>)` で計算しているため、
`sha256sum migration.sql`（macOS は `shasum -a 256`）の値がそのまま入る。
Postgres では記録の表は `drizzle` スキーマにある（`drizzle.__drizzle_migrations`）。

- 用途: 「このファイルは本当にその DB に流れたものか」を **DB に書き込まずに検証できる**。
- ⚠️ **適用判定に使われるのは `name` だけ**。hash が違っても再実行はされないし、警告も出ない。**hash は人間が検証するための材料**。

### 5.2 権限（ロールは 2 つ）

- **管理ロール**（DATABASE の所有者）が DDL を流し、**server ロール**（常駐の server）は DML だけを持つ（[10](./10-postgres.md) §2）。
- server ロールの権限は **default privileges** で付く（「管理ロールが今後作る表には server ロールの DML を付ける」と provision が先に宣言する）。
  **新しい表を足しても GRANT は要らない**。MySQL の頃の「新テーブルを足したら GRANT を忘れずに。忘れると本番だけ errno 1142」は無くなった。
  - ⚠️ ただし default privileges が効くのは**管理ロールが作った表だけ**。別のロール（superuser など）で表を作ると server ロールから見えない。
    DDL は必ず `migrate.js`（管理ロール）で流す。
- テストも server ロールで動く（[05](./05-analysis.md) §7）ので、権限の付け忘れはテストで落ちる。

## 6. 既知のスキーマ上の負債

- ~~`UserStates.twitter_id` だけ varchar(20)~~ → Postgres への移行で varchar(32) にそろえた（[10](./10-postgres.md) §3.4）。
- 投票のキーが `user.id` ではなく **`twitter_id`** である。`user.twitter_id` が UNIQUE なので整合はするが、
  X 以外の認証プロバイダを足すと破綻する。移行は独立タスク（[09](./09-roadmap.md) §2）。
- `level` の DB 制約は下限（`>= 0`）だけ。重複・非連続は防いでいない（同順位を将来許すため。[04](./04-voting.md) §4）。

## 7. パフォーマンス原則

- 規模感: ユーザー数は数百〜、キャラ 61、pair は最大 61×60。**Postgres 18 には十分小さい**。
- **これ以上の事前集計テーブルは作らない**。`DailyOshiCount` で足りている。実測で遅いクエリが出たら初めて検討する。
- 重いのは `GET /analysis`（全 61 キャラ分の pair 集計を並列に投げる）。これは **ISR で 1 日 1 回**しか呼ばれない前提で許容している（[08](./08-frontend.md) §2）。
