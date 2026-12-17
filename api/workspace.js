// Workspace API (Phase 1): projects, threads and messages behind the site password.
// Clients can only post their own "user" messages; AI replies are written here, by the chat action, after the
// budget checks.
import { AUTH_ACTIONS, handleAuth, hasSitePassword, isSameOrigin } from "./_lib/site-auth.js";
import { MODELS, StoreError, createSupabaseStore, isId, workspaceConfigured } from "./_lib/workspace-store.js";
import { BudgetStop, LIGHT_NAMES, ModelError, estimateUsd, isPaid, mergeTurns, modelStatus, readsFiles, routeTier, runChat, trimHistory } from "./_lib/workspace-models.js";
import { FileProblem, MAX_FILES_PER_THREAD, MAX_UPLOAD_BODY, checkUpload, fileTokens, markersFor, withFiles } from "./_lib/workspace-files.js";
import { pluginStatus, readyTools, runTool, urlsIn } from "./_lib/workspace-plugins.js";
import { mcpServers, mcpStatus, mcpTools } from "./_lib/workspace-mcp.js";
import {
  MAX_CONNECTORS, checkHttpTool, checkMcpConnector, connectorTools, describeRow, fingerprint, guardedFetch, inspectMcp,
  summary, tokenReuseProblem,
} from "./_lib/workspace-connectors.js";
import { STOP_MARK, harmCheck, logRefusal, refusalText, textOf } from "./_lib/workspace-rules.js";
import { CHANGED, ROUTE_LABEL, inheritedSources, sharedFor, sourcesLine, stillShared, stripSources } from "./_lib/workspace-shared.js";
import { MAX_NOTES, REMEMBER_PROMPT, applyChange, extractFacts, memoryFor, saveChanges, saveFacts } from "./_lib/workspace-memory.js";
import { isShared } from "./_lib/workspace-shared.js";
import { CHECK_MARK, CRITIQUE_MARK, SYNTHESIS_MARK, checkPrompt, checkerDisagrees, critiquePrompt, estimateRounds, roundtableState, synthesisPrompt } from "./_lib/workspace-roundtable.js";
import {
  ACTION_KINDS, ACTION_MARK, ActionError, MAX_PENDING_PER_THREAD, MAX_PROPOSALS_PER_REPLY, actionsReady, approvalProblem,
  buildProposal, describeAction, isProposalTool, proposalTools, runAction,
} from "./_lib/workspace-actions.js";

import { CATALOG, catalogEntry } from "./_lib/workspace-catalog.js";
import { buildRepositories, buildOwner, previewWithTicket, saveVisualScope } from "./_lib/workspace-build.js";
import {
  AgentProblem, MAX_AGENTS, RUN_NOW_GAP_MS, checkAgent, cronReady, dayStart, describeSchedule, extractCheckpoint, isDue, monthKey,
  runMessage, threadTitle,
} from "./_lib/workspace-agents.js";
import { FAILED_WINDOW_MS, buildInbox } from "./_lib/workspace-inbox.js";

// Vercel: model replies can take a while.
export const config = { maxDuration: 120 };

const MAX_BODY = 65_536;
const error = (status, message) => ({ status, body: { error: message } });

function text(v, max) {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= max ? t : null;
}

// Caps in USD. Unset or invalid means 0 for the month (nothing paid runs) and $1 per thread.
function caps(env) {
  const num = (v, d) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : d; };
  return { month: num(env.ACP_WORKSPACE_MONTHLY_BUDGET_USD, 0), thread: num(env.ACP_WORKSPACE_THREAD_BUDGET_USD, 1) };
}
const monthStart = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
const usd = (n) => "$" + n.toFixed(2);
// Text files attached to a message are folded into it, marked by name, so the 32,000-character limit covers them.
const MAX_FILES = 3;
// An attached text file inside a message, as userMessage writes it. Its text is outside data, like a web page.
const FILE_BLOCKS = /<<<file: [^\n]*>>>[\s\S]*?<<<end of file>>>/g;
const FILE_BLOCK = /<<<file: [^\n]*>>>/;
const NOT_A_MESSAGE = "A message of 1 to 32,000 characters is required.";
// `markers` names the images and PDFs sent with the message (workspace-files.js markersFor).
function userMessage(args, markers = "") {
  const files = args.attachments ?? [];
  if (!Array.isArray(files) || files.length > MAX_FILES) return { error: `Attach at most ${MAX_FILES} files.` };
  if (args.content !== undefined && typeof args.content !== "string") return { error: NOT_A_MESSAGE };
  const typed = (args.content ?? "").trim();
  const parts = typed ? [typed] : [];
  for (const f of files) {
    const name = typeof f?.name === "string" ? f.name.trim() : "";
    if (!name || name.length > 120 || /[\u0000-\u001f<>]/.test(name)) return { error: "Each file needs a plain name of up to 120 characters." };
    if (typeof f.text !== "string" || !f.text.trim() || f.text.includes("\u0000")) return { error: `${name} isn't a text file, or it's empty.` };
    parts.push(`<<<file: ${name}>>>\n${f.text.replace(/\s+$/, "")}\n<<<end of file>>>`);
  }
  if (markers) parts.push(markers);
  const content = parts.join("\n\n");
  if (!content) return { error: NOT_A_MESSAGE };
  if (content.length > 32_000) return { error: "The message and its files are over 32,000 characters. Attach a shorter file." };
  return { content };
}
// The typed message plus its text files and its images/PDFs, checked. Returns { content } or { error }.
async function ownerMessage(store, threadId, args) {
  let markers = "";
  try { markers = await markersFor(store, threadId, args.files); } catch (e) {
    if (e instanceof FileProblem) return { error: e.message };
    if (e instanceof StoreError) return { error: "Images and PDFs need a one-time database update first." };
    throw e;
  }
  return userMessage(args, markers);
}
// Side-by-side answers: how many AIs one message may go to.
const MAX_COMPARE = 3;
const NAMES = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini", perplexity: "Perplexity" };

// Returns a check that says why `est` more USD would go over a cap, or null. Free calls are never stopped.
async function budgetCheck(store, env, deps, threadId, paid) {
  if (!paid) return () => null;
  const cap = caps(env);
  const spent = await store.spend(threadId, monthStart(deps.now()));
  return (est) => spent.monthUsd + est > cap.month ? `This would go over the monthly workspace budget (${usd(spent.monthUsd)} of ${usd(cap.month)} used).`
    : spent.threadUsd + est > cap.thread ? `This would go over this thread's budget (${usd(spent.threadUsd)} of ${usd(cap.thread)} used). Start a new thread to continue.`
    : null;
}
// The "Stop everything" switch. Returns why AI work may not run, or null. It fails closed: if the switch can't be
// read (storage down, table missing, anything odd), the answer is "stopped".
const STOPPED = "Everything is stopped: the owner pressed Stop everything. Nothing AI-related runs until it is turned back on.";
const UNREADABLE = "Everything is stopped: the Stop everything switch can't be read right now, so nothing AI-related runs (fail-safe).";
async function stopReason(store) {
  try {
    const c = await store.getControl();
    return c && c.stopped === false ? null : c ? STOPPED : UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}
const stopped = (why) => error(423, why);

// Rules gate: a refused request, tool call or reply is logged and written into the thread, so the owner sees what
// was refused and why. `r` carries the cost when a model call already happened (a withheld reply still cost money).
async function refuse(store, threadId, where, rule, model = null, r = null, suffix = "") {
  logRefusal(where, rule);
  return store.addMessage(threadId, {
    role: "assistant", content: (refusalText(where, rule) + suffix).slice(0, 32_000), model,
    ...(r ? { input_tokens: r.inputTokens, output_tokens: r.outputTokens, cost_usd: Math.round(r.costUsd * 1e6) / 1e6 } : {}),
  });
}
// A model's reply, saved — unless the rules gate refuses it, in which case the refusal is saved instead (with the
// cost, which was spent either way). `suffix` (the web audit) is kept either way.
async function gatedReply(store, threadId, model, text, r, prefix = "", suffix = "") {
  const rule = harmCheck(text);
  if (rule) return refuse(store, threadId, "reply", rule, model, r, suffix);
  return reply(store, threadId, model, `${prefix}${text}`.slice(0, 32_000 - suffix.length) + suffix, r);
}
// Tools as the model sees them, wrapped so every call first passes the stop switch and the rules gate.
function gatedRunTool(store, threadId, run) {
  return async (name, args, soFar) => {
    const why = await stopReason(store);
    if (why) return { ok: false, text: "Stopped by the owner. Do not call any more tools; answer with what you have." };
    const rule = harmCheck(textOf(args).join("\n"));
    if (rule) {
      await refuse(store, threadId, String(name).slice(0, 80), rule);
      return { ok: false, text: `Refused by the workspace's rules: ${rule.reason}. Do not try this again.` };
    }
    return run(name, args, soFar);
  };
}
const refusedRequest = (rule, message) => ({
  status: 422, body: { error: `Refused by the rules gate: ${rule.reason}. Nothing was sent to any AI. The reason is saved in the thread.`, refused: message },
});

// The audit list of web calls made during one reply, written under it in the thread.
function webAuditText(log) {
  if (!log.length) return "";
  const total = log.reduce((n, e) => n + e.usd, 0);
  return `\n\nWeb activity (audit, times UTC, total $${total.toFixed(3)}):\n` +
    log.map((e) => `- ${e.at.slice(11, 19)} ${e.kind}: ${e.target}${e.usd ? ` ($${e.usd.toFixed(3)})` : ""}`).join("\n");
}

// Approval gate: a line under the reply listing what the AI proposed, so the owner sees it waits for them.
function proposalsText(list) {
  if (!list.length) return "";
  return `\n\n${ACTION_MARK} Waiting for your approval (nothing has happened yet):\n` +
    list.map((a) => `- ${a.label}: ${a.where}`).join("\n");
}
// Saves an AI's proposed action (never runs it). Returns a tool result for the model.
function proposer(store, thread, model, deps) {
  const made = [];
  const no = (text) => ({ ok: false, text, usd: 0 });
  async function propose(name, args) {
    if (made.length >= MAX_PROPOSALS_PER_REPLY) return no(`Not proposed: at most ${MAX_PROPOSALS_PER_REPLY} proposals per reply.`);
    let row;
    try { row = buildProposal(name, args, { threadId: thread.id, model, now: deps.now() }); } catch (e) {
      if (e instanceof ActionError) return no(`Not proposed: ${e.message}`);
      throw e;
    }
    let saved;
    try {
      const now = deps.now().getTime();
      const waiting = (await store.listActions(thread.id)).filter((a) => a.status === "proposed" && Date.parse(a.expires_at) > now).length;
      if (waiting >= MAX_PENDING_PER_THREAD) return no(`Not proposed: ${waiting} proposals already wait for the owner in this thread. Wait for those to be decided.`);
      saved = await store.addAction(row);
    } catch (e) {
      if (e instanceof StoreError) return no("Not proposed: proposals aren't set up on this workspace yet (a one-time database step). Nothing was saved.");
      throw e;
    }
    const shown = describeAction(saved, deps.now());
    made.push(shown);
    console.warn(JSON.stringify({ event: "action_proposed", kind: saved.kind, id: saved.id }));
    return { ok: true, usd: 0, text: `Proposed. It has NOT happened: it waits for the owner to approve it on the workspace page ` +
      `(expires in 24 hours). Tell the owner what you proposed and why. Do not claim it was done.` };
  }
  return { propose, made };
}
// A workspace note in the thread (approval gate results). Never stops the response if it can't be saved.
async function gateNote(store, threadId, text) {
  try { await store.addMessage(threadId, { role: "assistant", content: `${ACTION_MARK} ${text}`.slice(0, 32_000), model: null }); } catch { /* recorded in ws_actions anyway */ }
}

const reply = (store, threadId, model, text, r) => store.addMessage(threadId, {
  role: "assistant", content: text, model,
  input_tokens: r.inputTokens, output_tokens: r.outputTokens, cost_usd: Math.round(r.costUsd * 1e6) / 1e6,
});


// Saved connectors. A missing table (setup step not done yet) or a storage error means none: chat carries on
// without them, and the Tools page says the setup step is needed.
async function savedConnectors(store) {
  try { return { rows: await store.listConnectors(), ready: true }; } catch { return { rows: [], ready: false }; }
}
// Checks a connector or custom tool from the Tools page. Returns an error response, or { spec, fp, summary }.
async function checkConnector(store, args, env, deps) {
  // A catalog entry is added from the server's own copy (workspace-catalog.js); only its project scope is chosen.
  if (args.catalogId !== undefined) {
    const entry = catalogEntry(args.catalogId);
    if (!entry) return error(400, "That isn't in the catalog.");
    const projectId = args.spec && typeof args.spec === "object" ? args.spec.projectId ?? null : null;
    args = { kind: "http", spec: { ...structuredClone(entry.spec), projectId } };
  }
  const kind = args.kind;
  if (kind !== "http" && kind !== "mcp") return error(400, "Pick a connector or a custom tool.");
  const raw = args.spec && typeof args.spec === "object" && !Array.isArray(args.spec) ? args.spec : null;
  if (!raw) return error(400, "Nothing to check.");
  let project = null;
  if (raw.projectId != null) {
    if (!isId(raw.projectId) || !(project = await store.getProject(raw.projectId))) return error(400, "Unknown project.");
  }
  const { rows, ready } = await savedConnectors(store);
  if (!ready) return error(503, "Connector storage isn't set up yet: the one-time setup step (the ws_connectors table) is still to do.");
  const taken = new Set([...rows.map((r) => r.name), ...mcpServers(env).map((s) => s.name)]);
  let checked;
  if (kind === "http") checked = checkHttpTool(raw, env, taken);
  else {
    const halt = await stopReason(store);
    if (halt) return stopped(halt);
    const seen = await inspectMcp(env, raw, deps.net);
    if (seen.problems.length) return { status: 422, body: { error: "Not saved. See the reasons below.", problems: seen.problems } };
    checked = checkMcpConnector(raw, env, seen.tools, taken);
  }
  const { spec, problems } = checked;
  if (!problems.length) {
    const reuse = tokenReuseProblem(spec, rows, env);
    if (reuse) problems.push(reuse);
  }
  if (problems.length) return { status: 422, body: { error: "Not saved. See the reasons below.", problems } };
  return { spec, fp: fingerprint(spec), summary: summary(spec, { projectName: project?.name, caps: caps(env) }), count: rows.length };
}

const ACTIONS = Object.freeze({
  async build_options(store, args, env) {
    return { repositories: buildRepositories(env), dispatchAvailable: false };
  },
  async build_preview(store, args, env, deps) {
    return previewWithTicket(store,args,env,deps.buildOwner,deps.now().getTime());
  },
  async build_save_scope(store,args,env,deps) {
    return saveVisualScope(store,args,env,deps.buildOwner,deps.now().getTime());
  },
  async list_projects(store) {
    return { projects: await store.listProjects() };
  },
  async create_project(store, args) {
    const name = text(args.name, 120);
    if (!name) return error(400, "A project name of 1 to 120 characters is required.");
    return { project: await store.createProject(name) };
  },
  async list_threads(store, args) {
    if (!isId(args.projectId)) return error(400, "Unknown project.");
    if (!(await store.getProject(args.projectId))) return error(404, "Unknown project.");
    return { threads: await store.listThreads(args.projectId) };
  },
  async create_thread(store, args) {
    if (!isId(args.projectId)) return error(400, "Unknown project.");
    const title = text(args.title, 200);
    if (!title) return error(400, "A thread title of 1 to 200 characters is required.");
    const model = args.model ?? "claude";
    if (!MODELS.includes(model)) return error(400, `Model must be one of: ${MODELS.join(", ")}.`);
    if (!(await store.getProject(args.projectId))) return error(404, "Unknown project.");
    return { thread: await store.createThread(args.projectId, title, model) };
  },
  async get_thread(store, args) {
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    const thread = await store.getThread(args.threadId);
    if (!thread) return error(404, "Unknown thread.");
    return { thread, messages: await store.listMessages(thread.id) };
  },
  async add_message(store, args) {
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    if (!(await store.getThread(args.threadId))) return error(404, "Unknown thread.");
    const { content, error: bad } = await ownerMessage(store, args.threadId, args);
    if (bad) return error(400, bad);
    return { message: await store.addMessage(args.threadId, { role: "user", content }) };
  },
  // Uploads one image or PDF to a thread. Nothing goes to any AI until the owner sends a message with it.
  async upload_file(store, args) {
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    let f;
    try { f = checkUpload(args); } catch (e) { if (e instanceof FileProblem) return error(400, e.message); throw e; }
    if (!(await store.getThread(args.threadId))) return error(404, "Unknown thread.");
    try {
      if ((await store.countFiles(args.threadId)) >= MAX_FILES_PER_THREAD) return error(409, `A thread can hold ${MAX_FILES_PER_THREAD} images and PDFs. Start a new thread.`);
      const row = await store.addFile({ thread_id: args.threadId, name: f.name, mime: f.mime, bytes: f.bytes, pages: f.pages, data: f.data });
      return { file: { id: row.id, name: row.name, mime: row.mime, bytes: row.bytes, pages: row.pages } };
    } catch (e) {
      if (e instanceof StoreError) return error(503, "Images and PDFs need a one-time database update first.");
      throw e;
    }
  },
  // One file back to the page, to show it. Only from its own thread.
  async get_file(store, args) {
    if (!isId(args.threadId) || !isId(args.fileId)) return error(400, "Unknown file.");
    const [f] = await store.getFiles(args.threadId, [args.fileId]).catch(() => []);
    return f ? { file: { id: f.id, name: f.name, mime: f.mime, data: f.data } } : error(404, "Unknown file.");
  },
  // Scheduled agents in a project, with when each runs and how its last run went.
  async list_agents(store, args, env) {
    if (!isId(args.projectId)) return error(400, "Unknown project.");
    if (!(await store.getProject(args.projectId))) return error(404, "Unknown project.");
    try {
      const agents = (await store.listAgents(args.projectId)).map(describeAgent);
      // Checkpoints are optional: before their columns exist the list still loads, without them.
      const cps = await store.listAgentCheckpoints(args.projectId).catch(() => []);
      for (const a of agents) {
        const c = cps.find((x) => x.id === a.id);
        a.checkpoint = c?.checkpoint ?? null;
        a.checkpointAt = c?.checkpoint_at ?? null;
      }
      return { cronReady: cronReady(env), agents };
    } catch (e) {
      if (e instanceof StoreError) return { cronReady: cronReady(env), agents: [], setupNeeded: true };
      throw e;
    }
  },
  async add_agent(store, args, env) {
    if (!isId(args.projectId)) return error(400, "Unknown project.");
    let a;
    try { a = checkAgent(args, MODELS); } catch (e) { if (e instanceof AgentProblem) return error(400, e.message); throw e; }
    const ms = modelStatus(env, a.model);
    if (!ms.ready) return error(409, `${NAMES[a.model]} can't run agents: ${ms.reason}`);
    // The rules gate checks the instruction once now, and again on every run.
    const rule = harmCheck(`${a.name}\n${a.prompt}`);
    if (rule) { logRefusal("agent", rule); return error(422, `Refused by the rules gate: ${rule.reason}. Nothing was saved.`); }
    if (!(await store.getProject(args.projectId))) return error(404, "Unknown project.");
    try {
      if ((await store.countAgents()) >= MAX_AGENTS) return error(409, `Up to ${MAX_AGENTS} scheduled agents. Delete one first.`);
      const row = await store.addAgent({ project_id: args.projectId, ...a, enabled: true });
      console.warn(JSON.stringify({ event: "agent_added", id: row.id, cadence: row.cadence }));
      return { agent: describeAgent(row) };
    } catch (e) {
      if (e instanceof StoreError) return error(503, "Scheduled agents need a one-time database update first.");
      throw e;
    }
  },
  async set_agent_enabled(store, args) {
    if (!isId(args.id) || typeof args.enabled !== "boolean") return error(400, "Say which agent, and on or off.");
    const row = await store.updateAgent(args.id, { enabled: args.enabled });
    return row ? { agent: describeAgent(row) } : error(404, "Unknown agent.");
  },
  // The owner clears an agent's checkpoint: its next run starts fresh.
  async clear_agent_checkpoint(store, args) {
    if (!isId(args.id)) return error(400, "Unknown agent.");
    try {
      return (await store.setAgentCheckpoint(args.id, null, null)) ? { cleared: true } : error(404, "Unknown agent.");
    } catch (e) {
      if (e instanceof StoreError) return error(503, "Checkpoints need a one-time database update first.");
      throw e;
    }
  },
  async delete_agent(store, args) {
    if (!isId(args.id)) return error(400, "Unknown agent.");
    return (await store.deleteAgent(args.id)) ? { deleted: true } : error(404, "Unknown agent.");
  },
  // Runs one agent now, through exactly the same path as a scheduled run. It counts as today's run.
  async run_agent_now(store, args, env, deps) {
    if (!isId(args.id)) return error(400, "Unknown agent.");
    const agent = await store.getAgent(args.id);
    if (!agent) return error(404, "Unknown agent.");
    if (!agent.enabled) return error(409, "This agent is switched off. Switch it on first.");
    const halt = await stopReason(store);
    if (halt) return stopped(halt);
    const out = await runAgent(store, env, deps, agent, new Date(deps.now().getTime() - RUN_NOW_GAP_MS).toISOString());
    if (!out.ran) return error(409, out.status);
    return { run: out, agent: describeAgent((await store.getAgent(agent.id)) ?? agent) };
  },
  // Private threads: hidden from every other thread's AI until the owner makes them shared again.
  async set_private(store, args) {
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    if (typeof args.private !== "boolean") return error(400, "Say private: true or false.");
    if (!(await store.getThread(args.threadId))) return error(404, "Unknown thread.");
    try {
      return { thread: await store.setThreadPrivate(args.threadId, args.private) };
    } catch (e) {
      if (e instanceof StoreError) return error(503, "Private threads need a one-time database update first. Until then, no thread is shared with any other.");
      throw e;
    }
  },
  async list_notes(store, args) {
    if (!isId(args.projectId)) return error(400, "Unknown project.");
    if (!(await store.getProject(args.projectId))) return error(404, "Unknown project.");
    return { notes: await store.listNotes(args.projectId) };
  },
  async add_note(store, args) {
    if (!isId(args.projectId)) return error(400, "Unknown project.");
    const content = text(args.content, 2_000);
    if (!content) return error(400, "A note of 1 to 2,000 characters is required.");
    if (!(await store.getProject(args.projectId))) return error(404, "Unknown project.");
    if ((await store.listNotes(args.projectId)).length >= MAX_NOTES) return error(409, `A project can hold ${MAX_NOTES} notes. Delete one first.`);
    return { note: await store.addNote(args.projectId, content) };
  },
  // The owner edits a note. Editing an AI-saved fact also keeps it: the owner has now read it.
  async update_note(store, args) {
    if (!isId(args.noteId)) return error(400, "Unknown note.");
    const content = text(args.content, 2_000);
    if (!content) return error(400, "A note of 1 to 2,000 characters is required.");
    return memoryUpdate(store, args.noteId, { content, pending: false });
  },
  // Keep an AI-saved fact that was waiting for review: from now on every AI in the project reads it.
  async keep_note(store, args) {
    if (!isId(args.noteId)) return error(400, "Unknown note.");
    return memoryUpdate(store, args.noteId, { pending: false });
  },
  async delete_note(store, args) {
    if (!isId(args.noteId)) return error(400, "Unknown note.");
    return (await store.deleteNote(args.noteId)) ? { deleted: true } : error(404, "Unknown note.");
  },
  // Tools page: every connector and custom tool, what each can reach, and whether it is on.
  async tools_overview(store, args, env) {
    const { rows, ready } = await savedConnectors(store);
    const projects = await store.listProjects();
    const name = (id) => projects.find((p) => p.id === id)?.name ?? null;
    return {
      setupNeeded: !ready, caps: caps(env),
      connectors: rows.map((r) => ({ ...describeRow(r), summary: summary(r.spec, { projectName: name(r.project_id), caps: caps(env) }) })),
      // Servers set in Vercel (ACP_MCP_SERVERS) are shown but can only be changed there.
      fromVercel: mcpServers(env).map((s) => ({ name: s.name, host: new URL(s.url).host, tools: s.tools.map((t) => t.name), keyVar: s.tokenVar })),
      projects: projects.map((p) => ({ id: p.id, name: p.name })),
    };
  },
  // Plugin catalog: ready-made look-up tools, and which are already added.
  async catalog(store) {
    const { rows, ready } = await savedConnectors(store);
    const names = new Set(rows.map((r) => r.name));
    return {
      setupNeeded: !ready,
      entries: CATALOG.map((c) => ({ id: c.id, category: c.category, title: c.title, blurb: c.blurb, host: new URL(c.spec.url).host, added: names.has(c.spec.name) })),
    };
  },
  // Asks an MCP server which tools it offers, so the owner can pick. Nothing is saved.
  async connector_inspect(store, args, env, deps) {
    const halt = await stopReason(store);
    if (halt) return stopped(halt);
    const out = await inspectMcp(env, args, deps.net);
    return out.problems.length ? { status: 422, body: { error: "Couldn't check that server.", problems: out.problems } } : { tools: out.tools };
  },
  // Checks a definition and returns the plain-language summary and the confirmation code. Nothing is saved.
  async connector_preview(store, args, env, deps) {
    const c = await checkConnector(store, args, env, deps);
    if (c.status) return c;
    return { spec: c.spec, summary: c.summary, confirm: c.fp };
  },
  // Saves it, only when `confirm` matches what the owner was shown (any change needs a new preview).
  async connector_save(store, args, env, deps) {
    const c = await checkConnector(store, args, env, deps);
    if (c.status) return c;
    if (args.confirm !== c.fp) return error(409, "This changed since you reviewed it. Review it again and confirm.");
    if (c.count >= MAX_CONNECTORS) return error(409, `Up to ${MAX_CONNECTORS} connectors and tools. Delete one first.`);
    const row = await store.addConnector({ project_id: c.spec.projectId, kind: c.spec.kind, name: c.spec.name, spec: c.spec, fingerprint: c.fp, enabled: true });
    console.warn(JSON.stringify({ event: "connector_added", kind: row.kind, name: row.name, host: new URL(row.spec.url).host }));
    return { connector: describeRow(row) };
  },
  // On/off, instantly: a switched-off connector is left out of the very next reply.
  async connector_set_enabled(store, args) {
    if (!isId(args.id) || typeof args.enabled !== "boolean") return error(400, "Say which connector, and on or off.");
    const row = await store.setConnectorEnabled(args.id, args.enabled);
    return row ? { connector: describeRow(row) } : error(404, "Unknown connector.");
  },
  async connector_delete(store, args) {
    if (!isId(args.id)) return error(400, "Unknown connector.");
    return (await store.deleteConnector(args.id)) ? { deleted: true } : error(404, "Unknown connector.");
  },
  // The "Stop everything" switch. Reading it never fails: an unreadable switch reports stopped.
  async control(store) {
    const why = await stopReason(store);
    return { stopped: Boolean(why), reason: why };
  },
  // Only the owner, behind the site password, can flip it. No AI has a tool for this.
  async set_control(store, args) {
    if (typeof args.stopped !== "boolean") return error(400, "Say stopped: true or false.");
    await store.setControl(args.stopped);
    console.warn(JSON.stringify({ event: args.stopped ? "stop_everything" : "resume_everything" }));
    const why = await stopReason(store);
    return { stopped: Boolean(why), reason: why };
  },
  // ARN-287: the owner's "Needs you" list, rebuilt from durable rows on every request. Read-only: it changes and
  // sends nothing. A part that can't be read is named as unreadable, never shown as an empty list.
  async inbox(store, args, env, deps) {
    const now = deps.now();
    const read = (p) => p.catch((e) => { if (e instanceof StoreError || e?.name === "TimeoutError" || e instanceof TypeError) return null; throw e; });
    const [control, waitingRows, failedRows, agents] = await Promise.all([
      read(store.getControl()),
      read(store.listWaitingActions(now.toISOString())),
      read(store.listFailedActions(new Date(now.getTime() - FAILED_WINDOW_MS).toISOString())),
      read(store.listEnabledAgents()),
    ]);
    const view = (rows) => rows?.map((r) => ({ ...describeAction(r, now), threadId: r.thread_id })) ?? null;
    const waiting = view(waitingRows)?.filter((a) => a.status === "proposed") ?? null;
    const failed = view(failedRows);
    // Every thread an item points to, in one read (at most 50 + 20 + the agents), so no item loses its link.
    const ids = [...new Set([...(waiting ?? []), ...(failed ?? [])].map((a) => a.threadId).concat((agents ?? []).map((a) => a.thread_id))
      .filter(isId))];
    const titles = new Map();
    for (const t of (ids.length ? await read(store.getThreadsByIds(ids)) : []) ?? []) {
      if (t?.title) titles.set(t.id, { title: t.title, projectId: t.project_id ?? null });
    }
    const stopped = control ? control.stopped !== false : null;
    return buildInbox({ waiting, failed, agents, stopped, timer: cronReady(env), titles, now });
  },
  // Approval gate: this thread's proposed actions, newest first, with what each will do and where.
  async list_actions(store, args, env, deps) {
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    if (!(await store.getThread(args.threadId))) return error(404, "Unknown thread.");
    try {
      return { ready: actionsReady(env), actions: (await store.listActions(args.threadId)).map((a) => describeAction(a, deps.now())) };
    } catch (e) {
      if (e instanceof StoreError) return { ready: actionsReady(env), actions: [], setupNeeded: true };
      throw e;
    }
  },
  // Only the owner, behind the site password, can decide. No AI has a tool for this, and no text counts as approval.
  // Approve runs the action exactly as shown (`confirm` must match), once; every check fails closed.
  async decide_action(store, args, env, deps) {
    if (!isId(args.id)) return error(400, "Unknown action.");
    if (args.decision !== "approve" && args.decision !== "reject") return error(400, 'Say "approve" or "reject".');
    let row;
    try { row = await store.getAction(args.id); } catch (e) {
      if (e instanceof StoreError) return error(503, "Approvals need a one-time database update first. Nothing was run.");
      throw e;
    }
    if (!row) return error(404, "Unknown action.");
    const now = deps.now();
    const label = ACTION_KINDS[row.kind]?.label ?? "Unknown action";
    if (args.decision === "reject") {
      const moved = row.status === "proposed" ? await store.moveAction(row.id, "proposed", { status: "rejected", decided_at: now.toISOString() }) : null;
      if (!moved) return error(409, "This action was already decided.");
      console.warn(JSON.stringify({ event: "action_rejected", kind: row.kind, id: row.id }));
      await gateNote(store, row.thread_id, `Rejected by the owner: ${label}. Nothing was sent.`);
      return { action: describeAction(moved, now) };
    }
    const halt = await stopReason(store);
    if (halt) return stopped(halt);
    const why = approvalProblem(row, args.confirm, env, now);
    if (why) return error(409, why);
    // Claim it: only one request can move it from proposed to running.
    const claimed = await store.moveAction(row.id, "proposed", { status: "running", decided_at: now.toISOString() });
    if (!claimed) return error(409, "This action was already decided.");
    // A stop pressed while claiming still wins.
    const late = await stopReason(store);
    if (late) {
      await store.moveAction(row.id, "running", { status: "failed", result: "Not run: Stop everything was pressed." });
      return stopped(late);
    }
    console.warn(JSON.stringify({ event: "action_approved", kind: row.kind, id: row.id }));
    let out;
    try { out = await runAction(env, claimed, deps.fetch); } catch (e) {
      const msg = e instanceof ActionError ? e.message : "The action failed.";
      const failed = await store.moveAction(row.id, "running", { status: "failed", result: msg.slice(0, 2_000) });
      await gateNote(store, row.thread_id, `Approved, but it failed: ${label}. ${msg}`);
      return { status: 502, body: { error: msg, action: describeAction(failed ?? { ...claimed, status: "failed", result: msg }, now) } };
    }
    const done = await store.moveAction(row.id, "running", { status: "done", result: out.text.slice(0, 2_000), result_url: out.url });
    await gateNote(store, row.thread_id, `Done, approved by the owner: ${out.text}${out.url ? ` ${out.url}` : ""}`);
    return { action: describeAction(done ?? { ...claimed, status: "done", result: out.text, result_url: out.url }, now) };
  },
  // Which models can answer, and the budget so far.
  async models(store, args, env, deps) {
    const threadId = isId(args.threadId) ? args.threadId : null;
    const spent = await store.spend(threadId, monthStart(deps.now()));
    const models = Object.fromEntries(MODELS.map((m) => {
      const s = modelStatus(env, m);
      return [m, { ready: s.ready, reason: s.reason, via: s.via ?? null }];
    }));
    const why = await stopReason(store);
    const own = Object.fromEntries((await savedConnectors(store)).rows.map((r) => [`conn_${r.name}`, {
      title: r.kind === "http" ? `Tool: ${r.name}` : `Connector: ${r.name}`, description: describeRow(r).host, ready: r.enabled,
    }]));
    return {
      models, plugins: { ...pluginStatus(env), ...mcpStatus(env), ...own },
      control: { stopped: Boolean(why), reason: why },
      budget: { ...caps(env), monthSpent: spent.monthUsd, threadSpent: threadId ? spent.threadUsd : null },
    };
  },
  // Sends the user's message (or, with no content, retries the reply to the last one) to the thread's model.
  async chat(store, args, env, deps) {
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    const retry = args.content === undefined && args.attachments === undefined && args.files === undefined;
    const thread = await store.getThread(args.threadId);
    if (!thread) return error(404, "Unknown thread.");
    const { content = null, error: bad } = retry ? {} : await ownerMessage(store, thread.id, args);
    if (bad) return error(400, bad);
    const halt = await stopReason(store);
    if (halt) return stopped(halt);
    const model = thread.model;
    const status = modelStatus(env, model);
    if (!status.ready) return error(409, `This thread's AI isn't available: ${status.reason}`);

    const stored = await store.listMessages(thread.id);
    const history = mergeTurns(stored);
    if (content) history.push({ role: "user", content });
    else if (stored.at(-1)?.role !== "user") return error(400, "There is no message waiting for a reply.");
    // Rules gate on the owner's message (a retry re-checks the saved one). A refused message is not saved, so it
    // never reaches any AI later as history either.
    const asked = content ?? stored.at(-1).content;
    const rule = harmCheck(asked);
    if (rule) return refusedRequest(rule, await refuse(store, thread.id, "request", rule));
    // The thread's newest images and PDFs go along with the turns that sent them (counted in every estimate).
    const sent = await withFiles(store, thread.id, trimHistory(mergeTurns(history)), readsFiles(model));
    // Smart routing (the owner's toggle, sent as routing: true): a short, plain question goes to the same vendor's
    // light model. Decided here for free; anything in doubt (including any image or PDF in play) gets the full model.
    const tier = args.routing === true ? routeTier(model, asked, {
      historyChars: sent.reduce((n, m) => n + m.content.length, 0) - asked.length, files: sent.some((m) => m.files?.length),
    }) : "full";
    const routeLine = tier === "light" ? `\n\n${ROUTE_LABEL}${LIGHT_NAMES[model]}. For the full model, turn Smart routing off and ask again.` : "";
    // Background from the project's other shared threads (bounded; private threads are never read).
    const shared = await sharedFor(store, thread, asked);

    const over = await budgetCheck(store, env, deps, thread.id, isPaid(env, model));
    const first = over(estimateUsd(model, [...sent, { content: shared.text }], env, tier));
    if (first) return error(402, first);

    // Re-checked just before anything is sent: a thread made private meanwhile stops the answer (nothing saved).
    if (!(await stillShared(store, thread, shared))) return error(409, CHANGED);
    const saved = content ? await store.addMessage(thread.id, { role: "user", content }) : null;
    // MCP servers are asked for their tools only for models that can use tools.
    // Connectors and custom tools from the Tools page: switched on, confirmed, and for this project (or all).
    const tools = [...readyTools(env), ...(model === "perplexity" ? [] : [
      ...await mcpTools(env, deps.fetch),
      ...await connectorTools(env, (await savedConnectors(store)).rows, thread.project_id, deps.net).catch(() => []),
      // Approval gate: the AI may PROPOSE an outward action; only the owner's tap runs it (decide_action).
      ...proposalTools(env),
    ])];
    const gate = proposer(store, thread, model, deps);
    // Web access for this reply: pages the owner linked may be read; search results add more. Each web call is
    // checked against the caps first (web calls are always paid) and listed under the reply.
    // Only links the owner typed: a link inside an attached file is the file's text, not the owner's choice.
    const allowedUrls = new Set(urlsIn(asked.replace(FILE_BLOCKS, "")));
    const overWeb = await budgetCheck(store, env, deps, thread.id, true);
    const webLog = [];
    const webCtx = (soFar) => ({
      allowedUrls, charge: async (usd) => overWeb(soFar + usd),
      audit: (kind, target, usd) => webLog.push({ at: deps.now().toISOString(), kind, target: String(target).slice(0, 300), usd }),
    });
    const record = (text, r) => reply(store, thread.id, model, (text + webAuditText(webLog) + proposalsText(gate.made)).slice(0, 32_000), r);
    let out;
    try {
      out = await runChat(env, model, sent, {
        f: deps.fetch, tools, shared: shared.text, tier,
        notes: await memoryFor(store, thread.project_id),
        // Only a shared thread may add to project memory (re-checked on the server when saving).
        remember: isShared(thread) ? REMEMBER_PROMPT : "",
        runTool: gatedRunTool(store, thread.id, (name, a, soFar = 0) => (isProposalTool(name) && tools.some((t) => t.name === name)
          ? gate.propose(name, a) : runTool(env, tools, name, a, deps.fetch, webCtx(soFar)))),
        // Every later round of tool use is checked again: the stop switch, and the caps counting what this reply
        // has already cost (web calls included).
        beforeCall: async (est, soFar) => {
          if (soFar > 0 && await stopReason(store)) throw new BudgetStop(`${STOP_MARK} The reply was cut short; no further steps ran.`);
          // Each later round re-sends the background, so a thread made private mid-answer stops it here.
          if (soFar > 0 && !(await stillShared(store, thread, shared))) throw new BudgetStop("Stopped: a thread this answer drew on was just made private.");
          const why = soFar > 0 ? over(soFar + est) : null;
          if (why) throw new BudgetStop("Stopped before finishing: " + why.charAt(0).toLowerCase() + why.slice(1));
        },
      });
    } catch (e) {
      if (!(e instanceof ModelError)) throw e;
      // Calls made before the failure still cost money, so they are recorded.
      if (e.usage?.costUsd > 0) await record(`(The AI provider failed partway through this reply: ${e.message})`, e.usage);
      return { status: 502, body: { error: `${e.message} Your message was saved; try again for a reply.`, saved } };
    }
    // Facts the AI asked to remember are taken out of the reply and saved to project memory, live when the reply
    // used nothing from outside (no tools, no other threads, no uploaded image or PDF, whose text could carry
    // instructions), otherwise waiting for the owner's review.
    const { text: answer, facts, changes } = extractFacts(out.text);
    const memoryLine = harmCheck(answer) ? "" : await saveFacts(store, thread.id, model, facts, {
      stopReason: () => stopReason(store), harmCheck, trusted: !out.toolsUsed?.length && !shared.sources.length && !sent.some((m) => m.files?.length || FILE_BLOCK.test(m.content)),
    }) + await saveChanges(store, thread.id, model, changes, { stopReason: () => stopReason(store), harmCheck });
    const message = await gatedReply(store, thread.id, model, answer || "(The AI sent an empty reply.)", out, "",
      memoryLine + sourcesLine(shared.sources) + webAuditText(webLog) + proposalsText(gate.made) + routeLine);
    return { saved, message, tier };
  },
  // Side-by-side answers: one message goes to 2-3 AIs at once and each answer is saved with its AI. Only the web
  // tools are on here; each web call is checked against the caps when it is made (see runRound1).
  async compare(store, args, env, deps) {
    const p = await askSeveral(store, args, env);
    if (p.status) return p;
    const why = (await budgetCheck(store, env, deps, p.thread.id, p.paid.length > 0))(p.paid.reduce((n, m) => n + estimateUsd(m, [...p.sent, { content: p.shared.text }], env), 0));
    if (why) return error(402, why);
    return runRound1(store, env, deps, p);
  },
  // "AI + checker" mode, after the thread's AI has answered: the cheapest other ready AI checks that answer in a line
  // or two. If it disagrees, the page runs the discussion (join, critique, synthesize) so the conflict is settled.
  async check(store, args, env, deps) {
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    const thread = await store.getThread(args.threadId);
    if (!thread) return error(404, "Unknown thread.");
    const halt = await stopReason(store);
    if (halt) return stopped(halt);
    const state = roundtableState(await store.listMessages(thread.id));
    if (!state || state.answers.length !== 1 || state.critiques.length || state.synthesis) return error(409, "There is no single answer to check.");
    if (state.checks.length) return error(409, "This answer has already been checked.");
    const answer = state.answers[0];
    const prompt = checkPrompt(state.question.content, stripSources(answer.content));
    // The checker sees the same images and PDFs the question came with.
    const [{ files = undefined } = {}] = await withFiles(store, thread.id, [{ role: "user", content: state.question.content }]);
    const asking = [{ role: "user", content: prompt, ...(files ? { files } : {}) }];
    const cost = (m) => (isPaid(env, m) ? estimateUsd(m, asking, env) : 0);
    const asked = MODELS.includes(args.model) ? [args.model] : MODELS;
    const choices = asked.filter((m) => m !== answer.model && modelStatus(env, m).ready).sort((a, b) => cost(a) - cost(b));
    if (!choices.length) return error(409, "No second AI is available to check this answer.");
    const m = choices[0];
    const why = (await budgetCheck(store, env, deps, thread.id, isPaid(env, m)))(cost(m));
    if (why) return error(402, why);
    const notes = await memoryFor(store, thread.project_id);
    let r;
    try { r = await runChat(env, m, asking, { f: deps.fetch, notes }); } catch (e) {
      if (!(e instanceof ModelError)) throw e;
      if (e.usage?.costUsd > 0) await reply(store, thread.id, m, `(The AI provider failed partway through this reply: ${e.message})`, e.usage);
      return { status: 502, body: { error: e.message, failed: [{ model: m, error: e.message }] } };
    }
    const message = await gatedReply(store, thread.id, m, r.text, r, `${CHECK_MARK}\n`, inheritedSources(state.answers));
    return { message, checker: m, disagrees: checkerDisagrees(r.text), answeredBy: answer.model };
  },
  // Roundtable mode, before it starts: the worst-case cost of all three rounds and whether the caps allow it.
  async roundtable_estimate(store, args, env, deps) {
    const p = await askSeveral(store, { ...args, content: typeof args.content === "string" && args.content.trim() ? args.content : "?" }, env);
    if (p.status) return p;
    const { estimate, why } = await planCheck(store, env, deps, p);
    const spent = await store.spend(p.thread.id, monthStart(deps.now()));
    return { estimate, lead: p.lead, fits: !why, why, budget: { ...caps(env), monthSpent: spent.monthUsd, threadSpent: spent.threadUsd } };
  },
  // Roundtable mode, one round per request so each stays inside the time limit and is budget-checked on its own.
  // step "start": round 1, every AI answers on its own (side-by-side), refused unless all 3 rounds fit the caps.
  // step "critique": round 2, each AI that answered reads the others' answers (labelled A, B…), critiques them and
  // revises its own. step "synthesize": round 3, the lead AI writes one conclusion for the owner.
  async roundtable(store, args, env, deps) {
    if (args.step === "start") {
      const p = await askSeveral(store, args, env);
      if (p.status) return p;
      const { estimate, why } = await planCheck(store, env, deps, p);
      if (why) return error(402, `A full roundtable could cost up to ${usd(estimate.total)}. ${why}`);
      const out = await runRound1(store, env, deps, p);
      if ("status" in out) return out;
      return { ...out, estimate, lead: p.lead, roundtableUsd: sumCost(out.messages) };
    }
    if (!["critique", "synthesize", "join"].includes(args.step)) return error(400, "Unknown roundtable step.");
    if (!isId(args.threadId)) return error(400, "Unknown thread.");
    const thread = await store.getThread(args.threadId);
    if (!thread) return error(404, "Unknown thread.");
    const halt = await stopReason(store);
    if (halt) return stopped(halt);
    const state = roundtableState(await store.listMessages(thread.id));
    if (!state || !state.answers.length) return error(409, "There is no side-by-side answer to discuss yet.");
    if (state.synthesis) return error(409, "This roundtable is already finished. Ask a new question to start another.");
    const over = await budgetCheck(store, env, deps, thread.id, true);
    const notes = await memoryFor(store, thread.project_id);
    const ask = (m, prompt) => runChat(env, m, [{ role: "user", content: prompt }], { f: deps.fetch, notes });
    const failedReply = (m, e) => (e.usage?.costUsd > 0
      ? reply(store, thread.id, m, `(The AI provider failed partway through this reply: ${e.message})`, e.usage) : null);
    const ready = (m) => modelStatus(env, m).ready;

    // step "join": after a checker disagreed, the checker gives its own full answer to the same question, so the
    // usual critique and conclusion rounds can run on two answers.
    if (args.step === "join") {
      const m = args.model;
      if (!MODELS.includes(m) || !ready(m)) return error(409, "That AI isn't available.");
      if (state.critiques.length || state.answers.some((a) => a.model === m)) return error(409, "That AI has already answered.");
      const sent = await withFiles(store, thread.id, trimHistory(mergeTurns([...state.before, state.question])));
      const shared = await sharedFor(store, thread, state.question.content);
      const why = over(isPaid(env, m) ? estimateUsd(m, [...sent, { content: shared.text }], env) : 0);
      if (why) return error(402, why);
      if (!(await stillShared(store, thread, shared))) return error(409, CHANGED);
      let r, log;
      try { ({ r, log } = await answerWithWeb(store, env, deps, { thread, shared, notes, question: state.question.content, sent }, m)); } catch (e) {
        if (!(e instanceof ModelError)) throw e;
        await failedReply(m, e);
        return { status: 502, body: { error: e.message, failed: [{ model: m, error: e.message }] } };
      }
      const message = await gatedReply(store, thread.id, m, r.text, r, "", sourcesLine(shared.sources) + webAuditText(log));
      return { message, roundtableUsd: sumCost([...state.answers, ...state.checks, message]) };
    }

    if (args.step === "critique") {
      if (state.answers.length < 2) return error(409, "A roundtable needs answers from at least 2 AIs; only 1 answered.");
      const done = new Set(state.critiques.map((c) => c.model));
      const todo = state.answers.filter((a) => !done.has(a.model) && ready(a.model));
      if (!todo.length) return error(409, "Round 2 has already run.");
      const prompts = todo.map((a) => ({
        m: a.model,
        prompt: critiquePrompt(state.question.content, stripSources(a.content), state.answers.filter((o) => o !== a).map((o) => stripSources(o.content))),
      }));
      const why = over(prompts.filter(({ m }) => isPaid(env, m)).reduce((n, { m, prompt }) => n + estimateUsd(m, [{ content: prompt }], env), 0));
      if (why) return error(402, why);
      const results = await Promise.all(prompts.map(({ m, prompt }) => ask(m, prompt)
        .then((r) => ({ m, r }), (e) => { if (e instanceof ModelError) return { m, e }; throw e; })));
      const messages = [], failed = [];
      for (const { m, r, e } of results) {
        // A critique built on answers that drew on other threads carries their "drew on" line too.
        if (r) { messages.push(await gatedReply(store, thread.id, m, r.text, r, `${CRITIQUE_MARK}\n`, inheritedSources(state.answers))); continue; }
        await failedReply(m, e);
        failed.push({ model: m, error: e.message });
      }
      const after = roundtableState(await store.listMessages(thread.id));
      return { messages, failed, roundtableUsd: sumCost([...after.answers, ...after.critiques]) };
    }

    // Round 3. The lead is the thread's own AI when it answered; if the lead fails, the next AI that answered takes
    // over, so one failure doesn't lose the conclusion.
    const answered = state.answers.map((a) => a.model);
    const order = [...new Set([thread.model, ...state.critiques.map((c) => c.model), ...answered])]
      .filter((m) => answered.includes(m) && ready(m));
    if (!order.length) return error(409, "None of the AIs that answered can write the conclusion right now.");
    const prompt = synthesisPrompt(state.question.content, state.answers, state.critiques);
    const failed = [];
    let failedUsd = 0;
    for (const m of order) {
      const halted = await stopReason(store);
      if (halted) return { status: 423, body: { error: halted, failed } };
      const why = over(failedUsd + (isPaid(env, m) ? estimateUsd(m, [{ content: prompt }], env) : 0));
      if (why) return { status: 402, body: { error: why, failed } };
      let r;
      try { r = await ask(m, prompt); } catch (e) {
        if (!(e instanceof ModelError)) throw e;
        await failedReply(m, e);
        failedUsd += e.usage?.costUsd ?? 0;
        failed.push({ model: m, error: e.message });
        continue;
      }
      const footer = whoTookPart(args.models, state, m, failed);
      const message = await gatedReply(store, thread.id, m, `${r.text}\n\n${footer}`, r, `${SYNTHESIS_MARK}\n`, inheritedSources(state.answers));
      return { message, failed, lead: m, roundtableUsd: sumCost([...state.answers, ...state.critiques, message]) };
    }
    return { status: 502, body: { error: "No AI could write the conclusion. The first answers and critiques are saved.", failed } };
  },
});

const describeAgent = (a) => ({
  id: a.id, projectId: a.project_id, name: a.name, prompt: a.prompt, model: a.model, cadence: a.cadence, weekday: a.weekday,
  enabled: a.enabled === true, schedule: describeSchedule(a), threadId: a.thread_id ?? null, lastRunAt: a.last_run_at ?? null, lastStatus: a.last_status ?? null,
});

// One run of one agent. The Stop everything switch is checked before anything (a stopped or unreadable switch skips
// the run without using it up); then the run is claimed (at most once since `before`); then the agent's instruction
// is asked in its thread for this month through the ordinary chat path, so the rules gate, both caps, the web tools'
// own checks and the approval gate all apply exactly as for the owner's questions.
async function runAgent(store, env, deps, agent, before) {
  const now = deps.now();
  if (await stopReason(store)) return { id: agent.id, ran: false, status: "Skipped: Stop everything is on." };
  const claimed = await store.claimAgentRun(agent.id, before, now.toISOString());
  if (!claimed) return { id: agent.id, ran: false, status: "It already ran just now (or it is switched off)." };
  let status, threadId = null;
  try {
    const month = monthKey(now);
    threadId = claimed.thread_month === month && isId(claimed.thread_id) && (await store.getThread(claimed.thread_id)) ? claimed.thread_id : null;
    if (!threadId) {
      threadId = (await store.createThread(claimed.project_id, threadTitle(claimed, now), claimed.model)).id;
      await store.updateAgent(claimed.id, { thread_id: threadId, thread_month: month });
    }
    // The last finished run's checkpoint, if any (unreadable = start fresh).
    const checkpoint = await store.getAgentCheckpoint(claimed.id).catch(() => null);
    const out = await ACTIONS.chat(store, { threadId, content: runMessage(claimed, now, checkpoint), routing: true }, env, deps);
    status = out.status ? `Didn't finish: ${out.body.error}` : `Done. Cost $${Number(out.message.cost_usd || 0).toFixed(3)}.`;
    // Only a finished run moves the checkpoint forward; a note the rules gate refuses keeps the old one.
    if (!out.status) {
      const note = extractCheckpoint(out.message.content);
      if (note && !harmCheck(note)) await store.setAgentCheckpoint(claimed.id, note, now.toISOString()).catch(() => null);
    }
  } catch (e) {
    if (!(e instanceof StoreError || e?.name === "TimeoutError" || e instanceof TypeError)) throw e;
    status = "Didn't run: workspace storage was unavailable.";
  }
  await store.updateAgent(claimed.id, { last_status: status.slice(0, 300) }).catch(() => null);
  console.warn(JSON.stringify({ event: "agent_run", id: claimed.id, ok: status.startsWith("Done") }));
  return { id: claimed.id, ran: true, status, threadId };
}

/**
 * The daily cron (api/cron.js): runs every switched-on agent due today, at most once each per UTC day, up to
 * MAX_AGENTS. The caller has already checked the cron secret. One agent's failure never stops the others.
 */
export async function runDueAgents(env, makeStore = createSupabaseStore, deps = {}) {
  const d = { fetch: deps.fetch ?? fetch, net: deps.net ?? deps.fetch ?? guardedFetch, now: deps.now ?? (() => new Date()) };
  if (!workspaceConfigured(env)) return error(503, "Workspace storage isn't set up yet.");
  const store = makeStore(env, d.fetch);
  const now = d.now();
  let agents;
  try { agents = await store.listEnabledAgents(); } catch { return { status: 200, body: { results: [], note: "No scheduled agents set up." } }; }
  const due = agents.filter((a) => isDue(a, now)).slice(0, MAX_AGENTS);
  const results = await Promise.all(due.map((a) => runAgent(store, env, d, a, dayStart(now))
    .catch(() => ({ id: a.id, ran: false, status: "Failed unexpectedly." }))));
  console.warn(JSON.stringify({ event: "agents_cron", due: due.length, ran: results.filter((r) => r.ran).length }));
  return { status: 200, body: { results } };
}

// Memory edits need the memory columns; before the one-time database update they report that plainly. Keeping (or
// editing) a proposed correction applies it: the old note is replaced, or removed for a forget.
async function memoryUpdate(store, noteId, patch) {
  try {
    const note = await store.updateNote(noteId, patch);
    if (!note) return error(404, "Unknown note.");
    if (note.replaces) {
      const kept = await applyChange(store, note);
      return kept ? { note: kept } : { forgotten: true };
    }
    return { note };
  } catch (e) {
    if (e instanceof StoreError) return error(503, "Editing project memory needs a one-time database update first.");
    throw e;
  }
}

const sumCost = (ms) => Math.round(ms.reduce((n, m) => n + Number(m.cost_usd || 0), 0) * 1e6) / 1e6;

// Who took part, and who dropped out at which round, written under the conclusion.
function whoTookPart(selected, state, lead, leadFailed) {
  const name = (m) => NAMES[m] ?? m;
  const answered = state.answers.map((a) => a.model);
  const critiqued = new Set(state.critiques.map((c) => c.model));
  const picked = Array.isArray(selected) ? [...new Set(selected)].filter((m) => MODELS.includes(m)) : answered;
  const out = [];
  for (const m of picked) if (!answered.includes(m)) out.push(`${name(m)} (didn't answer round 1)`);
  if (answered.length > 1) for (const m of answered) if (!critiqued.has(m)) out.push(`${name(m)} (missed round 2)`);
  for (const f of leadFailed) out.push(`${name(f.model)} (couldn't write the conclusion)`);
  return `Roundtable: ${answered.map(name).join(", ")}. Conclusion by ${name(lead)}.` +
    (out.length ? ` Dropped out: ${out.join("; ")}.` : "");
}

// Checks shared by side-by-side answers and a roundtable's first round. Returns an error response, or the plan.
async function askSeveral(store, args, env) {
  if (!isId(args.threadId)) return error(400, "Unknown thread.");
  const models = Array.isArray(args.models) ? [...new Set(args.models)] : [];
  if (models.length < 2 || models.length > MAX_COMPARE || !models.every((m) => MODELS.includes(m))) {
    return error(400, `Pick 2 to ${MAX_COMPARE} AIs to compare.`);
  }
  const thread = await store.getThread(args.threadId);
  if (!thread) return error(404, "Unknown thread.");
  const { content, error: bad } = await ownerMessage(store, thread.id, args);
  if (bad) return error(400, bad);
  const halt = await stopReason(store);
  if (halt) return stopped(halt);
  for (const m of models) {
    const status = modelStatus(env, m);
    if (!status.ready) return error(409, `${NAMES[m]} isn't available: ${status.reason}`);
  }
  const before = mergeTurns(await store.listMessages(thread.id));
  const history = [...before, { role: "user", content }];
  const sent = await withFiles(store, thread.id, trimHistory(mergeTurns(history)));
  const lead = models.includes(thread.model) ? thread.model : models[0];
  const shared = await sharedFor(store, thread, content);
  return { thread, content, models, sent, shared, lead, paid: models.filter((m) => isPaid(env, m)) };
}

// The worst case for all three rounds of a roundtable, and why it would go over a cap (or null).
async function planCheck(store, env, deps, p) {
  // Images and PDFs are counted as their token figures (about 3 characters a token, as in every estimate).
  const chars = p.sent.reduce((n, m) => n + m.content.length + fileTokens(m.files) * 3, 0) + p.shared.text.length;
  const estimate = estimateRounds(env, p.models, p.lead, chars - p.content.length, p.content.length, (m) => isPaid(env, m));
  const why = (await budgetCheck(store, env, deps, p.thread.id, p.paid.length > 0))(estimate.total);
  return { estimate, why };
}

// One discussion answer (round 1, or a checker joining), with web access: read-only web_search / web_read_page only
// (no connectors, no proposals), so a question about live facts gets a looked-up answer from every AI, not "I can't
// check that". Each web call is checked against the caps before it starts, exactly as in a one-AI reply, and
// listed under that AI's answer. Returns { r, log }; a ModelError is thrown as usual.
const WEB_TOOLS = new Set(["web_search", "web_read_page"]);
async function answerWithWeb(store, env, deps, { thread, shared, notes, question, sent }, m) {
  const webTools = readyTools(env).filter((t) => WEB_TOOLS.has(t.name));
  const overWeb = await budgetCheck(store, env, deps, thread.id, true);
  const allowedUrls = new Set(urlsIn(question));
  const log = [];
  const ctx = (soFar) => ({
    allowedUrls, charge: async (usd) => overWeb(soFar + usd),
    audit: (kind, target, usd) => log.push({ at: deps.now().toISOString(), kind, target: String(target).slice(0, 300), usd }),
  });
  const r = await runChat(env, m, sent, {
    f: deps.fetch, notes, shared: shared.text, tools: webTools,
    runTool: gatedRunTool(store, thread.id, (name, a, soFar = 0) => runTool(env, webTools, name, a, deps.fetch, ctx(soFar))),
    beforeCall: async (_est, soFar) => {
      if (soFar > 0 && await stopReason(store)) throw new BudgetStop(`${STOP_MARK} The reply was cut short; no further steps ran.`);
      if (soFar > 0 && !(await stillShared(store, thread, shared))) throw new BudgetStop("Stopped: a thread this answer drew on was just made private.");
    },
  });
  return { r, log };
}

async function runRound1(store, env, deps, { thread, content, models, sent, shared }) {
  const rule = harmCheck(content);
  if (rule) return refusedRequest(rule, await refuse(store, thread.id, "request", rule));
  if (!(await stillShared(store, thread, shared))) return error(409, CHANGED);
  const saved = await store.addMessage(thread.id, { role: "user", content });
  const notes = await memoryFor(store, thread.project_id);
  const results = await Promise.all(models.map((m) => answerWithWeb(store, env, deps, { thread, shared, notes, question: content, sent }, m)
    .then(({ r, log }) => ({ m, r, log }), (e) => { if (e instanceof ModelError) return { m, e, log: [] }; throw e; })));
  const messages = [], failed = [];
  for (const { m, r, e, log } of results) {
    if (r) { messages.push(await gatedReply(store, thread.id, m, r.text, r, "", sourcesLine(shared.sources) + webAuditText(log))); continue; }
    // Calls made before the failure still cost money, so they are recorded.
    if (e.usage?.costUsd > 0) await reply(store, thread.id, m, `(The AI provider failed partway through this reply: ${e.message})`, e.usage);
    failed.push({ model: m, error: e.message });
  }
  return { saved, messages, failed };
}

// The request body when it is a sign-in action (small, so never an upload), otherwise null.
function authBody(raw) {
  let b = raw;
  if (typeof raw === "string") {
    if (raw.length > 4096 || !raw.includes("\"action\"")) return null;
    try { b = JSON.parse(raw); } catch { return null; }
  }
  return b && typeof b === "object" && !Array.isArray(b) && AUTH_ACTIONS.includes(b.action) ? b : null;
}

// Pure request handler, so tests can drive it with a memory store.
export async function handle(req, env, makeStore = createSupabaseStore, deps = {}) {
  // `net` is the network for connectors and custom tools: guarded (public addresses only) in production.
  const d = { fetch: deps.fetch ?? fetch, net: deps.net ?? deps.fetch ?? guardedFetch, now: deps.now ?? (() => new Date()) };
  // Sign in, sign out and "am I signed in?" run before the password check (they are how a browser gets in) and
  // never touch workspace storage. They set or clear the session cookie and nothing else.
  const peek = authBody(req.body);
  if (peek) return handleAuth(req, env, peek, d.now().getTime());
  if (!env.ACP_SITE_PASSWORD) return error(503, "The website isn't configured yet.");
  if (!hasSitePassword(req, env, d.now().getTime())) return error(401, "Sign in required.");
  if (req.method !== "POST") return error(405, "POST only");
  // Every action goes through POST, and some write, so all of them need a same-site browser request.
  if (!isSameOrigin(req)) return error(403, "Cross-site requests are not allowed.");
  if (!workspaceConfigured(env)) return error(503, "Workspace storage isn't set up yet.");

  let body;
  try {
    // Uploads (one image or PDF) may be larger; every other action keeps the small limit.
    if (typeof req.body === "string" && Buffer.byteLength(req.body) > MAX_UPLOAD_BODY) return error(413, "Request too large.");
    body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "Invalid request.");
    const size = Buffer.byteLength(JSON.stringify(body));
    if (size > (body.action === "upload_file" ? MAX_UPLOAD_BODY : MAX_BODY)) return error(413, "Request too large.");
  } catch { return error(400, "Invalid JSON."); }

  if (typeof body.action !== "string" || !Object.hasOwn(ACTIONS, body.action)) return error(400, "Unknown action.");
  const args = body.args ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)) return error(400, "Invalid arguments.");

  try {
    const buildContext = body.action === "build_preview" || body.action === "build_save_scope" ? { ...d, buildOwner: buildOwner(req,env,d.now().getTime()) } : d;
    const out = await ACTIONS[body.action](makeStore(env, d.fetch), args, env, buildContext);
    return "status" in out ? out : { status: 200, body: out };
  } catch (e) {
    if (e instanceof StoreError || e?.name === "TimeoutError" || e instanceof TypeError) {
      return error(502, "Workspace storage is unavailable. Try again shortly.");
    }
    throw e;
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const out = await handle(req, process.env);
  if (out.cookie) res.setHeader("Set-Cookie", out.cookie);
  res.status(out.status).json(out.body);
}
