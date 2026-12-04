import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { eq } from 'drizzle-orm';

import { db } from '../db';
import {
  user,
  session,
  account,
  verification,
} from '../db/schema';

const required = (name: string, value: string | undefined): string => {
  if (!value) throw new Error(`${name} is required`);
  return value;
};

// 本番はフロントと API が別サブドメインで動くため、共通の親ドメインを
// AUTH_COOKIE_DOMAIN に設定して cookie を共有する（prd/06-auth-and-privacy.md §1.2）。
// ローカルでは未設定（localhost で同一ホスト）。
// 具体的なドメインは環境変数で与える。public リポジトリには書かない（AGENTS.md）。
const cookieDomain = process.env.AUTH_COOKIE_DOMAIN;

// フロントエンドの origin。CORS の許可と trustedOrigins に使う。
const frontendOrigin = required(
  'BETTER_AUTH_URL',
  process.env.BETTER_AUTH_URL,
);

export const auth = betterAuth({
  appName: 'girls-side-analysis',
  baseURL: frontendOrigin,
  secret: required('BETTER_AUTH_SECRET', process.env.BETTER_AUTH_SECRET),

  // Postgres（prd/10-postgres.md）。表 `user` は予約語なので DB の上では `users`（§3.1）。
  // schema のキーは better-auth のモデル名で、`user.modelName` で表の名前を伝える。
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: { users: user, session, account, verification },
  }),

  socialProviders: {
    twitter: {
      clientId: required('TWITTER_CLIENT_ID', process.env.TWITTER_CLIENT_ID),
      clientSecret: required('TWITTER_CLIENT_SECRET', process.env.TWITTER_CLIENT_SECRET),
      // X Developer Portal で承認されている scope と完全一致させる
      // （better-auth デフォルトの `offline.access` は portal で未承認のため
      //   disableDefaultScope:true で除外）。
      // 本プロジェクトは tweet / email を実利用しないが、portal の承認状況に
      // 合わせて mismatch を避けるためこの 3 つを指定。portal で scope を
      // 減らした場合はここも同期して減らすこと。
      disableDefaultScope: true,
      scope: ['users.read', 'tweet.read', 'users.email'],
      // 念のため email 未取得時の保険（schema 側で notNull のため）。
      // 通常は Twitter から confirmed_email が返ってくる。
      mapProfileToUser: (profile) => ({
        email:
          profile.data.email
          ?? `${profile.data.username ?? profile.data.id}@twitter.local`,
      }),
    },
  },

  trustedOrigins: [frontendOrigin],

  // user.twitterId は Twitter user id を保持するカスタムカラム。
  // 既存の Votes.twitter_id / UserStates.twitter_id と紐づけるため。
  user: {
    modelName: 'users',
    additionalFields: {
      twitterId: {
        type: 'string',
        required: false,
        input: false,
      },
    },
  },

  // Twitter account が連携されたタイミングで twitterId を user に同期する
  databaseHooks: {
    account: {
      create: {
        after: async (acc) => {
          if (acc.providerId === 'twitter' && acc.accountId) {
            await db
              .update(user)
              .set({ twitterId: acc.accountId })
              .where(eq(user.id, acc.userId));
          }
        },
      },
    },
  },

  advanced: {
    cookiePrefix: 'gsa',
    ...(cookieDomain && {
      defaultCookieAttributes: {
        domain: cookieDomain,
        secure: true,
        sameSite: 'lax' as const,
      },
    }),
  },
});
