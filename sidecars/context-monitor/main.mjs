/**
 * Context Monitor sidecar backend.
 *
 * Reads live token usage and active model from the current conversation's
 * transcript.jsonl, builds structured Handoff Markdown summaries from
 * transcript_full.jsonl + artifacts, and opens a continuation conversation
 * pinned to the exact same model via ConversationService/CreateConversation.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ID_RE = /^[0-9a-f-]{8,}$/i;

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const DEFAULT_SETTINGS = {
  yellowK: 150,
  redK: 300,
  autoEnabled: true,
  autoThresholdK: 300,
  autoMode: 'handoff_and_open', // 'handoff_and_open' | 'handoff_only' | 'warn_only'
  modelOverride: '',
  customPrompt: '',
};

const KNOWN_MODELS = {
  'gemini-4-neon-xhigh': { name: 'Gemini 4 Neon (XHigh)', maxTokens: 1_000_000 },
  'gemini-4-neon-high': { name: 'Gemini 4 Neon (High)', maxTokens: 1_000_000 },
  'gemini-4-neon-medium': { name: 'Gemini 4 Neon (Medium)', maxTokens: 1_000_000 },
  'gemini-4-neon-low': { name: 'Gemini 4 Neon (Low)', maxTokens: 1_000_000 },
  'gemini-4-carbon-high': { name: 'Gemini 4 Carbon (High)', maxTokens: 1_000_000 },
  'gemini-4-carbon-medium': { name: 'Gemini 4 Carbon (Medium)', maxTokens: 1_000_000 },
  'gemini-4-carbon-low': { name: 'Gemini 4 Carbon (Low)', maxTokens: 1_000_000 },
  'gemini-4-argon-high': { name: 'Gemini 4 Argon (High)', maxTokens: 1_000_000 },
  'gemini-4-argon-medium': { name: 'Gemini 4 Argon (Medium)', maxTokens: 1_000_000 },
  'gemini-4-argon-low': { name: 'Gemini 4 Argon (Low)', maxTokens: 1_000_000 },
  'gemini-4-hydrogen-xhigh': { name: 'Gemini 4 Hydrogen (XHigh)', maxTokens: 1_000_000 },
  'gemini-4-hydrogen-high': { name: 'Gemini 4 Hydrogen (High)', maxTokens: 1_000_000 },
  'gemini-4-hydrogen-medium': { name: 'Gemini 4 Hydrogen (Medium)', maxTokens: 1_000_000 },
  'gemini-4-hydrogen-low': { name: 'Gemini 4 Hydrogen (Low)', maxTokens: 1_000_000 },
  'gemini-pro-orchestrator-neon': { name: 'Orchestrator (Neon)', maxTokens: 1_000_000 },
  'gemini-pro-orchestrator': { name: 'Orchestrator (Carbon)', maxTokens: 1_000_000 },
  'gemini-pro-orchestrator-argon': { name: 'Orchestrator (Argon)', maxTokens: 1_000_000 },
  'gemini-3.8-flash-high': { name: 'Gemini 3.8 Flash (High)', maxTokens: 1_000_000 },
  'gemini-3.8-flash-medium': { name: 'Gemini 3.8 Flash (Medium)', maxTokens: 1_000_000 },
  'gemini-3.8-flash-low': { name: 'Gemini 3.8 Flash (Low)', maxTokens: 1_000_000 },
  'claude-opus-5-5-high': { name: 'Claude Opus 5.5 (High)', maxTokens: 200_000 },
  'claude-opus-5-5-medium': { name: 'Claude Opus 5.5 (Medium)', maxTokens: 200_000 },
  'claude-opus-5-5-low': { name: 'Claude Opus 5.5 (Low)', maxTokens: 200_000 },
  'claude-sonnet-5-5-high': { name: 'Claude Sonnet 5.5 (High)', maxTokens: 200_000 },
  'claude-sonnet-5-5-medium': { name: 'Claude Sonnet 5.5 (Medium)', maxTokens: 200_000 },
  'claude-sonnet-5-5-low': { name: 'Claude Sonnet 5.5 (Low)', maxTokens: 200_000 },
  'gpt-oss-120b-medium': { name: 'GPT-OSS 120B (Medium)', maxTokens: 128_000 },
};

// ---------------------------------------------------------------------------
// Paths & persistent storage
// ---------------------------------------------------------------------------

function resolveAppDataDir() {
  const execData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execData) {
    for (let d = execData; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        return dirname(d);
      }
    }
  }
  if (process.env.ANTIGRAVITY_APP_DATA_DIR && existsSync(process.env.ANTIGRAVITY_APP_DATA_DIR)) {
    return process.env.ANTIGRAVITY_APP_DATA_DIR;
  }
  return join(homedir(), '.gemini', 'antigravity');
}

const APP_DATA_DIR = resolveAppDataDir();
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(APP_DATA_DIR, 'sidecar_data', 'context-monitor', 'context-monitor', 'data');
const HANDOFFS_DIR = join(DATA_DIR, 'handoffs');
const SETTINGS_PATH = join(DATA_DIR, 'settings.json');
const HANDOFF_INDEX_PATH = join(HANDOFFS_DIR, 'index.json');
const AUTO_HANDLED_PATH = join(DATA_DIR, 'auto_handled.json');

mkdirSync(HANDOFFS_DIR, { recursive: true });

function readJsonFile(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}

function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf-8');
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function loadSettings() {
  const raw = readJsonFile(SETTINGS_PATH, {});
  const yellowK = clampInt(raw.yellowK, 10, 900, DEFAULT_SETTINGS.yellowK);
  const redK = Math.max(yellowK + 10, clampInt(raw.redK, 20, 980, DEFAULT_SETTINGS.redK));
  const autoThresholdK = clampInt(raw.autoThresholdK, 20, 990, DEFAULT_SETTINGS.autoThresholdK);
  const autoMode = ['handoff_and_open', 'handoff_only', 'warn_only'].includes(raw.autoMode)
    ? raw.autoMode
    : DEFAULT_SETTINGS.autoMode;
  return {
    yellowK,
    redK,
    autoEnabled: typeof raw.autoEnabled === 'boolean' ? raw.autoEnabled : DEFAULT_SETTINGS.autoEnabled,
    autoThresholdK,
    autoMode,
    modelOverride: typeof raw.modelOverride === 'string' ? raw.modelOverride.trim().slice(0, 100) : '',
    customPrompt: typeof raw.customPrompt === 'string' ? raw.customPrompt.slice(0, 4000) : '',
  };
}

function saveSettings(patch) {
  const merged = { ...loadSettings(), ...(patch && typeof patch === 'object' ? patch : {}) };
  const clean = {
    yellowK: clampInt(merged.yellowK, 10, 900, DEFAULT_SETTINGS.yellowK),
    redK: 0,
    autoEnabled: Boolean(merged.autoEnabled),
    autoThresholdK: clampInt(merged.autoThresholdK, 20, 990, DEFAULT_SETTINGS.autoThresholdK),
    autoMode: ['handoff_and_open', 'handoff_only', 'warn_only'].includes(merged.autoMode)
      ? merged.autoMode
      : DEFAULT_SETTINGS.autoMode,
    modelOverride: typeof merged.modelOverride === 'string' ? merged.modelOverride.trim().slice(0, 100) : '',
    customPrompt: typeof merged.customPrompt === 'string' ? merged.customPrompt.slice(0, 4000) : '',
  };
  clean.redK = Math.max(clean.yellowK + 10, clampInt(merged.redK, 20, 980, DEFAULT_SETTINGS.redK));
  writeJsonFile(SETTINGS_PATH, clean);
  return clean;
}

function loadAutoHandled() {
  const raw = readJsonFile(AUTO_HANDLED_PATH, {});
  return raw && typeof raw === 'object' ? raw : {};
}

function markAutoHandled(convId, meta) {
  const map = loadAutoHandled();
  map[convId] = { at: new Date().toISOString(), ...meta };
  // Keep at most 200 recent entries.
  const entries = Object.entries(map).slice(-200);
  writeJsonFile(AUTO_HANDLED_PATH, Object.fromEntries(entries));
}

function loadHandoffIndex() {
  const list = readJsonFile(HANDOFF_INDEX_PATH, []);
  return Array.isArray(list) ? list : [];
}

function appendHandoffIndex(entry) {
  const list = loadHandoffIndex();
  list.unshift(entry);
  writeJsonFile(HANDOFF_INDEX_PATH, list.slice(0, 30));
}

// ---------------------------------------------------------------------------
// Dynamic model catalog (seed + background refresh from `agy models`)
// ---------------------------------------------------------------------------

const dynamicModels = new Map(
  Object.entries(KNOWN_MODELS).map(([id, info]) => [id, { id, ...info }]),
);

function refreshAvailableModels() {
  const bin = process.platform === 'win32' ? 'agy.exe' : 'agy';
  execFile(bin, ['models'], { encoding: 'utf-8', timeout: 8000 }, (err, stdout) => {
    if (err || !stdout) return;
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.trim().split('\t');
      if (parts.length < 2) continue;
      const [id, name] = [parts[0].trim(), parts[1].trim()];
      if (!id || id.includes(' ')) continue;
      const existing = KNOWN_MODELS[id];
      dynamicModels.set(id, {
        id,
        name: name || existing?.name || prettifyModelId(id),
        maxTokens: existing?.maxTokens || inferMaxTokens(id),
      });
    }
  });
}

function inferMaxTokens(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (m.includes('claude')) return 200_000;
  if (m.includes('gpt-oss')) return 128_000;
  if (m.includes('gemini') || m.includes('orchestrator')) return 1_000_000;
  return 1_000_000;
}

function normalizeModelId(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return '';
  if (dynamicModels.has(s)) return s;
  // Transcript sometimes logs internal tiered suffix (e.g. gemini-4-hydrogen-tiered-high).
  const stripped = s.replace(/-tiered(?=-|$)/i, '');
  if (dynamicModels.has(stripped)) return stripped;
  return stripped;
}

function prettifyModelId(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw) return 'Chưa xác định';
  const norm = normalizeModelId(raw);
  const hit = dynamicModels.get(raw) || dynamicModels.get(norm);
  if (hit?.name) return hit.name;

  const effortMap = { xhigh: 'XHigh', high: 'High', medium: 'Medium', low: 'Low' };
  const tokens = norm.split('-');
  const last = tokens[tokens.length - 1]?.toLowerCase();
  let effort = '';
  if (effortMap[last]) {
    effort = effortMap[last];
    tokens.pop();
  }
  const base = tokens
    .map((t) => (/^\d/.test(t) ? t : t.charAt(0).toUpperCase() + t.slice(1)))
    .join(' ');
  return effort ? `${base} (${effort})` : base;
}

function resolveModelInfo(rawModelId) {
  const raw = String(rawModelId || '').trim();
  if (!raw) {
    return {
      rawId: '',
      launchId: '',
      displayName: 'Đang chờ lượt đầu tiên',
      maxTokens: 1_000_000,
    };
  }
  const launchId = normalizeModelId(raw);
  const catalog = dynamicModels.get(launchId) || dynamicModels.get(raw);
  return {
    rawId: raw,
    launchId,
    displayName: catalog?.name || prettifyModelId(launchId),
    maxTokens: catalog?.maxTokens || inferMaxTokens(launchId),
  };
}

function listAvailableModels() {
  return [...dynamicModels.values()].map((m) => ({
    id: m.id,
    name: m.name,
    maxTokens: m.maxTokens,
  }));
}

// ---------------------------------------------------------------------------
// ConversationService Connect HTTP+JSON client
// ---------------------------------------------------------------------------

async function callConversationService(method, payload) {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) {
    throw new Error('Thiếu ANTIGRAVITY_LS_ADDRESS hoặc ANTIGRAVITY_CSRF_TOKEN');
  }
  const url = `http://${lsAddr}/product.v1.ConversationService/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const msg = json.message || json.error || text || `HTTP ${res.status}`;
    throw new Error(`ConversationService/${method} lỗi (${res.status}): ${msg}`);
  }
  return json;
}

const convMetaCache = new Map(); // convId -> { ts, info }
const workspaceCache = new Map(); // convId -> { ts, workspaceUris, projectId, environmentId }

async function getConversationInfo(convId, force = false, includeWorkspace = false) {
  const cached = convMetaCache.get(convId);
  if (!force && cached && Date.now() - cached.ts < 3000) {
    if (!includeWorkspace || cached.info.workspaceUris.length) return cached.info;
  }
  const info = {
    id: convId,
    title: '',
    summary: '',
    runState: 'RUN_STATE_IDLE',
    projectId: '',
    environmentId: '',
    workspaceUris: [],
    updateTime: '',
  };
  try {
    const data = await callConversationService('GetConversation', { conversationId: convId });
    info.title = data?.annotations?.title || '';
    info.summary = data?.state?.summary || '';
    info.runState = data?.state?.runState || 'RUN_STATE_IDLE';
    info.projectId = data?.metadata?.projectId || '';
    info.environmentId = data?.metadata?.environmentId || '';
    info.updateTime = data?.state?.updateTime || '';
  } catch (err) {
    console.warn(`[context-monitor] GetConversation(${convId}) failed: ${err.message}`);
  }

  // Only invoke file-IPC getConversationMetadata when handoff needs workspaceUris; avoids events/*.json buildup on polls.
  const wsHit = workspaceCache.get(convId);
  if (wsHit && (!force || !includeWorkspace) && Date.now() - wsHit.ts < 300_000) {
    info.workspaceUris = wsHit.workspaceUris;
    if (!info.projectId && wsHit.projectId) info.projectId = wsHit.projectId;
    if (!info.environmentId && wsHit.environmentId) info.environmentId = wsHit.environmentId;
  } else if (includeWorkspace) {
    try {
      const md = app.getConversationMetadata(convId);
      const m = md?.response?.conversationMetadata?.metadata || md?.response?.conversation_metadata?.metadata;
      const uris = Array.isArray(m?.workspaceUris) ? m.workspaceUris : [];
      info.workspaceUris = uris;
      if (!info.projectId && m?.projectId) info.projectId = m.projectId;
      if (!info.environmentId && m?.environmentId) info.environmentId = m.environmentId;
      workspaceCache.set(convId, {
        ts: Date.now(),
        workspaceUris: uris,
        projectId: info.projectId,
        environmentId: info.environmentId,
      });
      if (workspaceCache.size > 64) workspaceCache.delete(workspaceCache.keys().next().value);
    } catch {
      // Optional enrichment; safe to ignore.
    }
  }

  convMetaCache.set(convId, { ts: Date.now(), info });
  if (convMetaCache.size > 64) convMetaCache.delete(convMetaCache.keys().next().value);
  return info;
}

// ---------------------------------------------------------------------------
// Transcript parsing (fast cached metrics + deep handoff extraction)
// ---------------------------------------------------------------------------

function transcriptPaths(convId) {
  const convDir = join(APP_DATA_DIR, 'brain', convId);
  const logsDir = join(convDir, '.system_generated', 'logs');
  return {
    convDir,
    compact: join(logsDir, 'transcript.jsonl'),
    full: join(logsDir, 'transcript_full.jsonl'),
    aiHandoff: join(convDir, 'HANDOFF_AI.md'),
    latestHandoff: join(convDir, 'HANDOFF_LATEST.md'),
  };
}

function cleanUserText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw;
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match) text = match[1];
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  return text.trim();
}

function unwrapArg(val) {
  if (typeof val !== 'string') return val;
  const s = val.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith('[') && s.endsWith(']')) ||
    (s.startsWith('{') && s.endsWith('}'))
  ) {
    try {
      return JSON.parse(s);
    } catch {
      return val;
    }
  }
  return val;
}

const META_TOOLS = new Set(['update_focus', 'update_steps', 'ask_question']);
const CATEGORY_DEFS = {
  file_read: { key: 'file_read', label: 'Đọc & Tra cứu tài liệu' },
  code_edit: { key: 'code_edit', label: 'Tạo & Chỉnh sửa tệp' },
  shell_test: { key: 'shell_test', label: 'Chạy lệnh & Kiểm thử' },
  web_browser: { key: 'web_browser', label: 'Tìm web & Trình duyệt' },
  agents: { key: 'agents', label: 'Điều phối Subagent / Workflow' },
  synthesis: { key: 'synthesis', label: 'Tổng hợp & Trả lời trực tiếp' },
};

// Match actual tool/command failures only; avoid false positives when read_file reads logs or source code.
const TOOL_ERROR_RE = /(?:^|\n)(?:Command exited with code [1-9]\d*|Encountered error in (?:tool|step) execution:)/;

function classifyStepCategory(toolCalls) {
  const realTools = (toolCalls || []).filter((tc) => tc?.name && !META_TOOLS.has(tc.name));
  if (!realTools.length) return CATEGORY_DEFS.synthesis;

  const counts = { file_read: 0, code_edit: 0, shell_test: 0, web_browser: 0, agents: 0 };
  for (const tc of realTools) {
    const name = String(tc.name);
    const typeName = String(unwrapArg(tc.args?.TypeName) || '').toLowerCase();
    if (name === 'write_file' || name === 'edit_file') counts.code_edit++;
    else if (name === 'run_command' || name === 'manage_task') counts.shell_test++;
    else if (name === 'read_file') counts.file_read++;
    else if (name === 'search_web' || (name === 'invoke_subagent' && typeName === 'browser')) counts.web_browser++;
    else if (name === 'invoke_subagent' || name === 'send_message' || name === 'run_workflow' || name === 'swarm') counts.agents++;
    else counts.shell_test++;
  }

  // Prioritize deliverable edits, then shell/tests, then browser/agents, then reads.
  if (counts.code_edit > 0) return CATEGORY_DEFS.code_edit;
  if (counts.shell_test > 0 && counts.shell_test >= counts.file_read) return CATEGORY_DEFS.shell_test;
  if (counts.web_browser > 0) return CATEGORY_DEFS.web_browser;
  if (counts.agents > 0) return CATEGORY_DEFS.agents;
  if (counts.file_read > 0) return CATEGORY_DEFS.file_read;
  return CATEGORY_DEFS.shell_test;
}

function calcQuotaWeight(newInput, output, cacheRead) {
  // Transparent heuristic: output tokens cost ~4x fresh input; cache hits cost ~0.1x fresh input.
  return Math.round((newInput || 0) + 4 * (output || 0) + 0.1 * (cacheRead || 0));
}

function summarizeCategoryFact(cat) {
  const parts = [];
  if (cat.filesEdited > 0) parts.push(`${cat.filesEdited} tệp tạo/sửa`);
  if (cat.filesRead > 0) parts.push(`${cat.filesRead} tệp đọc`);
  if (cat.commands > 0) parts.push(`${cat.commands} lệnh chạy`);
  if (cat.webOps > 0) parts.push(`${cat.webOps} tác vụ web`);
  if (cat.agentOps > 0) parts.push(`${cat.agentOps} subagent`);
  if (!parts.length && cat.replies > 0) parts.push(`${cat.replies} lượt trả lời`);
  if (cat.errors > 0) parts.push(`${cat.errors} lần lỗi/thử lại`);
  return parts.join(' · ') || `${cat.calls} lượt gọi`;
}

function analyzeWorkEfficiency(events) {
  // Collect planner steps alongside intervening user inputs and tool result statuses.
  const plannerSteps = [];
  let currentUserLabel = '';
  let currentFocusLabel = '';
  let currentTurnIdx = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === 'USER_INPUT') {
      currentTurnIdx++;
      const cleaned = cleanUserText(ev.content || '').replace(/\s+/g, ' ');
      if (cleaned) currentUserLabel = cleaned.slice(0, 72);
      currentFocusLabel = '';
      if (plannerSteps.length) {
        plannerSteps[plannerSteps.length - 1].followedByUser = true;
      }
      continue;
    }

    if (ev.type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
      for (const tc of toolCalls) {
        if (tc?.name === 'update_focus' && tc.args?.focus) {
          const f = String(unwrapArg(tc.args.focus) || '').trim();
          if (f) currentFocusLabel = f.slice(0, 72);
        }
      }

      const cat = classifyStepCategory(toolCalls);
      let filesEdited = 0;
      let filesRead = 0;
      let commands = 0;
      let webOps = 0;
      let agentOps = 0;
      let firstSummary = '';

      for (const tc of toolCalls) {
        const n = tc?.name || '';
        const args = tc?.args || {};
        if (n === 'write_file' || n === 'edit_file') {
          filesEdited++;
          if (!firstSummary && args.Path) firstSummary = basename(String(unwrapArg(args.Path)));
        } else if (n === 'read_file') {
          filesRead++;
          if (!firstSummary && args.Path) firstSummary = basename(String(unwrapArg(args.Path)));
        } else if (n === 'run_command') {
          commands++;
          if (!firstSummary && args.toolSummary) firstSummary = String(unwrapArg(args.toolSummary));
        } else if (n === 'search_web') {
          webOps++;
          if (!firstSummary && args.query) firstSummary = String(unwrapArg(args.query));
        } else if (n === 'invoke_subagent' || n === 'run_workflow' || n === 'swarm') {
          agentOps++;
          if (!firstSummary && args.Role) firstSummary = String(unwrapArg(args.Role));
        }
      }

      const it = Number(ev.input_tokens) || 0;
      const cr = Number(ev.cache_read_tokens) || 0;
      const ot = Number(ev.output_tokens) || 0;
      const hasReplyText = typeof ev.content === 'string' && ev.content.trim().length > 0;

      plannerSteps.push({
        step: Number(ev.step_index) || plannerSteps.length + 1,
        turnIdx: currentTurnIdx || 1,
        taskLabel:
          currentFocusLabel ||
          (currentTurnIdx > 1 && currentUserLabel ? `Lượt #${currentTurnIdx}: ${currentUserLabel}` : firstSummary || currentUserLabel || cat.label),
        cat,
        rawInput: it,
        cacheRead: cr,
        output: ot,
        attributedInput: 0,
        toolCount: toolCalls.filter((tc) => tc?.name && !META_TOOLS.has(tc.name)).length,
        filesEdited,
        filesRead,
        commands,
        webOps,
        agentOps,
        hasReplyText,
        errors: 0,
        followedByUser: false,
      });
      continue;
    }

    if (ev.type === 'GENERIC' && plannerSteps.length) {
      const prev = plannerSteps[plannerSteps.length - 1];
      const st = String(ev.status || '').toUpperCase();
      const body = typeof ev.content === 'string' ? ev.content : '';
      if (st === 'ERROR' || st === 'FAILED' || TOOL_ERROR_RE.test(body)) {
        prev.errors++;
      }
    }
  }

  if (!plannerSteps.length) {
    return {
      totalQuotaWeight: 0,
      mostQuotaHeavy: null,
      mostEfficient: null,
      categories: [],
      tasks: [],
    };
  }

  // Attribute each step's fresh input_tokens to the preceding tool step that injected it
  // (when no USER_INPUT separated them); otherwise attribute to the current step itself.
  for (let i = 0; i < plannerSteps.length; i++) {
    const cur = plannerSteps[i];
    if (i > 0 && !plannerSteps[i - 1].followedByUser && plannerSteps[i - 1].toolCount > 0) {
      plannerSteps[i - 1].attributedInput += cur.rawInput;
    } else {
      cur.attributedInput += cur.rawInput;
    }
  }

  // Aggregate by Work Category and by Concrete Task Phase.
  const catMap = new Map();
  const taskMap = new Map();

  for (const s of plannerSteps) {
    const qw = calcQuotaWeight(s.attributedInput, s.output, s.cacheRead);
    const cacheDenom = s.rawInput + s.cacheRead;

    const addBucket = (map, key, label, categoryLabel) => {
      let b = map.get(key);
      if (!b) {
        b = {
          key,
          label,
          categoryLabel,
          catWeights: {},
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheDenom: 0,
          quotaWeight: 0,
          toolCount: 0,
          filesEdited: 0,
          filesRead: 0,
          commands: 0,
          webOps: 0,
          agentOps: 0,
          replies: 0,
          errors: 0,
          errorCalls: 0,
        };
        map.set(key, b);
      }
      b.catWeights[categoryLabel] = (b.catWeights[categoryLabel] || 0) + qw;
      let topCat = b.categoryLabel;
      let topWeight = -1;
      for (const [cLabel, w] of Object.entries(b.catWeights)) {
        if (w > topWeight) {
          topWeight = w;
          topCat = cLabel;
        }
      }
      b.categoryLabel = topCat;
      b.calls++;
      b.inputTokens += s.attributedInput;
      b.outputTokens += s.output;
      b.cacheReadTokens += s.cacheRead;
      b.cacheDenom += cacheDenom;
      b.quotaWeight += qw;
      b.toolCount += s.toolCount;
      b.filesEdited += s.filesEdited;
      b.filesRead += s.filesRead;
      b.commands += s.commands;
      b.webOps += s.webOps;
      b.agentOps += s.agentOps;
      if (s.hasReplyText) b.replies++;
      b.errors += s.errors;
      if (s.errors > 0) b.errorCalls++;
    };

    addBucket(catMap, s.cat.key, s.cat.label, s.cat.label);
    const taskKey = `${s.turnIdx}|${s.taskLabel}`;
    addBucket(taskMap, taskKey, s.taskLabel, s.cat.label);
  }

  const totalQuotaWeight = [...catMap.values()].reduce((acc, c) => acc + c.quotaWeight, 0) || 1;

  const finalizeList = (map) => {
    const items = [...map.values()].map((b) => {
      const quotaPct = Math.round((b.quotaWeight / totalQuotaWeight) * 100);
      const cacheHitPct = b.cacheDenom > 0 ? Math.round((b.cacheReadTokens / b.cacheDenom) * 100) : 0;
      const cleanRate = b.calls > 0 ? (b.calls - b.errorCalls) / b.calls : 1;
      // Deliverables weighted toward actual edits/replies/successful actions.
      const deliverables = b.filesEdited * 2 + b.replies * 1.5 + Math.max(0, b.toolCount - b.errors) * 0.8 + 0.5;
      const freshUnits = Math.max(1, (b.inputTokens + 4 * b.outputTokens) / 10_000);
      const productivity = deliverables / freshUnits;
      return {
        ...b,
        quotaPct,
        cacheHitPct,
        cleanRatePct: Math.round(cleanRate * 100),
        deliverables,
        productivity,
        fact: summarizeCategoryFact(b),
      };
    });

    const maxProd = Math.max(...items.map((x) => x.productivity), 0.001);
    for (const item of items) {
      const prodNorm = Math.min(1, item.productivity / maxProd);
      item.efficiencyScore = Math.round(
        (item.cleanRatePct / 100) * 40 + (item.cacheHitPct / 100) * 30 + prodNorm * 30,
      );
    }
    return items;
  };

  const categories = finalizeList(catMap).sort((a, b) => b.quotaWeight - a.quotaWeight);
  const tasks = finalizeList(taskMap).sort((a, b) => b.quotaWeight - a.quotaWeight);

  const mostQuotaHeavy = categories[0]
    ? {
        label: categories[0].label,
        topTask: tasks[0]?.label || '',
        quotaPct: categories[0].quotaPct,
        inputTokens: categories[0].inputTokens,
        outputTokens: categories[0].outputTokens,
        cacheHitPct: categories[0].cacheHitPct,
        calls: categories[0].calls,
        errors: categories[0].errors,
        reason: `${categories[0].fact} · +${fmtTokens(categories[0].inputTokens)} input mới, ${fmtTokens(categories[0].outputTokens)} output`,
      }
    : null;

  const effCandidates = categories.filter((c) => c.calls >= 1);
  const sortEff = (arr) =>
    arr.slice().sort((a, b) => b.efficiencyScore - a.efficiencyScore || b.cacheHitPct - a.cacheHitPct);
  const topOverall = sortEff(effCandidates)[0] || null;
  const distinctEff = sortEff(effCandidates.filter((c) => !mostQuotaHeavy || c.label !== mostQuotaHeavy.label));
  // Prefer a category distinct from mostQuotaHeavy only when it is competitive (within 15 pts and not a 0%-cache cold start).
  const bestDistinct = distinctEff[0] || null;
  const useDistinct =
    bestDistinct &&
    topOverall &&
    bestDistinct.efficiencyScore >= topOverall.efficiencyScore - 15 &&
    (bestDistinct.cacheHitPct > 0 || topOverall.cacheHitPct === 0);
  const best = useDistinct ? bestDistinct : topOverall;
  const mostEfficient = best
    ? {
        label: best.label,
        quotaPct: best.quotaPct,
        inputTokens: best.inputTokens,
        outputTokens: best.outputTokens,
        cacheHitPct: best.cacheHitPct,
        calls: best.calls,
        errors: best.errors,
        efficiencyScore: best.efficiencyScore,
        reason: `${best.cacheHitPct}% cache hit · ${best.errors === 0 ? '0 lỗi' : `${best.errors} lỗi`} · ${best.fact} (chỉ ${best.quotaPct}% quota)`,
      }
    : null;

  return {
    totalQuotaWeight,
    mostQuotaHeavy,
    mostEfficient,
    categories: categories.map(({ key, label, calls, inputTokens, outputTokens, cacheReadTokens, cacheHitPct, quotaPct, errors, efficiencyScore, fact }) => ({
      key,
      label,
      calls,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheHitPct,
      quotaPct,
      errors,
      efficiencyScore,
      fact,
    })),
    tasks: tasks.slice(0, 6).map(({ label, categoryLabel, calls, inputTokens, outputTokens, cacheHitPct, quotaPct, errors, efficiencyScore, fact }) => ({
      label,
      categoryLabel,
      calls,
      inputTokens,
      outputTokens,
      cacheHitPct,
      quotaPct,
      errors,
      efficiencyScore,
      fact,
    })),
  };
}

const metricsCache = new Map(); // convId -> { key, metrics }
function readTranscriptMetrics(convId) {
  const paths = transcriptPaths(convId);
  const target = existsSync(paths.compact) ? paths.compact : paths.full;
  const hasAiHandoff = existsSync(paths.aiHandoff);

  if (!existsSync(target)) {
    return {
      exists: false,
      contextTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      cacheHitPct: 0,
      totalOutputTokens: 0,
      totalNewInputTokens: 0,
      steps: 0,
      plannerCalls: 0,
      userTurns: 0,
      toolCalls: 0,
      modelRaw: '',
      firstUserText: '',
      lastTimestamp: '',
      series: [],
      hasAiHandoff,
      analytics: analyzeWorkEfficiency([]),
    };
  }

  const st = statSync(target);
  const key = `${st.mtimeMs}:${st.size}:${hasAiHandoff ? 1 : 0}`;
  const hit = metricsCache.get(convId);
  if (hit && hit.key === key) return hit.metrics;

  const content = readFileSync(target, 'utf-8');
  const lines = content.split(/\r?\n/);

  let steps = 0;
  let plannerCalls = 0;
  let userTurns = 0;
  let toolCalls = 0;
  let totalOutputTokens = 0;
  let totalNewInputTokens = 0;
  let lastCtx = 0;
  let lastIn = 0;
  let lastCache = 0;
  let lastOut = 0;
  let lastModel = '';
  let firstUserText = '';
  let lastTimestamp = '';
  const series = [];
  const parsedEvents = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    parsedEvents.push(obj);
    steps++;
    if (obj.created_at) lastTimestamp = obj.created_at;

    if (obj.type === 'USER_INPUT') {
      userTurns++;
      if (!firstUserText) {
        firstUserText = cleanUserText(obj.content || '').replace(/\s+/g, ' ').slice(0, 160);
      }
    } else if (obj.type === 'PLANNER_RESPONSE') {
      plannerCalls++;
      if (obj.model) lastModel = obj.model;
      if (Array.isArray(obj.tool_calls)) toolCalls += obj.tool_calls.length;

      const it = Number(obj.input_tokens) || 0;
      const cr = Number(obj.cache_read_tokens) || 0;
      const ot = Number(obj.output_tokens) || 0;
      totalNewInputTokens += it;
      totalOutputTokens += ot;

      const ctx = it + cr;
      if (ctx > 0) {
        lastCtx = ctx;
        lastIn = it;
        lastCache = cr;
        lastOut = ot;
        series.push({
          step: Number(obj.step_index) || plannerCalls,
          contextTokens: ctx,
          inputTokens: it,
          cacheReadTokens: cr,
          outputTokens: ot,
          time: obj.created_at || '',
        });
      }
    }
  }

  const metrics = {
    exists: true,
    contextTokens: lastCtx,
    inputTokens: lastIn,
    cacheReadTokens: lastCache,
    outputTokens: lastOut,
    cacheHitPct: lastCtx > 0 ? Math.round((lastCache / lastCtx) * 100) : 0,
    totalOutputTokens,
    totalNewInputTokens,
    steps,
    plannerCalls,
    userTurns,
    toolCalls,
    modelRaw: lastModel,
    firstUserText,
    lastTimestamp,
    series: series.slice(-60),
    hasAiHandoff,
    analytics: analyzeWorkEfficiency(parsedEvents),
  };

  metricsCache.set(convId, { key, metrics });
  if (metricsCache.size > 64) metricsCache.delete(metricsCache.keys().next().value);
  return metrics;
}

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
  return `${num}`;
}

function fmtVietnamTime(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function clipText(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen).trimEnd()}\n… *(đã rút gọn ${s.length - maxLen} ký tự)*`;
}

function listConvArtifacts(convDir) {
  if (!existsSync(convDir)) return [];
  const out = [];
  try {
    for (const entry of readdirSync(convDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('HANDOFF')) continue;
      if (!/\.(md|txt|json|html|csv|py|js|ts|mjs)$/i.test(entry.name)) continue;
      const fullPath = join(convDir, entry.name);
      const st = statSync(fullPath);
      out.push({ name: entry.name, path: fullPath, size: st.size });
    }
  } catch {
    // ignore
  }
  return out.slice(0, 20);
}

function buildHandoffDocument(convId, convInfo, metrics, modelInfo) {
  const paths = transcriptPaths(convId);
  const sourcePath = existsSync(paths.full) ? paths.full : paths.compact;
  const userMessages = [];
  const assistantReplies = [];
  const filesWritten = new Set();
  const filesRead = new Set();
  const commandsRun = [];
  let latestChecklist = null;
  let lastUserStep = -1;
  let lastAssistantStep = -1;

  if (existsSync(sourcePath)) {
    const rawLines = readFileSync(sourcePath, 'utf-8').split(/\r?\n/);
    for (const line of rawLines) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const stepIdx = Number(obj.step_index) || 0;

      if (obj.type === 'USER_INPUT') {
        const cleaned = cleanUserText(obj.content || '');
        if (cleaned) {
          userMessages.push({ step: stepIdx, time: obj.created_at || '', text: cleaned });
          lastUserStep = stepIdx;
        }
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const text = typeof obj.content === 'string' ? obj.content.trim() : '';
        if (text) {
          assistantReplies.push({ step: stepIdx, time: obj.created_at || '', text });
          lastAssistantStep = stepIdx;
        }
        if (Array.isArray(obj.tool_calls)) {
          for (const tc of obj.tool_calls) {
            const name = tc?.name || '';
            const args = tc?.args || {};
            if ((name === 'write_file' || name === 'edit_file') && args.Path) {
              filesWritten.add(String(unwrapArg(args.Path)));
            } else if (name === 'read_file' && args.Path) {
              filesRead.add(String(unwrapArg(args.Path)));
            } else if (name === 'run_command') {
              const summary =
                unwrapArg(args.toolSummary) ||
                String(unwrapArg(args.CommandLine) || '').split('\n')[0].slice(0, 90);
              if (summary) commandsRun.push(String(summary));
            } else if (name === 'update_steps' && args.steps) {
              const parsedSteps = unwrapArg(args.steps);
              if (Array.isArray(parsedSteps)) latestChecklist = parsedSteps;
            }
          }
        }
      }
    }
  }

  let aiHandoffText = '';
  if (existsSync(paths.aiHandoff)) {
    try {
      aiHandoffText = readFileSync(paths.aiHandoff, 'utf-8').trim();
    } catch {
      aiHandoffText = '';
    }
  }

  const artifacts = listConvArtifacts(paths.convDir);
  const pct = modelInfo.maxTokens > 0
    ? Math.min(100, Math.round((metrics.contextTokens / modelInfo.maxTokens) * 100))
    : 0;
  const displayTitle = convInfo.title || convInfo.summary || metrics.firstUserText || `Phiên ${convId.slice(0, 8)}`;

  const sections = [];
  let sec = 1;
  sections.push(`# HANDOFF TIẾP NỐI CÔNG VIỆC`);
  sections.push('');
  sections.push(`## ${sec++}. Thông tin phiên gốc`);
  sections.push(`- **Tiêu đề:** ${displayTitle.replace(/\s+/g, ' ').slice(0, 180)}`);
  sections.push(`- **Conversation ID cũ:** \`${convId}\``);
  sections.push(`- **Model đang dùng:** ${modelInfo.displayName} (\`${modelInfo.launchId || modelInfo.rawId || 'unknown'}\`)`);
  sections.push(`- **Context lúc chuyển phiên:** ${fmtTokens(metrics.contextTokens)} / ${fmtTokens(modelInfo.maxTokens)} (${pct}%) · ${metrics.userTurns} lượt hỏi · ${metrics.plannerCalls} lượt gọi model · ${metrics.toolCalls} tool calls`);
  sections.push(`- **Thời điểm tạo Handoff:** ${fmtVietnamTime()} (Asia/Ho_Chi_Minh)`);
  if (convInfo.projectId) sections.push(`- **Project ID:** \`${convInfo.projectId}\``);
  if (convInfo.workspaceUris?.length) {
    sections.push(`- **Workspace:** ${convInfo.workspaceUris.map((u) => `\`${u}\``).join(', ')}`);
  }

  if (aiHandoffText) {
    sections.push('');
    sections.push(`## ${sec++}. Tóm tắt chuyên sâu do Agent phiên trước viết (\`HANDOFF_AI.md\`)`);
    sections.push(clipText(aiHandoffText, 8000));
  }

  sections.push('');
  sections.push(`## ${sec++}. Mục tiêu ban đầu & Các yêu cầu chính của người dùng`);
  if (!userMessages.length) {
    sections.push('_Chưa ghi nhận tin nhắn người dùng trong transcript._');
  } else {
    sections.push('### Yêu cầu gốc đầu tiên');
    sections.push(clipText(userMessages[0].text, 1800));
    const followUps = userMessages.slice(1).slice(-8);
    if (followUps.length) {
      sections.push('');
      sections.push(`### Các yêu cầu / điều chỉnh tiếp theo (${followUps.length} lượt gần nhất)`);
      for (const u of followUps) {
        sections.push(`- **[Bước #${u.step}]** ${clipText(u.text, 700).replace(/\n/g, '\n  ')}`);
      }
    }
  }

  if (latestChecklist && latestChecklist.length) {
    sections.push('');
    sections.push(`## ${sec++}. Tiến trình Checklist (\`update_steps\` mới nhất)`);
    const iconMap = { done: '✅', in_progress: '🔄', pending: '⬜', skipped: '⏭️', failed: '❌' };
    for (const s of latestChecklist) {
      const icon = iconMap[s.status] || '•';
      sections.push(`- ${icon} **${s.title}** _(${s.status})_`);
    }
  }

  sections.push('');
  sections.push(`## ${sec++}. Tệp đã chỉnh sửa, Artifacts & Tác vụ kỹ thuật`);
  const editedList = [...filesWritten];
  if (editedList.length) {
    sections.push('### Tệp đã tạo / chỉnh sửa');
    for (const f of editedList.slice(-30)) sections.push(`- \`${f}\``);
  } else {
    sections.push('- Chưa có tệp nào được ghi/sửa qua `write_file`/`edit_file`.');
  }

  if (artifacts.length) {
    sections.push('');
    sections.push('### Artifacts của phiên cũ');
    for (const a of artifacts) sections.push(`- \`${a.path}\` (${Math.round(a.size / 1024 * 10) / 10} KB)`);
  }

  const readList = [...filesRead].filter((f) => !filesWritten.has(f));
  if (readList.length) {
    sections.push('');
    sections.push('### Tệp tham chiếu chính đã đọc (gần nhất)');
    for (const f of readList.slice(-15)) sections.push(`- \`${f}\``);
  }

  if (commandsRun.length) {
    sections.push('');
    sections.push('### Lệnh / Kiểm tra gần đây');
    for (const c of commandsRun.slice(-10)) sections.push(`- ${c}`);
  }

  sections.push('');
  sections.push(`## ${sec++}. Trạng thái & Phản hồi gần nhất của Agent`);
  if (lastUserStep > lastAssistantStep && userMessages.length) {
    sections.push('> ⚠️ **Lưu ý:** Yêu cầu cuối cùng của người dùng ở phiên cũ chưa được Agent trả lời hoàn tất — hãy ưu tiên xử lý yêu cầu đó ngay!');
    sections.push('');
  }
  if (!assistantReplies.length) {
    sections.push('_Chưa có phản hồi text hoàn chỉnh từ Agent ở phiên cũ._');
  } else {
    const recentReplies = assistantReplies.slice(-3);
    recentReplies.forEach((r, idx) => {
      const isLast = idx === recentReplies.length - 1;
      sections.push(`### ${isLast ? 'Phản hồi cuối cùng' : `Phản hồi trước đó`} (Bước #${r.step})`);
      sections.push(clipText(r.text, isLast ? 6000 : 1800));
      sections.push('');
    });
  }

  sections.push(`## ${sec++}. Nguồn tra cứu sâu (nếu cần)`);
  if (existsSync(paths.compact)) sections.push(`- Transcript rút gọn: \`${paths.compact}\``);
  if (existsSync(paths.full)) sections.push(`- Transcript đầy đủ: \`${paths.full}\``);

  return {
    markdown: sections.join('\n') + '\n',
    editedFiles: editedList,
    displayTitle,
    pct,
  };
}

function buildContinuationPrompt({ handoffPath, oldConvId, displayTitle, modelInfo, sourceMaxTokens, metrics, pct, editedFiles, transcriptPath, customPrompt }) {
  const shortTitle = displayTitle.replace(/\s+/g, ' ').slice(0, 120);
  const filesPreview = editedFiles.length
    ? editedFiles.slice(-5).map((f) => `\`${basename(f)}\``).join(', ')
    : 'Chưa có tệp sửa đổi';
  const contextLimit = sourceMaxTokens || modelInfo.maxTokens;
  const contextUsedStr = `${fmtTokens(metrics.contextTokens)} / ${fmtTokens(contextLimit)} (${pct}%)`;

  if (customPrompt && customPrompt.trim()) {
    return customPrompt
      .replaceAll('{{HANDOFF_PATH}}', handoffPath)
      .replaceAll('{{OLD_CONVERSATION_ID}}', oldConvId)
      .replaceAll('{{OLD_TITLE}}', shortTitle)
      .replaceAll('{{MODEL_NAME}}', modelInfo.displayName)
      .replaceAll('{{MODEL_ID}}', modelInfo.launchId || modelInfo.rawId)
      .replaceAll('{{CONTEXT_USED}}', contextUsedStr)
      .replaceAll('{{TRANSCRIPT_PATH}}', transcriptPath);
  }

  return [
    `Đây là phiên chat mới tiếp nối công việc từ phiên trước. Hãy đọc kỹ file Handoff tóm tắt toàn bộ tiến trình đang làm tại:`,
    `\`${handoffPath}\``,
    '',
    'Thông tin nhanh phiên trước:',
    `- Tiêu đề: ${shortTitle}`,
    `- Conversation ID cũ: \`${oldConvId}\``,
    `- Model phiên mới: ${modelInfo.displayName} (\`${modelInfo.launchId || modelInfo.rawId || 'default'}\`)`,
    `- Context lúc chuyển phiên: ${contextUsedStr}`,
    `- Tệp liên quan gần nhất: ${filesPreview}`,
    '',
    'Hãy dùng `read_file` đọc file Handoff ở trên ngay bây giờ, xác nhận ngắn gọn phần đã xong & phần đang dang dở, rồi tiếp tục làm tiếp công việc (hoặc hỏi người dùng nếu cần chốt thêm quyết định).',
  ].join('\n');
}

async function performHandoff({ convId, openNewChat = true, isAuto = false, modelOverride }) {
  const settings = loadSettings();
  const convInfo = await getConversationInfo(convId, true, true);
  const metrics = readTranscriptMetrics(convId);
  const detectedModel = resolveModelInfo(metrics.modelRaw);
  const chosenModelRaw = (typeof modelOverride === 'string' && modelOverride.trim())
    ? modelOverride.trim()
    : (settings.modelOverride || detectedModel.rawId || detectedModel.launchId);
  const targetModel = resolveModelInfo(chosenModelRaw);

  const doc = buildHandoffDocument(convId, convInfo, metrics, detectedModel);
  const slug = timestampSlug();
  const fileName = `HANDOFF_${slug}_${convId.slice(0, 8)}.md`;
  const handoffPath = join(HANDOFFS_DIR, fileName);
  writeFileSync(handoffPath, doc.markdown, 'utf-8');

  const paths = transcriptPaths(convId);
  if (existsSync(paths.convDir)) {
    try {
      writeFileSync(paths.latestHandoff, doc.markdown, 'utf-8');
    } catch {
      // Non-fatal mirror inside conversation brain dir.
    }
  }

  const handoffUri = pathToFileURL(handoffPath).href;
  let newConversationId = '';
  let newConversationError = '';

  if (openNewChat) {
    const promptText = buildContinuationPrompt({
      handoffPath,
      oldConvId: convId,
      displayTitle: doc.displayTitle,
      modelInfo: targetModel,
      sourceMaxTokens: detectedModel.maxTokens,
      metrics,
      pct: doc.pct,
      editedFiles: doc.editedFiles,
      transcriptPath: existsSync(paths.compact) ? paths.compact : paths.full,
      customPrompt: settings.customPrompt,
    });

    const createPayload = {
      tags: ['handoff'],
      prompt: [{ text: promptText }],
    };
    if (targetModel.launchId) {
      createPayload.model = targetModel.launchId;
    }
    if (convInfo.projectId && convInfo.projectId !== 'outside-of-project') {
      createPayload.projectId = convInfo.projectId;
      if (convInfo.environmentId) {
        createPayload.environmentId = convInfo.environmentId;
      }
    }

    try {
      const created = await callConversationService('CreateConversation', createPayload);
      newConversationId = created?.conversation?.id || created?.id || '';
    } catch (err) {
      // Retry once only if targetModel itself was normalized (e.g. -tiered stripped), never override user's model choice.
      if (targetModel.rawId && targetModel.rawId !== targetModel.launchId) {
        try {
          createPayload.model = targetModel.rawId;
          const retry = await callConversationService('CreateConversation', createPayload);
          newConversationId = retry?.conversation?.id || retry?.id || '';
        } catch (err2) {
          newConversationError = err2.message;
        }
      } else {
        newConversationError = err.message;
      }
    }
  }

  const indexEntry = {
    createdAt: new Date().toISOString(),
    createdAtVn: fmtVietnamTime(),
    oldConversationId: convId,
    newConversationId,
    title: doc.displayTitle.replace(/\s+/g, ' ').slice(0, 120),
    modelId: targetModel.launchId || targetModel.rawId,
    modelName: targetModel.displayName,
    contextTokens: metrics.contextTokens,
    maxTokens: detectedModel.maxTokens,
    pct: doc.pct,
    handoffPath,
    handoffUri,
    fileName,
    isAuto: Boolean(isAuto),
  };
  appendHandoffIndex(indexEntry);

  if (isAuto) {
    markAutoHandled(convId, { newConversationId, handoffPath });
  }

  return {
    ok: !newConversationError,
    error: newConversationError || undefined,
    handoffPath,
    handoffUri,
    fileName,
    newConversationId,
    modelId: targetModel.launchId || targetModel.rawId,
    modelDisplayName: targetModel.displayName,
    contextTokens: metrics.contextTokens,
    pct: doc.pct,
  };
}

// ---------------------------------------------------------------------------
// SidecarApp HTTP server
// ---------------------------------------------------------------------------

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
  app.api(
    route,
    () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }),
    'GET',
  );
}

app.api(
  '/api/context',
  async (data) => {
    const convId = String(data.conversationId || app.config.conversationId || '').trim();
    const settings = loadSettings();
    const availableModels = listAvailableModels();
    const recentHandoffs = loadHandoffIndex()
      .filter((item) => item?.handoffPath && existsSync(item.handoffPath))
      .slice(0, 8);

    if (!convId || !ID_RE.test(convId)) {
      return {
        ok: true,
        conversationId: '',
        title: 'Chưa chọn phiên hội thoại',
        summary: '',
        runState: 'RUN_STATE_IDLE',
        projectId: '',
        workspaceUris: [],
        metrics: readTranscriptMetrics('__none__'),
        model: resolveModelInfo(''),
        settings,
        availableModels,
        recentHandoffs,
        autoAlreadyHandled: false,
      };
    }

    const force = data.refresh === '1' || data.refresh === 'true';
    const [convInfo, metrics] = await Promise.all([
      getConversationInfo(convId, force),
      Promise.resolve(readTranscriptMetrics(convId)),
    ]);
    const model = resolveModelInfo(metrics.modelRaw);
    const autoMap = loadAutoHandled();
    const title = convInfo.title || convInfo.summary || metrics.firstUserText || `Phiên ${convId.slice(0, 8)}`;

    return {
      ok: true,
      conversationId: convId,
      title,
      shortTitle: convInfo.title || title,
      summary: convInfo.summary,
      runState: convInfo.runState,
      projectId: convInfo.projectId,
      workspaceUris: convInfo.workspaceUris,
      metrics,
      model,
      settings,
      availableModels,
      recentHandoffs,
      autoAlreadyHandled: Boolean(autoMap[convId]),
    };
  },
  'GET',
);

app.api(
  '/api/settings',
  (data) => {
    if (data && data.reset === true) {
      writeJsonFile(SETTINGS_PATH, DEFAULT_SETTINGS);
      return { ok: true, settings: { ...DEFAULT_SETTINGS } };
    }
    return { ok: true, settings: saveSettings(data) };
  },
  'POST',
);

app.api(
  '/api/handoff',
  async (data) => {
    const convId = String(data?.conversationId || app.config.conversationId || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return new Response(JSON.stringify({ ok: false, error: 'Không xác định được conversationId hợp lệ.' }), {
        status: 400,
        contentType: 'application/json',
      });
    }
    const openNewChat = data.openNewChat !== false;
    const isAuto = Boolean(data.isAuto);
    const modelOverride = typeof data.modelOverride === 'string' ? data.modelOverride : '';
    return performHandoff({ convId, openNewChat, isAuto, modelOverride });
  },
  'POST',
);

refreshAvailableModels();
console.log(`[context-monitor] appData=${APP_DATA_DIR} dataDir=${DATA_DIR}`);
app.run();
