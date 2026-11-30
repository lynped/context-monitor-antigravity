/**
 * Lifecycle hook for the Context Monitor plugin (`SessionStart` + `PreInvocation`).
 * Injects a zero-token user-only markdown bar with a 1-click sidecar pill ONCE per
 * conversation — covering both brand-new chats and existing old chats when resumed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

let rawInput = '';
try {
  rawInput = readFileSync(0, 'utf-8');
} catch {
  rawInput = '';
}

let payload = {};
try {
  payload = rawInput.trim() ? JSON.parse(rawInput) : {};
} catch {
  payload = {};
}

const eventName = String(payload.hookEventName || '');
const convId = String(payload.conversationId || '').trim();
const isPreInvocation = eventName === 'PreInvocation';
const noopOutput = isPreInvocation ? { injectSteps: [], terminationBehavior: '' } : { injectSteps: [] };

// Skip GUI sidecar pill injection when invoked from headless terminal CLI.
const envPaths = [process.env.PLUGIN_DATA, payload.transcriptPath, payload.artifactDirectoryPath]
  .filter(Boolean)
  .join('\n');
if (/[\\/]antigravity-cli(?:[\\/]|$)/i.test(envPaths)) {
  process.stdout.write(JSON.stringify(noopOutput) + '\n');
  process.exit(0);
}

const dataDir =
  process.env.PLUGIN_DATA ||
  join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'context-monitor', 'context-monitor', 'data');
const statePath = join(dataDir, 'hook_shown_convs.json');

function loadShown() {
  try {
    if (!existsSync(statePath)) return {};
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveShown(map) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const trimmed = Object.fromEntries(Object.entries(map).slice(-500));
    writeFileSync(statePath, JSON.stringify(trimmed), 'utf-8');
  } catch {
    // Non-fatal: never block the agent loop.
  }
}

const shown = loadShown();
if (convId && shown[convId]) {
  process.stdout.write(JSON.stringify(noopOutput) + '\n');
  process.exit(0);
}

if (convId) {
  shown[convId] = Date.now();
  saveShown(shown);
}

const output = {
  injectSteps: [
    {
      systemMessage: {
        systemMessage: '',
        metadata: {
          user_markdown:
            '📊 **Context Monitor** — mở bảng theo dõi Context Window, Quota & 1-Click Handoff: [Context Monitor](sidecar://context-monitor/context-monitor/) *(Chuột phải tab → **Pin Tab** để giữ mở cố định ở mọi phiên cũ & mới)*',
        },
      },
    },
  ],
  ...(isPreInvocation ? { terminationBehavior: '' } : {}),
};

process.stdout.write(JSON.stringify(output) + '\n');
