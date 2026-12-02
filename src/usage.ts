/**
 * Usage logging for the Eddyter MCP server.
 *
 * AI apps (Claude, ChatGPT, Cursor...) never pass the user's prompt to an MCP server,
 * so the only way to learn how people use Eddyter through them is to record which
 * requests arrive. Two outputs:
 *
 *  1. Remote servers (http.ts, http-oauth.ts) print one JSON line per HTTP request
 *     (`"type":"mcp_request"`) and per tool call (`"type":"mcp_tool_call"`) to stdout,
 *     which pm2 keeps in its logs. Includes requests we cannot tie to a key.
 *  2. Every transport sends each tool call, and each MCP handshake ("connect", which
 *     names the AI app and its version), to the Eddyter backend
 *     (POST /api/license/mcp-event). Admin → MCP usage reads those rows.
 *
 * Never recorded: prompts, tool output, license key values (logs carry a short hash
 * of the key so one user's requests can be grouped), or BYOK provider keys.
 */

import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import type { EddyterClient } from "./client.js";

export type Transport = "stdio" | "http" | "oauth";

/** Where a request came from; one per MCP server instance. */
export interface UsageContext {
  transport: Transport;
  /** Which app is calling (oauth/source.ts values), when known. */
  client?: string;
  /** The app's own name and version: MCP clientInfo when known, else its User-Agent. */
  clientName?: string;
  clientVersion?: string;
}

/** Body of POST /api/license/mcp-event. */
export interface McpEvent {
  kind: "tool_call" | "connect";
  tool: string;
  client?: string;
  clientName?: string;
  clientVersion?: string;
  transport: Transport;
  success?: boolean;
  errorCode?: string;
  durationMs?: number;
  args?: Record<string, unknown>;
}

/** Short, stable reference to a license key for logs, so the key itself never appears. */
export function keyRef(licenseKey: string | undefined): string | undefined {
  if (!licenseKey) return undefined;
  return createHash("sha256").update(licenseKey).digest("hex").slice(0, 12);
}

/** One JSON line on stdout (remote servers only: stdout is the protocol channel in stdio). */
export function logLine(entry: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
}

/**
 * Best guess at which app is calling from the name it gives ("claude-code", "Cursor",
 * "codex-mcp-client", "Claude-User"...). Same values as oauth/source.ts. Used where no
 * OAuth registration tells us (stdio, the secret-path connector).
 */
export function clientFromAppName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const n = name.toLowerCase().replace(/[-_]+/g, " ");
  if (n.includes("claude code")) return "claude_code";
  if (n.includes("cursor")) return "cursor";
  if (n.includes("codex")) return "codex";
  if (n.includes("claude")) return "claude";
  if (n.includes("chatgpt") || n.includes("openai")) return "chatgpt";
  return "mcp_other";
}

/** "Claude-User/1.0 (+https://...)" → { name: "Claude-User", version: "1.0" }. */
export function parseUserAgent(ua: string | undefined): { name?: string; version?: string } {
  const first = ua?.trim().split(/\s+/)[0];
  if (!first) return {};
  const [name, version] = first.split("/");
  return { name: name?.slice(0, 100) || undefined, version: version?.slice(0, 50) || undefined };
}

interface JsonRpcMessage {
  method?: unknown;
  params?: {
    name?: unknown;
    clientInfo?: { name?: unknown; version?: unknown };
  };
}

/** What a JSON-RPC body (single message or batch) asks for. */
function describeBody(body: unknown): {
  methods: string[];
  tools: string[];
  clientInfo?: { name?: string; version?: string };
} {
  const messages = (Array.isArray(body) ? body : [body]) as JsonRpcMessage[];
  const methods: string[] = [];
  const tools: string[] = [];
  let clientInfo: { name?: string; version?: string } | undefined;
  for (const m of messages) {
    if (!m || typeof m.method !== "string") continue;
    methods.push(m.method);
    if (m.method === "tools/call" && typeof m.params?.name === "string") tools.push(m.params.name);
    if (m.method === "initialize" && m.params?.clientInfo) {
      const { name, version } = m.params.clientInfo;
      clientInfo = {
        name: typeof name === "string" ? name.slice(0, 100) : undefined,
        version: typeof version === "string" ? version.slice(0, 50) : undefined,
      };
    }
  }
  return { methods, tools, clientInfo };
}

/**
 * Log one HTTP request to the remote MCP endpoint, and record the MCP handshake
 * ("connect") in the backend when the request carries one. Call at the start of the
 * handler. Returns the context the tools should report with.
 */
export function observeRequest(
  req: Request,
  res: Response,
  opts: { transport: Transport; licenseKey?: string; client?: string; eddyter?: EddyterClient },
): UsageContext {
  const started = Date.now();
  const { methods, tools, clientInfo } = describeBody(req.body);
  const ua = parseUserAgent(req.get("user-agent"));
  const clientName = clientInfo?.name ?? ua.name;
  const ctx: UsageContext = {
    transport: opts.transport,
    client: opts.client ?? clientFromAppName(clientName),
    clientName,
    clientVersion: clientInfo?.name ? clientInfo.version : ua.version,
  };

  res.on("finish", () => {
    logLine({
      type: "mcp_request",
      transport: opts.transport,
      methods,
      tools: tools.length ? tools : undefined,
      status: res.statusCode,
      ms: Date.now() - started,
      key: keyRef(opts.licenseKey),
      client: ctx.client,
      clientName: ctx.clientName,
      clientVersion: ctx.clientVersion,
    });
  });

  if (clientInfo && opts.licenseKey && opts.eddyter) {
    opts.eddyter.recordEvent(opts.licenseKey, {
      kind: "connect",
      tool: "initialize",
      client: ctx.client,
      clientName: clientInfo.name,
      clientVersion: clientInfo.version,
      transport: opts.transport,
      success: true,
    });
  }
  return ctx;
}
