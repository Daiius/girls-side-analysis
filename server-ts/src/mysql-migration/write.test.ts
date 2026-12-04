import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'

import { connectionConfig } from '../db/connection'
import { mysqlUtcToDate } from './convert'
import { MIGRATED_TABLES, SKIPPED_TABLES } from './plan'
import {
  assertTargetPristine,
  canCommit,
  formatReport,
  type MigrationSource,
  migrateInto,
  TargetNotReadyError,
} from './write'

// データ移行の Postgres 側（prd/10-postgres.md §6）の実 DB テスト。MySQL 無しに行を注入する。
//
// テスト DB には seed が入っている。各テストは**管理ロール**の接続で BEGIN し、全表を空にしてから
// 移行を流し、最後に ROLLBACK する（seed もほかのテストも元のまま）。
// 管理ロールを使うのは、本番のエントリと同じく drizzle schema（マイグレーションの記録）を読むため。

/** MySQL の表名 → 行。`after` の条件は本物の MySQL と同じく「列 > 値」で絞る */
const fakeSource = (tables: Record<string, Record<string, unknown>[]>): MigrationSource => {
  const select = (q: Parameters<MigrationSource['count']>[0]) =>
    (tables[q.table] ?? []).filter((row) => {
      if (!q.after) return true
      const v = row[q.after.column]
      return typeof v === 'string' && mysqlUtcToDate(v) > mysqlUtcToDate(q.after.value)
    })
  return {
    count: async (q) => select(q).length,
    async *rows(q) {
      const rows = select(q).map((row) => Object.fromEntries(q.columns.map((c) => [c, row[c]])))
      // 束をまたぐ動きも通るよう、2 行ずつ渡す
      for (let i = 0; i < rows.length; i += 2) yield rows.slice(i, i + 2)
    },
  }
}

const now = new Date('2026-12-04T12:00:00.000Z')

/** MySQL の頃の dev データに近い、制約を満たす最小の一式 */
const validTables = (): Record<string, Record<string, unknown>[]> => ({
  Characters: [
    { series: 1, sort: 1, name: '葉月珪', reading: 'はづきけい' },
    { series: 1, sort: 2, name: '守村桜弥', reading: 'もりむらさくや' },
  ],
  UserStatesMaster: [
    { state: '未プレイ', sort: 0 },
    { state: 'クリア済み', sort: 1 },
  ],
  Votes: [
    { twitter_id: 'u1', voted_date: '2024-01-01', character_name: '葉月珪', level: 0 },
    { twitter_id: 'u1', voted_date: '2024-01-01', character_name: '守村桜弥', level: 1 },
    { twitter_id: 'u2', voted_date: '2024-01-02', character_name: '葉月珪', level: 0 },
  ],
  LatestVotes: [
    { twitter_id: 'u1', voted_date: '2024-01-01', character_name: '葉月珪', level: 0 },
  ],
  DailyOshiCount: [
    { snapshot_date: '2024-01-01', oshi: '葉月珪', related_chara: '守村桜弥', count: 1 },
  ],
  UserStates: [
    { twitter_id: 'u1', recorded_date: '2024-01-01', series: 1, status: 'クリア済み' },
  ],
  user: [{
    id: 'user-1', name: 'n', email: 'a@example.com', email_verified: 0, image: null, twitter_id: 'u1',
    created_at: '2024-01-01 00:00:00.000', updated_at: '2024-01-01 09:30:00.250',
  }],
  account: [{
    id: 'acc-1', account_id: 'x1', provider_id: 'twitter', user_id: 'user-1',
    access_token: 'at', refresh_token: null, id_token: null,
    access_token_expires_at: '2026-12-05 00:00:00.000', refresh_token_expires_at: null,
    scope: 'tweet.read', password: null,
    created_at: '2024-01-01 00:00:00.000', updated_at: '2024-01-01 00:00:00.000',
  }],
  session: [
    {
      id: 's-live', expires_at: '2026-12-10 00:00:00.000', token: 'live-token',
      created_at: '2026-12-03 00:00:00.000', updated_at: '2026-12-03 00:00:00.000',
      ip_address: null, user_agent: null, user_id: 'user-1',
    },
    {
      // 期限切れ（移さない）
      id: 's-expired', expires_at: '2026-12-04 11:59:59.999', token: 'expired-token',
      created_at: '2026-11-01 00:00:00.000', updated_at: '2026-11-01 00:00:00.000',
      ip_address: null, user_agent: null, user_id: 'user-1',
    },
  ],
})

describe('データ移行の書き込み（prd/10 §6）', () => {
  let client: pg.Client

  beforeEach(async () => {
    client = new pg.Client(connectionConfig('admin'))
    await client.connect()
    await client.query('begin')
  })
  afterEach(async () => {
    await client.query('rollback')
    await client.end()
  })

  /** 子から順に全表を空にする（トランザクションの中。最後に ROLLBACK で戻る） */
  const emptyAll = async () => {
    for (const name of [...[...MIGRATED_TABLES].reverse().map((t) => t.name), ...SKIPPED_TABLES]) {
      await client.query(`delete from "${name}"`)
    }
  }

  it('移行先が空でなければ、何も書かずに中止する（二重実行・取り違えの防止）', async () => {
    // seed が入っている
    await expect(assertTargetPristine(client)).rejects.toThrow(TargetNotReadyError)
    await emptyAll()
    await expect(assertTargetPristine(client)).resolves.toBeUndefined()
  })

  it('全件を移し、件数が一致し、日時は UTC として・日付は文字列のまま入る', async () => {
    await emptyAll()
    const report = await migrateInto(client, fakeSource(validTables()), { startedAt: now })

    expect(report.violations).toEqual([])
    expect(report.mismatches).toEqual([])
    expect(canCommit(report)).toBe(true)
    expect(report.sourceCounts.votes).toBe(3)
    expect(report.targetCounts.votes).toBe(3)

    const { rows: [u] } = await client.query(
      `select email_verified, updated_at, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') as created_utc from users`,
    )
    expect(u.email_verified).toBe(false)
    expect((u.updated_at as Date).toISOString()).toBe('2024-01-01T09:30:00.250Z')
    expect(u.created_utc).toBe('2024-01-01 00:00:00')
    const { rows: [v] } = await client.query(`select voted_date::text as d from votes where twitter_id = 'u2'`)
    expect(v.d).toBe('2024-01-02')
  })

  it('session は期限の切れていない行だけを移し、件数も同じ条件で数える', async () => {
    await emptyAll()
    const report = await migrateInto(client, fakeSource(validTables()), { startedAt: now })
    expect(report.sourceCounts.session).toBe(1)
    const { rows } = await client.query('select id from session')
    expect(rows.map((r) => r.id)).toEqual(['s-live'])
    expect(canCommit(report)).toBe(true)
  })

  it('違反は違反した行で止まらず全件を列挙し、ほかの行は入る。確定してはいけない結果になる', async () => {
    await emptyAll()
    const tables = validTables()
    tables.Votes!.push(
      // FK: 名簿に無いキャラ（MySQL の照合順序は大文字小文字・かなの違いを同一視していた）
      { twitter_id: 'u3', voted_date: '2024-01-03', character_name: '葉月けい', level: 0 },
      // CHECK: 順位が負
      { twitter_id: 'u3', voted_date: '2024-01-03', character_name: '葉月珪', level: -1 },
      // 変換できない日付
      { twitter_id: 'u3', voted_date: '2024-02-30', character_name: '守村桜弥', level: 1 },
    )
    const report = await migrateInto(client, fakeSource(tables), { startedAt: now, batchRows: 2 })

    // 並びは束の切れ目で変わる（変換の失敗は読んだ時点で、DB の違反は束を入れた時点で拾う）ので、制約名で並べて比べる
    const found = report.violations
      .map((v) => [v.table, v.constraint, v.code, v.key])
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
    expect(found).toEqual([
      ['votes', 'conversion', undefined, 'twitter_id=u3,voted_date=2024-02-30,character_name=守村桜弥'],
      ['votes', 'votes_character_name_characters_name_fkey', '23503', 'twitter_id=u3,voted_date=2024-01-03,character_name=葉月けい'],
      ['votes', 'votes_level_check', '23514', 'twitter_id=u3,voted_date=2024-01-03,character_name=葉月珪'],
    ])
    // 正しい 3 行は入り、件数は合わない
    expect(report.targetCounts.votes).toBe(3)
    expect(report.mismatches).toEqual([{ table: 'votes', source: 6, target: 3 }])
    expect(canCommit(report)).toBe(false)
    expect(formatReport(report)).toContain('votes / votes_level_check: 1 行')
  })

  it('トークンやメールアドレスを持つ表では、違反の一覧に値そのものを出さない', async () => {
    await emptyAll()
    const tables = validTables()
    tables.session!.push({ ...tables.session![0]!, id: 's-dup' }) // token が重複（UNIQUE）
    tables.user!.push({ ...tables.user![0]!, id: 'user-2', twitter_id: 'u9' }) // email が重複
    const report = await migrateInto(client, fakeSource(tables), { startedAt: now })

    expect(report.violations.map((v) => [v.table, v.key, v.code])).toEqual([
      ['users', 'id=user-2', '23505'],
      ['session', 'id=s-dup', '23505'],
    ])
    const text = formatReport(report)
    expect(text).not.toContain('live-token')
    expect(text).not.toContain('a@example.com')
  })
})
