import { Type } from "typebox";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { Message } from "@earendil-works/pi-ai";
import { defineTool } from "./define-tool.js";

const CATALOG = "tool_catalog";
const specialist = new Set([
  "page_translation", "learned_operation", "upload_file", "arm_event", "wait_event", "download_url",
  "network", "video_captions", "page_skim", "page_transform", "guide_step", "user_memory", "artifacts",
]);

export function createToolCatalog(active: () => readonly string[]) {
  return defineTool({
    name: CATALOG,
    label: "Load tool definitions",
    description: "Load the full native definitions of the named specialist tools before calling them. This only reads the tool catalog.",
    parameters: Type.Object({ names: Type.Array(Type.String(), { minItems: 1, maxItems: specialist.size }) }),
    execute: async (_id, { names }) => {
      const available = active();
      if (!names.every(name => specialist.has(name) && available.includes(name))) throw new Error("Choose specialist tools from the currently offered catalog.");
      const loaded = [...new Set(names)];
      return { content: [{ type: "text", text: JSON.stringify(loaded) }], details: {} };
    },
  });
}

function loadedNames(messages: readonly Message[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "toolResult" || message.toolName !== CATALOG || message.isError) continue;
    const part = message.content[0];
    if (part?.type !== "text") continue;
    try {
      const loaded: unknown = JSON.parse(part.text);
      if (Array.isArray(loaded)) for (const name of loaded) if (typeof name === "string" && specialist.has(name)) names.add(name);
    } catch { }
  }
  return names;
}

export function projectToolCatalog(messages: Message[], active: readonly string[]): Message[] {
  if (!active.includes(CATALOG)) return messages;
  const current = getCurrentTools(messages).map(tool => tool.name);
  if (!current.includes(CATALOG)) return messages;
  const offered = current.filter(name => active.includes(name) && specialist.has(name));
  const loaded = loadedNames(messages);
  return messages.map(message => {
    if (message.role !== "system" || !message.toolsAdded) return message;
    return { ...message, toolsAdded: message.toolsAdded
      .filter(tool => !specialist.has(tool.name) || active.includes(tool.name) && loaded.has(tool.name))
      .map(tool => tool.name === CATALOG ? { ...tool, description: tool.description + " Available: " + offered.join(", ") + "." } : tool) };
  });
}
