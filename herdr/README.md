# Over9k patches

Local changes to [Over9k](https://github.com/herunan/herdr-over9k), the sidebar
mods for the Herdr desktop app. Over9k itself is not in this repo, only one
patch per changed mod. `over9k/BASE` is the upstream commit they were made from.

## After an Over9k update

```bash
mise run setup:over9k
```

`+` was patched, `.` already was, `!` no longer fits and was left as it is, with
the lines that clash. Each mod is patched whole or not at all. Herdr picks the
change up at once; `herdr-app status` lists any errors.

For a `!`, make that change by hand in `~/.config/herdr-app/mods/`, then save.

## After editing the mods

```bash
herdr/over9k.sh save            # same Over9k version as BASE
herdr/over9k.sh save <commit>   # after an update: the full upstream commit now installed
```

This rewrites every patch from the installed mods. Apply all patches first: a
change that is not installed is dropped from the patches.

## What they change

| mod | change |
|---|---|
| `over9k` | omp project threads as a tree under their coordinator, with a count chip and `review` / `blocked` / `failed` |
| | model, effort and context for Codex (`codex-info.py`) and omp (`omp-info.py`) |
| | Claude's context counted to its 400K compaction point; subagents show a percentage |
| `over9k-chat` | the same Claude context count |
| `over9k-usage` | live Claude, Codex and Google AI Ultra limits from `omp usage` |
| `over9k` and seven others | `agent-name.js`: names Codex and omp sessions by their task |

The thread tree needs the labels set by `home/.omp/agent/extensions/projects`.
