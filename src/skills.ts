/**
 * Skill find/resource tools - OpenCode 2 port.
 *
 * OpenCode 2 already lazy-loads skills natively (only id/name/description are
 * advertised; the model loads content through the `skill` tool), so this port
 * keeps only the two capabilities from zenobi-us/opencode-skillful that V2
 * does not provide out of the box:
 *   - skill_find:      search over the skill registry with search-string syntax
 *   - skill_resource:  read a file that lives inside a skill directory
 *
 * These tools are registered through ctx.tool.transform and are always passed
 * through the lazy strip (they belong to the passthrough set).
 */
import { promises as fs } from "node:fs"
import path from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"

export interface SkillToolsOptions {
  /** Master switch. Default true. */
  enabled: boolean
}

/** Names of the tools this module registers (used for the passthrough set). */
export const SKILL_TOOL_NAMES = ["skill_find", "skill_resource"] as const

/**
 * Tokens from a search-string query. Positive text segments (quoted phrases
 * preserved as single tokens) plus flattened field values (e.g. `topic:x`
 * contributes "x"). Negated terms and excludes are dropped — this is a
 * relevance filter, not a strict query engine.
 */
async function tokensOf(query: string): Promise<string[]> {
  const tokens: string[] = []
  try {
    const { parse } = await import("search-string")
    const parsed: any = parse(query)
    for (const segment of parsed.getTextSegments?.() || []) {
      if (typeof segment?.text === "string" && segment.text && !segment.negated) tokens.push(segment.text)
    }
    const pq: any = parsed.getParsedQuery?.() || {}
    for (const [keyword, values] of Object.entries(pq)) {
      if (keyword === "exclude" || !Array.isArray(values)) continue
      tokens.push(...values.filter((v: unknown): v is string => typeof v === "string"))
    }
  } catch {
    // search-string missing/misbehaving — fall back to plain tokenization
  }
  if (tokens.length === 0) {
    tokens.push(...query.replace(/["']/g, " ").split(/\s+/).filter(Boolean))
  }
  return tokens.map((t) => t.toLowerCase())
}

export function registerSkillTools(ctx: Context, options: SkillToolsOptions): void {
  if (!options.enabled) return

  const findInRegistry = async (): Promise<Array<{ id: string; name: string; description: string; path: string }>> => {
    const { data } = await ctx.skill.list()
    return data.map((s) => ({
      id: s.id || "",
      name: s.name || s.id || "",
      description: s.description || "",
      path: s.path || "",
    }))
  }

  ctx.tool.transform((editor) => {
    editor.add({
      name: "skill_find",
      description: [
        "Search the skill registry without loading any skill.",
        "Accepts search-string syntax (plain words, \"quoted phrases\").",
        "Every token must match the skill's id, name or description.",
        "Returns id, name and description so you can pick one, then load it with the `skill` tool.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query (search-string syntax)" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (input: any) => {
        const query = typeof input?.query === "string" ? input.query : ""
        if (!query.trim()) return { content: "Empty query. Provide words to search for." }
        const tokens = await tokensOf(query)
        const all = await findInRegistry()
        const matches = all.filter((s) => {
          const haystack = `${s.id} ${s.name} ${s.description}`.toLowerCase()
          return tokens.every((t) => haystack.includes(t))
        })
        if (matches.length === 0) {
          return { content: `No skills match "${query}". Registered skills: ${all.map((s) => s.name).join(", ") || "none"}` }
        }
        const lines = matches.map((s) => `- ${s.id}\n  name: ${s.name}\n  description: ${s.description}`)
        return { title: `${matches.length} skill(s) found`, content: lines.join("\n") }
      },
    })

    editor.add({
      name: "skill_resource",
      description: [
        "Read a file that lives inside a skill's directory (scripts, templates, data files referenced by the skill).",
        "The path is relative to the skill's directory; escaping it (..) is rejected.",
        "Use `skill_find` or the `skill` tool first to locate the skill and its documented resources.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          skill: { type: "string", description: "Skill id or name" },
          path: { type: "string", description: "File path relative to the skill directory" },
        },
        required: ["skill", "path"],
        additionalProperties: false,
      },
      execute: async (input: any) => {
        const skillId = typeof input?.skill === "string" ? input.skill : ""
        const rel = typeof input?.path === "string" ? input.path : ""
        if (!skillId || !rel) return { content: "Both 'skill' and 'path' are required." }

        const { data } = await ctx.skill.list()
        const info = data.find((s) => (s.id === skillId || s.name === skillId))
        if (!info?.path) {
          return { content: `Skill "${skillId}" not found. Use skill_find to list skills.` }
        }

        // Skill path may point at the directory or at SKILL.md itself.
        let dir = info.path as string
        try {
          const stat = await fs.stat(dir)
          if (stat.isFile()) dir = path.dirname(dir)
        } catch {
          return { content: `Skill path "${info.path}" is not accessible.` }
        }

        const root = path.resolve(dir)
        const target = path.resolve(dir, rel)
        if (target !== root && !target.startsWith(root + path.sep)) {
          return { content: "Rejected: path escapes the skill directory." }
        }

        try {
          const stat = await fs.stat(target)
          if (stat.isDirectory()) return { content: `"${rel}" is a directory. Point at a file.` }
          if (stat.size > 512 * 1024) return { content: `"${rel}" is larger than 512 KiB. Not shown.` }
          const content = await fs.readFile(target, "utf8")
          return { title: rel, content }
        } catch {
          return { content: `File not found: ${rel} (inside ${skillId}).` }
        }
      },
    })
  })
}
