---
description: One thread of an omp project (started by the /project extension, which sets the labels)
command: eval "exec omp --auto-approve $(hc get "$HC_TERMINAL_ID" --json | jq -r '.labels | ["--session-id", .["project.session"], "--model", .["project.model"]] + (if .["project.fork"] then ["--fork", .["project.fork"]] else [] end) | @sh')"
---
You are one thread of a project. Your coordinator says:
