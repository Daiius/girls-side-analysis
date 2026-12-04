# 07. API 契約

`server-ts` が公開する HTTP API の仕様。**本章が API 契約の原典**であり、
実装 [`server-ts/src/app.ts`](../server-ts/src/app.ts) は本章に従う（食い違えば本章が正しい）。
認可の考え方は [06](./06-auth-and-privacy.md) §3、呼び出し側は [08](./08-frontend.md) §3。

---

## 1. 前提

- 単一の Hono インスタンス。ルートは `app.ts` にすべて定義する（ファイル分割していない）。
- 入力検証は `@hono/zod-validator` + **`zod/v4`**（`import { z } from 'zod/v4'`）。
- コンテナ内は **3000 番**で listen する（開発時にホストへ公開されるのは 4000 番）。

## 2. エンドポイント一覧

| メソッド | パス | 認証 | 入力 | 出力 |
|---|---|---|---|---|
| GET | `/characters` | API キー | — | `{series, sort, name, reading}[]`（公式順） |
| GET | `/analysis` | API キー | — | `{ [キャラ名]: { [関連キャラ名]: 票数 } }`（**全キャラ・重い**） |
| GET | `/analysis/:charaName` | API キー | param | `{ [関連キャラ名]: 票数 }` |
| GET | `/timeline/:charaName` | API キー | param | `DataSet[]`（30 日分。[05](./05-analysis.md) §3） |
| GET | `/meta/users/status-types` | API キー | — | `{state, sort}[]`（sort 昇順） |
| GET | `/users/:id` | API キー + **本人** | param | `{series, state}[]`（最新のプレイ状態） |
| POST | `/users/:id` | API キー + **本人** | `{series: number, state: string}[]` | 空ボディ 200 |
| GET | `/votes/:id` | API キー + **本人** | param | `{characterName, level}[]`（現在の推し） |
| POST | `/votes/:id` | API キー + **本人** | `{characterName: string, level: number}[]` | `{updatedCharaNames: string[]}` |
| POST | `/admin/aggregate-day` | API キー + **管理者キー** | query `date?=YYYY-MM-DD` | `{ok: true, snapshotDate}` |
| GET/POST | `/api/auth/*` | **認証対象外** | better-auth 準拠 | better-auth の応答 |
| GET | `/version` | **認証対象外** | — | `{commit, builtAt, dirty}`（ビルドの版。§2.2） |

- `:id` は **`twitter_id`**（better-auth の `user.id` ではない。[06](./06-auth-and-privacy.md) §2）。
- 例外は握って `console.error` し、**本文なしの 500** を返す（エラー詳細をクライアントに漏らさない）。
- `GET /analysis` は 61 キャラ分の pair 集計を並列に投げる。**ISR 経由でしか呼ばれない前提**（[03](./03-data-model.md) §7）。

### 2.1 書き込み系の入力検証（2026-07-10 決定 → 2026-08-05 実装完了）

**正典は [04](./04-voting.md) §4.2 の表**。ここでは API から見た形だけ示す。

スキーマは [`server-ts/src/lib/validation.ts`](../server-ts/src/lib/validation.ts) に集約してある。
**形（型・値域・重複）は zod**（`zValidator` が 400 を返す）、
**マスタに存在するか**は DB を引く必要があるためハンドラ内で検証し、
`{ error: string }` を本文に **400** を返す。

| エンドポイント | zod | DB 参照 |
|---|---|---|
| `POST /votes/:id` | 1 件以上 / `characterName` 重複なし / `level` は非負整数 0〜255 | キャラ名が `Characters` にあるか |
| `POST /users/:id` | `series` は非負整数 0〜255（**件数は要求しない**） | `series` が `Characters` の DISTINCT にあるか / `state` が `UserStatesMaster` にあるか |

- `level` の**連番性は要求しない**（同順位を許すため。[01](./01-domain.md) §2.1）。
- `POST /users/:id` は **送られた series を申告として受け取り、残りは最新値で補完**して upsert する
  （4 件必須をやめた。[04](./04-voting.md) §3.1）。空配列は no-op の 200。
- ⚠️ **例外を握って本文なし 500** を返す既定（上記）と違い、**検証失敗は 400 + `{ error }`** を返す。
  クライアントに直させるべき情報なので、ここだけは本文を出す。

### 2.2 ビルドの版（`GET /version`）

動いている server がどのコミットから作られたかを、外から確かめるための口（デプロイの確認に使う）。

- **認証なし・DB に触れない。** 返すのは `{ "commit", "builtAt", "dirty" }` だけ。
  `commit` は 40 桁の SHA、`builtAt` は ISO 8601 の UTC、`dirty` は追跡しているファイルに
  未コミットの変更がある状態でビルドしたか。
- **分からない値は文字列 `"unknown"`**（`dirty` は `false`）にし、ビルドも起動も止めない。
  短縮形の SHA や日時として読めない値も `"unknown"` にする（どのコミットか言い切れないため）。
- 値は**イメージのビルド引数**（`GIT_COMMIT` / `BUILD_TIME` / `GIT_DIRTY`）を `Dockerfile.server.prod` の
  最終ステージで `ENV` に入れたもの（[02](./02-architecture.md) §6）。起動時に 1 回読むだけ。
  開発環境（`Dockerfile.dev` と compose）は渡さないので `"unknown"` になる。
- RPC 型（§4）には含めない。Next からは呼ばない。

## 3. ミドルウェアの適用順

`app.ts` の記述順がそのまま適用順になる。**順序に意味がある**。

1. `cors()` — `/api/auth/*` のみ。`origin: BETTER_AUTH_URL`, `credentials: true`。
2. better-auth ハンドラ — `/api/auth/*` の GET/POST。**cookie で自己完結するので API キーの対象外**。
3. **`GET /version`** — ビルドの版（§2.2）。**API キー認証より前に登録する**ので、その対象にならない
   （完全一致の GET だけ。`/version/` や POST は次の API キー認証に掛かる）。
4. **API キー認証** — `'*'`。ただし `/api/auth/` で始まるパスは素通り。
   - ヘッダ無し → **401** / `Bearer <token>` の形でない → **400** / 不一致 → **401**。
   - 比較は `timingSafeEqual`（長さが違えば即 false。鍵長の漏洩は実害なしと判断）。
5. **管理者キー** — `/admin/*`。`ADMIN_API_KEY` 未設定なら警告ログのみで通過（後方互換）。
6. **`requireOwnId`** — `/votes/:id` と `/users/:id`。セッションの `twitterId` と `:id` の不一致は **403**。

## 4. RPC 型の共有

- `app.ts` の末尾で `export type AppType = typeof route` と `export { hc } from 'hono/client'`。
- Next からは必ず **`@daiius/girls-side-analysis-server-ts/client`**（= `src/client.ts`）を import する。
  こちらは `AppType` と `hc` だけを再エクスポートする**副作用のないエントリ**で、
  better-auth の初期化や `process.env` の必須チェックを引き込まない（[02](./02-architecture.md) §3.1）。
- **API の形を変えると Next 側が型エラーになる**。これが唯一の結線検査であり、契約テストの代わりを務めている。
  エンドポイントの追加・変更時は `next` の typecheck を必ず通すこと。

## 5. 環境変数（server-ts）

| 変数 | 必須 | 用途 |
|---|---|---|
| `API_KEY` | ✅（未定義なら起動時 throw） | サービス間認証の Bearer トークン |
| `ADMIN_API_KEY` | — | `/admin/*` の `X-Admin-Key`。未設定だと警告して通過 |
| `BETTER_AUTH_URL` | ✅（throw） | フロントの origin。CORS / trustedOrigins / better-auth の baseURL |
| `BETTER_AUTH_SECRET` | ✅ | better-auth のシークレット |
| `TWITTER_CLIENT_ID` / `TWITTER_CLIENT_SECRET` | ✅ | X OAuth |
| `AUTH_COOKIE_DOMAIN` | — | 設定時のみ cookie を親ドメイン共有（本番） |
| `PG_HOST` / `PG_PORT` / `PG_DATABASE` | ✅（未設定なら throw。port は既定 5432） | Postgres の接続先 |
| `PG_USER` / `PG_PASSWORD` | ✅（throw） | **server ロール**（DML のみ。常駐の server と seed） |
| `PG_POOL_MAX` | — | server のプールの上限（既定 5。同居先の `max_connections` を分け合う。[10](./10-postgres.md) §2.1） |
| `PG_ADMIN_USER` / `PG_ADMIN_PASSWORD` | `migrate.js`・テスト | **管理ロール**（DDL）。🔒 常駐の server の env には置かない |
| `PG_SUPERUSER` / `PG_SUPERUSER_PASSWORD` | `provision.js`・テスト | superuser（DATABASE とロールの用意だけ）。🔒 常駐の server の env には置かない。保守用の DATABASE は `PG_SUPERUSER_DATABASE`（既定 `postgres`） |
| `TEST_TWITTER_ID` | — | seed のユーザー ID（テストでは `testID2` に上書きされる） |
| `TZ` | 実質必須 | `Asia/Tokyo`（compose / 本番コンテナで設定。luxon と cron でも二重に明示） |

値は環境変数として注入する。`.env*` は**すべて gitignore 対象でコミットしない**（雛形の `*.example` だけは追跡する）。
dev の雛形は `server-ts/.env.development.example`。

- 🔒 Postgres の変数は **`PG_*` で、MySQL の頃の `DB_HOST` / `MYSQL_*` と名前が衝突しない**（[10](./10-postgres.md) §2.2）。
  切り替えの前後で本番の env に両方を並べておき、新旧どちらのイメージが動いても自分の変数を読めるようにするため。
  `MYSQL_*` / `DB_HOST` は切り替えの 1 週間後の後片付けで外す。
- libpq 標準の `PGHOST` などは使わない（node-postgres と psql が暗黙に読み、設定し忘れても別の値で繋がるため）。
