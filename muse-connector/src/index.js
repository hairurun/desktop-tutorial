// Muse 用カスタムコネクタ（Amazon + X）のエントリポイント
// Cloudflare Workers にデプロイして https://<名前>.<アカウント>.workers.dev/mcp を Muse に登録する。

import { McpServer, json } from "./mcp.js";
import { amazonTools } from "./amazon.js";
import { xTools } from "./x.js";

const server = new McpServer({
  name: "muse-amazon-x-connector",
  version: "1.0.0",
  tools: [...amazonTools, ...xTools],
});

// 長さが違っても処理時間が変わりにくい比較
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ ok: true, name: "muse-amazon-x-connector", mcp_endpoint: "/mcp" });
    }
    if (url.pathname !== "/mcp") return new Response("Not Found", { status: 404 });

    // 合言葉（MCP_AUTH_TOKEN）を知っている相手だけに使わせる
    if (!env.MCP_AUTH_TOKEN) {
      return json({ error: "サーバーに MCP_AUTH_TOKEN が設定されていません" }, 500);
    }
    const auth = request.headers.get("Authorization") || "";
    const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!safeEqual(given, env.MCP_AUTH_TOKEN)) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="mcp"' },
      });
    }

    return server.handleRequest(request, env);
  },
};
