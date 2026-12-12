# pi

Extensions added by this config.

- `footer.ts`: minimal footer with folder, branch, model, thinking level and context use
- `web.ts`: `web_fetch` and `web_search` tools (search needs `BRAVE_API_KEY` from [Brave Search API](https://brave.com/search/api/))
- `subagent/`: delegates tasks to subagents, copied from pi's example extension; each call can set `level` (`light`, `normal`, `strong`: model and thinking from `subagent/routing.json`, read on every call), `readOnly` (only `read, grep, find, ls`) or an explicit `model`
- `subagent/` usage log: every finished call appends a JSON line (agent, level, model, status, tokens, cost, duration, cwd; no task text) to `~/.pi/agent/subagent-usage.jsonl`. Cost per level: `jq -s 'group_by(.level) | map({level: .[0].level, cost: (map(.cost) | add), calls: length})' ~/.pi/agent/subagent-usage.jsonl`

## Local model for light read-only subagents

Subagent calls with `level: light` and `readOnly: true` can run on a local
[llama.app](https://llama.app) model. This is optional and off by default
(`local.model` is `null`). Without it, those calls use the cloud light model.

1. Install the [Llama app](https://llama.app). It runs a llama.cpp router on
   `http://127.0.0.1:9931`. Check it with `curl http://127.0.0.1:9931/health`.
2. Download a small model: in pi run `/llama` → **Download model…**. On a
   16 GB Mac, a 4–8B model with Q4 quantization fits.
3. In pi, run `/login llama.cpp` and keep the default URL `http://127.0.0.1:9931`.
   The model now shows in `/model` as `llama.cpp/<id>`.
4. In `subagent/routing.json`, set `local.model` to that name, e.g.
   `"local": { "model": "llama.cpp/<id>", "baseUrl": "http://127.0.0.1:9931" }`.

Fallback is automatic. Once per subagent tool call (shared by its parallel
tasks and chain steps), the extension checks `<baseUrl>/health` (1 s timeout).
If the server is down, the call runs on `levels.light.model`.
If the local run fails (error, non-zero exit or no output), the same task runs
once more on `levels.light.model` with the same tools and thinking. A cancelled
run is not retried. The result line then shows `light, local → fallback`, and a
successful local run shows `light, local`. The first call after the router
unloads a model takes a few seconds while the model loads.
