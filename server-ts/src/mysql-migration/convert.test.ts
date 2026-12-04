import { describe, expect, it } from 'vitest'
import { getTableName, is, Table } from 'drizzle-orm'

import * as schema from '../db/schema'
import {
  ConversionError,
  compareCounts,
  convertRow,
  convertValue,
  dateToMysqlUtc,
  isUtcSessionZone,
  kindOfSqlType,
  mysqlUtcToDate,
} from './convert'
import { MIGRATED_TABLES, SKIPPED_TABLES } from './plan'

// データ移行の変換（prd/10-postgres.md §6.3）。DB に触らない純粋な関数のテスト。

describe('MySQL の TIMESTAMP の文字列は UTC の時点として読む', () => {
  it('セッションを UTC に固定して読んだ文字列を、そのまま UTC として Date にする', () => {
    expect(mysqlUtcToDate('2026-01-02 03:04:05.678').toISOString()).toBe('2026-01-02T03:04:05.678Z')
    expect(mysqlUtcToDate('2026-01-02 03:04:05').toISOString()).toBe('2026-01-02T03:04:05.000Z')
  })

  it('存在しない日時・ゼロ日付・ミリ秒より細かい値は黙って丸めずに弾く', () => {
    expect(() => mysqlUtcToDate('0000-00-00 00:00:00')).toThrow(ConversionError)
    expect(() => mysqlUtcToDate('2026-02-30 00:00:00')).toThrow(ConversionError)
    expect(() => mysqlUtcToDate('2026-01-01 00:00:00.123456')).toThrow(ConversionError)
    expect(() => mysqlUtcToDate('2026-01-01T00:00:00Z')).toThrow(ConversionError)
  })

  it('Date で来たら（mysql2 の日時変換を通っている）受けない', () => {
    expect(() => convertValue('timestamptz', new Date())).toThrow(ConversionError)
    expect(() => convertValue('date', new Date())).toThrow(ConversionError)
  })

  it('期限の比較に使う文字列は、読み取りと同じ形で往復する', () => {
    const d = new Date('2026-12-04T15:00:00.123Z')
    expect(dateToMysqlUtc(d)).toBe('2026-12-04 15:00:00.123')
    expect(mysqlUtcToDate(dateToMysqlUtc(d)).getTime()).toBe(d.getTime())
  })
})

describe('値の変換', () => {
  it('日付は文字列のまま、boolean は 0 / 1、整数は number', () => {
    expect(convertValue('date', '2024-01-31')).toBe('2024-01-31')
    expect(() => convertValue('date', '2024-02-30')).toThrow(ConversionError)
    expect(convertValue('boolean', 1)).toBe(true)
    expect(convertValue('boolean', 0)).toBe(false)
    expect(() => convertValue('boolean', 2)).toThrow(ConversionError)
    expect(convertValue('integer', '12')).toBe(12)
    expect(() => convertValue('integer', 1.5)).toThrow(ConversionError)
    expect(convertValue('text', null)).toBeNull()
    expect(() => convertValue('text', 1)).toThrow(ConversionError)
  })

  it('どの列で失敗したかを付ける。読み取り結果に列が無ければ止める', () => {
    const columns = [{ name: 'voted_date', kind: 'date' as const }]
    expect(() => convertRow(columns, { voted_date: 'x' })).toThrow(/voted_date/)
    expect(() => convertRow(columns, {})).toThrow(/voted_date/)
  })

  it('知らない列の型は黙って素通しにしない', () => {
    expect(kindOfSqlType('timestamp (3) with time zone')).toBe('timestamptz')
    expect(kindOfSqlType('varchar(20)')).toBe('text')
    expect(() => kindOfSqlType('jsonb')).toThrow()
  })
})

describe('照合', () => {
  it('件数が違う表を並べる', () => {
    expect(compareCounts({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual([{ table: 'b', source: 2, target: 3 }])
  })

  it('UTC と読み返せたときだけ先へ進む', () => {
    expect(isUtcSessionZone('+00:00')).toBe(true)
    expect(isUtcSessionZone('SYSTEM')).toBe(false)
    expect(isUtcSessionZone('+09:00')).toBe(false)
  })
})

describe('移行の計画', () => {
  it('schema の表は、移すか移さないかのどちらかに必ず入っている（表を足したら移行を見直す）', () => {
    const all = Object.values(schema)
      .filter((v) => is(v, Table))
      .map((t) => getTableName(t as Table))
      .sort()
    const planned = [...MIGRATED_TABLES.map((t) => t.name), ...SKIPPED_TABLES].sort()
    expect(planned).toEqual(all)
  })
})
