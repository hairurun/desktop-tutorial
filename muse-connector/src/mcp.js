// 最小構成の MCP サーバー（Streamable HTTP / ステートレス / JSON 応答）
// 依存ライブラリなしで Cloudflare Workers・Node.js の両方で動く。

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export class McpServer {
  constructor({ name, version, tools }) {
    this.info = { name, version };
    this.tools = tools; // [{ name, description, inputSchema, handler(args, env) }]
  }

  async handleRequest(request, env) {
    if (request.method === "GET" || request.method === "DELETE") {
      // ステートレス運用のため SSE ストリームやセッション削除は提供しない
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }

    const messages = Array.isArray(body) ? body : [body];
    const responses = [];
    for (const msg of messages) {
      const res = await this.dispatch(msg, env);
      if (res) responses.push(res);
    }
    if (responses.length === 0) return new Response(null, { status: 202 });
    return json(Array.isArray(body) ? responses : responses[0]);
  }

  async dispatch(msg, env) {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return rpcError(msg?.id ?? null, -32600, "Invalid Request");
    }
    const isNotification = msg.id === undefined;
    if (isNotification) return null; // notifications/initialized など

    const { id, method, params = {} } = msg;
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.info,
          instructions:
            "Amazon の商品検索・商品情報取得と、X (Twitter) の投稿検索・ユーザー情報・タイムライン取得ができます。" +
            "x_create_post はサーバー側で許可されている場合のみ投稿できます。",
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, {
          tools: this.tools
            .filter((t) => !t.enabled || t.enabled(env))
            .map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
        });
      case "tools/call": {
        const tool = this.tools.find((t) => t.name === params.name && (!t.enabled || t.enabled(env)));
        if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
        try {
          const result = await tool.handler(params.arguments ?? {}, env);
          return rpcResult(id, {
            content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result, null, 2) }],
          });
        } catch (err) {
          // ツール実行エラーは isError で返し、エージェント側に内容を見せる
          return rpcResult(id, { content: [{ type: "text", text: `エラー: ${err.message}` }], isError: true });
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  }
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
