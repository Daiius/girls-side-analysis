import { afterEach, describe, expect, it } from 'vitest'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { DateTime } from 'luxon'

import { db } from '../db'
import { dailyOshiCount, latestVotes, userStates, votes } from '../db/schema'
import { aggregateOshiCountForDate } from './aggregate'
import { insertVotesIfUpdated } from './votes'

// Postgres へ移して新しく守ることになった性質（prd/10-postgres.md）の統合テスト。
//
// - §5.1 書き込みの直列化（advisory lock）。MySQL の頃は InnoDB の gap lock が暗黙に担っていた
// - §4.2 意味の制約（CHECK）
//
// ⚠️ 直列化のテストは、ロックを外しても**たまたま**通ることがある（2 つの書き込みが重ならなかった回）。
// 1 回で決めず、何周か回して重なる機会を作っている。ロックを外す変異を当てて落ちることを確かめてある。

/** drizzle が包んだドライバのエラーから SQLSTATE を取り出す（`cause` を辿る。prd/04 §3.1 の作法） */
const sqlStateOf = (e: unknown): string | undefined => {
  let cause: unknown = e
  for (let depth = 0; cause != null && depth < 8; depth++) {
    if (typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
      return cause.code
    }
    cause = (cause as { cause?: unknown }).cause
  }
  return undefined
}

const ROUNDS = 10

describe('同じユーザの投票が同時に届いても、片方が落ちずに直列化される（prd/10 §5.1）', () => {
  const twitterID = 'pgVoteRaceUser'
  const cleanup = async () => {
    await db.delete(latestVotes).where(eq(latestVotes.twitterID, twitterID))
    await db.delete(votes).where(eq(votes.twitterID, twitterID))
  }
  afterEach(cleanup)

  it('2 つの投票が重なっても両方成功し、最後に書いた側の推し set だけが残る', async () => {
    // 重なる推し（葉月珪）を含めて、ロックが無ければ INSERT が PK 違反（23505）になる形にする。
    const a = [
      { characterName: '葉月珪', level: 0 },
      { characterName: '守村桜弥', level: 1 },
    ]
    const b = [
      { characterName: '葉月珪', level: 0 },
      { characterName: '三原色', level: 1 },
    ]
    const today = DateTime.now().setZone('Asia/Tokyo').toISODate()!

    for (let round = 0; round < ROUNDS; round++) {
      await cleanup()
      const results = await Promise.allSettled([
        insertVotesIfUpdated({ twitterID, data: a }),
        insertVotesIfUpdated({ twitterID, data: b }),
      ])
      expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])

      // 現在の推し set と今日の履歴は、どちらか一方の投票と丸ごと一致する（混ざらない）
      const latest = (await db.select().from(latestVotes)
        .where(eq(latestVotes.twitterID, twitterID)))
        .map(r => r.characterName).sort()
      const history = (await db.select().from(votes)
        .where(and(eq(votes.twitterID, twitterID), eq(votes.votedDate, today))))
        .map(r => r.characterName).sort()
      const names = (data: typeof a) => data.map(d => d.characterName).sort()
      expect([names(a), names(b)]).toContainEqual(latest)
      expect(history).toEqual(latest)
    }
  })
})

describe('同じ日付の集計が同時に走っても、片方が落ちずに直列化される（prd/10 §5.1）', () => {
  const twitterID = 'pgAggregateRaceUser'
  // seed の backfill（2023-12-01〜2024-01-04）やほかのテストと重ならない日付
  const targetDate = '2025-11-15'

  afterEach(async () => {
    await db.delete(dailyOshiCount).where(eq(dailyOshiCount.snapshotDate, targetDate))
    await db.delete(votes).where(eq(votes.twitterID, twitterID))
  })

  it('2 つの集計が重なっても両方成功し、行は 1 回分だけ残る', async () => {
    await db.insert(votes).values(
      ['葉月珪', '守村桜弥', '三原色'].map((characterName, level) => ({
        twitterID, votedDate: targetDate, characterName, level,
      })),
    )
    await aggregateOshiCountForDate(db, targetDate)
    const once = await db.$count(dailyOshiCount, eq(dailyOshiCount.snapshotDate, targetDate))
    expect(once).toBeGreaterThan(0)

    for (let round = 0; round < ROUNDS; round++) {
      // 行が無い初回の集計どうしも、行がある再実行どうしも重ねる
      if (round % 2 === 0) {
        await db.delete(dailyOshiCount).where(eq(dailyOshiCount.snapshotDate, targetDate))
      }
      const results = await Promise.allSettled([
        aggregateOshiCountForDate(db, targetDate),
        aggregateOshiCountForDate(db, targetDate),
      ])
      expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(await db.$count(dailyOshiCount, eq(dailyOshiCount.snapshotDate, targetDate)))
        .toBe(once)
    }
  })
})

describe('意味の制約が不正な値を弾く（prd/10 §4.2）', () => {
  const twitterID = 'pgConstraintUser'
  const snapshotDate = '2025-11-16'
  afterEach(async () => {
    await db.delete(votes).where(eq(votes.twitterID, twitterID))
    await db.delete(latestVotes).where(eq(latestVotes.twitterID, twitterID))
    await db.delete(userStates).where(eq(userStates.twitterID, twitterID))
    await db.delete(dailyOshiCount).where(eq(dailyOshiCount.snapshotDate, snapshotDate))
  })

  /** 書き込みが CHECK 違反（23514）で拒否されることを確かめる */
  const expectCheckViolation = async (write: () => Promise<unknown>) => {
    const error = await write().then(() => undefined, (e: unknown) => e)
    expect(sqlStateOf(error)).toBe('23514')
  }

  it('順位（level）は負にならない', async () => {
    await expectCheckViolation(() => db.insert(votes).values({
      twitterID, votedDate: snapshotDate, characterName: '葉月珪', level: -1,
    }))
    await expectCheckViolation(() => db.insert(latestVotes).values({
      twitterID, votedDate: snapshotDate, characterName: '葉月珪', level: -1,
    }))
  })

  it('twitter_id は空にならない', async () => {
    await expectCheckViolation(() => db.insert(votes).values({
      twitterID: '', votedDate: snapshotDate, characterName: '葉月珪', level: 0,
    }))
  })

  it('集計の行は自分自身との組を持たず、票数は 1 以上', async () => {
    await expectCheckViolation(() => db.insert(dailyOshiCount).values({
      snapshotDate, oshi: '葉月珪', relatedChara: '葉月珪', count: 1,
    }))
    await expectCheckViolation(() => db.insert(dailyOshiCount).values({
      snapshotDate, oshi: '葉月珪', relatedChara: '守村桜弥', count: 0,
    }))
  })

  it('series は 1 以上', async () => {
    await expectCheckViolation(() => db.insert(userStates).values({
      twitterID, recordedDate: snapshotDate, series: 0, status: '未プレイ',
    }))
  })
})

describe('型の往復（prd/10 §3・§5.2）', () => {
  const twitterID = 'pgTypeUser'
  afterEach(async () => {
    await db.delete(votes).where(eq(votes.twitterID, twitterID))
  })

  it('date は時刻帯を通さず YYYY-MM-DD の文字列で返る', async () => {
    // node-postgres は既定で date を Date にする。drizzle の mode:'string' で文字列のまま返ることを確かめる
    await db.insert(votes).values({
      twitterID, votedDate: '2025-01-01', characterName: '葉月珪', level: 0,
    })
    const [row] = await db.select({ votedDate: votes.votedDate }).from(votes)
      .where(eq(votes.twitterID, twitterID))
    expect(row?.votedDate).toBe('2025-01-01')
  })

  it('count は number で返る（node-postgres は bigint を文字列で返すため）', async () => {
    await db.insert(votes).values(
      ['葉月珪', '守村桜弥'].map((characterName, level) => ({
        twitterID, votedDate: '2025-01-01', characterName, level,
      })),
    )
    expect(await db.$count(votes, inArray(votes.twitterID, [twitterID]))).toBe(2)
    // `sql` の断片で集計を取るときは mapWith(Number) が要る（素のままだと '2' になる）
    const [raw] = await db.select({ n: sql`count(*)` }).from(votes)
      .where(eq(votes.twitterID, twitterID))
    expect(raw?.n).toBe('2')
  })
})
