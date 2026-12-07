#!/usr/bin/env node
import { createServer, createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "0.2.0";
const HOST_NAME = "com.byyourside.connector";
const ANTIGRAVITY_HOST = "com.byyourside.antigravity";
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

function antigravityWorkspace() {
  const profile = join(INSTALL_DIR, "antigravity");
  const settingsDir = join(profile, "antigravity-cli");
  mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  const cwd = mkdtempSync(join(profile, "run-"));
  try {
    const blocked = ["read_file", "write_file", "read_url", "execute_url", "download_url", "command", "mcp"];
    const settings = { toolPermission: "strict", permissions: { deny: blocked.map(action => action + "(*)") } };
    const staged = join(cwd, "settings.json");
    writeFileSync(staged, JSON.stringify(settings), { mode: 0o600 });
    renameSync(staged, join(settingsDir, "settings.json"));
    const agents = join(cwd, ".agents", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "by-your-side.md"), [
      "---", "name: by-your-side", "description: Model for the By Your Side browser extension",
      "mainAgent: true", "subagent: false", "tools: []", 'commandExecutionPolicy: "off"', "---",
      "Answer from the supplied messages and attachments. The browser extension handles all tool execution.",
    ].join("\n"));
    return { cwd, profile };
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
}

function antigravityEnvironment(profile) {
  const allowed = /^(HOME|USER|LOGNAME|LANG|LC_.*|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|SSH_.*|https?_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
    PATH: [process.env.PATH, join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(delimiter),
    GEMINI_HOME: profile,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

function antigravityModels(result) {
  const option = result.configOptions?.find(item => item?.id === "model" && item.type === "select");
  const values = option?.options?.flatMap(item => item.options ?? [item]) ??
    result.models?.availableModels?.map(item => ({ value: item.modelId, name: item.name })) ?? [];
  const models = values.filter(item => typeof item?.value === "string" && typeof item.name === "string")
    .map(item => ({ id: item.value, name: item.name }));
  return { models, current: option?.currentValue ?? result.models?.currentModelId, configOption: !!option };
}

function antigravityLoginUrl(line) {
  const prefix = "Open the following link to authenticate the ACP server: ";
  if (!line.startsWith(prefix)) return null;
  try {
    const url = new URL(line.slice(prefix.length).trim());
    if (url.origin === "https://accounts.google.com" && /^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname) &&
        !url.username && !url.password && url.searchParams.get("response_type") === "code") return url.href;
  } catch {}
  return null;
}

function runAntigravityHost() {
  const send = frameWriter(process.stdout);
  const pending = new Map();
  let child;
  let cwd;
  let alive = true;
  let started = false;
  let nextId = 0;
  let outputSize = 0;
  let diagnostics = "";
  let timer;
  let promptSession;
  let authUrl;

  const close = () => {
    if (!alive) return;
    alive = false;
    clearTimeout(timer);
    process.stdin.pause();
    const cleanWorkspace = () => {
      if (cwd) try { rmSync(cwd, { recursive: true, force: true }); } catch {}
    };
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return cleanWorkspace();
    child.stdin.end();
    const deadline = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }, 1500);
    child.once("close", () => { clearTimeout(deadline); cleanWorkspace(); });
  };
  const fail = message => {
    if (!alive) return;
    send({ type: "error", message });
    close();
  };
  const signInLink = line => {
    const url = antigravityLoginUrl(line);
    if (url && url !== authUrl) { authUrl = url; send({ type: "auth_url", url }); }
  };
  const write = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    write({ id, method, params });
  });
  const onRpc = message => {
    if (!message || message.jsonrpc !== "2.0") return;
    if (!message.method) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(message.error);
      else request.resolve(message.result);
      return;
    }
    if (message.id !== undefined) {
      const reply = message.method === "session/request_permission"
        ? { result: { outcome: { outcome: "cancelled" } } }
        : { error: { code: -32601, message: "Client tools are disabled" } };
      write({ id: message.id, ...reply });
      if (promptSession) fail("Antigravity 请求了本机工具。这个模型请求已停止。");
      return;
    }
    if (message.method !== "session/update" || !promptSession || message.params?.sessionId !== promptSession) return;
    const update = message.params.update;
    if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") {
      return fail("Antigravity 请求了本机工具。这个模型请求已停止。");
    }
    const text = update?.content?.type === "text" ? update.content.text : undefined;
    if (typeof text !== "string" || !text) return;
    if (update.sessionUpdate === "agent_thought_chunk") {
      if (text.trim()) send({ type: "progress" });
    } else if (update.sessionUpdate === "agent_message_chunk") {
      outputSize += text.length;
      if (outputSize > 512_000) return fail("Antigravity 回复超过长度上限。");
      for (let index = 0; index < text.length; index += 32_000) {
        send({ type: "delta", text: text.slice(index, index + 32_000) });
      }
    }
  };

  async function run(request) {
    const { profile, cwd: workspace } = antigravityWorkspace();
    cwd = workspace;
    const signingIn = request.type === "catalog" && request.signIn === true;
    timer = setTimeout(() => fail(signingIn ? "Google 登录已超时，请重试。" : "等待 Antigravity 响应超时。"), signingIn ? 300_000 : 180_000);
    child = spawn("agy", ["acp", "--gemini-dir", profile, "--agent", "by-your-side", "--include-default-customizations=false"], {
      cwd, env: antigravityEnvironment(profile), detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("error", error => fail(error.code === "ENOENT" ? "找不到 agy。请先安装 Google Antigravity CLI。" : "无法启动 Antigravity CLI。"));
    child.stdin.on("error", () => {});
    child.on("close", () => fail("Antigravity CLI 已退出。请检查是否安装了支持 ACP 的版本。"));
    for (const source of [child.stdout, child.stderr]) {
      source.setEncoding("utf8");
      let remaining = "";
      source.on("data", chunk => {
        if (!alive) return;
        const lines = (remaining + chunk).split("\n");
        remaining = lines.pop();
        if (remaining.length > 2_000_000) return fail("Antigravity CLI 返回了过长的消息。");
        for (const line of lines) {
          if (!alive) break;
          if (signingIn) signInLink(line);
          if (source === child.stderr) { diagnostics = (diagnostics + line).slice(-2048); continue; }
          try { onRpc(JSON.parse(line)); } catch {}
        }
      });
    }
    const initialized = await rpc("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "by-your-side", version: VERSION },
    });
    const canClose = !!initialized.agentCapabilities?.sessionCapabilities?.close;
    const openSession = () => rpc("session/new", { cwd, mcpServers: [] });
    let session;
    try { session = await openSession(); } catch (error) {
      if (error?.code !== -32000 || !signingIn) throw error;
      if (!initialized.authMethods?.some(method => method.id === "oauth-personal")) throw error;
      await rpc("authenticate", { methodId: "oauth-personal" });
      session = await openSession();
    }
    const catalog = antigravityModels(session);
    if (request.type === "catalog") {
      if (!catalog.models.length) return fail("这个 Antigravity 账号没有可用模型。");
      if (canClose) await rpc("session/close", { sessionId: session.sessionId });
      send({ type: "catalog", models: catalog.models, current: catalog.current, images: initialized.agentCapabilities?.promptCapabilities?.image === true });
      return;
    }
    if (!catalog.models.some(model => model.id === request.model)) return fail("当前账号无法使用这个 Antigravity 模型。请刷新模型列表。");
    const sessionId = session.sessionId;
    if (catalog.current !== request.model) {
      if (catalog.configOption) await rpc("session/set_config_option", { sessionId, configId: "model", value: request.model });
      else await rpc("session/set_model", { sessionId, modelId: request.model });
    }
    promptSession = sessionId;
    const result = await rpc("session/prompt", { sessionId, prompt: request.prompt });
    promptSession = undefined;
    if (canClose) await rpc("session/close", { sessionId });
    send({ type: "done", stopReason: result.stopReason, usage: result.usage });
  }

  frameReader(process.stdin, request => {
    if (started || !alive) return;
    started = true;
    if (request?.type !== "catalog" && (request?.type !== "prompt" || typeof request.model !== "string" ||
        !Array.isArray(request.prompt) || !request.prompt.every(item =>
          item?.type === "text" && typeof item.text === "string" ||
          item?.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string"))) {
      return fail("Antigravity 请求格式无效。");
    }
    void run(request).then(close, error => {
      const detail = String(error?.message ?? "") + " " + diagnostics;
      if (error?.code === -32000 || /authentication required/i.test(detail)) return fail("401：请在「模型与语音」里连接 Antigravity。");
      if (/no browser is available/i.test(detail)) return fail("Antigravity 无法打开登录网页。请在终端运行 agy 完成 Google 登录，再回来连接。");
      if (/\b429\b|quota|rate.?limit/i.test(detail)) return fail("429：Antigravity 请求额度暂不可用，请稍后重试。");
      fail(request.type === "catalog" ? "无法连接 Antigravity。请检查 agy 登录状态和网络后重试。" : "Antigravity 没有完成这次请求。请检查连接后重试。");
    });
  }, close);
  process.on("SIGTERM", close);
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
  const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const manifests = [
    [HOST_NAME, "native-host", "By Your Side connector"],
    [ANTIGRAVITY_HOST, "antigravity-host", "By Your Side Antigravity provider"],
  ].map(([name, mode, description]) => {
    const path = join(INSTALL_DIR, mode + ".sh");
    const command = [process.execPath, script, mode].map(shellQuote).join(" ");
    writeFileSync(path, "#!/bin/sh\nexec " + command + ' "$@"\n', { mode: 0o755 });
    return { name, description, path, type: "stdio", allowed_origins: EXTENSION_IDS.map(id => "chrome-extension://" + id + "/") };
  });
  const written = [];

  for (const dir of dirs) {
    if (!existsSync(dirname(dir))) continue;
    mkdirSync(dir, { recursive: true });
    for (const manifest of manifests) writeFileSync(join(dir, manifest.name + ".json"), JSON.stringify(manifest, null, 2) + "\n");
    written.push(dir);
  }

  console.log(JSON.stringify({ installed: true, version: VERSION, script, browsers: written, next: {
    claudeCode: `claude mcp add --scope user by-your-side -- "${process.execPath}" "${script}" mcp`,
    codex: `codex mcp add by-your-side -- "${process.execPath}" "${script}" mcp`,
    extension: "In By Your Side settings → 实验功能, turn on 让 Claude Code、Codex 派任务 and click Allow.",
  } }, null, 2));
}

function uninstall() {
  for (const dir of hostManifestDirs()) {
    for (const host of [HOST_NAME, ANTIGRAVITY_HOST]) rmSync(join(dir, host + ".json"), { force: true });
  }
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
else if (mode === "antigravity-host") runAntigravityHost();
else if (mode === "mcp") runMcp();
else if (mode === "install") install();
else if (mode === "uninstall") uninstall();
else if (mode === "status") void status();
else if (mode === "skill" || mode === "guide") console.log(GUIDE);
else console.log(`by-your-side connector ${VERSION}\nUsage: bys-connector.mjs <install | uninstall | status | skill | mcp | native-host>`);
