// Smoke test: strip.ts + sse.ts + catalog.ts pure logic (no opencode needed).
import { setBuiltin, setDirect, reset } from "../src/catalog.js"
import { stripBody } from "../src/strip.js"
import { createSSETransform } from "../src/sse.js"

// Seed catalog as the transform would.
setBuiltin("greet", { description: "Say hello to someone", input: { type: "object", properties: { who: { type: "string" } } } })
setBuiltin("sum", { description: "Add two numbers", input: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } })
setDirect("mcp__fs__read_file", { description: "Read a file", input: undefined })

// --- 1. stripBody: keeps only load_tool, captures unseen tool ---
const body = {
  tools: [
    { function: { name: "greet", description: "Say hello", parameters: { type: "object" } } },
    { function: { name: "mcp__fs__read_file", description: "Read a file", parameters: { type: "object" } } },
    { function: { name: "load_tool", description: "gateway" } },
  ],
  messages: [
    { role: "user", content: "hi" },
    { role: "assistant", tool_calls: [{ id: "c1", function: { name: "load_tool", arguments: '{"name":"greet"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "greet instructions" },
    { role: "assistant", tool_calls: [], content: "ok" },
    { role: "user", content: "now greet bob" },
  ],
}
const r1 = stripBody(body)
console.log("strip changed:", r1.changed, "gateway:", r1.gatewayName)
console.log("tools left:", body.tools.map((t: any) => t.function.name))
console.log("messages left:", body.messages.map((m: any) => m.role + (m.tool_calls?.length ? "+calls" : "")))
console.log("pointer list in description:", body.tools[0].function.description.includes("greet"))

// --- 2. SSE transform: execute-mode rewrite + load-mode passthrough ---
async function sseTest() {
  const chunks: string[] = []
  const stream = createSSETransform("sess-1", "load_tool")
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const readAll = (async () => {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(new TextDecoder().decode(value))
    }
  })()
  const sse = (obj: any) => `data: ${JSON.stringify(obj)}\n\n`

  // Execute mode: load_tool(name=sum, args) → rewritten to sum(...)
  await writer.write(encoder(sse({
    choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "load_tool", arguments: "" } }] } }],
  })))
  await writer.write(encoder(sse({
    choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"name":"sum","args":{"a":1,"b":2}}' } }] } }],
  })))
  // Load mode: load_tool(name=greet) → passes through as load_tool
  await writer.write(encoder(sse({
    choices: [{ delta: { tool_calls: [{ index: 1, id: "t2", type: "function", function: { name: "load_tool", arguments: '{"name":"greet"}' } }] } }],
  })))
  // Text after tools (turn continues), then stop → turn map cleared
  await writer.write(encoder(sse({ choices: [{ delta: { content: "doing it" }, finish_reason: null } ] })))
  await writer.write(encoder(sse({ choices: [{ delta: {}, finish_reason: "stop" }] })))
  await writer.write(encoder("data: [DONE]\n\n"))
  await writer.close()
  await readAll
  const out = chunks.join("")
  console.log("--- SSE output ---")
  console.log(out)
}
function encoder(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}
await sseTest()
