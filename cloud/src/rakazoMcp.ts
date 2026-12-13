// Stateless Streamable HTTP MCP endpoint for replying to App Store and Google
// Play reviews from Rakazo's inline OutgoingDraftCard.
import type { Inbox } from './inbox';
import { replyToStoreReview, reviewsConfig } from './reviews';
import { REPLY_LIMIT, type Store } from './stores/review';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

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

type JsonRpcId = string | number;
type JsonRpcPayload = { jsonrpc: '2.0'; id: JsonRpcId | null; result?: unknown; error?: { code: number; message: string } };

const isValidId = (value: unknown): value is JsonRpcId =>
  typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value));

const rpcResult = (id: JsonRpcId, result: unknown): JsonRpcPayload => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: JsonRpcId | null, code: number, message: string): JsonRpcPayload => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});

async function handleOneMessage(
  raw: unknown,
  env: Env,
  inbox: DurableObjectStub<Inbox>,
): Promise<JsonRpcPayload | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return rpcError(null, -32600, 'Invalid JSON-RPC request');
  }
  const message = raw as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  if (hasId && !isValidId(message.id)) {
    return rpcError(null, -32600, 'JSON-RPC id must be a string or integer');
  }
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(hasId && isValidId(message.id) ? message.id : null, -32600, 'Invalid JSON-RPC request');
  }
  if (!hasId) return null;

  const id = message.id as JsonRpcId;
  const params =
    message.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? (message.params as Record<string, unknown>)
      : undefined;

  switch (message.method) {
    case 'initialize': {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined;
      const protocolVersion =
        requested && SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'apollo-store-reviews', version: '1.0.0' },
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: STORE_REVIEW_TOOLS });
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments;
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

export async function handleRakazoMcp(
  request: Request,
  env: Env,
  inbox: DurableObjectStub<Inbox>,
): Promise<Response> {
  // Server-to-server MCP endpoint: reject browser cross-origin calls per Streamable HTTP spec.
  if (request.headers.get('origin')) return new Response('Forbidden', { status: 403 });
  if (request.method === 'DELETE') return new Response(null, { status: 204 });
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST, DELETE' } });
  }

  const versionHeader = request.headers.get('mcp-protocol-version');
  if (versionHeader && !SUPPORTED_PROTOCOL_VERSIONS.has(versionHeader)) {
    return Response.json(rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${versionHeader}`), { status: 400 });
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, 'Parse error'), { status: 400 });
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return Response.json(rpcError(null, -32600, 'Empty JSON-RPC batch'), { status: 400 });
    const responses: JsonRpcPayload[] = [];
    for (const item of parsed) {
      const reply = await handleOneMessage(item, env, inbox);
      if (reply) responses.push(reply);
    }
    return responses.length === 0 ? new Response(null, { status: 202 }) : Response.json(responses);
  }

  const reply = await handleOneMessage(parsed, env, inbox);
  if (!reply) return new Response(null, { status: 202 });
  return Response.json(reply, { status: reply.error?.code === -32600 ? 400 : 200 });
}
