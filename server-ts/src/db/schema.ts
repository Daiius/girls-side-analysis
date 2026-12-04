import {
  pgTable,
  primaryKey,
  smallint,
  varchar,
  timestamp,
  date,
  integer,
  text,
  boolean,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Postgres 18（prd/10-postgres.md）。表名は小文字の snake_case（§3.1）。
// TS 側の名前（characters / votes / latestVotes …）は MySQL の頃から変えていない。
//
// ⚠️ 意味の制約（CHECK）は prd/10 §4.2。値の下限は MySQL の `unsigned` の代わりでもある。
// ⚠️ インデックス名はスキーマ全体で一意（MySQL は表ごと）。表名を前に付ける（§3.1）。

/**
 * 登場人物を記録したテーブル
 */
export const characters = pgTable(
  'characters',
  {
    series:
      smallint('series').notNull(),
    sort:
      smallint('sort').notNull(),
    name:
      varchar('name', { length: 20 }).unique().notNull(),
    // 名前の読み（ひらがな・姓名間の区切りなし）。キャラ検索用。
    // MySQL の頃は既存 DB への後付けで default('') を持っていたが、Postgres では作り直すので外した。
    reading:
      varchar('reading', { length: 40 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.series, table.sort] }),
    check('characters_series_check', sql`${table.series} >= 1`),
    check('characters_sort_check', sql`${table.sort} >= 1`),
    check('characters_name_check', sql`${table.name} <> ''`),
    check('characters_reading_check', sql`${table.reading} <> ''`),
  ],
);

/**
 * 推しデータ登録
 */
export const votes = pgTable(
  'votes',
  {
    twitterID:
      varchar('twitter_id', { length: 32 }).notNull(),
    // 同日内の精度は不要なため DATE。mode:'string' で 'YYYY-MM-DD' を
    // ドライバ TZ 解釈を介さずそのまま扱う。
    votedDate:
      date('voted_date', { mode: 'string' }).notNull(),

    characterName:
      varchar('character_name', { length: 20 }).notNull()
        .references(
          () => characters.name,
          { onUpdate: 'cascade', onDelete: 'restrict' }
        ),
    level:
      smallint('level').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.twitterID,
        table.votedDate,
        table.characterName,
      ]
    }),
    check('votes_level_check', sql`${table.level} >= 0`),
    check('votes_twitter_id_check', sql`${table.twitterID} <> ''`),
  ],
);

/**
 * ユーザごとの「現在の推し set」。
 * read 中心ワークロード向けに、最新投票を毎 read 計算する代わりに保持する。
 * 投票時に per-user で DELETE + INSERT して置き換える。
 */
export const latestVotes = pgTable(
  'latest_votes',
  {
    twitterID:
      varchar('twitter_id', { length: 32 }).notNull(),
    votedDate:
      date('voted_date', { mode: 'string' }).notNull(),
    characterName:
      varchar('character_name', { length: 20 }).notNull()
        .references(
          () => characters.name,
          { onUpdate: 'cascade', onDelete: 'restrict' }
        ),
    level:
      smallint('level').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.twitterID, table.characterName] }),
    index('latest_votes_character_name_idx').on(table.characterName),
    check('latest_votes_level_check', sql`${table.level} >= 0`),
    check('latest_votes_twitter_id_check', sql`${table.twitterID} <> ''`),
  ],
);

/**
 * 過去日の pair 集計 snapshot。
 * 夜間 cron が「昨日終了時点」の LatestVotes を集計して書き込む。
 * 今日分は LatestVotes 集計で代替するため、ここには含めない。
 */
export const dailyOshiCount = pgTable(
  'daily_oshi_count',
  {
    snapshotDate:
      date('snapshot_date', { mode: 'string' }).notNull(),
    oshi:
      varchar('oshi', { length: 20 }).notNull()
        .references(
          () => characters.name,
          { onUpdate: 'cascade', onDelete: 'restrict' }
        ),
    relatedChara:
      varchar('related_chara', { length: 20 }).notNull()
        .references(
          () => characters.name,
          { onUpdate: 'cascade', onDelete: 'restrict' }
        ),
    count:
      integer('count').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.snapshotDate, table.oshi, table.relatedChara],
    }),
    index('daily_oshi_count_oshi_date_idx').on(table.oshi, table.snapshotDate),
    // 集計の SQL は共起した組だけを、自分自身を除いて入れる（prd/05 §2）
    check('daily_oshi_count_count_check', sql`${table.count} >= 1`),
    check('daily_oshi_count_pair_check', sql`${table.oshi} <> ${table.relatedChara}`),
  ],
);

/**
 * GSシリーズのプレイ状態の選択肢テーブル
 */
export const userStatesMaster = pgTable(
  'user_states_master',
  {
    state:
      varchar('state', { length: 20 }).primaryKey(),
    sort:
      smallint('sort').notNull(),
  },
  (table) => [
    check('user_states_master_sort_check', sql`${table.sort} >= 0`),
  ],
);

/**
 * TwitterIDとGSシリーズのプレイ状態を紐づけるテーブル
 */
export const userStates = pgTable(
  'user_states',
  {
    // MySQL の頃は varchar(20) だった（prd/03 §6 の負債）。移行で 32 にそろえた（prd/10 §3.4）。
    twitterID:
      varchar('twitter_id', { length: 32 }).notNull(),
    recordedDate:
      date('recorded_date', { mode: 'string' }).notNull(),
    series:
      smallint('series').notNull(),
    status:
      varchar('status', { length: 20 }).notNull()
        .references(
          () => userStatesMaster.state,
          { onUpdate: 'cascade', onDelete: 'restrict' }
        ),
  },
  (table) => [
    primaryKey({ columns: [
      table.twitterID,
      table.recordedDate,
      table.series
    ]}),
    // series の上限は付けない（GS5 が来る）。妥当性はアプリで検証する（prd/04 §4.2）
    check('user_states_series_check', sql`${table.series} >= 1`),
    check('user_states_twitter_id_check', sql`${table.twitterID} <> ''`),
  ],
);

// ============================================================
// better-auth 認証テーブル
// ============================================================
// CLI @better-auth/cli で生成した雛形を本プロジェクトに統合。
// twitterId は user.additionalFields で拡張した独自カラム。
//
// 表 `user` は Postgres の予約語なので `users` にした（prd/10 §3.1）。better-auth には
// lib/auth.ts の `user.modelName` で伝える。
//
// ID 列は DB の既定値でも UUID を振れるようにしておく（prd/10 §3.2）。pg 方言の better-auth が
// ID を JS 側で振らずに DB へ任せる構成があるため。JS 側が振るなら既定値は使われない。
// 日時は timestamptz（接続の時刻帯に依存しない）。

const authId = () =>
  varchar('id', { length: 36 })
    .primaryKey()
    .default(sql`gen_random_uuid()::text`);

const timestamptz = (name: string) =>
  timestamp(name, { precision: 3, withTimezone: true });

export const user = pgTable('users', {
  id: authId(),
  name: varchar('name', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  twitterId: varchar('twitter_id', { length: 32 }).unique(),
  createdAt: timestamptz('created_at').defaultNow().notNull(),
  updatedAt: timestamptz('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const session = pgTable(
  'session',
  {
    id: authId(),
    expiresAt: timestamptz('expires_at').notNull(),
    token: varchar('token', { length: 255 }).notNull().unique(),
    createdAt: timestamptz('created_at').defaultNow().notNull(),
    updatedAt: timestamptz('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: varchar('user_id', { length: 36 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('session_user_id_idx').on(table.userId)],
);

export const account = pgTable(
  'account',
  {
    id: authId(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: varchar('user_id', { length: 36 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamptz('access_token_expires_at'),
    refreshTokenExpiresAt: timestamptz('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamptz('created_at').defaultNow().notNull(),
    updatedAt: timestamptz('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('account_user_id_idx').on(table.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: authId(),
    identifier: varchar('identifier', { length: 255 }).notNull(),
    value: text('value').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: timestamptz('created_at').defaultNow().notNull(),
    updatedAt: timestamptz('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);
