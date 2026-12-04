/**
 * MySQL → Postgres のデータ移行（prd/10-postgres.md §6）で**何をどの順に移すか**。
 *
 * 列の一覧と型は **Postgres の schema（`db/schema.ts`）から導く**（移行のために列を 2 か所に書かない）。
 * 列名は MySQL と同じ（どちらも snake_case）。**表名だけが違う**（§3.1）ので、ここで対応を持つ。
 * MySQL に列が無ければ SELECT が落ちて、何も書かずに止まる。
 *
 * ⚠ 後片付けの PR（prd/10 §9 の 5）で、このディレクトリごと消す。
 */
import { getTableColumns, getTableName, type Table } from 'drizzle-orm'

import {
  account,
  characters,
  dailyOshiCount,
  latestVotes,
  session,
  user,
  userStates,
  userStatesMaster,
  verification,
  votes,
} from '../db/schema'
import { type ColumnKind, kindOfSqlType } from './convert'

export type PlannedColumn = {
  name: string
  kind: ColumnKind
}

export type PlannedTable = {
  /** Postgres の表名 */
  name: string
  /** MySQL の表名（§3.1） */
  source: string
  columns: PlannedColumn[]
  /** 違反の一覧で行を示す列（PK） */
  keys: string[]
  /**
   * この列が「移行の開始時刻」より後の行だけを移す（`session` の期限切れを落とす）。
   * 件数の照合も同じ条件で数える。
   */
  onlyAfterStart?: string
  /**
   * 秘密の値（セッションのトークン・OAuth のトークン）や個人情報（メールアドレス）を持つ表。違反の一覧に Postgres のエラーの
   * `detail`（`Key (token)=(…) already exists` のように**値そのもの**を含む）を出さない
   */
  hasSecrets?: boolean
}

const plan = (
  table: Table,
  source: string,
  keys: string[],
  { onlyAfterStart, hasSecrets }: { onlyAfterStart?: string; hasSecrets?: boolean } = {},
): PlannedTable => {
  const columns = Object.values(getTableColumns(table))
  const names = columns.map((c) => c.name)
  for (const k of [...keys, ...(onlyAfterStart ? [onlyAfterStart] : [])]) {
    if (!names.includes(k)) throw new Error(`${getTableName(table)} に列 ${k} が無い`)
  }
  return {
    name: getTableName(table),
    source,
    columns: columns.map((c) => ({ name: c.name, kind: kindOfSqlType(c.getSQLType()) })),
    keys,
    onlyAfterStart,
    hasSecrets,
  }
}

/**
 * **移す表**（FK の順。親を先に入れる）。prd/10 §6.2。
 *
 * - `session` は**期限の切れていない行だけ**移す（利用者全員がログインし直しにならないように）
 * - 違反の一覧で行を示すのは PK だけ。`users`（メールアドレス）・`account`・`session`（トークン）はエラーの詳細も出さない
 */
export const MIGRATED_TABLES: readonly PlannedTable[] = [
  plan(characters, 'Characters', ['series', 'sort']),
  plan(userStatesMaster, 'UserStatesMaster', ['state']),
  plan(votes, 'Votes', ['twitter_id', 'voted_date', 'character_name']),
  plan(latestVotes, 'LatestVotes', ['twitter_id', 'character_name']),
  plan(dailyOshiCount, 'DailyOshiCount', ['snapshot_date', 'oshi', 'related_chara']),
  plan(userStates, 'UserStates', ['twitter_id', 'recorded_date', 'series']),
  plan(user, 'user', ['id'], { hasSecrets: true }),
  plan(account, 'account', ['id'], { hasSecrets: true }),
  plan(session, 'session', ['id'], { onlyAfterStart: 'expires_at', hasSecrets: true }),
]

/**
 * **移さない表**。移行先で空であることだけを確かめる（二重実行・取り違えの検出）。
 * - `verification` … OAuth の往復の途中の状態だけ
 */
export const SKIPPED_TABLES: readonly string[] = [getTableName(verification)]

/**
 * 移行先に適用済みであるべき**唯一の**マイグレーション（Postgres の 0000。`drizzle/` のフォルダ名）。
 * 移行は 0000 の直後の DB にだけ流す。⚠ 切り替えの前に後続のマイグレーションを足したら、
 * この移行が新しい表・列を扱えるかを見直してからここを更新する。
 */
export const EXPECTED_MIGRATION = '20261204141848_postgres'
