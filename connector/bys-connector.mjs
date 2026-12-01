#!/usr/bin/env node
import { createServer, createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "0.1.0";
const HOST_NAME = "com.byyourside.connector";
const EXTENSION_IDS = ["emmojfmjolcafmjicpdaeljfgmefacng", "fnbjglhppbkgmjeehablkfilmmefjolo"];
const HOME_DIR = process.env.BYS_CONNECTOR_HOME || join(homedir(), ".by-your-side");
const INSTALL_DIR = join(HOME_DIR, "connector");
const SOCKET = join(HOME_DIR, "connector.sock");
const TERMINAL = new Set(["done", "failed", "cancelled", "rejected"]);
const DEFAULT_WAIT_SECONDS = 50;
const MAX_WAIT_SECONDS = 600;
const SELF = fileURLToPath(import.meta.url);

const SETUP_HINT = [
  "By Your Side is not reachable. Ask the user to:",
  "1. Install By Your Side in Chrome: https://chromewebstore.google.com/detail/by-your-side/emmojfmjolcafmjicpdaeljfgmefacng",
  "2. Open By Your Side settings → 实验功能 → turn on 让 Claude Code、Codex 派任务, and click Allow.",
  `3. Make sure the connector is installed: node ${join(INSTALL_DIR, "bys-connector.mjs")} install`,
  "Chrome must be open. The connection comes up within a minute after the switch is on.",
].join("\n");

const GUIDE = `[by-your-side] connector ${VERSION} usage guide

By Your Side is a Chrome side-panel AI agent that works inside the user's own
signed-in Chrome. This connector lets you hand it a task. It runs the task in
the user's browser with the side panel visible, pauses for the user's approval
before sending messages or submitting forms, never clicks payment buttons, and
returns its final answer to you.

Tools (MCP server "by-your-side"):
- by_your_side_run_task {task, wait_seconds?}: start a task and wait for it.
  Write the task the way the user would say it, including the site or page.
  Returns status running | needs_user | done | failed | cancelled | rejected,
  plus task_id and the answer so far.
- by_your_side_task_status {task_id, wait_seconds?}: wait for further progress.
- by_your_side_cancel_task {task_id}: stop the task.

When to use it: the work needs the user's logins, open tabs, or a person to
approve a step (sending, submitting, paying). Prefer your own tools for public
pages that need no login and for unattended batch work.

When status is needs_user, tell the user what is waiting (the "waiting" field)
and that they can approve it in the By Your Side side panel, then call
by_your_side_task_status again.

If the tool reports the connector is not reachable, relay the setup steps it
prints. Never ask the user for model keys; they live in the extension.
[by-your-side] end of guide`;

function frameWriter(stream) {
  return (message) => {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    stream.write(Buffer.concat([head, body]));
  };
}

function frameReader(stream, onMessage, onEnd) {
  let buffer = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE(0);

      if (buffer.length < 4 + size) break;
      const body = buffer.subarray(4, 4 + size).toString("utf8");
      buffer = buffer.subarray(4 + size);

      try { onMessage(JSON.parse(body)); } catch {}
    }
  });
  stream.on("end", onEnd);
  stream.on("close", onEnd);
}

function lineReader(stream, onMessage) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;

    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);

      if (!line) continue;

      try { onMessage(JSON.parse(line)); } catch {}
    }
  });
}

async function runNativeHost() {
  const toExtension = frameWriter(process.stdout);
  const owners = new Map();
  let extensionVersion = null;
  let closing = false;

  mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });

  if (existsSync(SOCKET)) {
    const live = await connectBridge(() => {});

    if (live) { live.end(); process.stderr.write("by-your-side connector: another browser is already connected; this one stays offline.\n"); process.exit(0); }
    unlinkSync(SOCKET);
  }
  let owned = null;

  const server = createServer((socket) => {
    const send = (message) => { try { socket.write(`${JSON.stringify(message)}\n`); } catch {} };
    lineReader(socket, (message) => {
      if (message?.type === "ping") { send({ type: "pong", extensionVersion }); return; }

      if ((message?.type === "run" || message?.type === "cancel") && typeof message.taskId === "string") {
        if (message.type === "run") owners.set(message.taskId, send);
        toExtension(message);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => { for (const [taskId, owner] of owners) if (owner === send) owners.delete(taskId); });
  });
  server.on("error", (error) => { process.stderr.write(`by-your-side connector: cannot listen on ${SOCKET}: ${error.message}\n`); process.exit(1); });
  server.listen(SOCKET, () => { chmodSync(SOCKET, 0o600); owned = statSync(SOCKET).ino; });

  const shutdown = () => {
    if (closing) return;
    closing = true;
    server.close();

    try { if (owned !== null && statSync(SOCKET).ino === owned) unlinkSync(SOCKET); } catch {}
    process.exit(0);
  };

  frameReader(process.stdin, (message) => {
    if (message?.type === "hello") { extensionVersion = message.extensionVersion ?? null; return; }
    const owner = typeof message?.taskId === "string" ? owners.get(message.taskId) : undefined;

    if (!owner) return;
    owner(message);

    if (message.type === "rejected" || message.ended || TERMINAL.has(message.status)) owners.delete(message.taskId);
  }, shutdown);
  process.on("SIGTERM", shutdown);
}

function connectBridge(onMessage) {
  return new Promise((resolve) => {
    const socket = createConnection(SOCKET);
    socket.once("connect", () => {
      lineReader(socket, onMessage);
      resolve(socket);
    });
    socket.once("error", () => resolve(null));
  });
}

function runMcp() {
  const tasks = new Map();
  const waiters = new Set();
  let socket = null;
  let clientName = "AI assistant";

  const reply = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const notify = () => { for (const wake of [...waiters]) wake(); };

  const onBridge = (message) => {
    const task = typeof message?.taskId === "string" ? tasks.get(message.taskId) : undefined;

    if (!task) return;

    if (message.type === "accepted") task.status = "running";

    if (message.type === "rejected") { task.status = "rejected"; task.error = message.reason; }

    if (message.type === "update") {
      task.status = message.status;
      task.answer = message.answer ?? "";
      task.waiting = message.waiting;
      task.error = message.error;
      task.ended = message.ended === true;
    }
    task.version += 1;
    notify();
  };

  const bridge = async () => {
    if (socket && !socket.destroyed) return socket;
    socket = await connectBridge(onBridge);
    socket?.on("close", () => {
      socket = null;

      for (const task of tasks.values()) if (!TERMINAL.has(task.status)) { task.status = "failed"; task.error = "Lost the connection to By Your Side (Chrome closed or the switch was turned off)."; task.version += 1; }
      notify();
    });

    return socket;
  };

  const waitFor = (task, seconds, sinceVersion) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); waiters.delete(check); resolve(); };
    const check = () => { if (TERMINAL.has(task.status) || task.ended || task.status === "needs_user" && task.version > sinceVersion) done(); };
    const timer = setTimeout(done, Math.min(Math.max(Number(seconds) || DEFAULT_WAIT_SECONDS, 1), MAX_WAIT_SECONDS) * 1000);
    waiters.add(check);
    check();
  });

  const describe = (taskId, task) => {
    const lines = [`status: ${task.status}`, `task_id: ${taskId}`];

    if (task.waiting) lines.push(`waiting: ${task.waiting}`);

    if (task.error) lines.push(`error: ${task.error}`);

    if (task.status === "running") lines.push("note: still working; call by_your_side_task_status to keep waiting.");

    if (task.status === "needs_user" && task.ended) lines.push("note: By Your Side stopped at a step only the user can do (such as paying). Tell the user; this task will not report further progress.");
    else if (task.status === "needs_user") lines.push("note: the user must act in the By Your Side side panel or on the page; tell them, then call by_your_side_task_status.");
    lines.push("", task.answer ? `answer:\n${task.answer}` : "answer: (none yet)");

    return lines.join("\n");
  };

  const tools = [
    {
      name: "by_your_side_run_task",
      description: "Hand a browser task to By Your Side, an AI agent in the user's own signed-in Chrome. It works with the user's logins and open tabs, shows its work in the Chrome side panel, pauses for the user's approval before sending or submitting, and never clicks payment buttons. Returns status, task_id and the final answer.",
      inputSchema: { type: "object", properties: { task: { type: "string", description: "The task in plain language, including the site or page to use." }, wait_seconds: { type: "number", description: `How long to wait before returning (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}).` } }, required: ["task"] },
    },
    {
      name: "by_your_side_task_status",
      description: "Wait for more progress on a By Your Side task and return its status and answer.",
      inputSchema: { type: "object", properties: { task_id: { type: "string" }, wait_seconds: { type: "number" } }, required: ["task_id"] },
    },
    {
      name: "by_your_side_cancel_task",
      description: "Stop a running By Your Side task.",
      inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"] },
    },
  ];

  const text = (value, isError = false) => ({ content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });

  const call = async (name, args) => {
    if (name === "by_your_side_run_task") {
      const task = typeof args?.task === "string" ? args.task.trim() : "";

      if (!task) return text("task is required.", true);
      const link = await bridge();

      if (!link) return text(SETUP_HINT, true);
      const taskId = randomBytes(12).toString("hex");
      const record = { status: "starting", answer: "", version: 0 };
      tasks.set(taskId, record);
      link.write(`${JSON.stringify({ type: "run", taskId, text: task, client: clientName })}\n`);
      await waitFor(record, args?.wait_seconds, 0);

      if (record.status === "starting") { record.status = "failed"; record.error = "By Your Side did not answer. Make sure Chrome is open and the extension is up to date."; }

      return text(describe(taskId, record), record.status === "failed" || record.status === "rejected");
    }

    if (name === "by_your_side_task_status") {
      const record = tasks.get(args?.task_id);

      if (!record) return text("Unknown task_id (tasks are kept only while this MCP server runs).", true);

      if (!TERMINAL.has(record.status) && !record.ended) await waitFor(record, args?.wait_seconds, record.version);

      return text(describe(args.task_id, record));
    }

    if (name === "by_your_side_cancel_task") {
      const record = tasks.get(args?.task_id);
      const link = await bridge();

      if (!record || !link) return text("Nothing to cancel.", true);
      link.write(`${JSON.stringify({ type: "cancel", taskId: args.task_id })}\n`);
      await waitFor(record, 10, record.version);

      return text(describe(args.task_id, record));
    }

    return text(`Unknown tool: ${name}`, true);
  };

  lineReader(process.stdin, async (message) => {
    const { id, method, params } = message ?? {};

    if (method === "initialize") {
      if (typeof params?.clientInfo?.name === "string") clientName = params.clientInfo.name.slice(0, 60);
      reply({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "by-your-side", version: VERSION }, instructions: GUIDE } });

      return;
    }

    if (id === undefined) return;

    if (method === "ping") { reply({ jsonrpc: "2.0", id, result: {} }); return; }

    if (method === "tools/list") { reply({ jsonrpc: "2.0", id, result: { tools } }); return; }

    if (method === "tools/call") {
      try { reply({ jsonrpc: "2.0", id, result: await call(params?.name, params?.arguments ?? {}) }); } catch (error) { reply({ jsonrpc: "2.0", id, result: text(`Connector error: ${error?.message ?? error}`, true) }); }

      return;
    }
    reply({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  });
}

function hostManifestDirs() {
  const home = homedir();

  if (platform() === "darwin") {
    const base = join(home, "Library", "Application Support");

    return ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium", "Microsoft Edge", "BraveSoftware/Brave-Browser", "Citro Labs/ego lite"].map((name) => join(base, name, "NativeMessagingHosts"));
  }

  if (platform() === "linux") {
    const base = join(home, ".config");

    return ["google-chrome", "google-chrome-beta", "chromium", "microsoft-edge", "BraveSoftware/Brave-Browser"].map((name) => join(base, name, "NativeMessagingHosts"));
  }

  return [];
}

function install() {
  const dirs = hostManifestDirs();

  if (!dirs.length) { console.error("This connector currently supports macOS and Linux."); process.exit(1); }
  mkdirSync(INSTALL_DIR, { recursive: true, mode: 0o700 });
  const script = join(INSTALL_DIR, "bys-connector.mjs");

  if (SELF !== script) copyFileSync(SELF, script);
  const launcher = join(INSTALL_DIR, "native-host.sh");
  writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" native-host "$@"\n`, { mode: 0o755 });
  const manifest = { name: HOST_NAME, description: "By Your Side connector", path: launcher, type: "stdio", allowed_origins: EXTENSION_IDS.map((id) => `chrome-extension://${id}/`) };
  const written = [];

  for (const dir of dirs) {
    if (!existsSync(dirname(dir))) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${HOST_NAME}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
    written.push(dir);
  }

  console.log(JSON.stringify({ installed: true, version: VERSION, script, browsers: written, next: {
    claudeCode: `claude mcp add --scope user by-your-side -- "${process.execPath}" "${script}" mcp`,
    codex: `codex mcp add by-your-side -- "${process.execPath}" "${script}" mcp`,
    extension: "In By Your Side settings → 实验功能, turn on 让 Claude Code、Codex 派任务 and click Allow.",
  } }, null, 2));
}

function uninstall() {
  for (const dir of hostManifestDirs()) rmSync(join(dir, `${HOST_NAME}.json`), { force: true });
  rmSync(INSTALL_DIR, { recursive: true, force: true });
  console.log(JSON.stringify({ uninstalled: true }));
}

async function status() {
  let link = null;
  link = await connectBridge((message) => {
    if (message?.type !== "pong") return;
    console.log(JSON.stringify({ connected: true, extensionVersion: message.extensionVersion }));
    link?.end();
  });

  if (!link) { console.log(JSON.stringify({ connected: false, hint: SETUP_HINT })); return; }
  link.write(`${JSON.stringify({ type: "ping" })}\n`);
}

const mode = process.argv[2] ?? "help";

if (mode === "native-host" || mode.startsWith("chrome-extension://")) void runNativeHost();
else if (mode === "mcp") runMcp();
else if (mode === "install") install();
else if (mode === "uninstall") uninstall();
else if (mode === "status") void status();
else if (mode === "skill" || mode === "guide") console.log(GUIDE);
else console.log(`by-your-side connector ${VERSION}\nUsage: bys-connector.mjs <install | uninstall | status | skill | mcp | native-host>`);
