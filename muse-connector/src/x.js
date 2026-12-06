// X (Twitter) API v2 を呼び出すツール群
// 読み取り: App-only Bearer Token（X_BEARER_TOKEN）
// 投稿: OAuth 1.0a ユーザー権限（X_API_KEY など4つ）+ X_ALLOW_POST=true のときだけ有効

import { oauth1Header } from "./oauth1.js";

const X_API = "https://api.x.com/2";
const TWEET_FIELDS = "created_at,public_metrics,author_id,lang,conversation_id";
const USER_FIELDS = "username,name,description,public_metrics,verified,created_at";

async function xGet(path, params, env) {
  if (!env.X_BEARER_TOKEN) throw new Error("X_BEARER_TOKEN が設定されていません");
  const url = new URL(X_API + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const res = await fetch(url, { headers: { Authorization: `Bearer ${env.X_BEARER_TOKEN}` } });
  return handleXResponse(res);
}

async function handleXResponse(res) {
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const detail = data.detail || data.title || data.errors?.[0]?.message || text;
    if (res.status === 402) throw new Error(`X API のクレジットが不足しています (402): ${detail}`);
    if (res.status === 429) throw new Error(`X API のレート制限に達しました (429)。時間をおいて再試行してください`);
    throw new Error(`X API エラー (${res.status}): ${detail}`);
  }
  return data;
}

// 投稿一覧を、投稿者情報と URL 付きの読みやすい形に整える
function formatPosts(data) {
  const users = new Map((data.includes?.users ?? []).map((u) => [u.id, u]));
  return (data.data ?? []).map((t) => {
    const u = users.get(t.author_id);
    return {
      id: t.id,
      author: u ? `${u.name} (@${u.username})` : t.author_id,
      created_at: t.created_at,
      text: t.text,
      metrics: t.public_metrics,
      url: u ? `https://x.com/${u.username}/status/${t.id}` : `https://x.com/i/web/status/${t.id}`,
    };
  });
}

function clampInt(v, min, max, def) {
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function normalizeUsername(name) {
  return String(name ?? "").trim().replace(/^@/, "");
}

export const xTools = [
  {
    name: "x_search_posts",
    description:
      "X (Twitter) の直近7日間の投稿をキーワード検索する。query には X の検索演算子が使える（例: 'Muse lang:ja -is:retweet', 'from:username'）。取得した投稿数に応じて X API の料金がかかる。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "検索クエリ（X の検索演算子が使える）" },
        max_results: { type: "integer", minimum: 10, maximum: 100, default: 10, description: "取得件数（10〜100）" },
        sort_order: { type: "string", enum: ["recency", "relevancy"], default: "recency" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async handler(args, env) {
      if (!args.query) throw new Error("query は必須です");
      const data = await xGet(
        "/tweets/search/recent",
        {
          query: args.query,
          max_results: clampInt(args.max_results, 10, 100, 10),
          sort_order: args.sort_order,
          "tweet.fields": TWEET_FIELDS,
          expansions: "author_id",
          "user.fields": "username,name",
        },
        env
      );
      return { result_count: data.meta?.result_count ?? 0, posts: formatPosts(data) };
    },
  },
  {
    name: "x_get_user",
    description: "X (Twitter) のユーザー名（@なしでも可）からプロフィール情報とフォロワー数などを取得する。",
    inputSchema: {
      type: "object",
      properties: { username: { type: "string", description: "ユーザー名（例: 'Meta' や '@Meta'）" } },
      required: ["username"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async handler(args, env) {
      const username = normalizeUsername(args.username);
      if (!username) throw new Error("username は必須です");
      const data = await xGet(`/users/by/username/${encodeURIComponent(username)}`, { "user.fields": USER_FIELDS }, env);
      return { ...data.data, url: `https://x.com/${data.data.username}` };
    },
  },
  {
    name: "x_get_user_posts",
    description: "指定したユーザーの最近の投稿（タイムライン）を取得する。リポストや返信を除外することもできる。",
    inputSchema: {
      type: "object",
      properties: {
        username: { type: "string", description: "ユーザー名（@なしでも可）" },
        max_results: { type: "integer", minimum: 5, maximum: 100, default: 10 },
        exclude_replies: { type: "boolean", default: true },
        exclude_reposts: { type: "boolean", default: true },
      },
      required: ["username"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async handler(args, env) {
      const username = normalizeUsername(args.username);
      if (!username) throw new Error("username は必須です");
      const user = await xGet(`/users/by/username/${encodeURIComponent(username)}`, {}, env);
      const exclude = [];
      if (args.exclude_replies !== false) exclude.push("replies");
      if (args.exclude_reposts !== false) exclude.push("retweets");
      const data = await xGet(
        `/users/${user.data.id}/tweets`,
        {
          max_results: clampInt(args.max_results, 5, 100, 10),
          exclude: exclude.join(","),
          "tweet.fields": TWEET_FIELDS,
          expansions: "author_id",
          "user.fields": "username,name",
        },
        env
      );
      return { user: `${user.data.name} (@${user.data.username})`, posts: formatPosts(data) };
    },
  },
  {
    name: "x_get_post",
    description: "投稿 ID または投稿 URL（https://x.com/.../status/123...）から投稿の本文と反応数を取得する。",
    inputSchema: {
      type: "object",
      properties: { id_or_url: { type: "string", description: "投稿 ID か投稿 URL" } },
      required: ["id_or_url"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async handler(args, env) {
      const m = String(args.id_or_url ?? "").match(/(\d{5,25})(?!.*\d{5,})/);
      if (!m) throw new Error("投稿 ID を読み取れませんでした");
      const data = await xGet(
        `/tweets/${m[1]}`,
        { "tweet.fields": TWEET_FIELDS, expansions: "author_id", "user.fields": "username,name" },
        env
      );
      return formatPosts({ data: [data.data], includes: data.includes })[0];
    },
  },
  {
    name: "x_create_post",
    description:
      "ユーザー本人のアカウントで X に投稿する。実行前に必ずユーザーに投稿内容を見せて確認を取ること。reply_to_id を指定すると返信になる。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "投稿本文" },
        reply_to_id: { type: "string", description: "返信先の投稿 ID（任意）" },
      },
      required: ["text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    // 投稿は明示的に許可したときだけツール一覧に出す
    enabled: (env) => String(env.X_ALLOW_POST).toLowerCase() === "true",
    async handler(args, env) {
      const { X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET } = env;
      if (!X_API_KEY || !X_API_SECRET || !X_ACCESS_TOKEN || !X_ACCESS_TOKEN_SECRET) {
        throw new Error("投稿用の認証情報（X_API_KEY / X_API_SECRET / X_ACCESS_TOKEN / X_ACCESS_TOKEN_SECRET）が足りません");
      }
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("text は必須です");
      const body = { text };
      if (args.reply_to_id) body.reply = { in_reply_to_tweet_id: String(args.reply_to_id) };

      const url = `${X_API}/tweets`;
      const auth = await oauth1Header({
        method: "POST",
        url,
        consumerKey: X_API_KEY,
        consumerSecret: X_API_SECRET,
        token: X_ACCESS_TOKEN,
        tokenSecret: X_ACCESS_TOKEN_SECRET,
      });
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await handleXResponse(res);
      return { id: data.data.id, text: data.data.text, url: `https://x.com/i/web/status/${data.data.id}` };
    },
  },
];
