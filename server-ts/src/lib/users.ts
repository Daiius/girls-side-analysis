import { db } from '../db';
import type { Executor } from '../db/connection';
import { userStates, userStatesMaster } from '../db/schema';
import { eq, max, and, asc, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { DateTime } from 'luxon';
import { LockPurpose, lockForWrite } from './locks';

/**
 * 最新のユーザ状況データを取得します
 *
 * 補完のための read-modify-write（insertUserStatesIfUpdated）から呼ぶときは、
 * ロックの後で読むために同じトランザクションを executor として渡すこと。
 */
export const getLatestUserState = async (
  twitterID: string,
  executor: Executor = db,
) => {
  const t1 = alias(userStates, 't1');
  const data = await executor
    .select({
      series: userStates.series,
      state: userStates.status,
    })
    .from(userStates)
    .where(
      and(
        eq(userStates.twitterID, twitterID),
        eq(
          userStates.recordedDate,
          db.select({ latest_recorded_date: max(t1.recordedDate) })
            .from(t1)
            .where(
              eq(t1.twitterID, twitterID)
            )
        ),
      )
    );
  return data;
}

/**
 * プレイ状態の一覧を取得します
 */
export const getUserStatesMaster = async () =>
  await db.select()
    .from(userStatesMaster)
    .orderBy(asc(userStatesMaster.sort));

/**
 * 最新のプレイ状態と異なる状態が渡された場合のみ更新します
 *
 * 仕様は prd/04-voting.md §3。series 番号はコードに焼き込まない
 * （妥当性の検証は呼び出し側。lib/validation.ts の findUnknownSeries）。
 */
export const insertUserStatesIfUpdated = async ({
  twitterID,
  data,
}: {
  twitterID: string;
  data: { series: number; state: string; }[];
}) => {
  // 申告が空なら記録するものが無い。
  if (data.length === 0) return;

  // ⚠️ 補完（下記）があるため、この処理は read-modify-write である。
  // Votes は受信データだけで書けるが、こちらは読んだ値を書き戻す。
  // 同じユーザから別々の series が並行して申告されると、後に書く側が
  // 「読んだ時点の古い値」で相手の変更を潰す（lost update）。
  // ユーザ単位の advisory lock で read-modify-write を直列化する（prd/10-postgres.md §5.1）。
  //
  // MySQL の頃は SELECT ... FOR UPDATE で押さえていたが、行が無いと gap lock しか掴めず、
  // 初回の同時申告がデッドロックしたので再実行のループを持っていた（prd/04 §3.1）。
  // advisory lock は行の有無に関係なく効き、1 つしか取らないのでデッドロックしない。
  await db.transaction(async (tx) => {
    await lockForWrite(tx, LockPurpose.userWrite, twitterID);

    // ロックの後で読む。READ COMMITTED なので、先に書いた側のコミット済みの行が見える。
    const latestData = await getLatestUserState(twitterID, tx);

    // 送られてきた series のうち 1 つでも「最新と違う」または「一度も申告が無い」なら書く。
    // 未申告を変更として数えないと、GS5 のような新しい series が初めて申告されたときに
    // 書き漏らす（最新状態と比較する相手が存在しないため）。
    const hasChange = data.some(d => {
      const latest = latestData.find(ld => ld.series === d.series);
      return latest === undefined || latest.state !== d.state;
    });
    if (!hasChange) return;

    // 投票は「全シリーズのプレイ状態を同時に申告する行為」（prd/04-voting.md §1）なので、
    // 送られてこなかった series は最新値で補完し、その日の行が常に全 series 揃うようにする。
    // getLatestUserState はユーザ単位の MAX(recorded_date) で最新日を 1 つ決めるため、
    // 一部の series しか無い日を作ると、書かなかった series が最新状態から消えてしまう。
    // 一度も申告されていない series は補完元が無いので書かない（未申告のまま）。
    const merged = new Map(latestData.map(ld => [ld.series, ld.state]));
    for (const d of data) merged.set(d.series, d.state);

    // date 粒度の PK (twitter_id, recorded_date, series) は同日再申告で衝突する。
    // 補完により行の集合は日をまたいでも変わらないので、Votes のような
    // DELETE+INSERT ではなく upsert（status のみ更新）で十分かつ簡潔。
    const recordedDate =
      DateTime.now().setZone('Asia/Tokyo').toISODate()!;
    await tx.insert(userStates)
      .values(
        [...merged]
          .sort(([a], [b]) => a - b)
          .map(([series, status]) => ({ twitterID, recordedDate, series, status })),
      )
      .onConflictDoUpdate({
        target: [userStates.twitterID, userStates.recordedDate, userStates.series],
        set: { status: sql`excluded.status` },
      });
  });
};
