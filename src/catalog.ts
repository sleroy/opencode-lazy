/**
 * Tool catalog - the memory of every tool this plugin has seen.
 *
 * Ported from omarwaly-ai/opencode-lazy-loading (MIT). In OpenCode 2 the
 * catalog is filled from `ctx.tool.transform` (replayed on every tool change)
 * plus a defensive capture pass over the LLM request body for tools that
 * bypass the transform (MCP tools).
 */

export interface ToolEntry {
  description: string
  /** JSON Schema of the tool input. */
  input: unknown
}

/** Built-in and plugin tools seen through the tool transform. */
const builtins = new Map<string, ToolEntry>()

/** Tools seen only in the LLM request body (MCP tools bypass the transform). */
const directs = new Map<string, ToolEntry>()

export function isLoadToolName(name: string): boolean {
  return name === "load_tool" || name.endsWith("_load_tool")
}

export function knownNames(): string[] {
  return Array.from(new Set([...builtins.keys(), ...directs.keys()])).sort()
}

export function hasBuiltin(name: string): boolean {
  return builtins.has(name)
}

export function getBuiltin(name: string): ToolEntry | undefined {
  return builtins.get(name)
}

export function getDirect(name: string): ToolEntry | undefined {
  return directs.get(name)
}

export function setBuiltin(name: string, entry: ToolEntry): void {
  if (!builtins.has(name)) builtins.set(name, entry)
}

export function setDirect(name: string, entry: ToolEntry): void {
  if (!directs.has(name)) directs.set(name, entry)
}

type KnownTool = { name: string; kind: "built-in" | "direct" }

/** Resolve a tool name the LLM asked for against the catalog, case-insensitive. */
export function resolveKnownTool(name: string): KnownTool | undefined {
  if (builtins.has(name)) return { name, kind: "built-in" }
  if (directs.has(name)) return { name, kind: "direct" }

  const lowerName = name.toLowerCase()
  const foldedNames = new Set([
    ...Array.from(builtins.keys()).filter((knownName) => knownName.toLowerCase() === lowerName),
    ...Array.from(directs.keys()).filter((knownName) => knownName.toLowerCase() === lowerName),
  ])
  if (foldedNames.size !== 1) return undefined

  const [resolvedName] = foldedNames
  if (builtins.has(resolvedName)) return { name: resolvedName, kind: "built-in" }
  if (directs.has(resolvedName)) return { name: resolvedName, kind: "direct" }
  return undefined
}

/** Extract a brief one-line summary from a full tool description. */
export function briefOf(description: string): string {
  if (!description) return ""
  const byPeriod = description.split(".")[0]
  const byNewline = description.split("\n")[0].trim()
  let candidate = byPeriod.length <= byNewline.length ? byPeriod : byNewline
  // Clean up any unexpanded template variable remnants like ${intro}
  candidate = candidate.replace(/\$\{[^}]*\}/g, "").trim()
  if (candidate.length < 5) return ""
  return candidate.length > 80 ? candidate.slice(0, 77) + "..." : candidate
}

/**
 * Build the pointer list for load_tool's description.
 * Format: "- toolname - brief description"
 */
export function buildPointerList(): string {
  const pointers: string[] = []
  for (const [name, entry] of builtins) {
    if (isLoadToolName(name)) continue
    const brief = briefOf(entry.description)
    pointers.push(brief ? `- ${name} - ${brief}` : `- ${name}`)
  }
  // Direct (MCP) tools are deliberately EXCLUDED from the pointer list.
  // They stay callable directly, but add zero tokens to the tools array.
  return pointers.sort().join("\n")
}

export const GATEWAY_DESCRIPTION = [
  "Gateway tool — the only tool you can call directly.",
  "All other tools are accessed through this tool.",
  "",
  "Usage:",
  '  Load instructions: call with {"name": "toolname"}',
  "  After loading, call the real tool directly on your next turn.",
].join("\n")
