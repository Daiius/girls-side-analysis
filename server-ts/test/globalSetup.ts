import { execSync } from 'node:child_process'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'

import { connectionConfig, createDb } from '../src/db/connection'
import { provision } from '../src/db/provision'

// 開発 DB を汚さないための専用テスト DB（`<PG_DATABASE>_test`）。
// 本番と同じ手順で用意する（prd/10-postgres.md §8.2）:
//   1. superuser で provision（DATABASE・ロール・権限。src/db/provision.ts）
//   2. 管理ロールで drizzle/ のマイグレーションを当てる（push ではなく、本番に流す SQL そのもの）
//   3. server ロールで seed。テスト本体も server ロール（DML のみ）で動く ── 権限の付け忘れもここで捕まる
const env = process.env
const baseDatabase = env.PG_DATABASE
const testDatabase = `${baseDatabase}_test`

const requireEnv = () => {
  const missing = [
    'PG_HOST', 'PG_DATABASE', 'PG_SUPERUSER', 'PG_SUPERUSER_PASSWORD',
    'PG_ADMIN_USER', 'PG_ADMIN_PASSWORD', 'PG_USER', 'PG_PASSWORD',
  ].filter((name) => !env[name])
  if (missing.length > 0) {
    throw new Error(
      `test DB の env が不足しています（${missing.join(' / ')}）。`
      + ' ローカルでは server コンテナ内（ルートで pnpm test）、'
      + ' CI では GitHub Actions の postgres service（PG_HOST=127.0.0.1）に対して実行する。',
    )
  }
}

const superuserConfig = () => ({
  host: env.PG_HOST,
  port: env.PG_PORT ? Number(env.PG_PORT) : 5432,
  user: env.PG_SUPERUSER,
  password: env.PG_SUPERUSER_PASSWORD,
})

const dropTestDatabase = async () => {
  const superuser = new pg.Client({ ...superuserConfig(), database: 'postgres' })
  await superuser.connect()
  try {
    await superuser.query(`drop database if exists ${pg.escapeIdentifier(testDatabase)} with (force)`)
  } finally {
    await superuser.end()
  }
}

export async function setup() {
  requireEnv()

  // 毎回まっさらな状態から作り直して決定性を担保する。
  await dropTestDatabase()
  const superuser = new pg.Client({ ...superuserConfig(), database: 'postgres' })
  await superuser.connect()
  try {
    await provision(
      superuser,
      (database) => new pg.Client({ ...superuserConfig(), database }),
      {
        database: testDatabase,
        admin: { user: env.PG_ADMIN_USER!, password: env.PG_ADMIN_PASSWORD! },
        server: { user: env.PG_USER!, password: env.PG_PASSWORD! },
      },
      { log: () => {} },
    )
  } finally {
    await superuser.end()
  }

  const testEnv = { ...env, PG_DATABASE: testDatabase }
  const admin = new pg.Pool({ ...connectionConfig('admin', testEnv), max: 1 })
  try {
    await migrate(createDb(admin), { migrationsFolder: './drizzle' })
  } finally {
    await admin.end()
  }

  // 決定的な seed 投入。TEST_TWITTER_ID は固定値に上書きし、seed の決定性を担保する
  // （環境ごとの値差・実 ID 混入を避ける）。
  execSync('pnpm exec tsx addTestData.ts', {
    env: { ...testEnv, TEST_TWITTER_ID: 'testID2' },
    stdio: 'inherit',
  })
}

export async function teardown() {
  if (!env.PG_HOST || !env.PG_SUPERUSER) return
  await dropTestDatabase()
}
