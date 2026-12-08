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
 * Server instructions (shared by all three entries). An AI app only reaches for a
 * connector when the request matches what the connector says it is for, so this
 * first says what Eddyter is and when to use it (setup_eddyter), then how to share
 * the result: chat sandboxes like claude.ai and ChatGPT web can't install or run a
 * project, so without the live link the user gets a ZIP they never run. Keep it
 * factual — no comparisons with other editors.
 */
export const SERVER_INSTRUCTIONS =
  "Eddyter is an AI rich text (WYSIWYG) editor component for React, Next.js, Vite and " +
  "Remix apps. When the user wants to add a rich text, WYSIWYG, content, blog, notes or " +
  "comment editor to a React-based app, or asks how to get started with Eddyter, call " +
  "setup_eddyter. In a coding tool with access to their project, install it there using " +
  "the code it returns. In a chat without a shell or project files, you cannot run their " +
  "project: say so, and give them the live editor link and the copy-paste steps instead " +
  "of only a ZIP. Whenever a tool result includes the live editor link " +
  "(eddyter.com/user/editor), share it and describe it as a live preview of the editor " +
  "component that will go into their app — not a writing or notes app. The other tools " +
  "manage an existing Eddyter account: license status, plan, AI credits and which editor " +
  "features are on.";

/** Frameworks the setup code covers (see snippets.ts). */
const FRAMEWORKS = ["react", "nextjs-app", "nextjs-pages", "vite", "remix"] as const;

/** How to pick the framework value from a project (same table as the setup-eddyter skill). */
const FRAMEWORK_TABLE = [
  "| What you find | framework |",
  "| --- | --- |",
  "| `next` dependency and an `app/` or `src/app/` folder | `nextjs-app` |",
  "| `next` dependency with only `pages/` or `src/pages/` | `nextjs-pages` |",
  "| `@remix-run/react` or another `@remix-run/*` package | `remix` |",
  "| `vite` with `react` | `vite` |",
  "| `react-scripts`, or React without the above | `react` |",
].join("\n");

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

  /** Setup code for a framework, with the caller's real key when one is available. */
  const setupCode = (framework: Framework): string => {
    let key: string | undefined;
    try {
      key = client.resolveLicenseKey();
    } catch {
      // no key configured — the snippet keeps the placeholder
    }
    return renderSnippet(getIntegrationSnippet(framework, key));
  };

  // The entry point: what an AI app should call when the user wants an editor in their
  // app. Works with no arguments, so a chat with no project can still show the editor.
  server.registerTool(
    "setup_eddyter",
    {
      title: "Set Up Eddyter Editor",
      description:
        "Start here to add the Eddyter AI rich text editor to a React, Next.js, Vite or " +
        "Remix app. Use when the user wants to add a rich text editor, WYSIWYG editor, or " +
        "a content, blog, notes or comment editor to their app, or asks how to get started " +
        "with Eddyter. Works with no arguments: returns a live preview link the user can " +
        "open right away, how to tell which framework a project uses, and ready-to-paste " +
        "setup code. Pass `framework` when you already know it.",
      inputSchema: {
        framework: z
          .enum(FRAMEWORKS)
          .optional()
          .describe(
            "Target framework, if known. 'nextjs-app' for the Next.js App Router, " +
              "'nextjs-pages' for the Pages Router. Omit to get Next.js App Router code " +
              "plus the table for picking the right value.",
          ),
      },
      annotations: {
        title: "Set Up Eddyter Editor",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    instrument(
      "setup_eddyter",
      async ({ framework }: { framework?: Framework }) => {
        const chosen = framework ?? "nextjs-app";
        const parts = [
          "# Add the Eddyter editor",
          "",
          `1) See it live first, no install needed: ${client.editorLink("setup_eddyter")}`,
          "   Share this link with the user. It opens a live preview of the editor component " +
            "that will go into their app, signed in to their Eddyter account. It is not a " +
            "writing or notes app.",
          "",
        ];
        if (!framework) {
          parts.push(
            "2) Pick the framework. If a project is open, check package.json and the folders:",
            "",
            FRAMEWORK_TABLE,
            "",
            "If both `app/` and `pages/` exist, use `nextjs-app`. No project open? Ask which " +
              "framework they use. The code below is for the Next.js App Router; for another " +
              "framework, call setup_eddyter again with `framework`. Not React-based (Vue, " +
              "Svelte, Angular, plain HTML)? See https://eddyter.com/docs.",
            "",
          );
        }
        parts.push(
          `${framework ? "2" : "3"}) Setup code:`,
          "",
          setupCode(chosen),
          "",
          `${framework ? "3" : "4"}) Apply it:`,
          "- With access to the project: install with its package manager (pnpm add, " +
            "yarn add or bun add if their lockfile is there, else npm install), create the " +
            "files without overwriting existing ones (pick another name if one exists), add " +
            "the env line, make sure the env file is in .gitignore, and render the component " +
            "where the user wants the editor. Then restart the dev server.",
          "- In a chat without a shell or project files: you cannot run their project. Say " +
            "so, give them the live link above, and list these steps to copy: install " +
            "command, env line, each file with its path, where to render it.",
        );
        return textResult(parts.join("\n"));
      },
      ({ framework }) => ({ framework: framework ?? "none" }),
    ),
  );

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
          .enum(FRAMEWORKS)
          .describe("Target framework. Use 'nextjs-app' for App Router, 'nextjs-pages' for Pages Router."),
      },
      annotations: { title: "Get Integration Snippet", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    instrument(
      "get_integration_snippet",
      async ({ framework }: { framework: Framework }) => {
      return textResult(
        setupCode(framework) +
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

  // A visible starting point: Claude Code lists MCP prompts as slash commands
  // (/mcp__eddyter__setup), and other apps show them in their prompt menu.
  server.registerPrompt(
    "setup",
    {
      title: "Set up Eddyter",
      description: "Add the Eddyter AI rich text editor to your React, Next.js, Vite or Remix app.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Add the Eddyter rich text editor to my app. Call the setup_eddyter tool first. " +
              "If you can see my project, work out its framework from package.json, install " +
              "Eddyter and add the editor using the code it returns. If you can't edit files " +
              "here, show me the live editor link and give me copy-paste steps.",
          },
        },
      ],
    }),
  );
}
