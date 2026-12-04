import { defineConfig } from 'drizzle-kit'

/**
 * drizzle-kit のバージョン管理マイグレーション設定（Postgres。prd/10-postgres.md）。
 *
 * - `db:generate` … schema.ts の差分から drizzle/ に世代のフォルダを生成（オフラインで動く）
 * - `db:migrate`  … 未適用の世代の migration.sql を順に適用（管理ロールで。migrate.ts）
 * - `db:push`     … スキーマの強制同期。履歴を残さないので dev の使い捨て DB 専用（本番では使わない）
 *
 * push・studio など DB に繋ぐ CLI は管理ロールで繋ぐ（DDL を流すため）。
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    host: process.env.PG_HOST ?? '127.0.0.1',
    port: process.env.PG_PORT ? Number(process.env.PG_PORT) : 5432,
    user: process.env.PG_ADMIN_USER,
    password: process.env.PG_ADMIN_PASSWORD,
    database: process.env.PG_DATABASE ?? '',
    ssl: false,
  },
})
