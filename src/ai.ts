/** Vercel AI SDK tools over the same definitions MCP, Pi, OMP and the CLI read. */
import { type AiTools, toAiTools } from "@agntn/tools/ai";
import { explorersTools } from "./tools.ts";

type ExplorerAiTools = AiTools<ReturnType<typeof explorersTools>>;

/** The name each explorer tool answers to, the same on every host. */
export type ExplorersToolName = keyof ExplorerAiTools;

/**
 * Every explorer tool for the AI SDK, keyed by its MCP name. A fresh map per call, so trim it freely.
 *
 * @returns {ExplorerAiTools} Each tool takes the input its schema describes.
 */
export function explorersAiTools(): ExplorerAiTools {
  return toAiTools(explorersTools());
}
