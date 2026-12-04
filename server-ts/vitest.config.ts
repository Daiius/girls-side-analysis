import { defineConfig } from 'vitest/config'

// 開発 DB を汚さないため、テストは別 database（`<PG_DATABASE>_test`）に対して走らせる。
// globalSetup が superuser で用意し、マイグレーションと seed を流して、teardown で drop する。
const testDatabase = `${process.env.PG_DATABASE ?? 'app'}_test`

export default defineConfig({
  test: {
    // db シングルトン（src/db/index.ts）が import 時に読む PG_DATABASE を
    // テスト DB に差し替える。
    env: {
      PG_DATABASE: testDatabase,
    },
    globalSetup: ['./test/globalSetup.ts'],
    include: ['src/**/*.test.ts'],
    // 単一 DB を共有するためテスト間の並行実行は無効化する。
    fileParallelism: false,
    sequence: { concurrent: false },
  },
})
