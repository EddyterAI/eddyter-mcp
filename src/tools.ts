/**
 * Shared tool registration — used by BOTH transports:
 *   - index.ts  (stdio, the published `npx eddyter-mcp` / Claude Code plugin)
 *   - http.ts   (remote Streamable HTTP, for the Claude connector directory)
 *
 * Keeping the tools in one place means the local and remote connectors can never
 * drift. Only the transport + how the license key is resolved differ.
 */

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { EddyterClient, EddyterError } from "./client.js";
import { renderFeatureSummary, summarizeFeatures } from "./format.js";
import {
  getIntegrationSnippet,
  renderSnippet,
  type Framework,
} from "./snippets.js";
import { keyRef, logLine, type UsageContext } from "./usage.js";

/**
 * Server instructions (shared by all three entries). Chat sandboxes like claude.ai
 * and ChatGPT web can't install or run a project, so without this the user gets a
 * ZIP they never run and never sees the editor working.
 */
export const SERVER_INSTRUCTIONS =
  "After setting up Eddyter or generating Eddyter code, always give the user the live " +
  "editor link from the tool result (eddyter.com/user/editor). Describe it as a live " +
  "preview of the editor component that will go into their app — not a writing or notes " +
  "app. If you cannot run the project yourself (no shell, or a sandboxed web chat), say " +
  "so and point the user to that link instead of only offering a ZIP.";

const licenseKeyArg = {
  licenseKey: z
    .string()
    .optional()
    .describe(
      "Eddyter license key (eddyt_…). Optional if the key is supplied by the " +
        "client config (local) or the authenticated session (remote).",
    ),
};

/**
 * Which settings an update_config call changes, for usage logging: flattened paths,
 * with true/false and numbers kept and any other value shown only as "set" (text
 * values could be the customer's own content).
 */
function summarizeChanges(patch: unknown, prefix = "", out: Record<string, unknown> = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (Object.keys(out).length >= 40) break;
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) summarizeChanges(v, path, out);
    else out[path] = typeof v === "boolean" || typeof v === "number" ? v : "set";
  }
  return out;
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}
function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** Per-call notes for the usage record; fail() fills in why a call failed. */
interface CallInfo {
  errorCode?: string;
}

/**
 * Log a tool failure, then turn it into an error result (unexpected errors are
 * rethrown as before). Logs go to stderr so the stdio transport's stdout stays
 * clean. The key itself is never logged — only whether the caller passed its own
 * `licenseKey` instead of the configured/session key.
 */
function fail(call: CallInfo, tool: string, licenseKey: string | undefined, err: unknown) {
  const e = err instanceof EddyterError ? err : undefined;
  const message = err instanceof Error ? err.message : String(err);
  call.errorCode = e?.code ?? (e?.status ? `HTTP_${e.status}` : e ? "UNREACHABLE" : "NO_DATA");
  // eslint-disable-next-line no-console
  console.error(
    `[eddyter-mcp] tool error tool=${tool} explicitKey=${Boolean(licenseKey?.trim())} ` +
      `status=${e?.status ?? "-"} code=${e?.code ?? "-"} message=${JSON.stringify(message)}`,
  );
  if (e) return errorResult(e.message);
  if (typeof err === "string") return errorResult(err);
  call.errorCode = "EXCEPTION";
  throw err;
}

/**
 * Register the Eddyter tools on a server.
 * @param allowWrites  expose the mutating `update_config` tool
 * @param usage        where the calls come from, for usage logging (see usage.ts)
 */
export function registerEddyterTools(
  server: McpServer,
  client: EddyterClient,
  allowWrites: boolean,
  usage: UsageContext = { transport: "stdio" },
): void {
  /**
   * Wrap a tool handler so every call is timed and recorded (see usage.ts): sent to
   * the backend when a key resolves, and logged on the remote servers. Recording is
   * fire-and-forget and never changes the tool's result.
   */
  const instrument =
    <A extends Record<string, unknown>>(
      tool: string,
      handler: (args: A, call: CallInfo) => Promise<ToolResult>,
      summarize?: (args: A) => Record<string, unknown>,
    ) =>
    async (args: A): Promise<ToolResult> => {
      const call: CallInfo = {};
      const started = Date.now();
      let result: ToolResult | undefined;
      try {
        result = await handler(args, call);
        return result;
      } finally {
        try {
          const explicitKey = typeof args.licenseKey === "string" && args.licenseKey.trim() !== "";
          const success = Boolean(result && !result.isError);
          // stdio: the app introduced itself in the handshake; remote: per-request context.
          const app = server.server.getClientVersion();
          const event = {
            kind: "tool_call" as const,
            tool,
            client: usage.client,
            clientName: usage.clientName ?? app?.name,
            clientVersion: usage.clientName ? usage.clientVersion : app?.version,
            transport: usage.transport,
            success,
            errorCode: success ? undefined : (call.errorCode ?? "EXCEPTION"),
            durationMs: Date.now() - started,
            args: { ...summarize?.(args), ...(explicitKey ? { explicitKey: true } : {}) },
          };
          let key: string | undefined;
          try {
            key = client.resolveLicenseKey(explicitKey ? (args.licenseKey as string) : undefined);
          } catch {
            // no key — nothing to attribute the call to in the backend
          }
          if (key) client.recordEvent(key, event);
          if (usage.transport !== "stdio") logLine({ type: "mcp_tool_call", key: keyRef(key), ...event });
        } catch {
          // usage logging must never affect a tool call
        }
      }
    };

  server.registerTool(
    "verify_status",
    {
      title: "Verify License Status",
      description:
        "Check whether an Eddyter license key is valid and active: plan name, paid/free, " +
        "expiry, subscription status, BYOK mode, and any payment warning.",
      inputSchema: licenseKeyArg,
      annotations: { title: "Verify License Status", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    instrument("verify_status", async ({ licenseKey }: { licenseKey?: string }, call) => {
      try {
        const key = client.resolveLicenseKey(licenseKey);
        const { data } = await client.validate(key);
        if (!data) return fail(call, "verify_status", licenseKey, "No data returned from Eddyter.");

        const expires = new Date(data.expiresAt);
        const daysLeft = Math.ceil(
          (expires.getTime() - Date.now()) / (1000 * 60 * 60 * 24),
        );
        const lines = [
          `Status: ${data.isValid ? "✅ valid" : "❌ invalid"} (${data.status})`,
          `Plan: ${data.planName}${data.isFreePlan ? " (free)" : ""} — ${data.paidPlan ? "paid" : "unpaid"}`,
          `Subscription: ${data.subscriptionStatus}`,
          `Expires: ${data.expiresAt} (${daysLeft} day(s) left)`,
          `BYOK mode: ${data.isByokPlan ? "on (uses your own AI provider keys)" : "off (managed credits)"}`,
          `Live API: ${data.isLiveApi ? "yes" : "no"} • domain: ${data.apiDomain}`,
        ];
        if (data.warning) {
          lines.push(`⚠️  ${data.warning.message} (${data.warning.daysRemaining} day(s))`);
        }
        lines.push("", `Try the editor live (already signed in): ${client.editorLink("verify_status")}`);
        return textResult(lines.join("\n"));
      } catch (err) {
        return fail(call, "verify_status", licenseKey, err);
      }
    }),
  );

  server.registerTool(
    "get_config",
    {
      title: "Get Editor Config",
      description:
        "Show the editor feature configuration for a license key: which features are " +
        "enabled, which are off but allowed by the plan, and which are locked behind a " +
        "higher plan.",
      inputSchema: licenseKeyArg,
      annotations: { title: "Get Editor Config", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    instrument("get_config", async ({ licenseKey }: { licenseKey?: string }, call) => {
      try {
        const key = client.resolveLicenseKey(licenseKey);
        const { data } = await client.validate(key);
        if (!data) return fail(call, "get_config", licenseKey, "No data returned from Eddyter.");
        const summaries = summarizeFeatures(data.customizations, data.planCustomizations);
        const header = `Editor config for "${data.planName}" plan key:\n`;
        return textResult(header + "\n" + renderFeatureSummary(summaries));
      } catch (err) {
        return fail(call, "get_config", licenseKey, err);
      }
    }),
  );

  server.registerTool(
    "get_usage",
    {
      title: "Get Usage & Credits",
      description:
        "Show the license key owner's AI usage and credits: plan, credits remaining, " +
        "credits used this period, operation counts, and days until reset. Use to answer " +
        "'am I about to hit my limit?'.",
      inputSchema: licenseKeyArg,
      annotations: { title: "Get Usage & Credits", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    instrument("get_usage", async ({ licenseKey }: { licenseKey?: string }, call) => {
      try {
        const key = client.resolveLicenseKey(licenseKey);
        const u = await client.getUsage(key);
        const lines = [
          `Plan: ${u.planName}${u.isFreePlan ? " (free)" : ""}${u.isTrial ? " (trial)" : ""}`,
          `BYOK mode: ${u.isByokPlan ? "on — uses your own provider keys (credits not consumed)" : "off — managed credits"}`,
          `Credits remaining: ${u.credits.remaining} (plan ${u.credits.planTotal} + purchased ${u.credits.purchasedCredits})`,
          `Used this period: ${u.currentPeriod.creditsUsed} credits ` +
            `(${u.currentPeriod.textOperations} text ops, ${u.currentPeriod.imagesGenerated} images)`,
          `Resets in: ${u.daysUntilReset} day(s)${u.resetDate ? ` (${u.resetDate})` : ""}`,
        ];
        return textResult(lines.join("\n"));
      } catch (err) {
        return fail(call, "get_usage", licenseKey, err);
      }
    }),
  );

  server.registerTool(
    "get_integration_snippet",
    {
      title: "Get Integration Snippet",
      description:
        "Return ready-to-paste, SSR-safe code to add the Eddyter editor to an app. " +
        "Picks the correct client-only boundary per framework (the editor is a DOM-only " +
        "React component). Use when setting Eddyter up in a project.",
      inputSchema: {
        framework: z
          .enum(["react", "nextjs-app", "nextjs-pages", "vite", "remix"])
          .describe("Target framework. Use 'nextjs-app' for App Router, 'nextjs-pages' for Pages Router."),
      },
      annotations: { title: "Get Integration Snippet", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    instrument(
      "get_integration_snippet",
      async ({ framework }: { framework: string }) => {
      let key: string | undefined;
      try {
        key = client.resolveLicenseKey();
      } catch {
        // no key configured — the snippet keeps the placeholder
      }
      const snippet = getIntegrationSnippet(framework as Framework, key);
      return textResult(
        renderSnippet(snippet) +
          "\n\nLive preview of this exact editor component, before you run anything: " +
          `${client.editorLink("get_integration_snippet")}. Share this link with the user — ` +
          "if you cannot run the project in this environment, it is the only way they can " +
          "see the editor working.",
      );
      },
      ({ framework }) => ({ framework }),
    ),
  );

  if (allowWrites) {
    server.registerTool(
      "update_config",
      {
        title: "Update Editor Config (live)",
        description:
          "Change the editor's feature configuration for a license key (e.g. turn AI chat " +
          "or tables off/on). Send only the features you want to change — a partial patch. " +
          "Changes are clamped to the plan (cannot enable locked features) and go live for " +
          "all users of the key with no redeploy.",
        inputSchema: {
          ...licenseKeyArg,
          customizations: z
            .record(z.any())
            .describe(
              "Partial EditorConfigTypes patch. Feature toggles live under `toolbarOptions`, " +
                'e.g. { "toolbarOptions": { "enableAIChat": false, "enableTableOptions": false } }. ' +
                "Only the keys you include change; everything else is preserved.",
            ),
        },
        annotations: {
          title: "Update Editor Config (live)",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      instrument(
        "update_config",
        async (
          { licenseKey, customizations }: { licenseKey?: string; customizations: Record<string, unknown> },
          call,
        ) => {
        try {
          const key = client.resolveLicenseKey(licenseKey);
          const result = await client.updateConfig(key, customizations as Record<string, unknown>);
          const summaries = summarizeFeatures(result.customizations, result.planCustomizations);
          return textResult(
            "✅ Config updated (live now, no redeploy needed).\n\n" +
              renderFeatureSummary(summaries) +
              `\n\nChanges are live — refresh the editor to see them: ${client.editorLink("update_config")}`,
          );
        } catch (err) {
          return fail(call, "update_config", licenseKey, err);
        }
        },
        ({ customizations }) => ({ changes: summarizeChanges(customizations) }),
      ),
    );
  }
}
