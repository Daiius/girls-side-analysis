/**
 * MySQL → Postgres のデータ移行（prd/10-postgres.md §6）。**一度きり**のエントリ。
 *
 * **薄い entry point に徹する。** 読み取りは `src/mysql-migration/mysql-source.ts`、
 * 書き込み・違反の列挙・件数の照合は `src/mysql-migration/write.ts`。
 *
 * - 🔒 **MySQL には一切書かない**（読み取りは READ ONLY のトランザクション。戻し方の前提。§7.3）
 * - 🔒 **Postgres へは全体を 1 つのトランザクションで書く。** 途中で失敗したら元のまま
 * - **既定は dry-run**: 同じトランザクションで全部入れてみて（DB の CHECK・FK・UNIQUE で実際に検査する）、
 *   **最後に ROLLBACK** する。`MIGRATE_APPLY=1` で COMMIT
 * - 制約違反があるか、表ごとの件数が MySQL と合わなければ ROLLBACK して非 0 で終わる（apply でも）
 * - 移行先が「0000 だけ適用済み・全表が空」でなければ何もせずに中止する
 * - 移さない: `verification`。`session` は期限の切れていない行だけ移す（§6.2）
 *
 * 接続:
 * - Postgres … `PG_HOST` / `PG_PORT` / `PG_DATABASE` と **管理ロール**（`PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`）。
 *   移行先の確認で `drizzle` schema（マイグレーションの記録）を読むため
 * - MySQL … `MYSQL_HOST` / `MYSQL_PORT`（既定 3306）/ `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE`
 *
 *   dev（compose 網の中から。`docker compose --profile mysql up -d database-mysql` で旧 MySQL を起こしておく）:
 *     docker compose exec -e MYSQL_HOST=database-mysql server pnpm db:migrate-from-mysql
 *   本番（イメージに同梱。distroless なので渡すのはスクリプトのパスだけ）:
 *     docker run --rm --network <両方の DB に届く network> --env-file <env> <image> migrate-from-mysql.js
 *     docker run --rm --network … -e MIGRATE_APPLY=1 --env-file <env> <image> migrate-from-mysql.js
 *
 * ⚠ 後片付けの PR（prd/10 §9 の 5）で、このエントリ・`src/mysql-migration/`・`mysql2` の依存を外す。
 */
import pg from 'pg'

import { connectionConfig } from './src/db/connection'
import { type MysqlSource, mysqlConfigFromEnv, openMysqlSource } from './src/mysql-migration/mysql-source'
import {
  assertTargetPristine,
  canCommit,
  formatReport,
  migrateInto,
  TargetNotReadyError,
} from './src/mysql-migration/write'

const APPLY = process.env.MIGRATE_APPLY === '1'

const main = async (): Promise<number> => {
  const pgConfig = connectionConfig('admin')
  const mysqlConfig = mysqlConfigFromEnv()
  console.log(
    `MySQL ${mysqlConfig.host}:${mysqlConfig.port}/${mysqlConfig.database} → Postgres ${pgConfig.host}:${pgConfig.port}/${pgConfig.database}`
      + (APPLY ? '（MIGRATE_APPLY=1: 問題が無ければ COMMIT する）' : '（dry-run: 最後に ROLLBACK する。MIGRATE_APPLY=1 で実書込）'),
  )

  const client = new pg.Client(pgConfig)
  await client.connect()
  let source: MysqlSource | null = null
  try {
    await client.query('begin')
    await assertTargetPristine(client)
    // 🔴 セッションを UTC に固定して読み返す。UTC でなければここで投げ、Postgres には何も書かない
    source = await openMysqlSource(mysqlConfig)

    const report = await migrateInto(client, source, {
      onProgress: (table, written) => process.stdout.write(`\r  ${table}: ${written} 行`.padEnd(48)),
    })
    process.stdout.write('\n')
    console.log(formatReport(report))

    if (!canCommit(report)) {
      await client.query('rollback')
      console.error('✗ 制約違反か件数の不一致がある。ROLLBACK した（Postgres は元のまま）')
      return 1
    }
    if (!APPLY) {
      await client.query('rollback')
      console.log('✓ dry-run: 全件が制約を満たし、件数も一致した。ROLLBACK した（MIGRATE_APPLY=1 で実書込）')
      return 0
    }
    await client.query('commit')
    console.log('✓ COMMIT した')
    return 0
  } catch (err) {
    await client.query('rollback').catch(() => {})
    if (err instanceof TargetNotReadyError) {
      console.error(`✗ 中止（何も書いていない）: ${err.message}`)
    } else {
      // pg のエラーは detail・constraint に理由がある。⚠ 値を含みうるので、本番では出力の扱いに注意する
      console.error(err)
      console.error('✗ 失敗。ROLLBACK した（Postgres は元のまま）')
    }
    return 1
  } finally {
    await source?.close().catch((e) => console.error('MySQL の切断に失敗', e))
    await client.end()
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err)
    process.exit(1)
  },
)
