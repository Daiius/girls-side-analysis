import pg from 'pg'
import { connectionConfig, createDb } from './connection'

/**
 * server ロールの接続（DML のみ。prd/10-postgres.md §2）。接続は最初のクエリまで張られない。
 *
 * プールの上限は同居先の Postgres の `max_connections` を seseraki と分け合うので小さく明示する
 * （node-postgres の既定は 10。§2.1）。`PG_POOL_MAX` で差し替えられる。
 *
 * ⚠️ node-postgres は bigint（`count(*)` など）を文字列で返す。drizzle の `count()` / `$count` は
 * 数値に直すが、`sql` の断片で集計を取るときは `.mapWith(Number)` を通す（§5.2）。
 */
export const client = new pg.Pool({
  ...connectionConfig('server'),
  max: process.env.PG_POOL_MAX ? Number(process.env.PG_POOL_MAX) : 5,
})

const db = createDb(client)

export { db }
