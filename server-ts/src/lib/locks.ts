import { sql } from 'drizzle-orm'
import type { Tx } from '../db/connection'

/**
 * advisory lock の用途（`pg_advisory_xact_lock(int, int)` の第 1 引数。prd/10-postgres.md §5.1）。
 *
 * キー空間を用途で分ける。1 引数版に混ぜると、`twitter_id` のハッシュと日付のキーが衝突して
 * 無関係に待ち合うことがある。**値は変えない・使い回さない**（新旧のプロセスが同時に動く瞬間に食い違う）。
 */
export const LockPurpose = {
  /** 同じユーザーの書き込み（投票・プレイ状態）。キーは twitter_id */
  userWrite: 1,
  /** 同じ日付の日次集計。キーは snapshot_date */
  dailyAggregate: 2,
} as const

/**
 * トランザクションの先頭で呼び、同じ（用途, キー）の書き込みを直列化する。
 *
 * Postgres の既定の分離レベル（READ COMMITTED）には InnoDB の gap lock が無く、
 * 「まだ無い行」への同時の DELETE + INSERT を止められない（PK 違反 23505 になる）。
 * その役目をここで明示的に担う。ロックはトランザクションの終わりで自動的に外れる。
 *
 * - 🔒 **トランザクションの外では呼ばない**（`_xact_` は即座に外れて何も守らない）。型で `Tx` に絞っている
 * - 🔒 **1 つのトランザクションで取るのは 1 つだけ**。2 つ取ると、取る順番しだいでデッドロックしうる
 * - キーは `hashtext` で 32 ビットに縮める。別のキーと衝突しても、一瞬待ち合うだけで結果は変わらない
 */
export const lockForWrite = async (
  tx: Tx,
  purpose: (typeof LockPurpose)[keyof typeof LockPurpose],
  key: string,
) => {
  await tx.execute(sql`select pg_advisory_xact_lock(${purpose}::int, hashtext(${key}))`)
}
