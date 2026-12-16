# opencode-lazy

One merged OpenCode 2 plugin that cuts context waste from tool and skill definitions.

Merged from two V1 plugins and ported to the OpenCode 2 plugin API:

- **[opencode-lazy-loading](https://github.com/omarwaly-ai/opencode-lazy-loading)** (MIT) — lazy tool loading
- **[opencode-skillful](https://github.com/zenobi-us/opencode-skillful)** (MIT) — skill search/read tools

## What it does

### Lazy tools (`load_tool` gateway)

Without the plugin, every LLM request carries the full definition (description + JSON schema) of
every registered tool — built-ins, MCP servers, other plugins. With dozens of tools that is many
thousands of tokens per request.

With the plugin:

1. Every tool definition is stripped from the request body. The LLM sees only one tool: `load_tool`.
2. `load_tool`'s description carries a short pointer list (name + one-line description) of everything available.
3. `load_tool({name: "X"})` returns the real tool's full description + parameter schema.
4. The model calls the real tool on its next turn. `load_tool({name: "X", args: {...}})` also works
   as a one-shot execute call — it is rewritten to `X(args)` in the SSE stream before OpenCode
   dispatches it.
5. Prior turns' `load_tool` calls and results are removed from the message history, so the loaded
   instructions do not pile up in context.

Enforcement is mechanical, not prompt-based: a tool not in the request's tool array cannot be called.
MCP tools are captured from the request body and stay directly callable.

### Skill tools

OpenCode 2 already lazy-loads skill content natively (only id, name and description are advertised;
the model loads the body with the `skill` tool). This plugin adds the two pieces that are still
missing, ported from opencode-skillful:

- `skill_find` — search the skill registry with search-string syntax (`skill_find({query})`), without loading any skill.
- `skill_resource` — safely read a file inside a skill's directory (`skill_resource({skill, path})`). Path escapes (`..`) are rejected.

The skillful loader itself (prompt renderers, message injection) is **not** ported: V2 native skills
make it redundant.

## Install

Add to your `opencode.jsonc` plugins:

```jsonc
{
  "plugins": ["opencode-lazy"]
}
```

Once published you can also install from git:

```jsonc
{ "plugins": ["github:sleroy/opencode-lazy"] }
```

## Configuration (plugin options)

```jsonc
{
  "plugins": [
    {
      "package": "opencode-lazy",
      "options": {
        "lazyTools": true,     // strip tools behind the load_tool gateway (default true)
        "lazySkills": true,    // register skill_find / skill_resource (default true)
        "passthrough": ["todo_write"]  // tool names that stay visible in every request
      }
    }
  ]
}
```

`skill_find` and `skill_resource` are always passed through the strip when `lazySkills` is on.

## Known limits

- Provider detection matches OpenAI-compatible (`/chat/completions`) and Anthropic
  (`/v1/messages`) endpoints plus common provider domains (OpenRouter, DeepSeek, Anthropic,
  OpenAI). A provider on a custom domain that does not use these paths is not intercepted —
  tools stay fully visible there (fail-open, never broken).
- WebSocket-native providers bypass HTTP entirely, same as upstream V1.
- The `passthrough` option plus the gateway keeps working with OpenCode's permission system:
  tool calls still go through OpenCode's own dispatch.

## Credits

Built on the work of two MIT-licensed projects; see LICENSE for the combined notice.

---

## Author

Maintained by [Sylvain Leroy](https://sylvainleroy.com/). More articles on AWS migration, Java modernization and AI agents on the [blog](https://sylvainleroy.com/).
