// drizzle-kit generate で作った drizzle/*/migration.sql を順に適用する。
//
// drizzle.__drizzle_migrations に未記録のマイグレーションだけを流す
// （判定は名前ベース。drizzle-orm/node-postgres の migrator に従う）。
// 🔒 **管理ロール（DDL）で実行する**（`PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`。prd/10-postgres.md §2）。
// 常駐の server のロールには DDL の権限が無い。
// ⭐ Postgres は DDL もトランザクションに入るので、途中で失敗したら丸ごと戻る。
//
// 実行: pnpm db:migrate（本番はイメージ同梱の migrate.js を使い捨てコンテナで。prd/02 §6.3）

import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'

import { connectionConfig, createDb } from './src/db/connection'

const client = new pg.Pool({ ...connectionConfig('admin'), max: 1 })

try {
  await migrate(createDb(client), { migrationsFolder: './drizzle' })
  console.log('migrations applied (up to date)')
} catch (err) {
  // ⚠️ err.message だけを出さない。DrizzleQueryError の message は「Failed query: <SQL>」で、
  // 本当の理由（権限不足・型の不整合など）は cause に連なっている。Error ごと渡すと cause まで出る。
  console.error(err)
  process.exitCode = 1
} finally {
  await client.end()
}
