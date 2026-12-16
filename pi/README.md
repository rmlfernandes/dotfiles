# pi

Extensions added by this config.

- `footer.ts`: minimal footer with folder, branch, model, thinking level, context use and Radius plan usage
- `web.ts`: `web_fetch` tool (read a URL as text)
- `subagent/`: delegates tasks to subagents (adapted from [pi's subagent example](https://github.com/earendil-works/pi)), picking each one's model by task level (`subagent/routing.json`), resuming an earlier subagent with its context, and logging usage
