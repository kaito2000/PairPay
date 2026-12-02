# PairPay (ペアペイ) ☕ - 夫婦特化型 共通家計簿＆折半精算 PWA

<p align="center">
  <img src="./public/icon-512.png" width="120" height="120" alt="PairPay App Icon" style="border-radius: 28px; box-shadow: 0 8px 30px rgba(0,0,0,0.12);" />
</p>

<p align="center">
  <strong>夫婦・カップル間の「共通費用の立替」「月末の折半/傾斜精算」を最小限のタップ数で記録・同期するPWAアプリ</strong><br>
  完全無料（GitHub Pages + Supabase無料枠）で、誰でも自分専用の家計簿として利用できます。
</p>

<p align="center">
  👉 <strong><a href="https://kaito2000.github.io/PairPay/">今すぐ使ってみる（Webアプリを開く）</a></strong>
</p>

---

## ✨ 主な特徴

- 🔢 **親指カスタムテンキー**: スマホ標準キーボードが画面を覆うストレスなし。電卓風テンキー＆`+1,000` `+5,000` `+10,000` のクイック加算ボタンで爆速入力。
- ⚖️ **リアルタイム折半・傾斜精算**: 登録した瞬間に「どちらからどちらへ何円送金するか」を常時1行表示。50:50のほか、60:40などの傾斜配分にも対応。
- 📱 **スマホ全画面PWA対応**: 「ホーム画面に追加」するだけで、URLバーのないネイティブアプリとして起動。Service Workerによるオフライン高速表示に対応。
- 📋 **LINE請求文面ワンタップコピー**: ボタン1つでおしゃれな絵文字付き請求文面をクリップボードにコピー。
- 🔒 **安心・安全のゼロサーバー費用**: 各自のSupabase（無料枠）に直接接続する「BYOD (Bring Your Own Database)」方式。作者のサーバーに個人データが保存されることは一切なく、プライバシーも万全です。

---

## 📖 ご利用ガイド（はじめのセットアップ手順）

### Step 1: アプリを開いてホーム画面に追加する (PWA化)

1. スマホのブラウザで **[PairPay (https://kaito2000.github.io/PairPay/)](https://kaito2000.github.io/PairPay/)** を開きます。
2. ホーム画面に追加します：
   - **iPhone (Safari)**: 画面下の共有ボタン（四角から上矢印） ➔ **「ホーム画面に追加」**
   - **Android (Chrome)**: 右上のメニュー（︙） ➔ **「アプリをインストール」** または **「ホーム画面に追加」**
3. ホーム画面に追加された「PairPay」アイコンをタップすると、**アドレスバーのない全画面ネイティブアプリ**として起動します。

---

### Step 2: 無料のSupabaseデータベースを準備する（約3分）

夫婦2台のスマホ間でリアルタイム同期を行うために、無料のデータベースを作成します。

1. **[supabase.com](https://supabase.com/)** にアクセスし、無料アカウントを作成して新しいプロジェクト（New Project）を作成します。
2. **テーブルの作成 (SQL実行)**:
   - Supabaseダッシュボードの左メニュー **「SQL Editor」** を開きます。
   - このリポジトリの [`supabase/schema.sql`](./supabase/schema.sql) の内容をすべてコピーして貼り付け、右下の **「RUN」** ボタンを押します。
   - **以前にセットアップ済みの方へ（権限の修正）**: 世帯の外の利用者が世帯情報を読めたり参加できたりする不備を修正しました。適用の前に、まず SQL Editor で次を実行して結果を保存してください（差分 SQL は `households` と `profiles` のポリシーをすべて削除するため、この控えが元の状態の記録になります）:
     `select tablename, policyname, permissive, cmd, roles, qual, with_check from pg_policies where schemaname='public' and tablename in ('households','profiles','expenses','settlement_logs','recurring_templates');`
   - 結果を保存したら、同じ SQL Editor で [`supabase/dev12-rls.sql`](./supabase/dev12-rls.sql) を実行してください（戻す場合は [`supabase/dev12-rls-rollback.sql`](./supabase/dev12-rls-rollback.sql)）。「RPC 関数がありません」と表示された場合は、先に最新の `schema.sql` を実行してください。
   - 招待コードは過去に他の利用者から読めた可能性があるため、適用後に再発行してください（`<世帯ID>` は自分の世帯の `id` に置き換えます。参加済みの端末には影響しません）:
     `update public.households set join_code = upper(substring(replace(gen_random_uuid()::text, '-', '') from 1 for 6)) where id = '<世帯ID>';`
3. **匿名認証の有効化**:
   - 左メニュー **「Authentication」>「Providers」** を開きます。
   - リスト内の **「Anonymous Sign-ins」** を見つけて **ON** にし、保存します。
4. **URLとキーの取得**:
   - 左メニュー **「Project Settings（⚙マーク）」>「API」** を開きます。
   - `Project URL` と `Project API keys` の **`anon` `public`** キーをコピーします。

---

### Step 3: アプリで接続＆世帯を作成する（代表者の方）

1. PairPayアプリの右上 **「⚙（設定）」** をタップします。
2. **「Supabase 連携設定」** に、先ほど取得した `Project URL` と `Anon Key` を貼り付けて **「接続して同期を開始」** を押します。
3. 接続に成功すると、画面上部に **「🟢 クラウド同期中」** と表示され、設定画面に **「現在の世帯招待コード（6桁の英数字）」** が発行されます。
4. この招待コードをコピーして、パートナーにLINEなどで共有してください。

---

### Step 4: パートナーの端末を繋げる

1. パートナーのスマホでもPairPayを開き、ホーム画面に追加します。
2. 同様に **「⚙（設定）」** を開き、Step 2 で取得した同じ `Project URL` と `Anon Key` を入力して接続します。
3. 設定画面の **「別の世帯に参加する」** に、共有された **「6桁の招待コード」** を入力して **「参加」** を押します。
4. 🎉 **これで完了です！** 片方が支出を記録すると、もう片方の画面がリアルタイムに自動更新されます。

---

## 💡 日常の使い方

### 1. 支出を記録する
- 画面下の **「＋ 支出を記録する」** をタップ。
- カスタムテンキーで金額を入力（`+1,000` などのクイック加算も便利です）。
- 「誰が払ったか（夫 / 妻）」と「カテゴリ」を選択し、必要に応じてメモを入力して **「この内容で記録する」** を押します。

### 2. 月末に精算する
- トップ画面の黒い精算カードに「👉 妻 ➔ 夫 へ 【¥XX,XXX】 送金」と常にリアルタイム表示されています。
- **「LINE文面コピー」** を押すと、そのまま送れる請求テキストがコピーされます。
- 送金が済んだら **「精算完了にする」** を押すと、当月分の支出がアーカイブされ、差額0円にリセットされます。

### 3. 設定の変更
- アプリ右上の **「⚙（設定）」** から、夫婦の呼び名（ニックネーム）や負担割合（折半 50:50 のほか、60:40 など）をいつでもスライダーで調整できます。

---

## 🛠 技術スタック & 開発手順

- **フロントエンド**: Vite 6, TypeScript, Tailwind CSS v4, Lucide Icons
- **バックエンド / DB**: Supabase (PostgreSQL, Row Level Security, Realtime WebSocket, Anonymous Auth)
- **ホスティング**: GitHub Pages (GitHub Actions CI/CD 自動デプロイ)
- **PWA**: Web App Manifest, Service Worker (キャッシュファースト / オフライン対応)

### ローカルでの開発

前提: **Node.js 22 以上** が必要です。

```bash
# 依存関係のインストール
npm install

# 開発サーバーの起動 (http://localhost:5173)
npm run dev

# 型チェック (対象は src)
npm run typecheck

# すべてのテスト (Node 22 を使用。Supabase などの外部には接続せず、環境変数も不要です)
npm test

# データベース権限 (RLS) のテストだけを実行 (ローカルの PGlite)
npm run test:rls

# プロダクションビルド
npm run build
```

PR を作ると、型チェック、テスト、ビルドが GitHub Actions で自動実行されます（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）。
`tests/` には現在の挙動を固定するテストがあります。「不具合の固定」とコメントしたテストは望ましい仕様ではないため、挙動を直すときはテストも更新してください。

---

## 📄 ライセンス

MIT License
