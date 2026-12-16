import { execFile } from 'node:child_process';
import { dirname, isAbsolute } from 'node:path';
import { promisify } from 'node:util';

export const SESSION_ADDRESS = /^orca_session_id:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DEFAULT_CLI = 'orca';
const LOCAL_FLAGS = ['--environment', 'local', '--json'];
const exec = promisify(execFile);
const PROCESS_ENV_KEYS = new Set([
  'APPDATA', 'COMSPEC', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'OS', 'PATH', 'PATHEXT',
  'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERNAME', 'USERPROFILE', 'WINDIR',
]);

const ERROR_MESSAGES = {
  agent_unknown: 'Orca could not find that session on the local host. List agents and copy its current sessionId.',
  agent_invalid_id: 'Orca refused that session ID. Copy the sessionId from orca_agents_list.',
  agent_terminal_unsupported: 'This ID belongs to a terminal agent. Sending requires an Orca native chat.',
  agent_unavailable: 'The target chat is unavailable on this Orca host.',
  incompatible_runtime: 'The running Orca host does not support this command. Open Orca from its current desktop shortcut.',
  runtime_unavailable: 'The configured Orca host is unavailable. Open Orca on this Windows profile.',
  runtime_timeout: 'The Orca runtime timed out.',
  operation_unknown: 'Orca could not confirm delivery. Do not submit the same message again without checking Orca.',
};

export class OrcaError extends Error {
  constructor(code, message, requestId) {
    super(message);
    this.code = code;
    this.requestId = requestId;
  }
}

function errorCode(value, fallback) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : fallback;
}

function requestIdFrom(error) {
  const id = error?.data?.orchestrationRequestId ?? error?.data?.requestId;
  return typeof id === 'string' && UUID.test(id) ? id : undefined;
}

function unclearDelivery(requestId) {
  return new OrcaError('delivery_unknown', requestId
    ? 'Orca could not confirm delivery. To check the original request, reuse this requestId as retryRequestId with the exact same target, text, and mode.'
    : 'Orca could not confirm delivery. Check the target chat in Orca before sending again.', requestId);
}

function commandResult(stdout, processError, sending) {
  let envelope;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    if (processError?.code === 'ENOENT') {
      throw new OrcaError('orca_cli_missing', 'The configured Windows Orca CLI was not found. Check ORCA_CHAT_MCP_CLI.');
    }
    if (sending) throw unclearDelivery();
    if (processError?.code === 'ABORT_ERR') throw new OrcaError('canceled', 'The request was canceled.');
    throw new OrcaError('orca_output_unavailable', 'Orca did not return a JSON response. Check that the packaged Orca desktop app is running.');
  }
  if (envelope?.ok !== true) {
    const code = errorCode(envelope?.error?.code, 'orca_command_failed');
    if (sending && ['operation_unknown', 'runtime_timeout', 'runtime_unavailable'].includes(code)) {
      throw unclearDelivery(requestIdFrom(envelope.error));
    }
    throw new OrcaError(code, ERROR_MESSAGES[code] ?? 'Orca refused the request. Check the target and Orca runtime.');
  }
  return envelope.result;
}

function address(value) {
  if (typeof value !== 'string') return null;
  if (SESSION_ADDRESS.test(value)) return value;
  return UUID.test(value) ? `orca_session_id:${value}` : null;
}

function normalizeAgent(row) {
  const sessionId = address(row.orcaSessionId);
  return {
    sessionId,
    title: row.title ?? null,
    provider: row.agent ?? null,
    project: row.repo ?? row.workspace ?? null,
    workspace: row.workspace ?? null,
    state: row.state ?? 'unknown',
    kind: row.kind,
    acceptsMessages: sessionId !== null && row.kind === 'chat',
  };
}

export function selectAgents(result, { project, provider, state } = {}) {
  if (!Array.isArray(result?.agents)) {
    throw new OrcaError('unexpected_orca_response', 'Orca did not return an agent list.');
  }
  const all = result.agents.map(normalizeAgent);
  const query = project?.trim().toLowerCase();
  const agents = all.filter((row) =>
    (!query || row.project?.toLowerCase().includes(query)) &&
    (!provider || row.provider === provider) &&
    (!state || row.state === state)
  );
  const counts = new Map();
  for (const { project: label } of agents) counts.set(label, (counts.get(label) ?? 0) + 1);
  return {
    localOnly: true,
    truncated: result.truncated === true,
    total: all.length,
    matched: agents.length,
    projects: [...counts].map(([name, count]) => ({ name, count })),
    agents,
  };
}

export function buildSendArgs({ sessionId, text, mode, retryRequestId }) {
  return ['agent', 'send', `--id=${sessionId}`, `--text=${text}`,
    ...(mode === 'steer' ? ['--now'] : []),
    ...(retryRequestId ? [`--retry-request=${retryRequestId}`] : [])];
}

export function createOrca({
  cli = process.env.ORCA_CHAT_MCP_CLI || DEFAULT_CLI,
  profile = process.env.ORCA_CHAT_MCP_PROFILE,
  execute = exec,
} = {}) {
  if (profile && !isAbsolute(profile)) {
    throw new Error('ORCA_CHAT_MCP_PROFILE must be an absolute path.');
  }
  const activeSends = new Set();
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => PROCESS_ENV_KEYS.has(key.toUpperCase())));
  if (profile) environment.ORCA_USER_DATA_PATH = profile;
  let active = 0;
  async function run(args, signal, sending = false) {
    if (signal?.aborted) throw new OrcaError('canceled', 'The request was canceled before contacting Orca.');
    if (active >= 4) throw new OrcaError('bridge_busy', 'Four Orca requests are running. Retry after they finish.');
    active += 1;
    try {
      let output;
      let processError;
      try {
        output = await execute(cli, [...args, ...LOCAL_FLAGS], {
          ...(isAbsolute(cli) ? { cwd: dirname(cli) } : {}),
          env: environment,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
          signal,
        });
      } catch (error) {
        output = error;
        processError = error;
      }
      return commandResult(output?.stdout, processError, sending);
    } finally {
      active -= 1;
    }
  }
  return {
    async status(signal) {
      const result = await run(['status'], signal);
      return {
        host: 'local',
        reachable: result?.runtime?.reachable === true,
        runtimeState: result?.runtime?.state ?? 'unknown',
        appVersion: result?.runtime?.appVersion ?? null,
        desktopRunning: result?.app?.running === true,
      };
    },
    async agents(filters, signal) {
      return selectAgents(await run(['agent', 'list'], signal), filters);
    },
    async read({ sessionId, limit }, signal) {
      const result = await run(['agent', 'read', `--id=${sessionId}`, `--limit=${limit}`], signal);
      if (!Array.isArray(result?.entries)) throw new OrcaError('unexpected_orca_response', 'Orca did not return conversation entries.');
      return {
        sessionId,
        state: result.state ?? null,
        limited: result.limited === true,
        entries: result.entries.filter((entry) => entry.kind === 'message' && typeof entry.text === 'string')
          .map((entry) => ({ role: entry.role, text: entry.text, shortened: entry.shortened === true })),
      };
    },
    async mail({ sessionId, subject, text }, signal) {
      const result = await run(['orchestration', 'send', '--from', 'Duet', '--to', sessionId,
        '--subject', subject, '--body', text, '--type', 'question'], signal, true);
      const messageId = result?.messageId ?? result?.message?.id;
      if (typeof messageId !== 'string' || !messageId) throw unclearDelivery();
      return { accepted: true, sessionId, sender: 'Duet', ...(typeof messageId === 'string' ? { messageId } : {}),
        note: 'Accepted by Orca; delivery may wait until the recipient checks its mailbox or finishes its turn.' };
    },
    async send(input, signal) {
      const key = input.sessionId.toLowerCase();
      if (activeSends.has(key)) {
        throw new OrcaError('send_in_progress', 'A send to this chat is in progress. Wait for its receipt before sending another message.');
      }
      activeSends.add(key);
      try {
        const result = await run(buildSendArgs(input), signal, true);
        if (result?.status === 'refused') {
          const code = errorCode(result.code, 'agent_refused');
          throw new OrcaError(code, ERROR_MESSAGES[code] ?? 'Orca refused the message before admitting it.');
        }
        const receipt = result?.receipt;
        if (result?.status !== 'accepted' || !receipt?.requestId) throw unclearDelivery();
        return {
          accepted: true,
          sessionId: address(receipt.orcaSessionId) ?? input.sessionId,
          mode: input.mode,
          delivery: receipt.delivery,
          requestId: receipt.requestId,
        };
      } finally {
        activeSends.delete(key);
      }
    },
  };
}
