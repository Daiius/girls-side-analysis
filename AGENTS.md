# AGENTS.md

GS シリーズファン向けの「推し投票・組み合わせ分析」Web アプリ。
**仕様の正典は [`prd/`](./prd/)**（下表）。実装レビュー・仕様判断はここを基準に行う。
背景・設計の経緯・試行錯誤の記録は [README.md](./README.md) と [docs/](./docs/) を参照（このファイルでは繰り返さない）。

## ⚠ main に入ると server-ts は数分で本番に出る（マージの前に必ず読む）

> ✅ **状態: 本番の追従は有効（2026-11-19 に有効化）**。有効化の直後に、本番が main のイメージへ入れ替わり、版の口が main のコミットを返すことを確かめた。

- **server-ts は、main にマージされると数分で本番に出る。** main への push で server-ts のイメージがビルドされ
  （[`build-push.yml`](./.github/workflows/build-push.yml)。`paths` に当たる変更のとき）、
  本番の VPS がレジストリの `latest` を数分おきに見て、変わっていれば自動で入れ替える。
  **「マージしても本番には出ない」と考えない。** 出したくない変更は main に入れない。
- 対象は server-ts だけ。**next（ホスティング事業者の側でビルド・配信）と server-rs（凍結）は対象外**。
- 🔒 **次の PR は、マージの前に所有者と段取りを決める。エージェントは勝手にマージしない。**
  - マイグレーション（`server-ts/src/db/schema.ts` の変更と `server-ts/drizzle/` の追加）を伴う
  - 環境変数の追加・変更を伴う（本番の env は所有者が置く。[prd/07](./prd/07-api.md) §5）
  - デプロイの前後に手作業（`db:backfill` のようなデータの後処理など）が要る
- マイグレーションは**古い server-ts でも動く形（足すだけ）**にし、**先に本番へ流してからマージする**。
  マージすると新しい server-ts が先に出るため、順序が逆だと新しい server-ts が古いスキーマの上で動く。
  切り戻したときも、戻した server-ts が新しいスキーマの上で動けるようにしておく。
- 本番の版は `GET /version` の `commit` で確かめる（[prd/07](./prd/07-api.md) §2.2）。
  **おかしいときの戻し方（VPS での切り戻し）は所有者の作業。エージェントは VPS に触らない。**
- server-ts は停止の合図（SIGTERM / SIGINT）で処理中のリクエストを返し切ってから終了する（上限 7.5 秒。停止の猶予 10 秒に収める）。
  夜間の集計の cron は合図のあと新しく始まらないが、走っている最中の集計は切れる。closer を足す・上限を変えるときは
  [prd/02](./prd/02-architecture.md) §6.5 と `server-ts/src/lib/graceful-shutdown.ts` の JSDoc を読む。
- 詳細は [prd/02](./prd/02-architecture.md) §6.4。デプロイの仕組みの設計は、所有者の非公開のリポジトリにある。

## 仕様（PRD）

| 文書 | 内容 |
|---|---|
| [prd/README.md](./prd/README.md) | 目的 / スコープ / アーキ概観 / 索引・使い方 |
| [prd/01-domain.md](./prd/01-domain.md) | ドメイン事実（キャラ / 推し・順位・組み合わせ / プレイ状態 / 日の定義） |
| [prd/02-architecture.md](./prd/02-architecture.md) | 技術スタック / monorepo / 開発環境 / 依存ポリシー / デプロイ（server-ts は main で自動。§6.4） |
| [prd/03-data-model.md](./prd/03-data-model.md) | DB スキーマ / 3 テーブル設計 / 日付と TZ / マイグレーション運用 |
| [prd/04-voting.md](./prd/04-voting.md) | 投票の入力仕様・書き込み規則・差分判定・認可 |
| [prd/05-analysis.md](./prd/05-analysis.md) | pair 集計 / 夜間 cron / 時系列 / 決定性ルール |
| [prd/06-auth-and-privacy.md](./prd/06-auth-and-privacy.md) | better-auth / X OAuth / owner 境界 / 公開範囲 |
| [prd/07-api.md](./prd/07-api.md) | API 契約（エンドポイント・認証レイヤ・RPC 型共有） |
| [prd/08-frontend.md](./prd/08-frontend.md) | ページ / ISR とキャッシュ / UI / SEO・a11y |
| [prd/09-roadmap.md](./prd/09-roadmap.md) | 着手する不備 / 次の機能追加 / 将来案 / 決着済みの論点 |
| [prd/10-postgres.md](./prd/10-postgres.md) | MySQL → Postgres 18 への移行の設計・切り替えの手順・状態 |
| [prd/appendix-characters.md](./prd/appendix-characters.md) | 付録 A: キャラクター一覧（名簿の原典）と変更手順 |

> **PRD が原典**。実装（`schema.ts` / `app.ts` / `charactersMaster.ts` など）は PRD に従う。
> 仕様変更を伴う PR は、該当章の更新を同じ PR に含める。
> PRD が実装より古い・誤っていると分かったら、PRD を直す（実装を黙って正とみなさない）。

## 構成（pnpm monorepo）

- `next/` — Next.js フロントエンド（App Router / React / chart.js / dnd-kit / better-auth）
- `server-ts/` — API サーバ（Hono + Drizzle ORM + Postgres、node-cron で定期集計）。`next` は Hono RPC で `@daiius/girls-side-analysis-server-ts/client` を型付き import する
- `server-rs/` — Rust（axum + sea-orm）製サーバ。pnpm workspace / 開発用 compose には含まれない別実装（凍結。DB は MySQL 版のまま）
- 共通依存は `pnpm-workspace.yaml` の `catalog:` で一元管理（各 `package.json` は `catalog:` を参照）

## 開発

ルートの `package.json` scripts は docker compose 経由で動く。基本はルートから操作する:

- `pnpm dev` — `docker compose up --watch --build` で全サービス起動＋ソース同期（next:3000 / server-ts:4000。**DB はホストに publish しない**）
- `pnpm stop` / `pnpm down`
- `pnpm db:provision` — DATABASE とロール（管理ロール・server ロール）を用意する（superuser。冪等。`--check` で現状表示のみ）。dev の初回は `db:provision` → `db:migrate` → `db:seed`
- `pnpm db:push` — dev 用に `drizzle-kit push` でスキーマ強制同期（履歴を残さない使い捨て DB 向け。テストと本番は使わない）
- `pnpm db:migrate` — バージョン管理マイグレーション（`server-ts/drizzle/*`）を管理ロールで適用
- `pnpm db:seed` — テストデータ投入
- `pnpm test` — server-ts の vitest を実行（実 Postgres に対する統合テスト。本番と同じ provision・migrator で `<DB>_test` を作り、server ロールで動く）
- `pnpm lint` — biome（リンターのみ）。設定は `biome.jsonc`
- `pnpm typecheck` — 両パッケージの `tsc --noEmit`（next 側は `next typegen` を伴う）

CI（`.github/workflows/ci.yml`）は **lint / typecheck / test の 3 ジョブ**を PR と main への push で回す。
Postgres は GitHub Actions の `services: postgres:18-alpine` で立てる（compose ファイルは増やしていない）。
構成の根拠は [prd/02-architecture.md](./prd/02-architecture.md) §6.2。

個別パッケージ内では `pnpm <script>`（next: `dev`/`build`/`start`、server-ts: `dev`/`build`/`test`/`db:*` など）。

## 前提・規約

- パッケージマネージャは pnpm 固定（`packageManager` 参照）。npm/yarn は使わない
- DB は Postgres 18（2026-12 に MySQL 8.4 から移した。[prd/10](./prd/10-postgres.md)）。スキーマは `server-ts/src/db/schema.ts`（Drizzle。表名は小文字の snake_case）
  - ロールは 2 つ: **管理ロール**（DDL。`migrate.js` だけ）と **server ロール**（DML のみ。常駐の server）。env は `PG_*`（[prd/07](./prd/07-api.md) §5）。**superuser と管理ロールの資格情報は常駐の server の env に置かない**
  - 本番マイグレーションは drizzle-kit の generate/migrate 方式（`server-ts/drizzle/` にバージョン管理、`db:generate` で生成）。**適用は本番イメージに同梱した `migrate.js` を使い捨てコンテナで実行する**（`docker run --rm --network <DB に届く network> --env-file <env> <image> migrate.js`。**`--network` を落とすと DB のホスト名を解決できない**。[prd/02](./prd/02-architecture.md) §6.3）
  - ⚠️ `drizzle/<name>/` は `snapshot.json` と `migration.sql` の**両方をコミットする**。SQL が無いフォルダを migrator は黙って読み飛ばし、「何も流さずに成功」する（[prd/03](./prd/03-data-model.md) §5.1）
  - 新しい表を足しても GRANT は要らない（default privileges。[prd/03](./prd/03-data-model.md) §5.2）。ただし DDL は必ず管理ロールで流す
  - 同じユーザー・同じ日付の DELETE + INSERT は **advisory lock で直列化する**（`server-ts/src/lib/locks.ts`。Postgres には gap lock が無い。[prd/10](./prd/10-postgres.md) §5.1）。書き込みの口を足すときは同じロックを取る
  - ⚠️ node-postgres は `count(*)` などの bigint を**文字列で返す**。`sql` の断片で集計を取るときは `.mapWith(Number)` を通す
  - dev の使い捨て DB は `db:push`（強制同期）でもよい。テストと本番は migrator で当てる
- サプライチェーン対策で `minimumReleaseAge`（公開 3 日未満の新バージョンは不採用）を設定済み。lockfile は尊重する
- Lint は **biome のリンターのみ**（`biome.jsonc`）。**フォーマッタと assist は意図的に無効**にしてある
  - 既存コードの整形方針が next（セミコロンあり）と server-ts（なし）で揃っておらず、
    フォーマッタを有効にすると全 63 ファイル・約 1,400 行が書き換わるため。整形は各自の裁量に委ねる
  - `noNonNullAssertion` と `noArrayIndexKey` は off。理由は `biome.jsonc` のコメント参照
  - 個別に抑制するときは `// biome-ignore lint/<group>/<rule>: 理由` を**1 行で**書く
    （複数行に折り返すと 1 行目しか読まれず効かない）
  - ⚠️ **`--error-on-warnings` は必須**。biome は warning だけなら exit 0 を返すので、
    付けないと未使用 import 等が CI をすり抜ける。`pnpm lint` と CI の両方に入れてある
  - **自動修正のスクリプトは用意していない**。ホストに `node_modules` を置かない構成のため、
    コンテナから書き戻す形になるが、**ファイルの所有者が Docker の rootless / rootful で逆になる**
    （rootless はコンテナ内 root、rootful はホストと同じ uid を指定する必要がある）。
    環境依存のスクリプトを置くより、エディタの Biome 拡張を使うか、自分の環境に合わせて
    `biome lint --write` を直接叩く
- 認証は better-auth の session ベース。JWT と DB session の併用はしない
- env ファイル（`next/.env.*` / `server-ts/.env.*`）は gitignore 済み・コミットしない

## 注意点（gotcha）

- 日本語（非 ASCII）のルートパスがあり、Next.js のキャッシュ／revalidate 周りで挙動が素直でない箇所がある（README の開発記録参照）
- dev では next / server が同一 Docker イメージ `girls-side-analysis-dev` を共有。bind mount ではなく compose watch の sync で同期する（`compose.yaml` のコメント参照）

## 個人用ローカルメモ

作業開始時に `.claude/local/CLAUDE.md` が存在する場合は読む。
このファイルは git 管理外の個人用メモであり、内容をコミット・要約公開・ログ転記しない。
存在しない環境では無視する。

## コミット・PR

- public リポジトリ。シークレット・PII・本番インフラの内部手順はコミットに含めない
- **マージは merge commit で行う**（squash / rebase は使わない）。`gh pr merge <PR> --merge`
  - PR 内のコミットを個別に残し、`Merge pull request #NN from ...` で PR 単位の区切りを履歴に刻む
  - **マージ済みブランチは削除しない**（`--delete-branch` を付けない）
