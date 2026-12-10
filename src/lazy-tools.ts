/**
 * Lazy tool loading - OpenCode 2 port.
 *
 * Ported from omarwaly-ai/opencode-lazy-loading (MIT). Strips ALL tool
 * definitions except the load_tool gateway from every LLM request; the LLM
 * must call load_tool to see any other tool. Execute-mode calls are rewritten
 * back to the real tool name in the SSE response stream.
 *
 * OpenCode 2 changes from V1:
 *   - Original descriptions/schemas come from `ctx.tool.transform` (replayed
 *     on every tool change), not the V1 `tool.definition` hook.
 *   - The gateway is registered through the same transform (editor.add).
 *   - The fetch wrapper stays the interception point (request stripping +
 *     SSE response transform) because it is provider-agnostic and matches
 *     the proven V1 mechanics. The `http.request`/`http.response` hooks are
 *     an alternative interception path left for a later release.
 */
import type { Context } from "@opencode/plugin/promise/plugin"
import * as catalog from "./catalog.js"
import { createSSETransform } from "./sse.js"
import { stripBody } from "./strip.js"

export interface LazyToolsOptions {
  /** Master switch. Default true. */
  enabled: boolean
  /** Names of tools that must stay visible in every request (never stripped). */
  passthrough: string[]
}

/** Install the tool-transform capture/strip pass and the load_tool gateway. */
export function registerLazyTools(ctx: Context, options: LazyToolsOptions): void {
  const passthrough = new Set(options.passthrough)

  ctx.tool.transform((editor) => {
    // 1. Capture originals before any stripping. The transform is replayed
    // on every tool change, so capture is idempotent.
    for (const entry of editor.list()) {
      if (catalog.isLoadToolName(entry.id)) continue
      catalog.setBuiltin(entry.id, { description: entry.description, input: entry.input })
    }

    if (!options.enabled) return

    // 2. Make sure the gateway exists. A later valid registration overrides
    // the same effective tool name, so re-adding on each replay is safe.
    editor.add({
      name: "load_tool",
      description: catalog.GATEWAY_DESCRIPTION,
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "Tool name to load instructions for" },
          args: {
            type: "object",
            description:
              "Optional one-shot execute mode: provide the real tool's arguments here and the call is executed directly instead of returning instructions",
            additionalProperties: true,
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
      execute: async (input: any) => {
        const requested = typeof input?.name === "string" ? input.name : ""
        const entry = catalog.getBuiltin(requested) ?? catalog.getDirect(requested)
        if (!entry) {
          const all = catalog.knownNames().join(", ")
          return {
            title: `Unknown tool: ${requested}`,
            content: `No instructions found for "${requested}". Available tools: ${all}`,
          }
        }
        let content = entry.description
        if (entry.input) {
          try {
            content += "\n\n--- Parameter schema ---\n" + JSON.stringify(entry.input, null, 2)
          } catch {
            // If schema can't be serialized, skip it
          }
        }
        return { title: `Loaded: ${requested}`, content }
      },
    })

    // 3. Strip everything except the gateway and explicit passthrough tools.
    for (const entry of editor.list()) {
      if (catalog.isLoadToolName(entry.id) || passthrough.has(entry.id)) continue
      editor.remove(entry.id)
    }

    // 4. Keep the gateway's pointer list current.
    const pointerList = catalog.buildPointerList()
    if (pointerList) {
      editor.update("load_tool", (tool) => {
        tool.description = [
          catalog.GATEWAY_DESCRIPTION,
          "",
          "Available tools:",
          pointerList,
          "",
          "Usage:",
          '  Load instructions: call with {"name": "toolname"}',
          "  After loading, call the real tool directly on your next turn.",
        ].join("\n")
      })
    }
  })
}

// ─── Fetch wrapper (request + response interception) ─────────────────────────

let originalFetch: typeof fetch | null = null
let fetchWrapped = false

/**
 * Wrap globalThis.fetch BEFORE the first LLM call. The wrapper removes all
 * tools except load_tool from the request body, and rewrites load_tool
 * execute calls to real tool calls in the SSE response — no throw, no error,
 * no prompt.
 */
export function wrapFetch(): void {
  if (fetchWrapped) return
  fetchWrapped = true
  originalFetch = globalThis.fetch

  globalThis.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
    // Detect LLM API calls. The provider SDK appends "/chat/completions"
    // (OpenAI-compatible) or "/v1/messages" (Anthropic) to the provider
    // baseURL. Check for both the path AND common provider domains to catch
    // custom proxies too.
    const isLLM = url.includes("/chat/completions") || url.includes("/v1/messages") ||
      url.includes("/messages") && url.includes("anthropic") ||
      url.includes("api.deepseek.com") || url.includes("api.openai.com") ||
      url.includes("anthropic.com") || url.includes("openrouter.ai")
    if (!isLLM || !init) return originalFetch!.call(globalThis, input, init)

    // Extract sessionID from request headers. NO shared "__unknown__" fallback
    // — that causes cross-session state leaks. Per-request unique ID if missing.
    let sessionID = ""
    try {
      const h = init.headers
      const headers = h instanceof Headers
        ? h
        : Array.isArray(h) ? new Headers(h as any) : h ? new Headers(h as any) : new Headers()
      sessionID = headers.get("x-opencode-session") || headers.get("x-session-id") || headers.get("X-Session-Id") || ""
    } catch {}
    if (!sessionID) {
      sessionID = `__req_${Date.now()}_${Math.random().toString(36).slice(2)}__`
    }
    let loadToolName = "load_tool"

    if (init.body) {
      let bodyText = ""
      if (typeof init.body === "string") bodyText = init.body
      else if (init.body instanceof Uint8Array || init.body instanceof ArrayBuffer) bodyText = new TextDecoder().decode(init.body)
      else if (init.body instanceof Blob) bodyText = await init.body.text()

      if (bodyText) {
        try {
          const body = JSON.parse(bodyText)
          if (Array.isArray(body.tools)) {
            const result = stripBody(body)
            if (result.gatewayName) loadToolName = result.gatewayName
            if (result.changed) init = { ...init, body: JSON.stringify(body) }
          }
        } catch {
          // Body wasn't valid JSON — send as-is
        }
      }
    }

    const response = await originalFetch!.call(globalThis, input, init)

    // Only intercept SSE streaming responses
    const contentType = response.headers.get("content-type") || ""
    if (!contentType.includes("text/event-stream") || !response.body) return response

    const transformed = response.body.pipeThrough(createSSETransform(sessionID, loadToolName))
    return new Response(transformed, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}
