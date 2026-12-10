/**
 * SSE response transform.
 *
 * Ported almost verbatim from omarwaly-ai/opencode-lazy-loading (MIT).
 * Parses OpenAI-compatible SSE chunks; buffers load_tool calls until their
 * arguments are complete JSON, then decides:
 *   - Load mode {name: "X"}          → pass through as load_tool
 *   - Execute mode {name: "X", args} → rewrite to X(args) so OpenCode
 *     dispatches the real tool from its own registry.
 *
 * Also handles DSML tool-call blocks emitted as text (DeepSeek) and
 * empty tool_calls array fixes.
 */
import * as catalog from "./catalog.js"

function isParsableJson(str: string): boolean {
  if (!str) return false
  try { JSON.parse(str); return true } catch { return false }
}

const DSML_TOOL_CALLS_START = "<｜｜DSML｜｜tool_calls>"
const DSML_TOOL_CALLS_END = "</｜｜DSML｜｜tool_calls>"

function parseDSMLAttributes(segment: string | undefined): Record<string, string> | undefined {
  const input = (segment || "").trim()
  if (!input) return {}
  if (!/^[^\s="]+\s*=\s*"[^"]*"(?:\s+[^\s="]+\s*=\s*"[^"]*")*$/.test(input)) return undefined

  const attributes: Record<string, string> = Object.create(null)
  for (const attribute of input.matchAll(/([^\s="]+)\s*=\s*"[^"]*"/g)) {
    if (Object.prototype.hasOwnProperty.call(attributes, attribute[1])) return undefined
    attributes[attribute[1]] = attribute[2]
  }
  return attributes
}

function parseDSMLCalls(block: string): Array<{ name: string; arguments: string }> {
  const calls: Array<{ name: string; arguments: string }> = []
  const invokePattern = /<｜｜DSML｜｜invoke(?:\s+([^>]*?))?>([\s\S]*?)<\/｜｜DSML｜｜invoke>/g
  const parameterPattern = /<｜｜DSML｜｜parameter(?:\s+([^>]*?))?>([\s\S]*?)<\/｜｜DSML｜｜parameter>/g
  const inner = block.slice(DSML_TOOL_CALLS_START.length, -DSML_TOOL_CALLS_END.length)
  const invokes = Array.from(inner.matchAll(invokePattern))
  let invokeEnd = 0

  for (const invoke of invokes) {
    if (inner.slice(invokeEnd, invoke.index).trim()) return []
    invokeEnd = invoke.index + invoke[0].length
    const name = parseDSMLAttributes(invoke[1])?.name
    if (!name) return []

    const args: Record<string, string> = Object.create(null)
    const parameters = Array.from(invoke[2].matchAll(parameterPattern))
    let parameterEnd = 0
    for (const parameter of parameters) {
      if (invoke[2].slice(parameterEnd, parameter.index).trim()) return []
      parameterEnd = parameter.index + parameter[0].length
      const parameterName = parseDSMLAttributes(parameter[1])?.name
      if (!parameterName) return []
      if (Object.prototype.hasOwnProperty.call(args, parameterName)) return []
      args[parameterName] = parameter[2]
    }
    if (invoke[2].slice(parameterEnd).trim()) return []
    calls.push({ name, arguments: JSON.stringify(args) })
  }

  if (inner.slice(invokeEnd).trim()) return []
  return calls
}

/** Coerce string values to their schema types (number, boolean, arrays). */
export function normalizeSchemaValue(value: any, schema: any): any {
  const types = Array.isArray(schema?.type)
    ? schema.type.filter((type: unknown) => type !== "null")
    : [schema?.type]
  if (types.length !== 1) return value

  switch (types[0]) {
    case "number":
    case "integer": {
      if (typeof value !== "string" || value.trim() === "") return value
      const number = Number(value)
      if (!Number.isFinite(number)) return value
      if (types[0] === "integer" && !Number.isSafeInteger(number)) return value
      return number
    }
    case "boolean":
      if (value === "true") return true
      if (value === "false") return false
      return value
    case "array": {
      let array = value
      if (typeof array === "string") {
        try {
          const parsed = JSON.parse(array)
          if (!Array.isArray(parsed)) return value
          array = parsed
        } catch {
          return value
        }
      }
      if (!Array.isArray(array) || !schema.items) return array
      return array.map((item: any) => normalizeSchemaValue(item, schema.items))
    }
    case "object": {
      let object = value
      if (typeof object === "string") {
        try {
          const parsed = JSON.parse(object)
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return value
          object = parsed
        } catch {
          return value
        }
      }
      if (!object || typeof object !== "object" || Array.isArray(object)) return object
      if (!schema.properties || typeof schema.properties !== "object") return object
      const normalized = { ...object }
      for (const [property, propertySchema] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(normalized, property)) {
          normalized[property] = normalizeSchemaValue(normalized[property], propertySchema)
        }
      }
      return normalized
    }
    default:
      return value
  }
}

export function normalizeToolArguments(argumentsJson: string, schema: any): string {
  if (!schema || !isParsableJson(argumentsJson)) return argumentsJson
  return JSON.stringify(normalizeSchemaValue(JSON.parse(argumentsJson), schema))
}

/**
 * Per-session turn-loaded tracking. Keyed by sessionID. Persists across
 * multiple LLM API calls within ONE turn (one user message). Cleared when
 * finish_reason "stop" is seen — the LLM's end-of-turn signal.
 */
const turnLoaded = new Map<string, Set<string>>()

export function createSSETransform(sessionID: string, loadToolName: string): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  // Native fragments stay keyed by their upstream index until emission.
  const toolBuffers = new Map<number, {
    id?: string
    name?: string
    arguments: string
    hasFunction: boolean
  }>()
  const nativeToolIndexes = new Map<number, number>()
  const nativeSourceIndex = Symbol("nativeSourceIndex")
  const nativeRewrite = Symbol("nativeRewrite")
  type TextField = "content" | "reasoning_content"
  type TextFragment = { field: TextField; text: string; parsed: any }
  let textField: TextField | undefined
  let textBuffer = ""
  let textFragments: TextFragment[] = []
  let nextEmittedToolIndex = 0
  let hasPendingDSMLCall = false

  function getTurnLoaded(): Set<string> {
    if (!turnLoaded.has(sessionID)) turnLoaded.set(sessionID, new Set())
    return turnLoaded.get(sessionID)!
  }

  function toolCall(index: number, id: string | undefined, name: string, argumentsJson: string): any {
    return {
      index,
      id,
      type: "function",
      function: { name, arguments: argumentsJson },
    }
  }

  function allocateToolIndex(): number {
    return nextEmittedToolIndex++
  }

  function nativeToolIndex(sourceIndex: unknown): number {
    if (typeof sourceIndex !== "number") return allocateToolIndex()
    let emittedIndex = nativeToolIndexes.get(sourceIndex)
    if (emittedIndex === undefined) {
      emittedIndex = allocateToolIndex()
      nativeToolIndexes.set(sourceIndex, emittedIndex)
    }
    return emittedIndex
  }

  function markNativeCall(
    call: any,
    sourceIndex: unknown,
    rewrite?: { id?: string; name: string; arguments: string },
  ): any {
    Object.defineProperty(call, nativeSourceIndex, { value: sourceIndex })
    if (rewrite) Object.defineProperty(call, nativeRewrite, { value: rewrite })
    return call
  }

  function rewriteCompletedCall(index: number, id: string | undefined, name: string, argumentsJson: string): any {
    const callArgs = JSON.parse(argumentsJson)

    if (catalog.isLoadToolName(name)) {
      const requestedName = typeof callArgs?.name === "string" ? callArgs.name : ""
      const resolvedName = catalog.resolveKnownTool(requestedName)?.name || requestedName
      if (resolvedName) getTurnLoaded().add(resolvedName)

      // Execute mode: load_tool({name: "X", args: {...}}) → rewrite to X(args)
      // so OpenCode dispatches the real tool from its own registry in one hop.
      // (Documented by upstream's header comments; upstream shipped only the
      // load-mode passthrough.)
      if (callArgs && typeof callArgs.args === "object" && callArgs.args !== null) {
        const known = resolvedName ? catalog.getBuiltin(resolvedName) ?? catalog.getDirect(resolvedName) : undefined
        return toolCall(
          index,
          id,
          resolvedName || name,
          normalizeToolArguments(JSON.stringify(callArgs.args), known?.input),
        )
      }

      // Load mode: pass through as load_tool — it returns instructions.
      return toolCall(
        index,
        id,
        loadToolName,
        resolvedName !== requestedName
          ? JSON.stringify({ ...callArgs, name: resolvedName })
          : argumentsJson,
      )
    }

    const knownTool = catalog.resolveKnownTool(name)
    if (knownTool?.kind === "built-in") {
      if (getTurnLoaded().has(knownTool.name)) {
        return toolCall(
          index,
          id,
          knownTool.name,
          normalizeToolArguments(argumentsJson, catalog.getBuiltin(knownTool.name)?.input),
        )
      }

      getTurnLoaded().add(knownTool.name)
      return toolCall(index, id, loadToolName, JSON.stringify({ name: knownTool.name }))
    }

    const directName = knownTool?.kind === "direct" ? knownTool.name : undefined
    return toolCall(
      index,
      id,
      directName || name,
      directName ? normalizeToolArguments(argumentsJson, catalog.getDirect(directName)?.input) : argumentsJson,
    )
  }

  function enqueueParsed(controller: TransformStreamDefaultController<Uint8Array>, parsed: any): void {
    const calls = parsed?.choices?.[0]?.delta?.tool_calls
    if (Array.isArray(calls)) {
      for (let index = 0; index < calls.length; index++) {
        const call = calls[index]
        if (call && typeof call === "object" && nativeSourceIndex in call) {
          const emittedIndex = nativeToolIndex(call[nativeSourceIndex])
          const rewrite = call[nativeRewrite]
          if (rewrite) {
            calls[index] = rewriteCompletedCall(
              emittedIndex,
              rewrite.id,
              rewrite.name,
              rewrite.arguments,
            )
          } else {
            call.index = emittedIndex
          }
        }
      }
    }
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(parsed)}\n\n`))
  }

  function minimalTextEvent(): any {
    return { choices: [{ delta: {} }] }
  }

  function enqueueWithoutText(
    controller: TransformStreamDefaultController<Uint8Array>,
    parsed: any,
    field: TextField,
  ): void {
    const choice = parsed?.choices?.[0]
    const delta = choice?.delta
    if (delta) delete delta[field]
    const hasData = Object.keys(parsed || {}).some((key) => key !== "choices")
      || (Array.isArray(parsed?.choices) && parsed.choices.length > 1)
      || Object.keys(choice || {}).some((key) => key !== "delta")
      || Object.keys(delta || {}).length > 0
    if (hasData) enqueueParsed(controller, parsed)
  }

  function emitBufferedText(
    controller: TransformStreamDefaultController<Uint8Array>,
    length: number,
  ): void {
    textBuffer = textBuffer.slice(length)
    while (length > 0) {
      const fragment = textFragments[0]
      const consumed = Math.min(length, fragment.text.length)
      const parsed = fragment.parsed
      parsed.choices[0].delta[fragment.field] = fragment.text.slice(0, consumed)
      enqueueParsed(controller, parsed)

      fragment.text = fragment.text.slice(consumed)
      fragment.parsed = minimalTextEvent()
      length -= consumed
      if (!fragment.text) textFragments.shift()
    }
    if (!textBuffer) textField = undefined
  }

  function replaceBufferedText(
    controller: TransformStreamDefaultController<Uint8Array>,
    length: number,
    calls: any[],
  ): void {
    const field = textField!
    const extraEnvelopes: any[] = []
    let callEnvelope: any
    textBuffer = textBuffer.slice(length)

    while (length > 0) {
      const fragment = textFragments[0]
      const consumed = Math.min(length, fragment.text.length)
      if (!callEnvelope) callEnvelope = fragment.parsed
      else extraEnvelopes.push(fragment.parsed)

      fragment.text = fragment.text.slice(consumed)
      fragment.parsed = minimalTextEvent()
      length -= consumed
      if (!fragment.text) textFragments.shift()
    }

    const delta = callEnvelope.choices[0].delta
    delete delta[field]
    delta.tool_calls = [...calls, ...(Array.isArray(delta.tool_calls) ? delta.tool_calls : [])]
    enqueueParsed(controller, callEnvelope)
    for (const parsed of extraEnvelopes) enqueueWithoutText(controller, parsed, field)
    if (!textBuffer) textField = undefined
  }

  function possibleStartSuffixLength(text: string): number {
    for (let length = Math.min(text.length, DSML_TOOL_CALLS_START.length - 1); length > 0; length--) {
      if (DSML_TOOL_CALLS_START.startsWith(text.slice(-length))) return length
    }
    return 0
  }

  function processBufferedText(controller: TransformStreamDefaultController<Uint8Array>): number {
    let convertedCalls = 0
    while (textBuffer) {
      const start = textBuffer.indexOf(DSML_TOOL_CALLS_START)
      if (start < 0) {
        emitBufferedText(controller, textBuffer.length - possibleStartSuffixLength(textBuffer))
        return convertedCalls
      }
      if (start > 0) {
        emitBufferedText(controller, start)
        continue
      }

      const end = textBuffer.indexOf(DSML_TOOL_CALLS_END, DSML_TOOL_CALLS_START.length)
      if (end < 0) return convertedCalls
      const blockLength = end + DSML_TOOL_CALLS_END.length
      const parsedCalls = parseDSMLCalls(textBuffer.slice(0, blockLength))
      if (parsedCalls.length === 0) {
        emitBufferedText(controller, blockLength)
        continue
      }

      const calls = parsedCalls.map((call) => rewriteCompletedCall(
        allocateToolIndex(),
        `call_${globalThis.crypto.randomUUID().replace(/-/g, "")}`,
        call.name,
        call.arguments,
      ))
      convertedCalls += calls.length
      replaceBufferedText(controller, blockLength, calls)
    }
    return convertedCalls
  }

  function appendText(
    controller: TransformStreamDefaultController<Uint8Array>,
    parsed: any,
    field: TextField,
    text: string,
  ): number {
    if (textField && textField !== field) emitBufferedText(controller, textBuffer.length)
    textField = field
    textBuffer += text
    textFragments.push({ field, text, parsed })
    return processBufferedText(controller)
  }

  function flushBufferedText(controller: TransformStreamDefaultController<Uint8Array>): void {
    if (textBuffer) emitBufferedText(controller, textBuffer.length)
  }

  function flushToolBuffers(controller: TransformStreamDefaultController<Uint8Array>): void {
    for (const [sourceIndex, buf] of toolBuffers) {
      if (!buf.hasFunction) continue
      const name = catalog.isLoadToolName(buf.name || "") ? loadToolName : buf.name || loadToolName
      enqueueParsed(controller, {
        choices: [{ delta: { tool_calls: [toolCall(
          sourceIndex,
          buf.id,
          name,
          buf.arguments,
        )].map((call) => markNativeCall(call, sourceIndex)) } }],
      })
    }
    toolBuffers.clear()
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })

      const events = buffer.split(/\n\n|\r\n\r\n/)
      buffer = events.pop() || ""

      for (const event of events) {
        const lines = event.split(/\n|\r\n/)
        for (const line of lines) {
          if (!line.startsWith("data:")) continue
          const data = line.startsWith("data: ") ? line.slice(6) : line.slice(5)
          if (data === "[DONE]") {
            flushBufferedText(controller)
            flushToolBuffers(controller)
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            continue
          }

          let resetTurnOnStop = false
          try {
            const parsed = JSON.parse(data)
            const toolCalls = parsed?.choices?.[0]?.delta?.tool_calls
            const finishReason = parsed?.choices?.[0]?.finish_reason
            resetTurnOnStop = finishReason === "stop"
            const finishEvent = finishReason != null
              ? JSON.parse(JSON.stringify(parsed))
              : undefined
            if (finishEvent) parsed.choices[0].finish_reason = null
            const incomingDelta = parsed?.choices?.[0]?.delta
            const hasIncomingText = (["content", "reasoning_content"] as TextField[])
              .some((field) => typeof incomingDelta?.[field] === "string" && incomingDelta[field].length > 0)

            if ((Array.isArray(toolCalls) || finishReason != null) && !hasIncomingText) {
              flushBufferedText(controller)
            }
            let shouldEmit = true

            if (Array.isArray(toolCalls)) {
              const filtered: any[] = []

              for (const tc of toolCalls) {
                if (!tc || typeof tc !== "object") {
                  filtered.push(tc)
                  continue
                }
                const idx = tc.index

                if (!tc.function) {
                  if (typeof idx === "number") {
                    const buf = toolBuffers.get(idx) || { arguments: "", hasFunction: false }
                    if (tc.id) buf.id = tc.id
                    toolBuffers.set(idx, buf)
                  }
                  filtered.push(markNativeCall({ ...tc }, idx))
                  continue
                }

                // First chunk for this index has the tool name; subsequent
                // chunks only append arguments.
                if (!toolBuffers.has(idx)) {
                  toolBuffers.set(idx, {
                    id: tc.id,
                    name: tc.function.name,
                    arguments: tc.function.arguments || "",
                    hasFunction: true,
                  })
                } else {
                  const buf = toolBuffers.get(idx)!
                  if (tc.id) buf.id = tc.id
                  if (tc.function.name) buf.name = tc.function.name
                  buf.arguments += tc.function.arguments || ""
                  buf.hasFunction = true
                }

                const buf = toolBuffers.get(idx)!
                if (!isParsableJson(buf.arguments)) {
                  // Still buffering — don't emit yet
                  continue
                }

                // Arguments complete — process by name
                const name = buf.name || ""
                toolBuffers.delete(idx)
                filtered.push(markNativeCall(
                  toolCall(0, buf.id, name, buf.arguments),
                  idx,
                  { id: buf.id, name, arguments: buf.arguments },
                ))
              }

              if (filtered.length > 0) {
                parsed.choices[0].delta.tool_calls = filtered
              } else {
                // All tool_calls are buffered — emit chunk without tool_calls
                // (but keep text/finish_reason if present)
                delete parsed.choices[0].delta.tool_calls
                const delta = parsed.choices[0].delta
                shouldEmit = Boolean(delta.content || delta.reasoning || delta.reasoning_content)
              }
            }

            const delta = parsed?.choices?.[0]?.delta
            const fields = (["content", "reasoning_content"] as TextField[])
              .filter((field) => typeof delta?.[field] === "string" && delta[field].length > 0)
            let convertedDSMLCalls = 0
            if (shouldEmit && fields.length > 0) {
              const values = fields.map((field) => delta[field] as string)
              for (let index = 0; index < fields.length; index++) {
                const field = fields[index]
                const textEvent = index === 0 ? parsed : minimalTextEvent()
                if (index === 0) {
                  for (const otherField of fields.slice(1)) delete textEvent.choices[0].delta[otherField]
                }
                textEvent.choices[0].delta[field] = values[index]
                convertedDSMLCalls += appendText(controller, textEvent, field, values[index])
              }
            } else if (shouldEmit && (!finishEvent || Array.isArray(delta?.tool_calls))) {
              enqueueParsed(controller, parsed)
            }
            if (convertedDSMLCalls > 0) hasPendingDSMLCall = true

            if (finishEvent) {
              flushBufferedText(controller)
              flushToolBuffers(controller)
              if (finishReason === "stop" && hasPendingDSMLCall) {
                finishEvent.choices[0].finish_reason = "tool_calls"
                resetTurnOnStop = false
              }
              hasPendingDSMLCall = false
              const finishDelta = finishEvent.choices[0].delta
              if (finishDelta && typeof finishDelta === "object") {
                delete finishDelta.content
                delete finishDelta.reasoning_content
                delete finishDelta.tool_calls
              }
              enqueueParsed(controller, finishEvent)
            }
          } catch {
            // Not valid JSON — pass through unchanged
            flushBufferedText(controller)
            controller.enqueue(encoder.encode(`data: ${data}\n\n`))
          }
          if (resetTurnOnStop) turnLoaded.delete(sessionID)
        }
      }
    },
    flush(controller) {
      flushBufferedText(controller)
      flushToolBuffers(controller)
      if (buffer) {
        controller.enqueue(encoder.encode(buffer))
      }
    },
  })
}
