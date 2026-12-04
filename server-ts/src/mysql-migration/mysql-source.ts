/**
 * データ移行の **MySQL 側の読み取り**（prd/10-postgres.md §6）。
 *
 * 🔒 **MySQL には一切書かない**（戻し方の前提。§7.3）。読み取りは `READ ONLY` のトランザクションで
 * 行うので、書く文を流しても MySQL が拒否する。セッション変数（時刻帯）を設定するだけ。
 *
 * ⚠ MySQL のドライバ（`mysql2`）はこの移行のために**一時的に**依存へ戻している。
 * 後片付けの PR（prd/10 §9 の 5）で、このディレクトリ・エントリと一緒に外す。
 */
import mysql from 'mysql2'

import { isUtcSessionZone } from './convert'
import type { MigrationSource, SourceQuery } from './write'

export type MysqlConfig = {
  host: string
  port: number
  user: string
  password: string
  database: string
}

/**
 * 環境変数から MySQL の接続設定を作る。足りなければ何が足りないかを投げる。
 * ⚠ 旧 server の `DB_HOST` は読まない（prd/10 §2.2。移行のための変数は `MYSQL_HOST` に分ける）
 */
export const mysqlConfigFromEnv = (env: NodeJS.ProcessEnv = process.env): MysqlConfig => {
  const missing = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE'].filter((k) => !env[k])
  if (missing.length > 0) throw new Error(`MySQL の接続設定が足りない: ${missing.join(', ')}`)
  return {
    host: env.MYSQL_HOST!,
    port: env.MYSQL_PORT ? Number(env.MYSQL_PORT) : 3306,
    user: env.MYSQL_USER!,
    password: env.MYSQL_PASSWORD!,
    database: env.MYSQL_DATABASE!,
  }
}

const quote = (name: string) => `\`${name.replaceAll('`', '``')}\``

const whereOf = (query: SourceQuery): { sql: string; params: string[] } =>
  query.after
    ? { sql: ` WHERE ${quote(query.after.column)} > ?`, params: [query.after.value] }
    : { sql: '', params: [] }

export type MysqlSource = MigrationSource & {
  close(): Promise<void>
}

/** 束の大きさ（読み取りはストリームで、この行数ずつ書き込み側へ渡す） */
const CHUNK_ROWS = 1000

/**
 * MySQL に繋ぎ、**最初の SELECT の前にセッションを UTC に固定して読み返す**。UTC でなければ投げる
 * （呼び出し側は Postgres に何も書かずに止まる）。
 *
 * 🔴 `TIMESTAMP` はセッションの時刻帯で文字列になる。JST のまま読んで UTC と解釈すると
 * **全行が一律に 9 時間ずれる**（prd/10 §6.3）。dev の MySQL は `TZ=Asia/Tokyo` で動いている。
 * **単一の接続**で読む（プールにしない）── 接続を張り直す経路があると、張り直した接続が JST に戻りうる。
 */
export const openMysqlSource = async (config: MysqlConfig): Promise<MysqlSource> => {
  // 行のストリームは callback 版の接続にしか無いので、callback 版で張って promise 版を被せる（同じ 1 本の接続）
  const raw = mysql.createConnection({
    ...config,
    // 日時・日付は文字列のまま受ける（convert.ts の mysqlUtcToDate / mysqlDate）。
    // mysql2 の日時変換（接続の timezone で解釈する）を通さない
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
  })
  const conn = raw.promise()
  try {
    await conn.connect()
    await conn.query("SET time_zone = '+00:00'")
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT @@session.time_zone AS tz')
    const tz: unknown = rows[0]?.tz
    if (!isUtcSessionZone(tz)) {
      throw new Error(`MySQL のセッションの時刻帯が UTC にならない（${String(tz)}）。何も書かずに中止する`)
    }
    // ストリームは Postgres への書き込みを待つ間止まる。違反した束を 1 行ずつ入れ直す間に
    // MySQL 側が送信待ちで切らないよう、待てる時間を延ばす（セッション変数。データには触らない）
    await conn.query('SET SESSION net_write_timeout = 600')
    // 全表を同じ時点で読む（件数と行が食い違わない）。READ ONLY なので MySQL への書き込みは拒否される
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
  } catch (err) {
    await conn.end()
    throw err
  }

  return {
    async count(query) {
      const where = whereOf(query)
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS n FROM ${quote(query.table)}${where.sql}`,
        where.params,
      )
      return Number(rows[0]!.n)
    },
    async *rows(query) {
      const where = whereOf(query)
      const sql = `SELECT ${query.columns.map(quote).join(', ')} FROM ${quote(query.table)}${where.sql}`
      // 行を全部メモリに載せない。ストリームで束にして渡す
      const stream = raw.query(sql, where.params).stream({ objectMode: true })
      let chunk: Record<string, unknown>[] = []
      for await (const row of stream as AsyncIterable<Record<string, unknown>>) {
        chunk.push(row)
        if (chunk.length >= CHUNK_ROWS) {
          yield chunk
          chunk = []
        }
      }
      if (chunk.length > 0) yield chunk
    },
    async close() {
      // 読み取りだけのトランザクションを閉じる（何も書いていないので ROLLBACK でよい）
      try {
        await conn.query('ROLLBACK')
      } finally {
        await conn.end()
      }
    },
  }
}
