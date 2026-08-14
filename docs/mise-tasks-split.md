# Plan: move task bodies into `mise-tasks/`

Working plan for a separate session. Delete this file when the work lands.

## Goal

`mise.toml` is ~900 lines doing three jobs, and roughly 500 of them are shell
embedded as TOML strings. Move every task body into `mise-tasks/` as a real
executable script. `mise*.toml` is left holding declarations only.

This is organisation, not capability. No behaviour should change. The three
layers stay where they are — `[bootstrap.packages]` + `Brewfile` for packages,
`[tools]` + `[env]` for tooling, `[dotfiles]` for config.

## Why it is worth doing

- Editor syntax highlighting and native `shellcheck` on every body.
- **File tasks are not Tera-templated.** TOML task bodies are, which is why
  `check:fmt` accumulates into a string rather than an array — a bash array
  length puts `{` immediately before `#`, which Tera reads as an unterminated
  comment. That workaround and its comment can go.
- The four Python heredocs become real `.py`-shebanged files.
- `check:shell` stops extracting task bodies out of TOML. It keeps the
  extractor for `[bootstrap.hooks.*]` only, which stay inline.

## Verify these three things first

Each is load-bearing and none is confirmed. Resolve all three before writing
any files.

**1. Where are file tasks discovered from, given the global config is a
symlink?**

Default search paths are relative to the *config root*. For the global config
that appears to be `$HOME`, not `~/.dotfiles` — `check:tasks` already unsets
`MISE_CONFIG_ROOT` with the note that "a nested mise inherits it as `$HOME`".
If so, `~/.dotfiles/mise-tasks/` is invisible when the shell is outside the
repo.

```bash
mise config get task_config 2>/dev/null
cd ~ && mise tasks --json | head -20      # what does Source say?
```

**2. Does `[task_config] includes` accept an absolute or `~/` path?**

If it does, this is the fix for (1) and the plan is straightforward:

```toml
[task_config]
includes = ["~/.dotfiles/mise-tasks"]
```

Note `includes` **replaces** the default search paths rather than extending
them. Test with a throwaway task before committing to it.

**3. Does a `#!/usr/bin/env pwsh` file task work on Windows?**

`windows_default_file_shell_args` defaults to `cmd /c`. `setup:windows` is the
only pwsh task. If the shebang is not honoured, leave that one task in
`mise.windows.toml` as TOML and say so in a comment.

If (2) fails, the fallback is `[dotfiles]` linking `~/.config/mise/tasks` →
`~/.dotfiles/mise-tasks`, which is already a default search path. Prefer
`includes` if it works: one less symlink, and it does not depend on
`[dotfiles]` having run.

## The design decision this forces

**The `setup:*` glob loses its OS filter.** Today the fan-out "matches only the
tasks this platform loaded", because `setup:arch` only exists when
`mise.linux.toml` is loaded. File tasks live in one directory and are
discovered on every OS, so on Windows the glob would match `setup:arch`,
`setup:debian` and the rest.

Replace the glob with an explicit `depends` list per OS. Keep `[tasks.bootstrap]`
in `mise.toml` naming only the cross-platform tasks, and have each
`mise.<os>.toml` add its own:

```toml
# mise.linux.toml
[tasks."setup:linux"]
depends = ["setup:arch", "setup:debian", "setup:fedora", "setup:docker",
           "setup:wsl", "setup:gtk", "setup:gnome", "setup:cosmic", "setup:dev"]
```

More typing, but the OS scoping becomes visible instead of emergent. Every
`setup:*` body already self-guards (`command -v pacman || exit 0`), so a task
that runs on the wrong OS is a no-op, not a failure — the explicit list is
belt and braces.

`check:*` has no such problem. Every check is meant to run everywhere, and
`check:dconf` already exits 0 with no glib schemas.

## Inventory

Twenty-two tasks. Sixteen move, six stay as TOML because they are pure
`depends` declarations with no body.

| Task | From | To | Interpreter |
|---|---|---|---|
| `bootstrap` | mise.toml | stays TOML | — |
| `check` | mise.toml | stays TOML | — |
| `dev:ssh-keys` | mise.toml | `mise-tasks/dev/ssh-keys` | bash |
| `dev:remotes` | mise.toml | `mise-tasks/dev/remotes` | bash |
| `dev:agents` | mise.toml | `mise-tasks/dev/agents` | bash |
| `dev:worktree-cli` | mise.toml | `mise-tasks/dev/worktree-cli` | bash |
| `check:tasks` | mise.toml | `mise-tasks/check/tasks` | bash |
| `check:shell` | mise.toml | `mise-tasks/check/shell` | bash |
| `check:config` | mise.toml | `mise-tasks/check/config` | **python3** |
| `check:fmt` | mise.toml | `mise-tasks/check/fmt` | bash |
| `check:packages` | mise.toml | `mise-tasks/check/packages` | **python3** |
| `check:comments` | mise.toml | `mise-tasks/check/comments` | **python3** |
| `check:dconf` | mise.linux.toml | `mise-tasks/check/dconf` | **python3** |
| `setup:arch` | mise.linux.toml | `mise-tasks/setup/arch` | bash |
| `setup:debian` | mise.linux.toml | `mise-tasks/setup/debian` | bash |
| `setup:fedora` | mise.linux.toml | `mise-tasks/setup/fedora` | bash |
| `setup:docker` | mise.linux.toml | `mise-tasks/setup/docker` | bash |
| `setup:wsl` | mise.linux.toml | `mise-tasks/setup/wsl` | bash |
| `setup:gtk` | mise.linux.toml | `mise-tasks/setup/gtk` | bash |
| `setup:gnome` | mise.linux.toml | `mise-tasks/setup/gnome` | bash |
| `setup:cosmic` | mise.linux.toml | `mise-tasks/setup/cosmic` | bash |
| `setup:dev` | mise.linux.toml, mise.macos.toml | stays TOML, both files | — |
| `setup:macos` | mise.macos.toml | `mise-tasks/setup/macos` | bash |
| `setup:windows` | mise.windows.toml | `mise-tasks/setup/windows` or stays | pwsh — see (3) |

Notes on specific tasks:

- **`setup:cosmic`** uses `find -printf` and `< <(…)` process substitution.
  Needs a `bash` shebang, not `sh`.
- **The four Python tasks** currently open with a `command -v python3` guard, a
  `cd`, and a heredoc. With `#!/usr/bin/env python3` all three disappear. Take
  the repo root from `os.environ["HOME"]` as they do now, or better, from
  `MISE_CONFIG_ROOT` if (1) resolves usefully.
- **`setup:*` tasks with no `shell` key** currently run under `sh`. Give them a
  `bash` shebang and re-run shellcheck as `-s bash`; several already use
  bashisms that `sh` tolerated by accident.
- **`[bootstrap.hooks.*]` are not tasks** and stay inline in
  `mise.linux.toml` and `mise.macos.toml`. `pre-packages` on Linux is ~180
  lines and is the largest remaining embedded body. Out of scope here; worth
  its own ticket.

## Mechanics

- The file **must be executable** or mise will not see it. `chmod +x`.
- Sub-directories become `:` prefixes. `mise-tasks/check/shell` → `check:shell`.
- A file named `_default` in a directory takes the directory's own name.
- Config keys become `#MISE` comments, each line valid TOML:

```bash
#!/usr/bin/env bash
#MISE description="Syntax-check every shell this repo runs"
#MISE depends=["some:other:task"]
```

- `# MISE` with a space is **deliberately ignored**, so a reformatter cannot
  silently turn a comment into configuration. Use `#MISE` or `# [MISE]`.
- Use `//MISE` in JS/TS. Python and shell both use `#MISE`.
- Descriptions must survive the move — `mise tasks` output is the only index
  these have.

## Steps

1. **Verify the three unknowns.** Record the answers in this file as you go.
2. **Scaffold.** Create `mise-tasks/{check,dev,setup}/`. Add whichever of
   `[task_config] includes` or the `[dotfiles]` symlink resolved (1). Move one
   task — `check:fmt` is a good canary, it is short and self-contained. Confirm
   `mise tasks` lists it with its description and `mise run check:fmt` passes.
3. **Move the shell tasks.** Twelve of them. Body verbatim, add shebang and
   `#MISE description`, `chmod +x`, delete the TOML block. Comments move with
   the body — they are the reason each guard exists.
4. **Convert the four Python tasks.** Drop the bash wrapper, heredoc and
   `command -v python3` guard.
5. **Replace the `setup:*` glob** with explicit per-OS `depends` lists.
6. **Rewrite `check:shell`.** Three passes now: `zsh -n` on the zsh files,
   `bash -n` + `shellcheck` on `bootstrap.sh` and `mise-tasks/**`, and the
   existing TOML extractor reduced to `[bootstrap.hooks.*]` only.
7. **Fix `check:comments`.** `BY_NAME`/`BY_EXT` are keyed on filename and
   extension; the new task files are extensionless. Match on the shebang, or
   add `mise-tasks/` to the name map.
8. **Simplify `check:fmt`.** Remove the string-accumulator workaround and its
   comment now that no body is Tera-templated.
9. **Update `check:config`.** It asserts `[tasks.bootstrap]` is defined exactly
   once in `mise.toml`. Still true. Add an assertion that every file in
   `mise-tasks/` is executable and carries a `#MISE description` — that is the
   new failure mode, and it is silent.

## Verification

`mise run check` on macOS, plus:

```bash
mise tasks                    # every task still listed, with its description
mise tasks validate
cd ~ && mise run check        # the config-root question from (1), for real
mise run bootstrap --dry-run
```

CI runs `check` with `--skip-tools`, so the Python tasks must work under a
system `python3`. They do today; keep it that way.

Linux and Windows need a real box or a container. `setup:*` bodies are not
exercised by `check`, so a move that breaks one will not be caught by the gate
— read those diffs carefully.

## Docs to update

- `docs/agents/verification.md` — the `check:shell` row and the two traps about
  reading embedded bodies out of TOML. The table's structure survives.
- `docs/agents/coding-standards.md` — wherever it describes where a task body
  lives.
- `AGENTS.md` routing — add `mise-tasks/` if the routing list names locations.
- New ADR: task bodies are files, not TOML strings. Supersedes nothing; record
  the `setup:*` glob trade specifically, because losing the OS filter is the
  non-obvious cost and a future reader will want the reasoning.
- Unrelated but worth fixing while in `docs/adr/`: `0011` is used twice —
  `0011-homebrew-owns-macos-packages.md` and `0011-the-lockfile-is-per-machine.md`.

## Out of scope

- Moving `[bootstrap.hooks.pre-packages]` out of TOML. Separate ticket.
- Splitting `mise.toml` into per-layer config files. Do this first and see
  whether it is still needed — file tasks alone remove ~500 lines.
- Anything chezmoi. That evaluation concluded the confusion was organisational,
  not a mise capability gap. Revisit only if mise's bootstrap surface causes a
  fourth ADR-worthy bug.
