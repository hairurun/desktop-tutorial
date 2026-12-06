// Amazon Creators API（PA-API 5.0 の後継）を呼び出すツール群
// 必要なもの: Amazon アソシエイトの Credential ID / Secret とトラッキング ID

const API_BASE = "https://creatorsapi.amazon";

// 認証情報のバージョンごとのトークン取得先（3.1=北米, 3.2=欧州, 3.3=極東/日本）
const TOKEN_ENDPOINTS = {
  NA: "https://api.amazon.com/auth/o2/token",
  EU: "https://api.amazon.co.uk/auth/o2/token",
  FE: "https://api.amazon.co.jp/auth/o2/token",
};

const DEFAULT_RESOURCES = [
  "itemInfo.title",
  "itemInfo.byLineInfo",
  "itemInfo.features",
  "images.primary.medium",
  "offersV2.listings.price",
  "offersV2.listings.availability",
  "offersV2.listings.merchantInfo",
  "browseNodeInfo.websiteSalesRank",
];

// Workers のインスタンスが生きている間はトークンを使い回す（有効期限 3600 秒）
let tokenCache = { key: "", token: "", expiresAt: 0 };

async function getAccessToken(env) {
  const { AMAZON_CREDENTIAL_ID, AMAZON_CREDENTIAL_SECRET } = env;
  if (!AMAZON_CREDENTIAL_ID || !AMAZON_CREDENTIAL_SECRET) {
    throw new Error("AMAZON_CREDENTIAL_ID / AMAZON_CREDENTIAL_SECRET が設定されていません");
  }
  const region = (env.AMAZON_REGION || "FE").toUpperCase();
  const endpoint = TOKEN_ENDPOINTS[region];
  if (!endpoint) throw new Error(`AMAZON_REGION は NA / EU / FE のいずれかにしてください（現在: ${region}）`);

  const cacheKey = `${region}:${AMAZON_CREDENTIAL_ID}`;
  if (tokenCache.key === cacheKey && Date.now() < tokenCache.expiresAt) return tokenCache.token;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: AMAZON_CREDENTIAL_ID,
      client_secret: AMAZON_CREDENTIAL_SECRET,
      scope: "creatorsapi::default",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Amazon のトークン取得に失敗しました (${res.status}): ${data.error_description || data.error || "不明なエラー"}`);
  }
  const ttl = Number(data.expires_in) || 3600;
  tokenCache = { key: cacheKey, token: data.access_token, expiresAt: Date.now() + (ttl - 60) * 1000 };
  return data.access_token;
}

async function amazonPost(path, body, env) {
  if (!env.AMAZON_PARTNER_TAG) throw new Error("AMAZON_PARTNER_TAG（トラッキング ID）が設定されていません");
  const marketplace = env.AMAZON_MARKETPLACE || "www.amazon.co.jp";
  const token = await getAccessToken(env);
  const res = await fetch(API_BASE + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-marketplace": marketplace,
    },
    body: JSON.stringify({ partnerTag: env.AMAZON_PARTNER_TAG, marketplace, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) tokenCache.expiresAt = 0; // 次回はトークンを取り直す
    const e = data.errors?.[0];
    throw new Error(`Amazon API エラー (${res.status}): ${e ? `${e.code}: ${e.message}` : JSON.stringify(data)}`);
  }
  return data;
}

// 商品データから、エージェントが扱いやすい項目だけを取り出す
function formatItem(item) {
  const listing = item.offersV2?.listings?.[0];
  const money = listing?.price?.money;
  return {
    asin: item.asin,
    title: item.itemInfo?.title?.displayValue,
    brand: item.itemInfo?.byLineInfo?.brand?.displayValue ?? item.itemInfo?.byLineInfo?.manufacturer?.displayValue,
    price: money ? `${money.amount} ${money.currency}` : listing?.price?.displayAmount,
    availability: listing?.availability?.message ?? listing?.availability?.type,
    seller: listing?.merchantInfo?.name,
    sales_rank: item.browseNodeInfo?.websiteSalesRank?.salesRank,
    features: item.itemInfo?.features?.displayValues?.slice(0, 5),
    image: item.images?.primary?.medium?.url,
    url: item.detailPageURL,
  };
}

function formatErrors(data) {
  return (data.errors ?? []).map((e) => `${e.code}: ${e.message}`);
}

export const amazonTools = [
  {
    name: "amazon_search_products",
    description:
      "Amazon の商品をキーワードで検索し、商品名・価格・在庫・商品ページの URL を返す。1回で最大10件。購入はできないため、買う場合はユーザーに URL を渡す。",
    inputSchema: {
      type: "object",
      properties: {
        keywords: { type: "string", description: "検索キーワード" },
        search_index: {
          type: "string",
          default: "All",
          description: "カテゴリ（例: All, Books, Electronics, Computers, VideoGames, Kitchen, Fashion）",
        },
        item_count: { type: "integer", minimum: 1, maximum: 10, default: 10 },
        page: { type: "integer", minimum: 1, maximum: 10, default: 1 },
        min_price: { type: "integer", description: "最低価格（通貨の最小単位。日本なら円）" },
        max_price: { type: "integer", description: "最高価格（通貨の最小単位。日本なら円）" },
        sort_by: {
          type: "string",
          enum: ["Relevance", "Price:LowToHigh", "Price:HighToLow", "AvgCustomerReviews", "NewestArrivals", "Featured"],
        },
      },
      required: ["keywords"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async handler(args, env) {
      if (!args.keywords) throw new Error("keywords は必須です");
      const body = {
        keywords: args.keywords,
        searchIndex: args.search_index || "All",
        itemCount: Math.min(10, Math.max(1, Number(args.item_count) || 10)),
        itemPage: Math.min(10, Math.max(1, Number(args.page) || 1)),
        resources: DEFAULT_RESOURCES,
      };
      if (args.min_price) body.minPrice = Number(args.min_price);
      if (args.max_price) body.maxPrice = Number(args.max_price);
      if (args.sort_by) body.sortBy = args.sort_by;

      const data = await amazonPost("/catalog/v1/searchItems", body, env);
      const items = (data.searchResult?.items ?? []).map(formatItem);
      return {
        total: data.searchResult?.totalResultCount,
        search_url: data.searchResult?.searchURL,
        items,
        ...(data.errors ? { errors: formatErrors(data) } : {}),
      };
    },
  },
  {
    name: "amazon_get_products",
    description: "ASIN（商品ページ URL の /dp/ の後ろの10文字）または商品 URL から、最大10件の商品の詳しい情報と現在の価格を取得する。",
    inputSchema: {
      type: "object",
      properties: {
        asins: {
          type: "array",
          items: { type: "string" },
          maxItems: 10,
          description: "ASIN または Amazon の商品 URL のリスト",
        },
      },
      required: ["asins"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async handler(args, env) {
      const list = Array.isArray(args.asins) ? args.asins : [args.asins];
      const itemIds = list
        .map((s) => String(s ?? "").match(/(?:\/dp\/|\/gp\/product\/|^)([A-Z0-9]{10})(?:[/?]|$)/i)?.[1]?.toUpperCase())
        .filter(Boolean)
        .slice(0, 10);
      if (itemIds.length === 0) throw new Error("ASIN を読み取れませんでした");

      const data = await amazonPost(
        "/catalog/v1/getItems",
        { itemIds, itemIdType: "ASIN", resources: DEFAULT_RESOURCES },
        env
      );
      // ドキュメント内で itemsResult / itemResults の表記揺れがあるため両方を見る
      const items = (data.itemsResult?.items ?? data.itemResults?.items ?? []).map(formatItem);
      return { items, ...(data.errors ? { errors: formatErrors(data) } : {}) };
    },
  },
];
