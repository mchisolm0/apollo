// Stateless Streamable HTTP MCP endpoint for replying to App Store and Google
// Play reviews from Rakazo's inline OutgoingDraftCard.
import type { Inbox } from './inbox';
import { replyToStoreReview, reviewsConfig } from './reviews';
import { REPLY_LIMIT, type Store } from './stores/review';

const PROTOCOL_VERSION = '2025-03-26';

export const STORE_REVIEW_TOOLS = [
  {
    name: 'reply_to_app_store_review',
    description: 'Post or update the public developer reply on an Apple App Store review.',
    annotations: { title: 'App Store review', readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        reviewKey: {
          type: 'string',
          minLength: 1,
          readOnly: true,
          description: 'App Store review key (appstore:<appId>:<reviewId>)',
        },
        body: {
          type: 'string',
          minLength: 1,
          maxLength: REPLY_LIMIT.appstore,
          description: `Public developer reply text (max ${REPLY_LIMIT.appstore} characters)`,
        },
      },
      required: ['reviewKey', 'body'],
    },
  },
  {
    name: 'reply_to_google_play_review',
    description: 'Post or update the public developer reply on a Google Play review.',
    annotations: { title: 'Google Play review', readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        reviewKey: {
          type: 'string',
          minLength: 1,
          readOnly: true,
          description: 'Google Play review key (play:<package>:<reviewId>)',
        },
        body: {
          type: 'string',
          minLength: 1,
          maxLength: REPLY_LIMIT.play,
          description: `Public developer reply text (max ${REPLY_LIMIT.play} characters)`,
        },
      },
      required: ['reviewKey', 'body'],
    },
  },
] as const;

const TOOL_STORE: Record<string, Store> = {
  reply_to_app_store_review: 'appstore',
  reply_to_google_play_review: 'play',
};

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: Record<string, unknown>;
}

const rpcResult = (id: JsonRpcId, result: unknown) =>
  Response.json({ jsonrpc: '2.0', id, result });

const rpcError = (id: JsonRpcId, code: number, message: string, status = 200) =>
  Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status });

export async function handleRakazoMcp(
  request: Request,
  env: Env,
  inbox: DurableObjectStub<Inbox>,
): Promise<Response> {
  if (request.method === 'DELETE') return new Response(null, { status: 204 });
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST, DELETE' } });
  }

  let message: JsonRpcRequest;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rpcError(null, -32600, 'Invalid JSON-RPC request', 400);
    }
    message = parsed as JsonRpcRequest;
  } catch {
    return rpcError(null, -32700, 'Parse error', 400);
  }

  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(message.id ?? null, -32600, 'Invalid JSON-RPC request', 400);
  }

  // Notifications carry no id and expect 202 Accepted with no body.
  if (message.id === undefined) return new Response(null, { status: 202 });

  const id = message.id;
  switch (message.method) {
    case 'initialize': {
      const requested = typeof message.params?.protocolVersion === 'string'
        ? message.params.protocolVersion
        : PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: 'apollo-store-reviews', version: '1.0.0' },
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: STORE_REVIEW_TOOLS });
    case 'tools/call': {
      const name = message.params?.name;
      const args = message.params?.arguments;
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) {
        return rpcError(id, -32602, 'tools/call requires name and arguments object');
      }
      const expectedStore = TOOL_STORE[name];
      if (!expectedStore) return rpcError(id, -32602, `Unknown tool: ${name}`);
      const { reviewKey, body } = args as Record<string, unknown>;
      if (typeof reviewKey !== 'string' || typeof body !== 'string') {
        return rpcError(id, -32602, 'reviewKey and body must be strings');
      }
      const config = await reviewsConfig(env);
      if (!config) {
        return rpcResult(id, {
          content: [{ type: 'text', text: 'Store reviews are not configured on Apollo.' }],
          isError: true,
        });
      }
      const outcome = await replyToStoreReview(inbox, config, { expectedStore, reviewKey, body });
      return rpcResult(id, {
        content: [{ type: 'text', text: outcome.ok ? outcome.message : outcome.error }],
        ...(outcome.ok ? {} : { isError: true }),
      });
    }
    default:
      return rpcError(id, -32601, `Method not found: ${message.method}`);
  }
}
