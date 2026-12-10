/**
 * Request-body stripping.
 *
 * Ported from omarwaly-ai/opencode-lazy-loading (MIT). Removes ALL tools
 * except the load_tool gateway from an LLM request body, saves unseen
 * (MCP) tools into the catalog before they disappear, strips prior-turn
 * load_tool calls from the message history, and appends the pointer list
 * to the gateway description.
 */
import * as catalog from "./catalog.js"

export interface StripResult {
  changed: boolean
  /** The detected gateway tool name, if a load_tool variant was in the body. */
  gatewayName: string | null
}

function toolNameOf(t: any): string {
  return t?.function?.name || t?.name || ""
}

/**
 * Strip tools from a parsed LLM request body (OpenAI-compatible or
 * Anthropic shape). Mutates the body object in place.
 */
export function stripBody(body: any): StripResult {
  let changed = false
  let gatewayName: string | null = null

  if (!Array.isArray(body.tools)) return { changed, gatewayName }

  const gateway = body.tools.find((t: any) => catalog.isLoadToolName(toolNameOf(t)))
  if (gateway) gatewayName = toolNameOf(gateway)

  // Save tools we have not seen through the transform (MCP tools) before
  // removing them from what the LLM sees. They stay dispatchable: OpenCode
  // dispatches from its own registry, which body.tools does not affect.
  for (const t of body.tools) {
    const fn = t?.function
    const name = toolNameOf(t)
    if (!name || catalog.isLoadToolName(name)) continue
    if (catalog.hasBuiltin(name)) continue
    const description = fn?.description || t?.description || ""
    const params = fn?.parameters || t?.parameters
    if (!catalog.getDirect(name)) catalog.setDirect(name, { description, input: params })
  }

  // Keep ONLY load_tool in the tools array. This is the real blinding —
  // a tool not in the array cannot be called by the LLM.
  const kept = body.tools.filter((t: any) => catalog.isLoadToolName(toolNameOf(t)))
  if (kept.length !== body.tools.length) {
    body.tools = kept
    changed = true
  }

  // Strip prior-turn load_tool calls AND their results from the messages
  // array — but ONLY those before the LAST user message. This prevents
  // context accumulation across turns while preserving the current turn's
  // load_tool result so the LLM can use it.
  if (Array.isArray(body.messages)) {
    let lastUserIdx = -1
    for (let i = body.messages.length - 1; i >= 0; i--) {
      if (body.messages[i].role === "user") { lastUserIdx = i; break }
    }
    if (lastUserIdx > 0) {
      const priorMessages = body.messages.slice(0, lastUserIdx)
      const loadToolCallIds = new Set<string>()
      for (const m of priorMessages) {
        if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            if (catalog.isLoadToolName(tc?.function?.name || "") && tc?.id) {
              loadToolCallIds.add(tc.id)
            }
          }
        }
      }
      const filteredPrior: any[] = []
      for (const m of priorMessages) {
        if (m.role === "tool" && loadToolCallIds.has(m.tool_call_id)) {
          changed = true
          continue
        }
        if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
          const keptCalls = m.tool_calls.filter((tc: any) => !catalog.isLoadToolName(tc?.function?.name || ""))
          if (keptCalls.length !== m.tool_calls.length) changed = true
          m.tool_calls = keptCalls
          if (m.tool_calls.length === 0) {
            // Delete the empty tool_calls array — some providers (DeepSeek)
            // reject "tool_calls: []" with a minimum-length error.
            delete m.tool_calls
            const hasText = typeof m.content === "string" && m.content.length > 0
            if (!hasText) { changed = true; continue }
          }
        }
        filteredPrior.push(m)
      }
      body.messages = [...filteredPrior, ...body.messages.slice(lastUserIdx)]
    }

    // Second pass: delete ANY empty tool_calls array anywhere in messages.
    for (const m of body.messages) {
      if (Array.isArray(m.tool_calls) && m.tool_calls.length === 0) {
        delete m.tool_calls
        changed = true
      }
    }
  }

  // Append the pointer list to the gateway description.
  const pointerList = catalog.buildPointerList()
  if (pointerList) {
    for (const t of body.tools) {
      const fn = t?.function
      if (fn && catalog.isLoadToolName(fn.name)) {
        fn.description = [
          catalog.GATEWAY_DESCRIPTION,
          "",
          "Available tools:",
          pointerList,
          "",
          "Usage:",
          '  Load instructions: call with {"name": "toolname"}',
          "  After loading, call the real tool directly on your next turn.",
        ].join("\n")
        changed = true
      }
    }
  }

  return { changed, gatewayName }
}
