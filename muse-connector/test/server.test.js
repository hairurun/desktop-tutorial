import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { oauth1Header } from "../src/oauth1.js";

const ENV = {
  MCP_AUTH_TOKEN: "secret-token",
  AMAZON_CREDENTIAL_ID: "cid",
  AMAZON_CREDENTIAL_SECRET: "csecret",
  AMAZON_PARTNER_TAG: "tag-22",
  AMAZON_REGION: "FE",
  AMAZON_MARKETPLACE: "www.amazon.co.jp",
  X_BEARER_TOKEN: "xbearer",
  X_ALLOW_POST: "false",
};

let calls;
function mockFetch(handler) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status = 200, body } = handler(String(url), init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
}

function rpc(method, params, { id = 1, token = "secret-token" } = {}) {
  return new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

beforeEach(() => mockFetch(() => ({ status: 500, body: {} })));

test("認証トークンが違うと 401", async () => {
  const res = await worker.fetch(rpc("tools/list", {}, { token: "wrong" }), ENV);
  assert.equal(res.status, 401);
});

test("initialize と tools/list（投稿ツールは既定で非表示）", async () => {
  let res = await worker.fetch(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }), ENV);
  let data = await res.json();
  assert.equal(data.result.protocolVersion, "2025-06-18");
  assert.equal(data.result.serverInfo.name, "muse-amazon-x-connector");

  res = await worker.fetch(rpc("tools/list", {}), ENV);
  data = await res.json();
  const names = data.result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ["amazon_get_products", "amazon_search_products", "x_get_post", "x_get_user", "x_get_user_posts", "x_search_posts"]);

  res = await worker.fetch(rpc("tools/list", {}), { ...ENV, X_ALLOW_POST: "true" });
  data = await res.json();
  assert.ok(data.result.tools.some((t) => t.name === "x_create_post"));
});

test("通知には 202 を返す", async () => {
  const req = new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret-token" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  const res = await worker.fetch(req, ENV);
  assert.equal(res.status, 202);
});

test("amazon_search_products: トークン取得→検索の流れ", async () => {
  mockFetch((url, init) => {
    if (url === "https://api.amazon.co.jp/auth/o2/token") {
      const b = JSON.parse(init.body);
      assert.equal(b.grant_type, "client_credentials");
      assert.equal(b.scope, "creatorsapi::default");
      return { body: { access_token: "Atc|abc", expires_in: 3600, token_type: "bearer" } };
    }
    if (url === "https://creatorsapi.amazon/catalog/v1/searchItems") {
      assert.equal(init.headers.Authorization, "Bearer Atc|abc");
      assert.equal(init.headers["x-marketplace"], "www.amazon.co.jp");
      const b = JSON.parse(init.body);
      assert.equal(b.keywords, "ワイヤレスイヤホン");
      assert.equal(b.partnerTag, "tag-22");
      assert.equal(b.maxPrice, 10000);
      return {
        body: {
          searchResult: {
            totalResultCount: 1,
            items: [
              {
                asin: "B0TEST0001",
                detailPageURL: "https://www.amazon.co.jp/dp/B0TEST0001?tag=tag-22",
                itemInfo: { title: { displayValue: "テストイヤホン" } },
                offersV2: { listings: [{ price: { money: { amount: 5980, currency: "JPY" } } }] },
              },
            ],
          },
        },
      };
    }
    return { status: 404, body: {} };
  });
  const res = await worker.fetch(
    rpc("tools/call", { name: "amazon_search_products", arguments: { keywords: "ワイヤレスイヤホン", max_price: 10000 } }),
    ENV
  );
  const data = await res.json();
  assert.equal(data.result.isError, undefined);
  const out = JSON.parse(data.result.content[0].text);
  assert.equal(out.items[0].title, "テストイヤホン");
  assert.equal(out.items[0].price, "5980 JPY");
});

test("amazon_get_products: URL から ASIN を取り出す", async () => {
  mockFetch((url, init) => {
    if (url.endsWith("/auth/o2/token")) return { body: { access_token: "t", expires_in: 3600 } };
    const b = JSON.parse(init.body);
    assert.deepEqual(b.itemIds, ["B0TEST0002", "B0TEST0003"]);
    return { body: { itemResults: { items: [{ asin: "B0TEST0002", itemInfo: { title: { displayValue: "A" } } }] } } };
  });
  const res = await worker.fetch(
    rpc("tools/call", {
      name: "amazon_get_products",
      arguments: { asins: ["https://www.amazon.co.jp/dp/B0TEST0002?th=1", "b0test0003"] },
    }),
    ENV
  );
  const out = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(out.items[0].asin, "B0TEST0002");
});

test("x_search_posts: 投稿者と URL を付けて返す", async () => {
  mockFetch((url, init) => {
    const u = new URL(url);
    assert.equal(u.pathname, "/2/tweets/search/recent");
    assert.equal(u.searchParams.get("query"), "Muse lang:ja");
    assert.equal(init.headers.Authorization, "Bearer xbearer");
    return {
      body: {
        data: [{ id: "1900000000000000001", text: "hello", author_id: "42", created_at: "2026-12-01T00:00:00Z" }],
        includes: { users: [{ id: "42", username: "alice", name: "Alice" }] },
        meta: { result_count: 1 },
      },
    };
  });
  const res = await worker.fetch(rpc("tools/call", { name: "x_search_posts", arguments: { query: "Muse lang:ja" } }), ENV);
  const out = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(out.posts[0].url, "https://x.com/alice/status/1900000000000000001");
  assert.equal(out.posts[0].author, "Alice (@alice)");
});

test("X API のクレジット不足はツールエラーとして返す", async () => {
  mockFetch(() => ({ status: 402, body: { title: "Payment Required", detail: "no credits" } }));
  const res = await worker.fetch(rpc("tools/call", { name: "x_get_user", arguments: { username: "@meta" } }), ENV);
  const data = await res.json();
  assert.equal(data.result.isError, true);
  assert.match(data.result.content[0].text, /クレジット/);
});

test("OAuth 1.0a 署名が X 公式ドキュメントの例と一致する", async () => {
  const header = await oauth1Header({
    method: "POST",
    url: "https://api.twitter.com/1.1/statuses/update.json?include_entities=true",
    consumerKey: "xvz1evFS4wEEPTGEFPHBog",
    consumerSecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
    token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
    tokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
    nonce: "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg",
    timestamp: 1318622958,
    formParams: { status: "Hello Ladies + Gentlemen, a signed OAuth request!" },
  });
  assert.match(header, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
});
