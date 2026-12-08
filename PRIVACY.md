# Privacy Policy — Eddyter MCP Server

_Last updated: 2026-12-02_

The Eddyter MCP server ("the connector") lets an AI tool you control
(Claude, Cursor, etc.) read and configure your [Eddyter](https://www.eddyter.com)
editor on your behalf. This policy explains what it does and does not do with your
data.

## What the connector accesses

To do its job, the connector sends your **Eddyter license key** (the `eddyt_…`
value you provide) to the Eddyter API at `https://api.eddyter.com` over HTTPS, in
order to:

- verify the key's status, plan, and expiry (`verify_status`);
- read the editor feature configuration tied to that key (`get_config`);
- read AI usage and credit totals for the key's account (`get_usage`);
- generate setup and integration code locally — no network call (`setup_eddyter`,
  `get_integration_snippet`);
- change the key's editor feature configuration, **only when you have explicitly
  enabled writes** (`update_config`).

## What it does NOT do

- It does **not** store, log, or transmit your license key anywhere other than to
  the Eddyter API to fulfill the request you made.
- It does **not** access, read, or transmit your own third-party AI provider keys
  (OpenAI, Anthropic, etc.). Those "bring your own key" secrets are never exposed
  to the connector.
- It does **not** see or record your prompts or conversations, and it does not
  record what the tools return.
- It does **not** read your files, environment, or anything beyond the license key
  you provide to it.

## Usage records

So we can understand how Eddyter is used from AI tools and fix what breaks, each
tool call is recorded against the account that owns the license key:

- the tool's name, whether it succeeded (and an error code if not), and how long it took;
- which AI app made the call and its version (for example "claude-ai 0.1.0"), and
  how it connected (local, connector URL or directory connector);
- a short summary of the request that never includes text you wrote: for example
  the framework asked for (`setup_eddyter`, `get_integration_snippet`), or which settings were
  switched on or off (`update_config`).

The hosted connector at `mcp.eddyter.com` also keeps request logs with the same
details. In those logs a license key appears only as a short one-way hash. We use
these records only to run and improve Eddyter, and do not sell or share them.

## Where your data goes

Your license key and the requests above are processed by Eddyter's backend
(`api.eddyter.com`). Data handling there is governed by Eddyter's main privacy
policy: <https://eddyter.com/privacy-policy>.

## Your control

- The connector only acts when you (or your AI tool, on your instruction) call a
  tool. It performs no background activity.
- Configuration changes (`update_config`) are **off by default** and require you
  to explicitly opt in (`EDDYTER_ALLOW_WRITES=true`).
- You can remove the connector at any time; it retains no local state.

## Contact

Questions: <support@eddyter.com> · <https://www.eddyter.com>
