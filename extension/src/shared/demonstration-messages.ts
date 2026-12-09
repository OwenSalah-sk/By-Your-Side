import type { DemonstratedStep, DemonstrationAction, WebDemonstration } from "../../../shared/demonstrated-skill.js";

export const DEMONSTRATION_PORT = "web-demonstration";

export type DemonstrationControl =
  | { type: "start"; tabId: number; repair?: { site: string; step: DemonstratedStep } }
  | { type: "pick" }
  | { type: "finish" };

export type DemonstrationUpdate =
  | { type: "started" }
  | { type: "picking" }
  | { type: "replacement"; step: DemonstratedStep }
  | { type: "picked" }
  | { type: "finished"; demonstration: WebDemonstration }
  | { type: "error"; message: string };

export type DemonstrationPageControl = { type: "web-demonstration-page"; id: string | null; pick?: true; repair?: DemonstrationAction };

export type DemonstrationCapture =
  | { type: "web-demonstration-ready" }
  | { type: "web-demonstration-step"; id: string; step: DemonstratedStep }
  | { type: "web-demonstration-blocked"; id: string; reason?: "toggle" | "unsafe" };
