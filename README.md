# Orca Agent MCP Bridge

An MCP bridge for listing and messaging existing [Orca](https://github.com/stablyai/orca) coding-agent chats from Claude Duet and other compatible MCP clients, including voice assistants. Orca continues to own the sessions. This project does not provide voice recognition or speech synthesis.

The bridge exposes five tools. `orca_status` checks the runtime, `orca_agents_list` finds chats, and `orca_agent_read` retrieves recent messages (default 10, maximum 20). `orca_agent_send` requests immediate steering, even when a legacy client specifies queue; an active agent may receive it at a safe point. `orca_agent_mail` sends orchestration mail attributed to Duet: a recipient actively waiting for agent mail can receive it during its turn, otherwise Orca may queue the notification. Acceptance is not proof of consumption.

Agent mail uses the fixed sender name `Duet`; only use that tool for messages genuinely sent on Duet's behalf. It is distinct from composer steering and does not guarantee interruption.

## Requirements

- Node.js 20 or later and npm.
- Orca running on the same machine, with its CLI accessible on `PATH`. This bridge expects Orca CLI support for `status`, `agent list`, `agent read`, `agent send`, and `orchestration send` with JSON output and local environment selection. The implementation has been exercised on Windows. Other platforms are not yet verified.
- An MCP client. Cloud clients need an authenticated HTTPS endpoint as described below.

## Local setup

Clone this repository and run `npm ci` from its directory. Add a stdio MCP server in your local client's configuration, replacing the path with the absolute path to this checkout:

```json
{
  "mcpServers": {
    "orca-agent": {
      "command": "node",
      "args": ["/absolute/path/to/orca-agent-mcp-bridge/server.mjs"]
    }
  }
}
```

On Windows, use a path such as `C:/path/to/orca-agent-mcp-bridge/server.mjs`. If Orca is not on `PATH`, set `ORCA_CHAT_MCP_CLI` in the server's environment to its CLI executable's absolute path. If your Orca uses a non-default profile, also set `ORCA_CHAT_MCP_PROFILE` to that profile's absolute path. Leave the profile unset for Orca's default. Ensure the MCP server process uses the same OS user as the running Orca instance.

Ask your client to list Orca agents, then send a message using the session ID returned by the listing. Only native chats accept messages. Terminal sessions are listed but cannot be addressed by this bridge.

## Cloud and voice clients

A cloud-hosted client cannot use a local stdio process directly. You need a running bridge on the Orca machine and a secure HTTPS reverse proxy or tunnel reachable by that client. Set a randomly generated bearer token in `ORCA_CHAT_MCP_TOKEN` and run:

```sh
node server.mjs --http --port 8767
```

The HTTP listener binds **only** to `127.0.0.1`, serves `/mcp`, and rejects requests without `Authorization: Bearer <token>`. Configure your trusted proxy to forward `/mcp` to `http://127.0.0.1:8767/mcp` while setting the upstream `Host` header to `127.0.0.1:8767`. Requests with an `Origin` header must match that same loopback origin; server-to-server clients normally omit it. Configure HTTPS, access controls and persistent startup in the proxy or tunnel. Never commit the token or expose the loopback port directly.

In a client that supports custom remote MCP servers, add the HTTPS URL and configure the bearer token using its authentication settings. Claude Duet uses connectors from its Claude account; support varies by client and configuration. Test with `orca_status` and `orca_agents_list` before sending. Your computer and Orca must be running.

This server grants its client permission to read recent messages and send instructions to your agents, which can act using their existing permissions. Give access only to clients you trust. The CLI receives message text as process arguments, so do not send secrets through it.

## Retries

A send receipt means Orca accepted the request, not that the recipient consumed it. If delivery is unknown, check the target before retrying. If the error includes a request ID, reuse it as `retryRequestId` with the exact same target, text and mode to replay the original operation rather than creating a second send.

## Development

Run `npm test`. Tests use fixtures and do not send messages to live Orca sessions.

Other community projects include [BuildContext/orca-mcp](https://github.com/BuildContext/orca-mcp). This bridge focuses on status, chat discovery and messaging rather than exposing the full Orca interface.
