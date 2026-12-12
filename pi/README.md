# pi

Extensions added by this config.

- `footer.ts`: minimal footer with folder, branch, model, thinking level and context use
- `web.ts`: `web_fetch` and `web_search` tools (search needs `BRAVE_API_KEY` from [Brave Search API](https://brave.com/search/api/))
- `subagent/`: delegates tasks to subagents, copied from pi's example extension; each call can set `level` (`light`, `normal`, `strong`: model and thinking from `subagent/routing.json`, read on every call), `readOnly` (only `read, grep, find, ls`) or an explicit `model`; every finished call appends a JSON line (agent, level, model, status, tokens, cost, duration, cwd; no task text) to `~/.pi/agent/subagent-usage.jsonl`, e.g. cost per level: `jq -s 'group_by(.level) | map({level: .[0].level, cost: (map(.cost) | add), calls: length})' ~/.pi/agent/subagent-usage.jsonl`
