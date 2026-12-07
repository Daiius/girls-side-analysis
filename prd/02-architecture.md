# 02. アーキテクチャ

本章は技術構成・パッケージ分割・開発環境・依存ポリシー・デプロイ姿勢を定める。
データモデルは [03](./03-data-model.md)、API 契約は [07](./07-api.md)、フロント詳細は [08](./08-frontend.md) に委ねる。

---

## 1. 全体像

- **pnpm monorepo**（`pnpm-workspace.yaml` の packages は `next` と `server-ts` のみ）。
- **フロント（`next`）と API（`server-ts`）は別々の環境にデプロイされ、別オリジンで動く。**
  これが CORS・cookie ドメイン共有・API キー配置の設計を規定する（[06](./06-auth-and-privacy.md) §3）。
  DB は API と同じ環境の Postgres 18（所有者の VPS の Postgres に、別の DATABASE・別のロールで同居。[10](./10-postgres.md) §2）。
- `next` は `server-ts` を **Hono RPC の型として import** する。API の形が変われば型エラーで即座に検出される。

```
 フロント環境                         API 環境
┌──────────────┐                   ┌──────────────────────────┐
│  next        │ ──Bearer API_KEY─→ │ server-ts (Hono)         │
│  App Router  │   + cookie 転送    │  ├ better-auth handler   │
│  ISR / SSR   │ ←── JSON ────────  │  └ node-cron 00:01 JST   │
└──────────────┘                   └──────────┬───────────────┘
        ▲                                     │ Drizzle (node-postgres)
        │ ブラウザは /api/auth/* のみ           ▼
        │ API サーバへ直接（cross-origin）  Postgres 18
```

> デプロイ先の具体名・ドメイン・接続情報は**公開リポジトリに書かない**（§6）。

## 2. 技術スタック

| 領域 | 採用 | 備考 |
|---|---|---|
| 言語 | TypeScript（ESM） | 両パッケージとも `"type": "module"` |
| DB | **Postgres 18** | 2026-12 に MySQL 8.4 から移した（[10](./10-postgres.md)） |
| ORM | **Drizzle ORM 1.0.0-rc.3** | `drizzle-kit` も同 rc に **exact pin**（catalog 外） |
| API | **Hono 4 + @hono/node-server** | `hono/client` の `hc` で型付き RPC |
| 入力検証 | **zod v4**（`zod/v4` サブパス）+ `@hono/zod-validator` | |
| 認証 | **better-auth**（X/Twitter OAuth のみ） | [06](./06-auth-and-privacy.md) |
| フロント | **Next.js 16 (App Router) + React 19** | ISR + Server Actions |
| スタイル | **Tailwind CSS v4**（CSS ファースト） | `daisyUI は不使用`。UI プリミティブは Headless UI + Heroicons |
| 可視化 | **chart.js 4** | 折れ線のみ。必要モジュールだけ個別 register |
| D&D | **dnd-kit** | 推しの順位付け |
| 日時 | **luxon** | TZ は常に `Asia/Tokyo` を明示 |
| バッチ | **node-cron 4**（in-process） | 型同梱のため `@types/node-cron` 不要 |
| テスト | **Vitest 4**（server-ts のみ） | 実 Postgres に対する統合テスト（[05](./05-analysis.md) §7） |
| パッケージ管理 | **pnpm 12**（workspace + catalog） | `packageManager` で固定。npm/yarn は使わない |
| 開発環境 | **docker compose watch** | bind mount を使わない |
| Lint | **Biome 2**（**リンターのみ**。フォーマッタは無効） | 設定は `biome.jsonc`。§6.1 |

## 3. パッケージ構成

```
next/        # Next.js フロントエンド
server-ts/   # Hono API + 集計 cron
server-rs/   # Rust(axum + sea-orm) の別実装。workspace / compose の外（§7）
```

### 3.1 依存方向と型共有

- `next` は `server-ts` を **devDependency の `workspace:*`** で参照する（実行時依存ではない）。
- `server-ts/package.json` の `exports` は **TypeScript ソースを直接公開**する:

| サブパス | 実体 | 用途 |
|---|---|---|
| `.` | `src/app.ts` | `AppType`（RPC 型）。server 自身のエントリでもある |
| `./client` | `src/client.ts` | **副作用なしの型専用エントリ**。`AppType` と `hc` だけを再エクスポート |

- `next` は必ず **`@daiius/girls-side-analysis-server-ts/client`** から import する。
  ルートエントリ（`src/app.ts`）を踏むと **better-auth の初期化と `process.env` 必須チェックがフロント側で評価されてしまう**ため。
- 依存は一方向（`next → server-ts`）。`server-ts` は `next` を知らない。

## 4. 開発環境（docker compose watch）

- `compose.yaml` が `nextjs`（:3000）/ `server`（:4000 → コンテナ内 3000）/ `database` を起動。
  - このほかに `lint` サービスがあるが、`profiles: ['tools']` 付きで `up` では起動しない（§6.1）。
  - **`database`（`postgres:18-alpine`）はホストに publish しない。** compose ネットワーク内で `database:5432` に届けば十分で、
    `pnpm db:*` もすべて `docker compose exec server` 経由で動く。覗きたいときは
    `docker compose exec database psql -U postgres -d <DB>`、または gitignore 済みの `compose.override.yaml` で一時的に publish する。
  - env は `server-ts/.env.development`（雛形は `server-ts/.env.development.example`）。`server` と `database` の両方が読む。
- **`nextjs` と `server` は同一イメージ `girls-side-analysis-dev` を共有**する（`Dockerfile.dev`）。
  両サービスに同じ `build` を書くのは、`pnpm-lock.yaml` 変更時の watch `rebuild` を**両方で効かせる**ため
  （`image` 共有だけだと server 側の rebuild が発火しない）。ビルド実体は片方のキャッシュヒットで済む。
- **bind mount を使わず `docker compose watch` の `sync` で同期**する。virtiofs のイベント取りこぼしを避け、HMR を安定させる。
  - `nextjs`: `./next` と **`./server-ts` も** sync（RPC 型を import するため）。
  - `server`: `./server-ts` を sync のみ（`tsx watch` が自前で再起動するので `sync+restart` は不要）。
  - `pnpm-lock.yaml` の変更でのみ `rebuild`。
- 開発 DB は named volume（`pg-data`）で永続化。DATABASE とロールの用意・スキーマ反映・seed は one-shot サービスではなく明示コマンドで行う。
  初回は `pnpm db:provision` → `pnpm db:migrate` → `pnpm db:seed` の順。

### 4.1 コマンド（ルート `package.json`。すべて compose 経由）

| コマンド | 実体 |
|---|---|
| `pnpm dev` | `docker compose up --watch --build`（**`docker compose watch` 単体は同期しかせずサービスを起動しない**） |
| `pnpm stop` / `pnpm down` | compose stop / down |
| `pnpm db:provision` | DATABASE とロールの用意（superuser。冪等。`--check` で現状を表示するだけ。本番も同じコード。[10](./10-postgres.md) §2.1） |
| `pnpm db:push` | `drizzle-kit push --force`（**dev の使い捨て DB 専用**。履歴を残さない。テストと本番は使わない） |
| `pnpm db:migrate` | `server-ts/drizzle/*` を順に適用（管理ロール。**本番とテストはこちら**） |
| `pnpm db:seed` | `addTestData.ts`（キャラ 61 件 + 状態マスタ + テスト投票 + DailyOshiCount backfill） |
| `pnpm test` | `docker compose exec server pnpm test`（Vitest） |
| `pnpm lint` | Biome（**専用の `lint` サービス**を使い捨てで起動。ホストの作業ツリーを bind mount。§6.1） |

個別パッケージ内では `pnpm <script>`（`server-ts`: `db:generate` / `db:backfill` / `build` など）。

### 4.2 リモート dev 公開（`pnpm dev:remote`）

前段プロキシ越しに、手元のブラウザから開発中の dev スタックを開くための構成。

**compose ファイルは増やさない。** 単一の `compose.yaml` を環境変数でパラメータ化し、
remote 差分は `.env.remote` に集約する（雛形 `.env.remote.example` はコミットする。実体はしない）。
`pnpm dev:remote` = `docker compose --env-file .env.remote up --watch --build`。

| 変数 | ローカル既定 | remote |
|---|---|---|
| `PUBLIC_ORIGIN` | `http://localhost:3000` | `https://<host>` |
| `NEXT_BIND` | `3000`（全 IF） | `127.0.0.1:<port>`（**唯一の外向きの口**） |
| `SERVER_BIND` | `4000`（全 IF） | `127.0.0.1:4000`（外へ出さない） |

- **`PUBLIC_ORIGIN` は 3 か所に効く。**
  1. `next.config.ts` の **`allowedDevOrigins`**。dev サーバは `/_next/*` と `/__nextjs*`
     （**HMR の WebSocket を含む**）へのクロスオリジン要求を既定で 403 にする。
     ⚠️ **これが無いと「ページは出るが HMR とクライアント遷移が壊れる」**という分かりにくい壊れ方をする
     （素のページ遷移は `Origin` を送らないので通ってしまう）。
     ⚠️ `allowedDevOrigins` が受け取るのは**オリジンではなくホスト名**（`Origin` / `Referer` の
     hostname と突き合わせる実装）。URL をそのまま渡しても一致しない。
  2. `next` の **`HOST_URL`**（`metadataBase` / canonical / sitemap / OGP / シェア文言）。
  3. `server-ts` の **`BETTER_AUTH_URL`**（better-auth の `baseURL` / `trustedOrigins`、Hono の CORS）。
- ⚠️ **`environment:` は `env_file:` より優先される。** 上記 2 つを compose の `environment:` で
  渡しているため、**dev スタックにおける公開オリジンの原典は `PUBLIC_ORIGIN`** であり
  `next/.env.development` ではない。既定値は従来のローカル値と同一なので `pnpm dev` の挙動は変わらない。
- **外向きの口は next の 1 つだけにする。** ブラウザは同一オリジンの `/api/auth/*` を叩き、
  `next.config.ts` の rewrites が `server-ts` へ転送する（§3.1 / [08](./08-frontend.md) §3.1）。
  `server` を直接公開する必要はない。
- 🚫 **認証は前段プロキシの責務**。dev サーバはソースマップも HMR もそのまま晒すので、
  `NEXT_BIND` を `0.0.0.0` にして直接ネットワークへ出さない。
  **公開ホスト名・ポート・プロキシの具体設定は公開リポに書かない**（`.env.remote` の実体と非公開の運用メモへ）。
- ⚠️ **X OAuth ログインは別途 callback URL の登録が要る。** `BETTER_AUTH_URL` が公開オリジンに
  なることで better-auth の redirect_uri も `<公開オリジン>/api/auth/callback/twitter` に変わる。
  X 側に登録されていなければログインは失敗する（**閲覧そのものには影響しない**）。

## 5. 依存ポリシー

- **pnpm `catalog:`**: 両パッケージで共有する依存（`better-auth` / `luxon` / `tsx` / `typescript` / `@types/*`）は
  `pnpm-workspace.yaml` の `catalog:` に集約し、各 `package.json` は `"catalog:"` で参照する。版ズレ事故を防ぐ。
- **`minimumReleaseAge: 4320`（3 日）**: 公開直後の悪意あるリリースを踏みにくくするサプライチェーン対策。
  lockfile は尊重する（`--frozen-lockfile` 前提）。
- **`allowBuilds`**: postinstall ビルドを許可するのは `@tailwindcss/oxide` / `esbuild` / `sharp` のみ。
  pnpm 11 以降は `strictDepBuilds` が既定で有効なので、ここに無いパッケージがビルドスクリプトを持つと install がエラーになる
  （pnpm 10 までの `onlyBuiltDependencies` は廃止され、書いても無視される）。
- **Drizzle は RC を exact pin**（`drizzle-orm` / `drizzle-kit` とも `1.0.0-rc.3`）。catalog に入れず、
  `minimumReleaseAge` の影響を受けない形で版を固定する。
- **`.env*` はコミットしない**（`.gitignore` 済み）。DB ダンプ（`*.sql` / `*.sql.gz`）も同様。
  - ⚠️ ただし **`server-ts/drizzle/**/*.sql` と `server-ts/migrations/*.sql` は除外解除してコミットする**。
    これはダンプではなくソースである（[03](./03-data-model.md) §5.1）。

## 6. ビルドとデプロイ

- `server-ts` は **esbuild で `dist/index.js` に単一バンドル**（`esbuild.config.ts`、ESM / node20 target）し、
  最小構成のコンテナイメージに置く（`Dockerfile.server.prod`）。
- **同じイメージに `dist/migrate.js` と `drizzle/` を同梱する**（§6.3）。
- イメージのビルドとレジストリへの push は、**linux/amd64 のホストならローカルで直接行ってよい**。
  タグは workflow と揃える（`:sha-<40桁フルSHA>` / `:main`）。
  ⚠️ **`:latest` は手元から push しない。workflow だけが付ける**（本番が追いかけるタグ。追従が有効なら、push した版がそのまま本番に出る。§6.4）。
  **ビルド元は、取得し直した main の先端のコミット内容に限る。作業ツリーをそのままコンテキストにしない**
  （`git archive` の展開先や clean な worktree を使う）。
  - `:main` は可変タグなので、古いコミットからビルドすると新しいイメージを上書きしてしまう。
  - Dockerfile は `server-ts/src/` と `server-ts/drizzle/` をディレクトリごと COPY する。作業ツリーに
    未追跡の `migration.sql` があると、コミットに無い SQL を含むイメージができる（§6.3）。
- `.github/workflows/build-push.yml`（**main への push**（`paths` に当たるとき）と `workflow_dispatch` の手動起動）も同じイメージを作る（§6.4）。
  ⚠️ **arm64 Mac からはこちらを使う**。エミュレートビルドは遅く、libuv の io_uring 周りでクラッシュする。
  かつて「必ず GitHub Actions で」としていたのは開発環境が arm64 Mac だったためで、amd64 のホストには当てはまらない。
- **ビルドの版をビルド引数で渡す**（`GIT_COMMIT` / `BUILD_TIME` / `GIT_DIRTY`）。イメージはそれを `ENV` に持ち、
  `GET /version` で返す（[07](./07-api.md) §2.2）。`.dockerignore` が `.git` を除くので、イメージの中では git から取れない。
  - `build-push.yml` が渡す（コミットは作ったコミット（ふつうは `github.sha`。main を選んだ手動起動では §6.4 の T）・日時は UTC・`dirty` は `false`）。
  - ローカルでビルドするときは `--build-arg` を自分で付ける。**付けなくてもビルドは通り、`"unknown"` を返すだけ**になる。
- `next` はホスティング事業者側でビルド・配信される。
- ⚠️ **本リポジトリは public である。** デプロイ先の事業者名・ドメイン・TLS / リバースプロキシ構成・接続先・
  シークレット・DB 権限付与の実手順といった**環境の具体情報は書かない**。
  必要な運用メモは gitignore 対象の `.claude/local/` に置く。

### 6.1 Lint と CI

- `build-push.yml` はイメージのビルドと push だけで、検査はしない（検査は `ci.yml`。§6.2）。
  main への push で走るのは、server-ts のイメージに効く変更のときだけ（§6.4）。
- かつて **lint は実体が無かった**。`next/package.json` の `"lint": "next lint"` は
  **Next 16 でコマンドが廃止済み**で動かず、ESLint / Biome とも依存・設定ファイルが無かった。

#### ✅ 決定（2026-08-04・2026-07-10 の決定を改訂）

**Biome を導入する。ただしリンターのみを有効にし、フォーマッタと assist は無効にする。**
設定は **`biome.jsonc`**（ルート）。CI は `.github/workflows/ci.yml` で回す（§6.2）。

- **フォーマッタを無効にする理由**: 既存コードの整形方針が **`next` はセミコロンあり /
  `server-ts` はなし**とパッケージ間で揃っておらず、単一の設定ではどちらかが必ず崩れる。
  実測では、現行スタイルに寄せた設定でも **63 / 63 ファイル・約 1,380 行**（総 4,694 行の約 29%）、
  Biome 既定設定なら **約 3,600 行（約 77%）** が書き換わる。整形は各自の裁量に委ねる。
- `assist` も無効。`organizeImports` が import 並べ替えで同規模の差分を生むため。
- **off にしたルール**: `noNonNullAssertion`（検出はすべて luxon の `toISODate()!`。
  luxon の型が `string | null` なだけで実際は非 null）/ `noArrayIndexKey`（固定文字列を
  split しただけの配列で並び替えが起きない）。理由は `biome.jsonc` のコメントにも書く。
- 個別の抑制は `// biome-ignore lint/<group>/<rule>: 理由` を **1 行で**書く
  （複数行に折り返すと 1 行目しか読まれず効かない）。
- ⚠️ **`--error-on-warnings` を必ず付ける**。Biome は **warning だけなら exit 0** を返すため、
  付けないと warning 相当のルール（未使用 import 等）が `pnpm lint` でも CI でも素通りする。
  導入時の指摘 63 件のうち **52 件が warning** だったので、これが無いと関門として機能しない。
- ⚠️ **設定ファイルは `biome.json` ではなく `biome.jsonc`**。`biome.json` はコメントが使えず、
  しかも**構文エラーでもエラーにならず既定設定にフォールバックして `.next/` のビルド生成物まで
  lint し始める**。設定を変えたら必ず検査対象ファイル数を見ること。
- **`pnpm lint` は compose の専用サービス `lint` を使い捨てで起動する**
  （`docker compose run --rm --build lint ...`）。アプリ用の `nextjs` サービスを
  再利用しないのが要点で、`lint` サービスは **`env_file` / `ports` / `depends_on` を持たない**。
  - `nextjs` は `next/.env.development` と `next/.env.local` を `env_file` で要求するが、
    これらは **gitignore 対象**。再利用すると **clone 直後の環境で lint がそもそも起動できない**。
    lint 自体はこれらの env を必要としない。
  - `profiles: ['tools']` を付けてあるので `docker compose up` では起動しない
    （`docker compose run` は対象サービスの profile を自動で有効化する）。
  - ソースは**ホストの作業ツリーを bind mount** して見る。他のルート script のような
    `docker compose exec` にしないのは、コンテナ内のソースが compose watch の
    **sync（ホスト → コンテナの一方向）**でしか更新されず、`pnpm dev` を動かしていない間は
    **コンテナ側が古い**ままで、古いコードを lint してしまうため。dev スタック停止中でも動く。
  - ⚠️ **`--build` は必須**。Biome はイメージ内の `node_modules` に入っているので、
    ブランチを取得しただけで**イメージが古いままだと `biome` が存在せず lint が失敗する**。
    Biome のバージョンを上げた時に古いリンターで検査してしまう事故も防ぐ。
    レイヤキャッシュが効くので、変更が無ければ実行時間は 2 秒弱（コールドビルドで約 40 秒）。
  - `Dockerfile.dev` が `biome.jsonc` を COPY し compose watch にも sync 規則を置いてあるのは、
    `exec` で入った場合やイメージ内で完結させたい場合のため。
- 🚫 **自動修正のスクリプトは置かない**。ホストに `node_modules` が無いためコンテナから書き戻す形になるが、
  **書き込んだファイルの所有者が Docker の rootless / rootful で逆になる**
  （rootless では**コンテナ内 root**がホストの自分にマップされ、rootful ではホストと同じ uid の指定が要る）。
  環境依存のスクリプトを公開リポジトリに置くより、エディタの Biome 拡張か、各自の環境に合わせた
  `biome lint --write` の直接実行に委ねる。

#### 改訂前の決定（2026-07-10）との差分

| 項目 | 2026-07-10 の決定 | 現在 |
|---|---|---|
| Biome のフォーマッタ | 有効（行幅 100 / セミコロンは必要時のみ / `useSortedClasses`） | **無効**（上記の実測による） |
| 設定ファイル | `biome.json` を別リポから流用 | **`biome.jsonc`**（コメントを残すため） |
| CI | `ci.yml` に **Biome + typecheck + test の 3 点セット** | 同左（`ci.yml`。§6.2） |

- 🚫 **pre-commit hook は採用しない**。ホストに `node_modules` を置かない docker 専用の
  開発形態では、hook から Biome を呼ぶのに dev スタック起動を前提にするか
  `pnpm dlx` でバージョンを二重管理するかになり、どちらも壊れやすい。
  hook は各開発者の `core.hooksPath` 設定が要り `--no-verify` ですり抜けられる。**関門は CI に置く**。
- 📌 フォーマッタを後から入れる場合は、整形のみのコミットを 1 本に切って
  その SHA を `.git-blame-ignore-revs` に登録すれば blame は汚れない（[09](./09-roadmap.md) §2.5）。

### 6.2 CI の構成（`.github/workflows/ci.yml`）

**`lint` / `typecheck` / `test` の 3 ジョブ**を pull request と main への push で回す。
3 つは互いに独立なので並列に走らせ、どれが落ちたかがチェック名で分かるようにしてある
（1 ジョブに直列で詰めない）。各ジョブは corepack + node 24 + `pnpm install --frozen-lockfile` を個別に行う。

| ジョブ | 実行内容 |
|---|---|
| `lint` | `pnpm exec biome lint --error-on-warnings .`（§6.1） |
| `typecheck` | `pnpm -r typecheck` |
| `test` | `server-ts` で `pnpm test`（vitest）。Postgres は `services: postgres:18-alpine` |

- **typecheck スクリプトは各パッケージが持つ**。`server-ts` は `tsc --noEmit` のみ、
  `next` は **`next typegen && tsc --noEmit`**。
  - ⚠️ `next-env.d.ts` と `.next/types/**` は **gitignore 対象**で clone 直後には存在しない。
    `tsconfig.json` がこれらを `include` しているため、生成せずに `tsc` を叩くと落ちる。
    `next typegen` は**フルビルドなしで**これらを生成するコマンドで、アプリの env を必要としない
    （`next.config.ts` は `API_URL` 未設定でも成立する）。
  - `pnpm -r` は**ワークスペースのルートを含まない**ので、CI では `next` と `server-ts` の
    2 つだけが走る。ルートの `pnpm typecheck` は docker compose 経由の開発者向けで、CI では使わない。
- **`test` ジョブは実 Postgres に対する統合テスト**（[09](./09-roadmap.md) §2.5）。
  - **compose ファイルは増やさない**。GitHub Actions の `services:` で `postgres:18-alpine` を立て、
    runner の `127.0.0.1:5432` に publish する。`PG_HOST=127.0.0.1` で `server-ts` の vitest を直接動かす。
  - `test/globalSetup.ts` は superuser で `<PG_DATABASE>_test` とロールを**本番と同じ provision** で用意し、
    管理ロールでマイグレーション（push ではなく本番に流す SQL）、server ロールで seed を流す（[05](./05-analysis.md) §7）。
  - service の資格情報は **runner 内からしか到達できない使い捨て DB のもの**で、実環境とは無関係。
    秘匿対象ではないので workflow に直書きする。
  - healthcheck は `pg_isready`。
  - `TZ: Asia/Tokyo` を job と service の両方に置く。runner の既定は UTC で、開発（`compose.yaml`）と
    実行環境が変わるのを避けるため。⚠️ ただし**「日の定義」をこれに依存させてはいけない**。
    コード側は luxon の `setZone('Asia/Tokyo')` で明示している（[01](./01-domain.md) §5）。

### 6.3 マイグレーションは本番イメージに同梱する

**`Dockerfile.server.prod` は API サーバ本体（`index.js`）に加えて、`migrate.js`・`provision.js`・`drizzle/` を持つ。**
マイグレーションは**使い捨てコンテナとして明示的に実行する**（管理ロールの env で）。

```
docker run --rm --network <DB に届く network> --env-file <env> <image> migrate.js
```

- `provision.js` は DATABASE とロールの用意（[10](./10-postgres.md) §2.1）。**superuser の資格情報で**、所有者が同じ形で流す。
  superuser と管理ロールの資格情報は、この使い捨ての実行にだけ渡し、**常駐の server の env には置かない**。

| 決定 | 理由 |
|---|---|
| **同じイメージ**に同梱する | 適用する SQL とコードのバージョンが構造的に一致する。手元のリポジトリから流す方式は、両者がずれても何も警告しない |
| **起動時の自動適用にはしない** | 失敗時の挙動と、将来インスタンスを増やしたときの競合が読めなくなる |
| **seed は同梱しない** | `addTestData.ts` は開発用（[09](./09-roadmap.md) §2.5）。本番に要らない |

- ⚠️ **`--network` は必須**。素の `docker run` は Docker 既定の bridge network に入るため、
  `PG_HOST` が別 network 上の名前（compose のサービス名など）だと**解決できずに失敗する**。
  DB を publish しないのだから、**migrate 側が DB と同じ private network に参加する**のが前提になる。
  dev の compose 環境なら `--network girls-side-analysis-network`。
- ⚠️ このイメージは **distroless（`ENTRYPOINT` が node）** なので、渡すのは**スクリプトのパスだけ**。
  `node /app/migrate.js` と書くと node 自身を引数に取って落ちる。
- ⚠️ **`drizzle/*/migration.sql` はバンドルに含まれない**（migrator が実行時に fs で読む）。
  Dockerfile で別途 COPY する。忘れても build は通り、**流しても「何も起きずに成功」する**（[03](./03-data-model.md) §5.1）。
- `migrate.js` は **cwd 相対で `./drizzle` を読む**ので `WORKDIR /app` に置く。
- これにより **DB へ「外から届く」ことを前提にしない**。`PG_PORT` は
  ローカル検証用の逃げ道として残すが、本番の通常運用では使わない。

### 6.4 server-ts は main に入ると本番に出る（タグの追従）

✅ **状態: workflow の側は実装済み、本番の追従は有効（2026-11-19 に有効化）。** 有効化の直後に、本番が main のイメージへ入れ替わり、版の口が main のコミットを返すことを確かめた。

**main にマージされた server-ts の変更は、数分で本番に出る。**

- 流れ: main への push → [`build-push.yml`](../.github/workflows/build-push.yml) が
  イメージをビルドして `sha-<40 桁>`（と `main`）で push し、そのあとの job が main に突き合わせて `latest` を動かす → 本番の VPS がレジストリの `latest` を数分おきに見て、
  変わっていれば入れ替える → VPS の側で疎通と版（`/version` の `commit` がイメージの `GIT_COMMIT` と一致するか）を
  確かめ、駄目なら前のイメージに自動で戻す。動いているが挙動がおかしいときは、所有者が VPS で手で戻す（エージェントは VPS に触らない）。
  デプロイの仕組みの設計は、所有者の非公開のリポジトリにある。
- ビルドが走るのは、`Dockerfile.server.prod` が読むものに触れた push だけ（workflow の `paths`）:
  根の `package.json` / `pnpm-lock.yaml` / `pnpm-workspace.yaml`・
  `server-ts/{package.json,tsconfig.json,esbuild.config.ts,migrate.ts,provision.ts,Dockerfile.server.prod}`・
  `server-ts/src/**`・`server-ts/drizzle/**`・根の `.dockerignore`（ビルドの文脈に入るファイルを決める）・workflow 自身。
  文書・next・server-rs・server-ts のテストや開発用スクリプト（`test/`・`addTestData.ts` など）だけの変更では、本番は入れ替わらない。
  - `next/package.json` は Dockerfile が COPY するが入れていない（`--frozen-lockfile` のためだけ。依存を変えれば `pnpm-lock.yaml` が変わる）。
- `latest` は、ビルドの job とは別の job「promote」が動かす。この job は**その回のコミットに依らず、その時点の main に突き合わせる**:
  - main を取り直し、main の先頭の workflow から `paths` の一覧を読み、main の first-parent の履歴で `paths` に当たる最後のコミット T を求める
    （merge commit なら、それ自身が T）。`latest` のイメージの `GIT_COMMIT` は、ふつう T（ビルドの入力が変わった最後のコミット）になる
  - T の SHA のタグのイメージがあれば、`latest` をそれに向ける（push 済みのイメージにあとから付ける。作り直さない。既に同じなら何もしない）。
    効く変更と文書を 1 回で push したときは先頭のコミットでしかビルドされないので、T のイメージが無ければ、T から先頭までのコミット
    （入力は T と同じ）のうちイメージのあるものに向ける（打ち切らずに全部を調べる。調べる順は回に依らず新しい方からで、どの回の job も同じ答えになる）
  - どのイメージも無ければ（T のビルドがまだ終わっていない・失敗した）何もしない。T の回が終われば、その回の job が付ける。
    T のビルドが失敗していれば `latest` は前の版のままで、Summary に「T のイメージがまだ無い」と出る。T の回を再実行すれば付く
  - 突き合わせられないとき（main を取れない・履歴が浅い・`paths` の一覧を読めない・レジストリを確かめられない）は、動かさずに失敗で終わる
  - この job は固定の group で直列に走る（判定と付与の間に、別の回の付与が割り込まない）。どの回のこの job も同じ突き合わせをするので、
    古い回の再実行でも `latest` は戻らず、待っていた回が取り消されても、生き残った回がより新しい main で同じ突き合わせをする。
    ビルドの job は並んで走ってよい（同じコミットの重複だけ直列）。main 以外の枝の回では、この job は走らない
  - `paths` の一覧は workflow の起動条件の 1 か所だけにあり、job「promote」は main の先頭のそれを読む
- main を選んだ手動起動（workflow_dispatch）は、main の先頭ではなく T を checkout して作り、T の `sha-<40 桁>` のタグを付け直す（`GIT_COMMIT` も T）。
  ベースイメージ（`node:24-bookworm-slim`・distroless の `nodejs24`。どちらも浮動のタグ）だけを新しくして作り直すための起動で、Node.js のセキュリティリリースのときに
  所有者のデプロイの仕組み（cordibis）が起動する。main の先頭を作っても job「promote」は T のタグを先に見るので、本番に届かない。
  作り直すと T のタグのダイジェストが変わるので、job「promote」が `latest` を動かし、本番が入れ替わる（中身が同じでも `BUILD_TIME` が変わるので入れ替わる）。
  T は job「promote」と同じ求め方（main の先頭の workflow の印の間の `paths`）。作ったコミットは実行の Summary に出る。
  main 以外の枝の手動起動は今までどおり、その枝の先頭を作る。
- 🔒 **順序を守るのは、マージする人とエージェント。** 仕組みの側にマイグレーションで止める関所は無い。
  - マイグレーション・環境変数の追加・手作業の後処理を伴う PR は、マージの前に所有者と段取りを決める。エージェントは勝手にマージしない。
  - マイグレーションは**古い server-ts でも動く形（足すだけ）**にし、**先に本番へ流してからマージする**。
    同梱の `migrate.js`（§6.3）で流すには、そのマイグレーションを含むイメージが先に要る。PR の枝で workflow を手動起動すれば、
    `latest` を動かさずに `sha-<40 桁>` のイメージができる。どう流すかは所有者と決める。
    ⚠️ 切り戻しで server-ts を戻しても、スキーマは戻らない。戻した server-ts が新しいスキーマで動けることが前提になる。
- 手元からのビルドで `:latest` を push しない（§6）。push した版がそのまま本番に出る。

### 6.5 server-ts の停止（処理中のリクエストを返し切ってから終了する）

入れ替えのたびに server-ts は停止の合図を受けるので、処理中のリクエストを途中で切らないようにしている
（`server-ts/src/lib/graceful-shutdown.ts`。手順・前提・対象外の理由は同じファイルの JSDoc）。

- SIGTERM / SIGINT を受けても**受け付けは止めず**、リクエストの**ハンドラと応答の書き出しの両方が 0 になり、150ms のあいだ新しく始まらないのを最大 7.5 秒**待つ
  （待つあいだに届いた新しいリクエストもふつうに処理し、それも待つ。応答の前に接続が切れても、ハンドラが終わるまで待つ）。
  そのあとで受け付けを止め、DB のプールを閉じて終了する（終了コード 0。2 回目の合図は無視）。止めた後に既存の接続から届いたリクエストは、
  アプリに渡さず 503（`Retry-After: 1`）で断る。
- 合図の時点で受け付けを止めると、待つあいだ前段のプロキシが閉じた受け口へ繋ぎに行き、新しいリクエストが 502 になる。
  そのため止めるのを待ったあとにした。古いプロセスの側で受け口が閉じている時間は closer とログの書き出しの分だけ（上限 0.5 + 0.5 = 1 秒）。
- 待ちが上限（7.5 秒）に達したときは、その時点で処理中だったリクエストは、closer で DB のプールが閉じられて失敗しうる（上限は打ち切りで、完了は保証しない）。
- 待つ上限と closer・ログの書き出しを足して 8.5 秒で、**コンテナの停止の猶予（docker の既定 10 秒）より短く**保つ。
  猶予を縮める・closer を足すときは `SHUTDOWN_TIMEOUT_MS` を見直す。本番イメージは node が PID 1 で合図を直接受ける（`CMD ["index.js"]`）のが前提。
- 前段のリバースプロキシが 1 リクエストごとに接続し、リクエストと応答をバッファリングする構成が前提。直接つないだ keep-alive・
  パイプラインの次のリクエストや、受け付けを止める瞬間に受信途中だったリクエストは取りこぼし得る（対象外）。migrate.js などの使い捨てのエントリはこの処理を通らない。
  入れ替えで、古いプロセスが止めてから新しいプロセスが待ち受けるまでの隙間に届いたリクエストは前段で 502 になり、この手順では無くせない（入れ替えの仕組みの側）。
- 夜間の集計の cron は `fetch` を通らないので、処理中としては数えない。合図のあとに新しく始まらないよう `index.ts` が別のリスナーで止める。**合図の時点で走っている集計は待たない**
- 開発（`pnpm dev` = `tsx watch`）では、ファイルの変更で再起動するとき、tsx が合図の約 5 秒後に子プロセスを強制終了する（停止を待っている間に次の変更を検知して再起動が呼ばれると、5 秒を待たずにその時点で強制終了する。OCL-0F961B8D）。処理中のリクエストが 5 秒より長くかかると、上限の 7.5 秒より先に切れる（開発だけ。本番のコンテナの停止の猶予は 10 秒。上限は本番に合わせてあり、開発向けには縮めない。OCL-30E6A415）。
  （上限の中で終わる保証が無い）。切れたときの影響と埋め直し方は [05](./05-analysis.md) §2.1。

## 7. `server-rs` の位置づけ（凍結）

- `server-rs/`（axum + sea-orm + utoipa）は **`server-ts` と同等の API を Rust で書き直す実験実装**。
- ✅ **凍結と決定（2026-07-10）**。維持はするが、**`server-ts` への追随義務を負わない**（乖離していても不具合ではない）。
- 実態: 約 540 行、ハンドラは 4 つ（`characters` / `user_state` の GET・POST / `statuses`）のみ。
  **投票・分析・集計は未実装**。最終更新は 2025-07-30 で、2026-05 の 3 テーブル再設計を反映していない。
- **pnpm workspace にも `compose.yaml` にも含まれない**。CI もテストも通っていない。
- **稼働系は `server-ts` である**。仕様の原典はこの PRD であり、`server-ts` がそれを実装する。
- DB は **MySQL 版のまま**。Postgres への移行（[10](./10-postgres.md)）には追随しない（凍結なので、動かす前提を持たない）。
