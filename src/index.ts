/**
 * opencode-lazy — merged OpenCode 2 plugin.
 *
 * Combines two V1 plugins, ported to the OpenCode 2 plugin API:
 *   - Tool lazy-loading, from omarwaly-ai/opencode-lazy-loading (MIT):
 *     every tool definition is stripped from LLM requests and replaced by a
 *     `load_tool` gateway; execute-mode gateway calls are rewritten back to
 *     the real tool in the SSE stream.
 *   - Skill search/read tools, from zenobi-us/opencode-skillful (MIT):
 *     `skill_find` and `skill_resource`. OpenCode 2 lazy-loads skill content
 *     natively, so the skillful loader itself is not needed.
 */
import { Plugin as SDK } from "@opencode/plugin"
import { registerLazyTools, wrapFetch } from "./lazy-tools.js"
import { registerSkillTools, SKILL_TOOL_NAMES } from "./skills.js"

export interface LazyOptions {
  /** Strip tools behind the load_tool gateway. Default: true. */
  lazyTools?: boolean
  /** Register skill_find / skill_resource. Default: true. */
  lazySkills?: boolean
  /** Tool names that must stay visible in every request (never stripped). */
  passthrough?: string[]
}

const plugin: SDK.Plugin = {
  id: "opencode-lazy",
  async setup(ctx: SDK.Context) {
    const options: LazyOptions = (ctx.options as any) || {}
    const lazyTools = options.lazyTools !== false
    const lazySkills = options.lazySkills !== false

    if (lazySkills) {
      // Skill tools must survive the lazy strip.
      registerSkillTools(ctx, { enabled: true })
    }

    if (lazyTools) {
      registerLazyTools(ctx, {
        enabled: true,
        passthrough: [...(options.passthrough || []), ...(lazySkills ? SKILL_TOOL_NAMES : [])],
      })
      wrapFetch()
    }
  },
}

export default SDK.define(plugin)
