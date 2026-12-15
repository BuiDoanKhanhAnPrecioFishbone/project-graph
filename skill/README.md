# Project Graph skill

Install the skill in four parts:

1. Copy or link `skill/` to `~/.claude/skills/project-graph/`.
2. Add the Stop hook to `.claude/settings.json`:

   ```json
   {
     "hooks": {
       "Stop": [
         {
           "hooks": [
             {
               "type": "command",
               "command": "node <project-graph>/bin/pg.mjs hook stop",
               "timeout": 120
             }
           ]
         }
       ]
     }
   }
   ```

   Each `Stop` entry holds a `hooks` array; a command placed directly in `Stop` is not run. Keep `timeout` (seconds)
   above `hook.timeoutSeconds` (default 90), so the check gives up and lets the agent stop before Claude Code kills it.

3. Put the CLI on `PATH` with `npm link`, or run `node <project-graph>/bin/pg.mjs`.
4. Turn it off by removing the skill link and the Stop hook entry.

The hook reads only the hook JSON on stdin. It checks a repository with `.graph/`, blocks on configured warnings or violations, and never blocks on malformed input or a tool error. Set `hook.stop` to `"violations"` to block only exit 3 results, and set `hook.timeoutSeconds` to change the default 90-second limit.
