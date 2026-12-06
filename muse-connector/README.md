# Muse 用 Amazon / X コネクタ

Meta の AI エージェント「Muse」から、Amazon の商品検索と X (Twitter) の閲覧・投稿を行えるようにするためのリモート MCP サーバー。
Muse の「カスタムコネクタ」機能（チャットで作成を頼む方式）から接続して使う。

```
Muse ──(HTTPS + 合言葉)──> このサーバー (Cloudflare Workers) ──> Amazon Creators API
                                                          └──> X API v2
```

## 使えるツール

| ツール | 内容 | 必要な設定 |
|---|---|---|
| `amazon_search_products` | キーワードで商品を検索し、価格・在庫・URL を返す | Amazon |
| `amazon_get_products` | ASIN か商品 URL から最新の価格や詳細を取得する | Amazon |
| `x_search_posts` | 直近7日間の投稿を検索する | X（読み取り） |
| `x_get_user` | プロフィールとフォロワー数などを取得する | X（読み取り） |
| `x_get_user_posts` | 指定ユーザーの最近の投稿を取得する | X（読み取り） |
| `x_get_post` | 投稿 ID や URL から投稿を取得する | X（読み取り） |
| `x_create_post` | 自分のアカウントで投稿・返信する（既定では無効） | X（投稿） |

Amazon での購入やカート操作はできない。公式 API に該当する機能がないためである。購入する場合は、Muse が返した商品 URL を開いて自分で買う。

## 事前に用意するもの

### 1. X API（Twitter）

1. https://console.x.com で開発者アカウントを作り、App を作成する。
2. 従量課金のクレジットを購入する。読み取りは取得した投稿1件ごとに課金される（2026年12月時点で1件あたり約 0.005 ドル。最新の料金は公式の料金ページで確認する）。
3. 読み取りだけなら **Bearer Token** をコピーする。
4. 投稿も行う場合は、App の権限を「Read and write」にしたうえで、**API Key / API Key Secret / Access Token / Access Token Secret** の4つを発行する。

### 2. Amazon Creators API

1. Amazon アソシエイト（https://affiliate.amazon.co.jp ）に登録する。
2. アソシエイト・セントラルの Creators API のページで **Credential ID / Credential Secret** を発行する。
3. **トラッキング ID**（例: `yourname-22`）を確認する。

注意: Creators API は旧 PA-API と同じく、一定期間内に紹介売上の実績がないと利用できない場合がある。登録したばかりでは API がエラーを返すことがある。

### 3. Cloudflare アカウント（無料プランでよい）

Muse は Meta のクラウド上で動くため、自分の PC で動かしたサーバーには接続できない。インターネットから HTTPS で接続できる場所に置く必要があるので、ここでは Cloudflare Workers を使う。

## デプロイ手順

```bash
cd muse-connector
npm install
npx wrangler login

# 合言葉（Muse だけが知っているパスワード）を作る
openssl rand -hex 32        # 出てきた文字列を控えておく

# 秘密の値を登録する（1つずつ入力を求められる）
npx wrangler secret put MCP_AUTH_TOKEN
npx wrangler secret put X_BEARER_TOKEN
npx wrangler secret put AMAZON_CREDENTIAL_ID
npx wrangler secret put AMAZON_CREDENTIAL_SECRET
npx wrangler secret put AMAZON_PARTNER_TAG

# 投稿もしたい場合のみ
npx wrangler secret put X_API_KEY
npx wrangler secret put X_API_SECRET
npx wrangler secret put X_ACCESS_TOKEN
npx wrangler secret put X_ACCESS_TOKEN_SECRET
# さらに wrangler.toml の X_ALLOW_POST を "true" にする

npm run deploy
```

デプロイすると `https://muse-amazon-x-connector.<アカウント名>.workers.dev` という URL が表示される。
ブラウザでこの URL を開き、`{"ok":true,...}` と表示されれば動いている。

Amazon と X のどちらか一方だけを使う場合は、使わない方の値は登録しなくてよい。そのツールを呼んだときに「設定されていません」というエラーが返るだけである。

## Muse への登録

Muse のチャットで次のように頼む。

> Build a custom connector to my server. It is a remote MCP server over streamable HTTP at
> https://muse-amazon-x-connector.<アカウント名>.workers.dev/mcp
> and it requires an Authorization header (Bearer token). Save it as a skill so I can use it in every chat.

1. Muse が認証情報の入力画面を出すので、`Bearer <合言葉>` の形式、または合言葉そのものを入力する（どちらの形式を求められるかは Muse の画面に従う）。
2. Muse がツール一覧を読み込んでテストを行う。確認画面が出たら「Continue」を押す。
3. 「スキルとして保存するか」と聞かれたら「yes」を選ぶ。以降のチャットでも使えるようになる。

使い方の例:

- 「Amazon で1万円以下のワイヤレスイヤホンを評価順に5つ探して」
- 「この商品の今の値段を教えて https://www.amazon.co.jp/dp/XXXXXXXXXX 」
- 「X で『Muse』について日本語で話題になっている投稿を見せて」
- 「@Meta の最近の投稿をまとめて」

## 安全上の注意

- 合言葉（`MCP_AUTH_TOKEN`）を知っている人は、誰でもこのサーバーを使える。つまり、あなたの X API のクレジットも使える。合言葉は他人に教えない。漏れた場合は `wrangler secret put MCP_AUTH_TOKEN` で変更し、Muse 側の登録もやり直す。
- 投稿ツールは既定で無効にしてある。有効にする場合は、Muse の設定でこのコネクタを「毎回承認が必要」にしておくと、意図しない投稿を防げる。
- Meta はカスタムコネクタの審査を行わない。Muse に渡したデータはこのサーバーを経由して Amazon と X に送られる。
- 2026年12月時点の情報では、Muse は米国在住の成人のみが利用できる。日本から使えない場合は、このサーバー自体は動いても Muse から接続できない。

## 開発

```bash
cp .dev.vars.example .dev.vars   # 値を入れる
npm run dev                      # http://localhost:8787/mcp で起動
npm test                         # 外部 API を呼ばない単体テスト
```

依存ライブラリを使わずに MCP（Streamable HTTP、ステートレス、JSON 応答）を実装している。ファイル構成は次の通り。

- `src/index.js` … 入口。合言葉の確認とルーティング
- `src/mcp.js` … MCP のやり取り（initialize / tools/list / tools/call）
- `src/amazon.js` … Amazon Creators API のツール
- `src/x.js` … X API v2 のツール
- `src/oauth1.js` … X への投稿に使う OAuth 1.0a 署名
