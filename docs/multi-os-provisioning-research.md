# Research — the best setup for configuring multiple OS machines

`Evaluating stow, OS-native package managers, developer CLI tool managers, Nix, and mise against this repo's existing mise-owned design` · 8 Aug 2026

## Question

What is the best way to configure several machines across macOS, Debian/Fedora/Arch, Raspberry Pi, WSL and native Windows from one repo, across three concerns — **OS packages**, **config files**, and **developer CLI tools**? Evaluate GNU Stow, OS-native package managers (Homebrew/apt/dnf/pacman/winget), per-language developer tooling, Nix/NixOS, and mise.

Scope: the mechanisms, not this repo's specific package list. Verified against mise `2026.8.2` (macos-arm64, 2026-08-04) and `jdx/mise@bd7d113` (`2026.8.3`).

## Answer

**Nothing available today beats what this repo already does, and the alternatives lose on this repo's specific shape rather than in the abstract.** Only two tools can span all three concerns in one config: Nix and mise. Nix cannot touch native Windows at all — the supported-platform list is Linux and macOS[^1] — so it can never be the single source of truth being evaluated for, and its read-only store is structurally hostile to the self-rewriting configs this repo already handles with `copy`[^2][^3]. Every other candidate covers one concern: Stow is a strict downgrade from `[dotfiles]` (no templating, no copy mode, and tree folding invites foreign writes into the git worktree)[^4]; chezmoi is the only serious dotfiles competitor and wins on exactly three things — encryption at rest, first-class password-manager functions, and per-file `modify_` merge scripts[^5][^6][^7]; asdf/proto/Volta are dominated (Volta is unmaintained and its README recommends mise)[^8].

**mise's one architectural weakness is real and worth naming: `[bootstrap.packages]`, `[dotfiles]` and `[bootstrap.repos]` are additive-only, not convergent.** Deleting an entry removes nothing from the machine[^9][^2], and the only prune is Homebrew-only[^10] — and this repo has already ruled that one out (`docs/agents/coding-standards.md`). Nix's generations model is the honest answer to that, at a price this repo should not pay.

## Findings

### The layer map — who can own which concern

| | OS packages | Config files | Dev CLI tools | Native Windows |
|---|---|---|---|---|
| **mise** | yes (9 managers[^11]) | yes (`[dotfiles]`, 4 modes[^2]) | yes | **dotfiles only** — no winget/scoop/choco[^11] |
| **Nix + home-manager + nix-darwin** | yes | yes (store symlinks) | yes | **no**[^1] |
| **Stow / chezmoi / yadm / dotbot** | no | yes | no | chezmoi yes, others no[^4][^5] |
| **Homebrew / apt / dnf / pacman / winget** | yes | no | badly | winget only |
| **asdf / proto / rustup / nvm / …** | no | no | yes | mixed[^12] |

Only mise and Nix span the row. Everything else is a component you would have to compose — and composing three tools reintroduces exactly the per-OS drift the repo's one-branch design exists to kill.

### Config files: mise `[dotfiles]` vs the field

The whole field differs in *what it can do besides symlink*.

| | Templating | Per-OS conditionals | Self-rewriting files | Secrets | Ordering | Windows |
|---|---|---|---|---|---|---|
| **GNU Stow 2.4.1** | none | per-OS package dirs + wrapper script | none | none | none | unsupported in practice `[INFERENCE]` |
| **chezmoi 2.72.0** | Go `text/template` | native | `create_`, `modify_` (stdin→stdout merge)[^5] | age/gpg/git-crypt + `onepassword*`[^6][^7] | documented ASCII order[^5] | first-class (msix, winget)[^13] |
| **yadm** | `##template.<proc>` | `##os/distro/hostname/class`, scored[^14] | none | whole-archive gpg | one bootstrap script | via `uname -o` |
| **dotbot** | none | `if:` shell test per link[^15] | hardlink only | plugins only | task order | needs symlink privilege |
| **mise `[dotfiles]`** | Tera — `os()`/`arch()`/`exec()`[^16] | native | `copy` + `dotfiles add` round-trip[^2] | `exec('op read …')` only[^17] | phase-level only[^18] | symlink→copy, dirs→junction[^2] |

**Stow is a strict downgrade and should not be reconsidered.** Its defining behaviour is *tree folding*: "if Stow can create a single symlink that points to an entire subtree within the package tree, it will choose to do that"[^4]. So a folded `~/.config/nvim` means any process writing `lazy-lock.json` creates it **inside the repository**, untracked and silent — `chkstow --aliens` exists to hunt for exactly that[^4]. It has no copy mode, so `gh`, btop and Karabiner write through the link into the worktree; no templating, so per-OS variation moves into a wrapper shell script; no hooks, ordering, status or unapply. The repo's ADR 0001 already landed here from the other direction.

**chezmoi is the only credible competitor, and the case is narrow.** Its genuine exclusives over mise:

- `modify_` scripts — a per-file transformer receiving the target's *current* contents on stdin[^5]. This is the principled answer to a self-rewriting config: merge your keys into whatever the app wrote. mise's `copy` can only clobber, and `dotfiles add` can only re-capture.
- Encryption at rest — age, git-crypt, gpg, transcrypt, with `chezmoi edit` decrypting transparently[^6].
- `onepassword*` template functions with multi-account resolution[^7].
- `run_once_` / `run_onchange_` with documented `before_`/`after_` ordering[^5].

Against that, mise has two things chezmoi cannot express: the `copy` + `add` round-trip, and **edit entries** — a marker-delimited `block` or an idempotent `line` that owns a *fragment* of a file it does not otherwise manage[^2]. chezmoi needs a `modify_` script for that.

Two mise gaps were verified empirically, not assumed: `{{ secret(name=…) }}` is **not** available in `[dotfiles]` templates on 2026.8.2 — it fails with ``Unknown function `secret` `` and that single failure aborts the whole apply, because `secret()` is registered on a local Tera engine reachable only from `managed_files.rs`, i.e. `[bootstrap.files]`[^17][^19]. And `dotfiles apply` runs `--jobs 8` with no documented order[^19], so inter-file ordering is unreliable `[INFERENCE]`. Neither bites this repo: `os()`, `arch()`, `os_family()`, `exec()` and `{% if %}` all render correctly[^19], and the `exec('op read …')` pattern is already what the `.ssh` entries use.

> **Uncertainty:** the encryption gap is only a gap if private material ever needs to live in the repo. Today it does not — the `.pub` stubs are public by design and the private halves never leave 1Password. If that changes, `age` or `git-crypt` over the repo closes it without touching the dotfiles mechanism.

### OS packages: exactly one of them actually converges

| Tool | Manifest | Installs missing | **Prunes unlisted** | Plan/diff |
|---|---|---|---|---|
| `brew bundle` | Brewfile | yes | **yes** — `cleanup --force`[^20][^21] | `brew bundle check`[^20] |
| `winget import` | JSON | yes | no[^22] | no |
| `winget configure` | YAML/DSC | yes | no — no absence property[^23] | `configure test`[^24] |
| apt / dnf / pacman | **none** | yes | no | no |
| mise `[bootstrap.packages]` | `mise.toml` | yes | brew only[^10] | `bootstrap plan`, `status --missing`[^10][^18] |

**apt, dnf and pacman ship no manifest format at all.** What exists is install-reason bookkeeping people diff by hand: `apt-mark showmanual`[^25], `dnf5 repoquery --userinstalled/--unneeded/--leaves`[^26], `pacman -Qqe` against a checked-in list[^27]. The only Debian tool that both installs *and* prunes to match a keeper file is `debfoster`[^28] — interactive by design, version 2.8-1, with no evidence of unattended fleet use. There is no declarative Linux package layer to migrate to; building one on top of a manifest is precisely what `[bootstrap.packages]` is.

The per-distro residue is irreducible and not a tooling failure. Naming drift is unmappable (Docker is five packages on Debian/Fedora, one on Arch, `moby-engine` in Fedora's own repos). Worse, **repo and GPG-key bootstrapping happens before any manifest is readable** — a package manager can install a package but cannot be told declaratively where to find it. That is why the `pre-packages` hook exists and why it is imperative shell; no candidate here absorbs it.

`winget` deserves a note because it is the one gap in the mise story. `winget configure` (DSC) is the real declarative surface, but `Microsoft.WinGet/Package` exposes only `id`/`source`/`useLatest`/`version` — no `_exist`, unlike `Microsoft.Windows/Registry` — so it asserts presence and never absence[^23]. v3 needs WinGet ≥ 1.11 plus a separate `dscv3` processor, and costs ~23 s startup plus 8–16 s per package[^23]. First-party caveats: EXE installer scope is "not necessarily deterministic", WinGet is a per-user MSIX and "is not supported in the system context", and unattended installs need three distinct flags[^29][^30]. Watch it; do not switch to it. A flat `packages/winget.txt` costs nothing by comparison.

**Homebrew on Linux is disqualified by support tiers, not by architecture.** `arm64_linux` bottles now exist (verified live: `jq` 1.8.2 publishes `arm64_linux`)[^31]. But Tier 1 Linux means Ubuntu-in-standard-support or a Homebrew Docker image and nothing else; Debian/Fedora/Arch land at Tier 2 (glibc 2.13–2.38 pulls in Homebrew's own glibc), ARM32 — the Pi — is Tier 3 with no bottles and no Portable Ruby[^32][^33]. Casks stay macOS-only, so the GUI half never unifies anyway.

> One structural limitation is worth recording: **`[bootstrap.packages]` takes no condition.** That is why the WSL-duplicated GUI apps left the table for imperative `setup:debian` shell behind a WSL probe. A Brewfile *can* express this — Brewfiles are evaluated as Ruby, so `brew "gnupg" if OS.mac?` works[^34] — and the mise table cannot. Splitting the table per distro would not help, because the WSL/not-WSL split is *within* Debian.

### Developer CLI tools: one manager, with native tools owning their sub-models

The cost of per-language installers is *N* of everything — N config files, N PATH mechanisms, N shell hooks, N Windows stories. The sharpest argument is Windows: nvm's own README disclaims native Windows and points at third-party `nvm-windows`/`nodist`/`nvs`, "neither supported nor developed by us"[^12]. A repo pinning Node via `.nvmrc` therefore pins **nothing** on a Windows machine. mise resolves one `mise.toml` on all five targets.

Of the direct peers: Volta is explicitly unmaintained and recommends migrating to mise[^8]; asdf plugins are git repos of arbitrary shell scripts whose plugin API defines no checksum step[^35], and mise states asdf compatibility "is no longer a design goal"[^36]; proto is architecturally credible (Rust + WASM, checksums, Windows) but ships few first-party tools and falls back to asdf plugins for the long tail[^37].

Supply chain ranks **mise > aqua-standalone > asdf**: `mise.lock` carries per-platform checksum, size and URL, with `locked = true` forbidding API calls[^38]; backends are tiered, `npm`/`pipx`/`cargo`/`dotnet` explicitly tier 3, and new asdf/vfox registry entries are *not accepted* "for supply-chain security reasons"[^39]; aqua tools get native cosign/minisign/SLSA/attestation verification, all default `true`[^40]. Standalone aqua, by contrast, documents checksum verification as **disabled by default**[^41].

Where native tooling must stay:

- **rustup** — components, per-target `rust-std`, profiles are rustup-only concepts declared in `rust-toolchain.toml`[^42].
- **uv** — per-project venvs, `requires-python` (which mise never sees), `uv tool install`[^43].
- **corepack** — pins pnpm/yarn via `packageManager` + SHA-224[^44]. **Version-sensitive:** corepack ships with Node "from version 14.19.0 up to (but not including) 25.0.0"[^44] — present in Node 24, **absent from Node 26**. When 26 takes a slot under ADR 0012, corepack becomes an `npm:` backend entry, and `[settings.node] corepack = true` stops meaning anything.
- **dotnet** — verified in source: mise runs Microsoft's official `dotnet-install` script with `--install-dir` into one shared `DOTNET_ROOT`, so side-by-side SDKs and multi-targeting work natively[^45][^46]. But `_parse_idiomatic_file` extracts **only** `global.json`'s `sdk.version`, ignoring `rollForward`, `allowPrerelease` and `paths`[^45] — so `{"version":"8.0.100","rollForward":"latestFeature"}` makes mise chase the literal pin even though the muxer would roll forward at invocation[^47]. And **`dotnet workload` is not modelled at all**: the string appears nowhere in `src/plugins/core/dotnet.rs` or `src/backend/dotnet.rs`; the `dotnet:` backend is purely `dotnet tool install --tool-path` against NuGet[^45][^48]. Workloads install into the shared SDK root and are feature-band-scoped[^49] — undeclared machine state, invisible to `mise.toml`.

Shims-vs-activate: mise documents the tradeoff itself — `[env]` vars load only when a shim is invoked, `cd`/`enter`/`leave`/`watch_files` hooks don't fire, `which` lies, and performance is a wash[^50]. The under-appreciated hazard is **shim fallback**: an unresolvable shim runs the first same-named binary on PATH, so it silently runs the OS `python3` instead of failing. `not_found_system_fallback = false` with `not_found_auto_install = false` makes it error[^50].

### Nix: wins three axes decisively, loses the war

Nix is not one tool but a stack, and conflating the layers is the usual error: **Nix** (package manager, Linux + macOS), **NixOS** (whole-OS, Linux only), **nix-darwin** (macOS system layer, 22 `system.defaults` preference domains[^51]), **home-manager** (`$HOME`, both platforms), **flakes** (pinning and per-host composition).

What it genuinely buys over mise:

1. **Binary-identical closures.** Store objects are immutable by specification[^52]; with `flake.lock` two machines get the same *bytes*, not the same version string. mise pins versions; Nix pins the graph down to libc.
2. **Atomic rollback via generations** — a boot-menu entry per NixOS rebuild[^53], and `darwin-rebuild --rollback/--list-generations/--switch-generation` on macOS[^54]. mise has no equivalent: a bad `mise.toml` plus a bad shell config is debugged live.
3. **Declarative macOS `defaults`** across 22 preference domains[^51], vs shelling out to `defaults write`.
4. **Secrets** — sops-nix ships NixOS, nix-darwin *and* home-manager modules[^55]; agenix is explicit about why the naive approach fails: "All files in the Nix store are readable by any system user"[^56].

The costs, in order of how much they matter here:

- **No Windows.** The manual's supported-platform list is Linux and macOS, full stop[^1]. NixOS-WSL is a Linux NixOS instance *inside* Windows and configures nothing Windows-side — no winget, no registry, no PowerShell profile[^57].
- **Self-rewriting configs are a hard conflict, verified in source.** Nix canonicalises every store path to `0444`/`0555` at registration[^3], and home-manager symlinks generated config there. `programs.btop` writes `btop/btop.conf` via `xdg.configFile`[^58]; `programs.claude-code` literally does `install -Dm444 … settings.json`[^59]; `programs.gh` links `hosts.yml` and carries a `migrateGhAccounts` activation hook guarded on `[[ ! -L $ghHosts ]]` — upstream conceding that `gh auth login` needs a mutable file[^60]. That is three of this repo's four `copy`-mode entries. The escape hatches — `mkOutOfStoreSymlink`, post-`writeBoundary` `home.activation`, `force = true` (which the manual warns "can silently delete local changes") — all dissolve the declarative guarantee that justified adopting it[^61].
- **macOS is Nix *plus* Homebrew, not instead of it.** Unfree packages are blocked by default and uncached[^62], and nix-darwin's `homebrew.*` options explicitly "do[] not install Homebrew"[^63] — they orchestrate an out-of-band install. So you keep two package managers, plus a `/nix` APFS volume wired through `/etc/synthetic.conf` that macOS majors disturb — the manual carries a standing Sequoia `_nixbld1` note[^64].
- **Generations are GC roots**, so rollback and disk usage are in direct tension: "Deleting previous configurations makes rollbacks to them impossible"[^65].
- **Flakes are still experimental** in Nix 2.35.x, gated behind `experimental-features`, with the documented caveat that experimental features "can be changed or removed at any time"[^66] — and nix-darwin recommends them anyway while acknowledging the contradiction[^67]. Experimental since 2.4 (2021); no first-party stabilisation date exists.

> **Correcting a common objection:** SDK staleness is a myth. nixpkgs master carries .NET 6.0–11.0 and Node v22/v24/v26[^68][^69]. The cost is granularity and latency, not absence — you get the channel's blessed patch revision, and an arbitrary point release means writing an overlay.

**Partial adoption — home-manager over mise — is coherent but weakly motivated.** It adopts precisely the layer that collides hardest with self-rewriting configs, omits the layers mise cannot match (`system.defaults`, boot-level rollback), and duplicates mise via `programs.go`/`java`/`bun` without per-project switching. The more defensible slice is nix-darwin for macOS system settings alone — one capability at the price of the whole stack.

### mise's own ceiling

Read from source, not docs, because this is the part a migration decision turns on.

- **Surface is 17 `[bootstrap.*]` sections** — secrets, groups/users, services, compose, remote, plugins, packages, files/directories, repos, brew.taps, macos.{dock,finder,keyboard,trackpad,defaults,launchd.agents}, linux.{firewall,systemd.units}, user, mise_shell_activate, hooks — plus top-level `[dotfiles]`[^70][^18]. Hooks are exactly 13 phases, with **no hooks for the newer accounts/files/services/firewall/compose/launchd/systemd phases**[^71].
- **Nine built-in package managers**: `apk, apt, brew, brew-cask, dnf, flatpak, flatpak-user, mas, pacman`[^11]. **No winget, scoop or choco** — native Windows has zero available managers. Skip-vs-fail is three-way and worth knowing: unknown manager warns and is ignored; known-but-wrong-platform is silently skipped; the same via `--manager` or an explicit `apt:curl` operand is a hard error[^72].
- **Convergence is additive-only.** Packages, dotfiles, repos and launchd agents merge as a union of keys; a project "can add packages on top of the global list … but not remove them"[^10], and dotfiles say it outright — "Removing an entry from config leaves its file, block, or line in place"[^2]. The only prune is `mise bootstrap packages prune`, Homebrew-only and clap-enforced (`possible values: brew`)[^10]. The *newer* resource-model sections (accounts, compose, firewall, files/directories) take an Ansible-style `state = "absent"`[^73] — declaration-driven removal, not pruning. Whether packages/dotfiles ever join that model is unannounced.
- **Failure is fail-fast, and apt batching amplifies it.** Every phase propagates with `?`[^74], and apt packages go into one `apt-get install -y --` invocation[^75] — so one bad package name fails the batch, aborts the packages phase, and aborts the whole bootstrap.
- **The `[shell_alias]` claim in the README is correct and understated.** Only bash, zsh and fish implement `set_alias`; the trait default returns an empty string, so nushell, PowerShell, elvish **and xonsh** are silently inert[^76]. mise's own docs self-contradict on xonsh[^77]. Also: `[bootstrap.mise_shell_activate]` accepts six targets, none of them a PowerShell profile[^78], and `[bootstrap.user].login_shell` requires `cfg!(unix) && which("chsh")`[^79].
- **Not experimental, but young.** `ensure_experimental` has no caller under `src/system/`, and `2026.7.4` shipped "stabilize bootstrap commands"[^80]. But the feature is ~8 weeks old — declarative packages landed 2026-06-12, `mise bootstrap` 2026-06-13, both as `[system.*]`, realigned to `[bootstrap.*]` in 2026.6.14 — across **124 releases in six months**, 59 of them `(bootstrap)`[^80]. Only one entry in that window is marked breaking, and it is a task change.

> **Uncertainty:** absence of a `**breaking**` marker is weak evidence at this velocity. Both the `[system]`→`[bootstrap]` rename and the `--skip` name changes shipped without one. The module is still `src/system/` and the settings are still `system_packages.*`.

## What this means for this repo

**Stay on mise. No migration is justified.** Concretely, ranked by value:

1. **Track the additive-only drift deliberately.** This is the one thing Nix does better that actually matters day to day. Removing a line from `[bootstrap.packages]` or `[dotfiles]` uninstalls nothing[^10][^2], and `coding-standards.md` already forbids the brew prune for good reason. A periodic manual audit is the only answer available; the alternative is accepting drift silently. `mise bootstrap plan --detailed-exitcode` covers the *missing* direction only.
2. **Corepack has an expiry date.** `[settings.node] corepack = true` installs shims that Node ≥25 no longer bundles[^44]. When Node 26 enters a slot under ADR 0012, corepack must move to the `npm:` backend or the pnpm/yarn story breaks silently.
3. **.NET workloads are undeclared machine state.** mise models SDKs but not workloads[^45][^48]. If any machine runs `dotnet workload install`, that is drift no config records and no reformat reproduces.
4. **`brew bundle check` in CI was already considered and correctly rejected** — ADR 0011 notes it proves a converged machine, not a valid config, and therefore is not a check. Do **not** adopt `brew bundle cleanup` either: beyond the uninstall risk, it resets Homebrew's *global trust store* to the Brewfile's `trusted:` entries, so a Brewfile declaring none removes every explicit trust entry[^20].
5. **Encryption is the only real capability gap vs chezmoi**, and it is dormant. If private material ever needs to live in the repo, reach for `age` or `git-crypt` over the repo rather than switching dotfile managers — the `modify_`-script and ordering advantages do not outweigh losing `[bootstrap.packages]`/`[repos]`/`[tools]`/macOS defaults in one config.
6. **Keep one package table with manager prefixes**, not one file per distro. The failure that actually happens is "added on one distro, forgotten on another", and per-distro files make it invisible because you never open the other three; a single sorted table turns it into a two-line visual diff and gives `check:packages` one parse target.
7. **Watch, don't switch:** `winget configure` DSC v3 (no absence property, 8–16 s per package on a 23 s floor)[^23], and whether `[bootstrap.packages]` ever gains a condition — which is the thing that would let the WSL-scoped GUI apps come back out of imperative `setup:debian` shell.

## Sources

[^1]: Supported Platforms — Nix 2.35 Reference Manual. <https://nix.dev/manual/nix/2.35/installation/supported-platforms>. Accessed 8 Aug 2026. Primary.
[^2]: Dotfiles — mise docs. <https://mise.jdx.dev/dotfiles.html>. Accessed 8 Aug 2026. Primary.
[^3]: `NixOS/nix@master:src/libstore/posix-fs-canonicalise.cc` L22-24, L96-97 — `chmod` to 0444/0555 at store registration. Accessed 8 Aug 2026. Primary (source).
[^4]: GNU Stow manual 2.4.1 (8 Sep 2024) — §3 Invoking Stow, §5.1 Tree folding, §5.2 unfolding, §6.1 refolding, §10 Target Maintenance (`chkstow --aliens`). <https://www.gnu.org/software/stow/manual/stow.html>. Accessed 8 Aug 2026. Primary.
[^5]: chezmoi — Target types (`create_`/`modify_`/`remove_`, `run_once_`/`run_onchange_`, ASCII ordering, `symlink` mode). <https://www.chezmoi.io/reference/target-types/>. Accessed 8 Aug 2026. Primary.
[^6]: chezmoi — Encryption (age, git-crypt, gpg, transcrypt). <https://www.chezmoi.io/user-guide/encryption/>. Accessed 8 Aug 2026. Primary.
[^7]: chezmoi — 1Password functions. <https://www.chezmoi.io/reference/templates/1password-functions/>. Accessed 8 Aug 2026. Primary.
[^8]: volta-cli/volta README — "Volta is unmaintained… We recommend migrating to mise". <https://github.com/volta-cli/volta>. Accessed 8 Aug 2026. Primary.
[^9]: Repos — mise docs. <https://mise.jdx.dev/bootstrap/repos.html>. Accessed 8 Aug 2026. Primary.
[^10]: Bootstrap Packages — mise docs (additive union, OS filtering, `prune --manager brew`, `status --missing`). <https://mise.jdx.dev/bootstrap/packages/>. Accessed 8 Aug 2026. Primary.
[^11]: `jdx/mise@bd7d113:src/system/packages/mod.rs` L136-152 — `builtin_managers()`. Accessed 8 Aug 2026. Primary (source).
[^12]: nvm-sh/nvm README v0.40.6 — "About" and "Important Notes"; Windows users pointed at third-party tools. <https://github.com/nvm-sh/nvm>. Accessed 8 Aug 2026. Primary.
[^13]: chezmoi — Install (2.72.0; msix, PowerShell one-liner). <https://www.chezmoi.io/install/>. Accessed 8 Aug 2026. Primary.
[^14]: yadm — Alternate Files (`##os.Darwin`, `##distro`, scoring, WSL reported as its own OS). <https://yadm.io/docs/alternates>. Accessed 8 Aug 2026. Primary.
[^15]: Dotbot README, `master` — directives and link parameters incl. `if:`. <https://raw.githubusercontent.com/anishathalye/dotbot/master/README.md>. Accessed 8 Aug 2026. Primary (project source).
[^16]: Templates — mise docs (Tera v2; `exec()`, `os()`, `arch()`, `os_family()`, `read_file()`, `env`). <https://mise.jdx.dev/templates.html>. Accessed 8 Aug 2026. Primary.
[^17]: Bootstrap secret inputs — mise docs (`[bootstrap.secrets]`; `{{ secret(name=…) }}` shown only for `[bootstrap.files]`). <https://mise.jdx.dev/bootstrap/secrets.html>. Accessed 8 Aug 2026. Primary. Confirmed in source: `jdx/mise@bd7d113:src/system/secrets.rs` L155-205 registers `secret` on a local Tera engine whose only callers are in `src/system/managed_files.rs`.
[^18]: Bootstrap — mise docs (18-step phase order, hook phases, `plan --detailed-exitcode`). <https://mise.jdx.dev/bootstrap.html>. Accessed 8 Aug 2026. Primary.
[^19]: Direct execution on this workstation, 8 Aug 2026, mise `2026.8.2 macos-arm64`. A scratch `mode = "template"` entry rendered `os=macos`, `arch=arm64`, `family=unix`, `exec(command='hostname -s')` and an `{% if os() == 'macos' %}` branch correctly. A sibling entry using `{{ secret(name="probe_token") }}` — with the secret declared and the env var set — failed with ``Unknown function `secret` `` and aborted the apply for all entries. `dotfiles apply --help` shows `--jobs <JOBS> [default: 8]`. Primary (execution).
[^20]: Homebrew Bundle and Brewfile — "specify the state you wish to reach"; `brew bundle check`; `trusted:` entries and cleanup's effect on the global trust store. <https://docs.brew.sh/Brew-Bundle-and-Brewfile>. Accessed 8 Aug 2026. Primary.
[^21]: `brew(1)` manpage, `bundle cleanup` / `--force-cleanup` / `HOMEBREW_BUNDLE_FORCE_INSTALL_CLEANUP`. <https://docs.brew.sh/Manpage>. Accessed 8 Aug 2026. Primary.
[^22]: `winget import` — Microsoft Learn (doc dated 2026-07-20). <https://learn.microsoft.com/en-us/windows/package-manager/winget/import>. Accessed 8 Aug 2026. Primary.
[^23]: WinGet Configuration file v3 schema reference (WinGet ≥ 1.11, `dscv3` processor, resource property tables, evaluation-cost table). <https://learn.microsoft.com/en-us/windows/package-manager/configuration/create-v3>. Accessed 8 Aug 2026. Primary.
[^24]: `winget configure` — Microsoft Learn (`test`/`validate`/`export`). <https://learn.microsoft.com/en-us/windows/package-manager/winget/configure>. Accessed 8 Aug 2026. Primary.
[^25]: `apt-mark(8)`, apt 3.0.3, Debian trixie. <https://manpages.debian.org/trixie/apt/apt-mark.8.en.html>. Accessed 8 Aug 2026. Primary.
[^26]: dnf5 `repoquery` (`--userinstalled`, `--unneeded`, `--leaves`). <https://dnf5.readthedocs.io/en/latest/commands/repoquery.8.html>. Accessed 8 Aug 2026. Primary.
[^27]: `pacman(8)`, Arch manual pages. <https://man.archlinux.org/man/pacman.8.en>. Accessed 8 Aug 2026. Primary.
[^28]: `debfoster(8)` 2.8-1, Debian trixie — `/var/lib/debfoster/keepers`, `--force`. <https://manpages.debian.org/trixie/debfoster/debfoster.8.en.html>. Accessed 8 Aug 2026. Primary.
[^29]: WinGet troubleshooting — installer scope determinism, per-user MSIX / no system context, ISV 403s. <https://learn.microsoft.com/en-us/windows/package-manager/winget/troubleshooting>. Accessed 8 Aug 2026. Primary.
[^30]: `winget install` — `--silent`, `--accept-package-agreements`, `--accept-source-agreements`. <https://learn.microsoft.com/en-us/windows/package-manager/winget/install>. Accessed 8 Aug 2026. Primary.
[^31]: Homebrew formulae JSON API, `jq` 1.8.2 — bottle keys include `arm64_linux` and `x86_64_linux`. Queried live 8 Aug 2026. Primary (live API).
[^32]: Homebrew Support Tiers. <https://docs.brew.sh/Support-Tiers>. Accessed 8 Aug 2026. Primary.
[^33]: Homebrew on Linux (prefix, glibc/gcc requirements, ARM32 Tier 3). <https://docs.brew.sh/Homebrew-on-Linux>. Accessed 8 Aug 2026. Primary.
[^34]: Homebrew Bundle — "Advanced Brewfiles"; Brewfiles are evaluated as Ruby (`brew "gnupg" if OS.mac?`). <https://docs.brew.sh/Brew-Bundle-and-Brewfile>. Accessed 8 Aug 2026. Primary.
[^35]: Create a Plugin — asdf docs (plugin = git repo of shell scripts; no checksum step in the API); Plugins — `asdf plugin update` fetches the latest commit on the default branch. <https://asdf-vm.com/plugins/create.html>, <https://asdf-vm.com/manage/plugins.html>. Accessed 8 Aug 2026. Primary.
[^36]: FAQs — mise docs (asdf compatibility "no longer a design goal"; Windows support; activate vs shims; "mise is for dev tools, not applications or system packages"). <https://mise.jdx.dev/faq.html>. Accessed 8 Aug 2026. Primary.
[^37]: What is proto? — moonrepo docs (supported tools and targets, asdf-plugin fallback). <https://moonrepo.dev/docs/proto>. Accessed 8 Aug 2026. Primary.
[^38]: mise.lock Lockfile — mise docs (per-platform checksum/size/URL, `mise lock --platform`, `locked = true`). <https://mise.jdx.dev/dev-tools/mise-lock.html>. Accessed 8 Aug 2026. Primary.
[^39]: Registry — Backends acceptance tiers, mise docs. <https://mise.jdx.dev/registry.html>. Accessed 8 Aug 2026. Primary.
[^40]: Aqua Backend — mise docs (baked-in registry; cosign/minisign/SLSA/GitHub-attestation verification, all default `true`). <https://mise.jdx.dev/dev-tools/backends/aqua.html>. Accessed 8 Aug 2026. Primary.
[^41]: Checksum Verification — aqua docs ("Checksum verification is disabled by default"; `AQUA_ENFORCE_CHECKSUM`). <https://aquaproj.github.io/docs/reference/security/checksum/>. Accessed 8 Aug 2026. Primary.
[^42]: The rustup book — Components, and Overrides / the toolchain file (`channel`/`components`/`targets`/`profile`). <https://rust-lang.github.io/rustup/concepts/components.html>, <https://rust-lang.github.io/rustup/overrides.html>. Accessed 8 Aug 2026. Primary.
[^43]: uv docs — Python versions (`.python-version`, `requires-python`, minor-version symlinks) and Tools (`uv tool install`, `uvx`). <https://docs.astral.sh/uv/concepts/python-versions/>, <https://docs.astral.sh/uv/concepts/tools/>. Accessed 8 Aug 2026. Primary.
[^44]: nodejs/corepack README — bundling range "from version 14.19.0 up to (but not including) 25.0.0"; `packageManager` + SHA-224. <https://raw.githubusercontent.com/nodejs/corepack/main/README.md>. Accessed 8 Aug 2026. Primary. Node release status (v24 LTS, v26 Current): <https://nodejs.org/en/about/previous-releases>.
[^45]: `jdx/mise@main:src/plugins/core/dotnet.rs` — `dotnet-install` script URL, `--install-dir`/`--no-path`, shared `DOTNET_ROOT`, `DOTNET_MULTILEVEL_LOOKUP=0`, `_parse_idiomatic_file` reading only `sdk.version`, `supports_lockfile_url() == false`; no occurrence of "workload". Accessed 8 Aug 2026. Primary (source).
[^46]: .NET — mise docs (side-by-side SDKs, `global.json` opt-in, `dotnet.isolated`). <https://mise.jdx.dev/lang/dotnet.html>. Accessed 8 Aug 2026. Primary.
[^47]: global.json overview — Microsoft Learn (`rollForward` policy table, muxer vs MSBuild resolver). <https://learn.microsoft.com/en-us/dotnet/core/tools/global-json>. Accessed 8 Aug 2026. Primary.
[^48]: `jdx/mise@main:src/backend/dotnet.rs` — `dotnet tool install --tool-path` against the NuGet search API; `get_dependencies() == ["dotnet"]`; no workload handling. Accessed 8 Aug 2026. Primary (source).
[^49]: `dotnet workload install` — Microsoft Learn (elevation rules, feature-band scoping, advertising manifests). <https://learn.microsoft.com/en-us/dotnet/core/tools/dotnet-workload-install>. Accessed 8 Aug 2026. Primary.
[^50]: Shims — mise docs (env vars only on shim invocation, hooks don't fire, `which` lies, `not_found_system_fallback`, perf is a wash). <https://mise.jdx.dev/dev-tools/shims.html>. Accessed 8 Aug 2026. Primary.
[^51]: nix-darwin `modules/system/defaults/` — 22 preference-domain modules. <https://github.com/nix-darwin/nix-darwin/tree/master/modules/system/defaults>. Accessed 8 Aug 2026. Primary (source).
[^52]: Store Object → Immutability — Nix Reference Manual. <https://nix.dev/manual/nix/2.31/store/store-object>. Accessed 8 Aug 2026. Primary.
[^53]: NixOS Manual 26.05, Installing NixOS step 7 — generations as boot-menu entries. <https://nixos.org/manual/nixos/stable/>. Accessed 8 Aug 2026. Primary.
[^54]: nix-darwin `pkgs/nix-tools/darwin-rebuild.sh` L19-22, L103-112, L204-210 — `--list-generations`, `--rollback`, `--switch-generation`. Accessed 8 Aug 2026. Primary (source).
[^55]: sops-nix README — `nixosModules.sops`, `darwinModules.sops`, `modules/home-manager/sops.nix`. <https://github.com/Mic92/sops-nix>. Accessed 8 Aug 2026. Primary.
[^56]: agenix README, "Problem and solution". <https://github.com/ryantm/agenix>. Accessed 8 Aug 2026. Primary.
[^57]: NixOS-WSL README, Quick Start. <https://github.com/nix-community/NixOS-WSL>. Accessed 8 Aug 2026. Primary.
[^58]: home-manager `modules/programs/btop.nix` L145 — `xdg.configFile."btop/btop.conf"`. Accessed 8 Aug 2026. Primary (source).
[^59]: home-manager `modules/programs/claude-code/default.nix` L263-284 — `install -Dm444 … settings.json`. Accessed 8 Aug 2026. Primary (source).
[^60]: home-manager `modules/programs/gh.nix` L159-187 — `hosts.yml` store symlink plus `home.activation.migrateGhAccounts` guarded on `[[ ! -L "$ghHosts" && -f "$ghHosts" ]]`. Accessed 8 Aug 2026. Primary (source).
[^61]: Home Manager Manual — "Keeping your ~ safe from harm" (collision detection, `force = true` "can silently delete local changes", `mkOutOfStoreSymlink`); `home.activation` write boundary. <https://nix-community.github.io/home-manager/usage/dotfiles.html>. Accessed 8 Aug 2026. Primary.
[^62]: Nixpkgs Manual — "Installing unfree packages" (blocked by default, not cached). <https://github.com/NixOS/nixpkgs/blob/master/doc/using/configuration.chapter.md>. Accessed 8 Aug 2026. Primary.
[^63]: nix-darwin `modules/homebrew.nix` L669 — "enabling this option does not install Homebrew". Accessed 8 Aug 2026. Primary (source).
[^64]: Uninstalling Nix — Nix Reference Manual, macOS section (`/etc/synthetic.conf`, APFS `fstab` entry, standing macOS 15 Sequoia `_nixbld1` note referencing NixOS/nix#10892). <https://nix.dev/manual/nix/2.35/installation/uninstall>. Accessed 8 Aug 2026. Primary.
[^65]: `nix-collect-garbage` — Nix Reference Manual ("Deleting previous configurations makes rollbacks to them impossible"). <https://nix.dev/manual/nix/2.31/command-ref/nix-collect-garbage>. Accessed 8 Aug 2026. Primary.
[^66]: Experimental Features — Nix 2.35 Reference Manual, `flakes` entry. <https://nix.dev/manual/nix/2.35/development/experimental-features>. Accessed 8 Aug 2026. Primary.
[^67]: nix-darwin README, "Getting started" — "Despite being an experimental feature in Nix currently, nix-darwin recommends that beginners use flakes." <https://github.com/nix-darwin/nix-darwin>. Accessed 8 Aug 2026. Primary.
[^68]: nixpkgs `pkgs/development/compilers/dotnet/` — directories 6.0 through 11.0; `10.0/release-info.json` pins SDK `10.0.109-servicing.26270.113`. Accessed 8 Aug 2026. Primary (source).
[^69]: nixpkgs `pkgs/development/web/nodejs/` — `v22.nix`, `v24.nix`, `v26.nix`. Accessed 8 Aug 2026. Primary (source).
[^70]: `jdx/mise@bd7d113:src/system/mod.rs` L75-130 — `struct BootstrapTomlConfig`, the authoritative section list; L96-101 notes managers "from newer mise versions (dnf, pacman, winget, …)" parse as strings. Accessed 8 Aug 2026. Primary (source).
[^71]: `jdx/mise@bd7d113:src/system/hooks.rs` L17-31 — `enum BootstrapHookPhase`, 13 variants. Accessed 8 Aug 2026. Primary (source).
[^72]: `jdx/mise@bd7d113:src/cli/system/driver.rs` L78-87 — silent skip vs `bail!` gated on `d.manager.is_some() || d.explicit`; `src/system/mod.rs` L1352-1400 — unknown-manager warn. All four cases reproduced on 2026.8.2, 8 Aug 2026. Primary (source + execution).
[^73]: `jdx/mise@bd7d113` — `src/system/accounts.rs` L17-18, `src/system/compose.rs` L17-18, `src/system/firewall.rs` L62-63/L104-105, `src/system/managed_files.rs` L52-53 (`state = "absent"`); `src/system/launchd.rs` L80-83 and `src/system/systemd.rs` L115-118 have no absent variant. Accessed 8 Aug 2026. Primary (source).
[^74]: `jdx/mise@bd7d113:src/cli/bootstrap.rs` L1219-1594 — linear `?`-propagating phase body ending in `follow_up.print()?`. Accessed 8 Aug 2026. Primary (source).
[^75]: `jdx/mise@bd7d113:src/system/packages/apt.rs` L150-165 — one `apt-get install -y --` with all operands appended. Accessed 8 Aug 2026. Primary (source).
[^76]: `jdx/mise@bd7d113:src/shell/mod.rs` L92-103 — default no-op `set_alias`/`unset_alias`; implemented only in `bash.rs`, `zsh.rs`, `fish.rs`. `nushell.rs`, `pwsh.rs`, `elvish.rs`, `xonsh.rs` do not. Accessed 8 Aug 2026. Primary (source).
[^77]: `jdx/mise@bd7d113:docs/shell-aliases.md` L27 vs L108 — self-contradictory on xonsh; `docs/getting-started.md` L217-226 compatibility matrix agrees with the source. Accessed 8 Aug 2026. Primary (source).
[^78]: `jdx/mise@bd7d113:src/system/shell_activation.rs` L116-138 — six accepted targets (`bash_profile, bashrc, zshenv, zprofile, zshrc, fish`). Accessed 8 Aug 2026. Primary (source).
[^79]: `jdx/mise@bd7d113:src/system/login_shell.rs` L31-33; User Login Shell — mise docs ("Unix-only"). <https://mise.jdx.dev/bootstrap/user.html>. Accessed 8 Aug 2026. Primary.
[^80]: `jdx/mise@bd7d113:CHANGELOG.md` — 124 releases 2026-02-08..2026-08-07, 59 `(bootstrap)` entries; `(bootstrap) stabilize bootstrap commands` #10869 in 2026.7.4; `(system) declarative system packages` #10326 in 2026.6.4 (2026-06-12); `add mise bootstrap` #10365 in 2026.6.6 (2026-06-13); `(bootstrap) align cli with config sections` #10613 in 2026.6.14. Accessed 8 Aug 2026. Primary (source).
