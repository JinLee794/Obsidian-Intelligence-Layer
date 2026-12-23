# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Security

- **One note can no longer stall the server.** A 200 KB note of unclosed `[[`
  links, blank lines in frontmatter, or a long gap in a list item each blocked
  every call for more than 8 seconds. The slowest of these now takes about
  2 seconds. Parsing gives identical results on a real 1,610-note vault.
- **One note can no longer stop the index from being saved.** Frontmatter that
  contains itself, or uses YAML aliases to expand without end, made the whole
  index unsaveable, so every session rebuilt it. Frontmatter that expands to more
  than 10,000 values is now treated as malformed.
- **Updated bundled dependencies:** `zod` 4.6.7 and `fast-uri` 3.1.9. Development
  tooling is updated too, including `vite`, `vitest` and `cross-spawn`. These
  resolve all 22 open Dependabot alerts.

### Fixed

- **Editing a section no longer overwrites a different one.** When a heading
  repeated in a note, `read_note_section` returned the last one and
  `atomic_replace_section` replaced the first. Editing what had just been read
  destroyed the other section and reported `executed`. Reads and writes now
  share one definition of a section:
  - `atomic_replace_section` and `atomic_append` return `CONFLICT` for a
    repeated heading and write nothing. The error lists each `occurrence` with
    its parent heading and first words. Retry with the new optional
    `occurrence` parameter.
  - `read_note_section` returns the first one, as `[[note#heading]]` does in
    Obsidian, and reports `occurrence_count`.
  - On a 1,610-note vault, 311 sections in 51 notes could not be read before.
- **Comments in code blocks are not headings.** A `# comment` line in a fenced
  block ended the section, so reads were cut short and appends landed inside the
  code. YAML comments in frontmatter had the same effect on writes.
- **Unquoted dates and numbers work.** YAML turns `date: 2026-12-01` into a Date
  and `tpid: 12345678` into a number, and most code expected text.
  - `query_frontmatter` with `where: { date: ... }` matched nothing. That
    affected 562 of 602 dated notes on the same vault.
  - `get_customer_context` ignored `lookback_days` for these notes until the
    server restarted. It could not find a customer by a numeric TPID, and it
    dropped milestone dates and numbers.
  - `prepare_crm_prefetch` left out a numeric TPID.
  - Dates now read as `YYYY-MM-DD` everywhere, before and after a restart. An
    existing `_oil-graph.json` is corrected as it loads, with no rebuild.
- **`where` accepts the keys the tool lists.** `query_frontmatter` lists keys in
  lowercase, but `where` only matched the original spelling.
- **Parsed notes are no longer kept in memory forever.** The parser cached the
  full text of every note version it read. After a full build of the same vault,
  an idle release freed 3 MB of 36 MB.

### Added

- **Security gates in CI and before publishing.** `npm run test:security` attacks
  the built server with a hostile vault. `npm run check:code-safety` fails on any
  unreviewed code execution in the bundle. A new workflow blocks pull requests
  that add dependencies with known high-severity flaws. See "Security checks" in
  the README.

### Changed

- **Bare dates are left out of embeddings**, as timestamps already were. Their
  form changed between a parse and a reload, which re-embedded every dated note.
  On the same vault, 177 notes are re-embedded once after upgrading.

### Removed

- Unused helpers, imports and parameters. `npm run lint` now rejects new ones.

## [0.10.1] - 2026-12-23

### Security

- **Frontmatter parser hardening.** Frontmatter is now limited to data formats
  (YAML and JSON). A block that names any other language is treated as
  malformed. Upgrading is recommended for everyone.
- **The Copilot plugin now installs 0.10.1.** It was pinned to 0.9.5. Update the
  plugin to pick this up.

## [0.10.0] - 2026-12-04

### Added

- **One shared server per vault, behind `OIL_SHARED=1` (experimental).** Hosts
  keep one OIL process per chat, and each held its own index and watcher. A
  3-process run on a 2,181-note vault used 546 MB private memory and 7,243
  handles. With the flag set, each session's process is a thin relay. The
  first one starts a background process that loads the vault once and serves
  every session over a named pipe or Unix socket, each with its own MCP
  connection. Connections prove they hold a per-user secret. If the shared
  process cannot be reached, the session serves on its own. If it dies, the
  relay restarts it and replays `initialize`. It exits
  `OIL_SHARED_IDLE_SECONDS` (default 120) after its last session closes.
  `get_health.sharing` reports the pid, session id and session count.
  Sessions that connect while it is starting wait for it. A session that sends
  a message over 10 MB is disconnected without affecting the others, and a
  cancelled request no longer stays in the relay's pending table. On Linux and
  macOS, when two sessions find a dead shared process's socket at once, only
  one replaces it. The shared process gets the session's resolved vault path
  and heap flags, but not its debugger flags.
  In-process tests show 3 sessions sharing one load (1 hydration, same pid)
  and 0 lost writes across sessions. Observed on Windows with a 1,396-note
  vault: 6 sessions shared one process, with one load from disk, no full build
  and one watcher. Together they used 387 MB private memory, where each
  standalone server used about 155 MB. Off by default.

### Changed

- **The vault loads on first use, not at startup.** Hosts keep one server per
  chat alive, and most chats never call a vault tool. Each one still read the
  whole vault and started a file watcher. After connecting, OIL now only checks
  that the vault path is reachable and reports `startup.phase: "idle"`. The
  first gated tool call or `get_health` loads it. Observed on a 1,500-note
  vault: nothing loaded and no `_oil-graph.json` written after 4 s idle, and a
  first `search_vault` of 585 ms cold (61 ms when loaded at startup). Set
  `OIL_HYDRATE=eager` to load at startup as before. An unreachable vault is
  reported as `failed` at once, and retried on the next call.
- **Writes no longer reset the search indexes.** Each write and each watcher
  flush threw away the BM25 and fuzzy indexes, so the next search rebuilt them
  from scratch. Both indexes already patch only the notes that changed, so the
  reset is gone. Measured on 5,000 notes with the lexical and fuzzy search
  functions: the first search after an edit dropped
  from 103.9 ms to 36.4 ms. Over 10 edits, each followed by a search, the total
  dropped from 1,108.9 ms to 480.1 ms. After a series of writes, watcher edits,
  new files and deletes, BM25 ranking and fuzzy membership still match a fresh
  rebuild.
- **An idle session hands its vault back.** Each chat's server kept its whole
  index in memory for as long as the chat stayed open, used or not. After
  `OIL_IDLE_UNLOAD_MINUTES` (default 10) without a vault call, the server now
  drops its loaded graph, search indexes, vectors and watcher. The saved
  `_oil-graph.json` and `_oil-vectors.json` are kept, and the next vault call
  reloads them. `get_health` does not reload. A release waits for in-flight
  calls, index builds and embedding runs. It then stops the archive schedule,
  embedding and the watcher, and waits for background work, the current
  watcher batch and the graph save before dropping anything. An embedding run
  that overlaps a release is discarded, not saved. Measured on a
  2,181-note synthetic vault with the same steps run by hand: heap fell from
  50 MB to 8 MB, and reloading took 1.3–1.5 s. RSS fell less (184 MB to
  164 MB after a forced collection) because V8 keeps freed pages. `0` or `off`
  keeps the vault loaded.
- **Sessions share one memory budget.** Each server publishes its memory use
  to `<OIL_LOCK_DIR>/servers`. When the servers holding a vault together pass
  `OIL_MEMORY_BUDGET_MB` (default 15% of RAM, at most 2 GB), or free memory
  drops below `OIL_MEMORY_FREE_FLOOR_MB` (default 10% of RAM, at least 1 GB;
  off on macOS unless set), the least recently used idle server releases its
  own vault. The most recently used server and any server mid-call are never
  chosen, and no server signals another. `off` disables either limit.
- **The keyword index is smaller.** BM25 postings are now typed arrays keyed by
  term id, instead of a map of objects per term. Rankings are unchanged under
  the existing BM25, retrieval and golden-query tests. Measured with a
  prototype of the same layout on the 2,181-note vault: building the index
  added 68 MB RSS instead of 93 MB.
- **`get_health` reports memory.** A new `memory` section shows RSS, heap,
  whether the vault is loaded, the idle window, the release count, the last
  vault use, and what the shared budget last saw.

### Fixed

- **Parallel sessions no longer lose each other's writes.** Each server checked
  `expected_mtime` and then wrote, so two servers editing the same note could
  both pass the check, and one append silently replaced the other. Each write
  now holds a per-note lease shared by every server, including the
  `expected_mtime` check. Writes to different notes still run in parallel. A
  writer that waits more than 10 s gets a retryable `CONFLICT`. Leases held by
  a dead process, or older than 30 s, are taken over, by one waiter at a time.
  `OIL_WRITE_LOCK=off`
  falls back to the in-process queue only. Observed with 3 servers over 32
  rounds: before, 32 of 89 acknowledged writes were lost. After, 0 were lost,
  with exactly one write accepted per round and the rest getting `CONFLICT`.

- **A server whose client is gone now exits.** If the client vanished without
  closing stdin, the next response failed with `EPIPE`, the error was logged as
  uncaught, and the server lived on with nobody to answer. An `EPIPE`, `EOF`,
  `ECONNRESET` or destroyed-stream error on stdout or stdin now shuts it down.
  Observed: 0.9.5 was still alive 10 s after the break, while the fixed build
  exited (code 0) after 37 ms.
- **A closed stderr no longer pins a CPU core.** When a host stopped reading
  the server's log pipe but kept the session open, Node's console caught only
  the first failed log write. The second one's `EPIPE` went uncaught, the
  uncaught-exception guard logged it to the same dead pipe, and that looped
  forever, using more than one core while still answering tools. A `stderr`
  error listener now mutes logging after the first failure. The server keeps
  serving, and stdin or stdout still decide when it exits. Observed: before the
  fix, 50 uncaught exceptions within milliseconds of the first tool call. After
  it, 0, and closing stdin still exits with code 0.
- **Attachments no longer cost file handles.** chokidar held a handle for every
  file under the vault, though changes to anything but notes were discarded.
  Only note files (`.md`, `.markdown`, `.txt`) and folders are watched now.
  Observed on a 400-note vault with 1,200 PNGs: 1,834 → 634 process handles,
  the same as with no attachments.
- **A deleted folder no longer pins a CPU core on Windows.** When a watched
  folder was deleted with legacy (non-POSIX) semantics, or the vault root itself
  was deleted, the watch handle looped forever at tens of thousands of events a
  second. Each affected server used a full core until it exited, while
  `get_health` reported nothing wrong. The watcher now spots this, closes the
  dead handle (or stops watching if the vault root is gone), and reports it in
  `get_health.watcher.released_dead_watches`, `last_released_watch` and
  `last_error`. Observed on real servers: 111% → 0% of a core after a legacy
  folder delete, and 110% → 0% after a vault-root delete.
- **The graph index no longer drops notes changed during an update or a
  save.** The startup pass removed every indexed note missing from its vault
  listing, so a note created while the listing ran was removed again. A note
  edited while its batch was being read could be overwritten by the older
  copy. A save marked the index clean even when a note changed during the
  write, so the shutdown flush skipped it. Loading on first use and idle
  release made this more likely: in a replay of 191 recorded sessions, 14–20
  sessions had up to 5 notes missing from the index until a later pass healed
  it, against 3–6 before this release. Note files were never lost. The pass
  now leaves alone any note changed since it started. It skips its removals
  when the change log no longer reaches back that far. A save leaves the index
  dirty if a note changed during it. Before the fix, deterministic repros lost
  the note in 10 of 10 runs for a write during the listing, and 6–7 of 10 for
  a write during a save. Regression tests cover the listing, the batch read,
  an overflowed change log and the save.

### Known issues

- **Several users on one Linux machine share a lock folder.** The default,
  `/tmp/oil-locks`, belongs to whoever runs OIL first, so other users' servers
  usually can't create leases or shared sockets there. They fall back to
  in-process write locking and serve each session on their own. Set
  `OIL_LOCK_DIR` to a folder of your own.

## [0.9.5] - 2026-10-29

### Changed

- **Plugin launches OIL in one process instead of through `npx`.** On Windows,
  each Copilot session's server ran as `cmd → npx-cli → cmd → node`: three
  extra processes and ~55 MB per session, plus a registry revalidation on
  every launch. `plugins/oil-vault-kit/bin/oil-mcp.mjs` installs each pinned
  version once into a per-user cache (`OIL_MCP_CACHE` overrides it) and runs
  the bundle in its own process. Warm start fell from ~3.2 s to ~0.25 s, and
  6 parallel cold installs all succeeded with one cache entry. The npm package
  is unchanged.
- **README leads with setup for the GitHub Copilot app** and a copy-paste MCP
  config that runs OIL as one `node` process, with the same shape as the
  plugin's `.mcp.json`.

## [0.9.4] - 2026-10-21

### Fixed

- **One shared index per synced vault, not one per machine.** Opening a
  OneDrive vault from Windows and macOS left per-machine copies such as
  `_oil-graph-DESKTOP-….json` and `_oil-vectors-Jin's MacBook Pro (2).json`.
  macOS reports whole-second mtimes, so each machine treated most notes as
  changed and rewrote the shared index. OneDrive then forked it on conflict.
  Mtimes are now compared at the coarser precision. Sync-conflict copies from
  OneDrive, Dropbox, Google Drive and Syncthing are merged on startup: unchanged
  vectors are reused, then the copy is deleted. Observed on a 750-note vault: a
  Mac-written index re-read 173 notes on Windows instead of about 730. All 4
  copies were cleared, and 91 forked vectors were reused, so only 1 note was
  re-embedded. Orphaned `_oil-vectors.json.*.tmp` files are now swept on load.

## [0.9.3] - 2026-10-20

### Fixed

- **Customer context resolves short names, typos and acronyms.** Hubs are
  usually named by legal account name (`NORTHWIND TRADERS CORPORATION`,
  `Tailspin (Wingtip Toys)`), but agents ask for `Northwind` or `Tailspin`, so
  `get_customer_context` returned `NOT_FOUND` whenever no alias covered the
  short form. When no exact name or alias matches, a hub is now accepted if
  one of its names accounts for every distinctive word of the input (exact,
  prefix, small typo distance, or initials), ignoring legal and industry
  words. Every hub is checked, so two matching customers still return
  `CONFLICT`. Matches carry a `resolution` field naming the evidence.
  - Vault search is not trusted to pick a customer: on a 360-note vault it
    ranked a real customer first for `Contoso`, `Fourth Coffee` and `Azure OpenAI`
    because that customer's notes mentioned them. Search results are instead
    returned as `suggestions` on `NOT_FOUND` (e.g. a subsidiary surfaces its
    parent), never as matches.
  - Observed on that vault: 18 short-name, typo and acronym requests resolved
    to the right customer, and 10 unrelated or generic names (e.g. `Hospital`,
    `Corporation`) returned `NOT_FOUND`.

### Security

- **Patched dependencies shipped in `bundle/cli.js`:**
  `@modelcontextprotocol/sdk` 1.32.1, `fast-uri` 3.1.8 (via `ajv`),
  `js-yaml` 3.15.2 (via `gray-matter`) and `yaml` 2.9.1.
- **Patched dev and test tooling** (not shipped): `vitest` 4.1.11 (now on
  `vite` 8), `esbuild` 0.28.2, `hono` 4.13.13, `@hono/node-server` 2.1.4, and
  the `express` dependency chain (`qs`, `path-to-regexp`, `proxy-addr`,
  `body-parser`, `ip-address`).

## [0.9.2] - 2026-10-15

### Fixed

- **One indexer per vault across parallel sessions.** A per-vault lease
  (`<tmpdir>/oil-locks`) makes the graph build and the embedding pass
  singletons. Graph waiters load the leader's saved index; embedding followers
  keep serving lexical search and adopt vectors from the sidecar as the leader
  checkpoints, then take over if it exits. Observed with 6 simultaneous
  processes on a 300-note vault: 1 graph build and 300 embeds with at most 1
  concurrent request, versus 6 builds and 1,800 embeds at 6 concurrent
  requests without it. `OIL_INDEX_LOCK=off` restores the old behaviour;
  `OIL_LOCK_DIR` moves the leases.
- **Scheduled archiving runs once per vault.** With `archive.run` set to
  `on_start` or `daily`, every session used to apply the rules at the same
  time, moving the same notes and racing on `.oil-archive.json`. The run now
  takes the same lease; `daily` re-checks the manifest after acquiring it.
- **Plugin launch no longer runs `git` per session.** `.mcp.json` pinned
  `npx --package=github:…#vX`, which re-resolves the repository with `git` on
  every launch, even from a warm cache. Measured on Windows: ~6.5 s per
  session, and 6 sessions starting together spawned up to 32 `git` processes.
  The plugin now installs `@mcaps-microsoft/obsidian-intelligence-layer@0.9.2`
  from GitHub Packages, published by the `mcaps-microsoft` mirror. It already
  contains the built bundle: ~2–3 s warm, no `git`, and 6 cold parallel
  installs all succeeded. **Action required:** npm needs a one-time
  `@mcaps-microsoft` registry token (`read:packages`); see the plugin README.
  Installs outside the org can use the tarball that the new
  `release-asset.yml` attaches to each public release.

## [0.9.1] - 2026-10-09

### Fixed

- **Customer context resolves declared hub aliases and titles.**
  `get_customer_context` now recognizes unique customer-hub names, configured
  frontmatter titles, H1 titles, and `aliases`/`alias` values, with
  case-insensitive matching and normalized whitespace. Alias fields accept
  scalar or list values and case-insensitive field names.
  - Exact canonical names win, and nested hubs retain precedence over flat
    hubs. Existing TPID resolution and literal path construction are unchanged.
  - Ambiguous names return `CONFLICT` with canonical customer names and paths;
    unknown names remain `NOT_FOUND` with lookup guidance. No fuzzy matching,
    corporate-suffix stripping, or subsidiary-to-parent inference is applied.
  - Only customer hubs participate; aliases on opportunities, milestones, or
    other non-hub notes cannot resolve a customer.
  - Alias and canonical requests assemble the same opportunities, milestones,
    linked data, mtime/version anchors, and `brief`/`full`/`write` responses.
    The `write` view remains read-only scaffolding.


## [0.9.0] - 2026-10-06

`check_vault_health` now checks link integrity, and the link graph follows
every link Obsidian does.

### Added

- **Broken wikilinks in `check_vault_health`.** The report gains
  `brokenLinks: [{ path, target }]`: every wikilink the graph cannot resolve,
  found by the graph's own resolver, so the report can't drift from what
  traversal sees. The issue list gains "N broken wikilink(s) across M unresolved
  target(s)".
  - The check is vault-wide; the `customers` filter still narrows only the
    customer checks.
  - Attachment embeds (`![[diagram.png]]`, `![[deck.pdf]]`) are not counted.
    A missing `[[Note.md]]` still is.
  - Measured on a 472-note vault: ~0.7 s for the whole call, ~10 KB response.

### Fixed

- **`[[alias]]` links resolve through frontmatter `aliases`.** Obsidian
  resolves a link to any name in a note's `aliases` (or `alias`, any key case,
  scalar or list); OIL resolved none of them. So those links had no backlinks
  and were invisible to `get_related_entities`.
  - A real title or filename always wins over another note's alias.
  - Alias changes follow the incremental-update rules titles already use:
    - adding or dropping an alias re-resolves the vault once per batch;
    - when an alias's owner is deleted, another note that declares it takes
      it over;
    - a body edit that keeps the same aliases stays on the cheap path.
- **Links inside markdown tables.** In a table, Obsidian writes
  `[[Target\|Alias]]` with an escaped pipe. OIL kept the `\` as part of the
  target, so every such link dangled. On a 472-note vault, this fix alone took
  unresolved links from 69 to 32; the remaining 32 point at notes that don't
  exist.
  - An existing `_oil-graph.json` is repaired as it loads, with no rebuild and
    no format change. Older and newer installs can keep sharing a vault.

## [0.8.4] - 2026-10-06

Past-session history in the canvas now syncs itself, cheaply and quietly.

### Changed

- **OIL Vault Activity canvas: past-session history syncs automatically.**
  - The old "Import past sessions" button re-read any session log that had
    grown from byte 0. That was too costly to run often and easy to forget.
  - The importer now resumes each log from the byte offset it reached last
    time, verified by a 64-byte tail fingerprint. A rewritten log is read in
    full. It only moves past OIL calls that have completed.
  - While the panel is visible, the canvas syncs every ~2 minutes. Measured
    across 1,950 session dirs: ~100 ms wall, 60–125 ms CPU and 50–300 KB read
    per pass, versus ~500 ms and +52 MB before.
  - Hidden panels don't sync. Across several Copilot sessions, only one does
    the work.
  - A header chip ("Synced 2m ago") replaces the import buttons, progress bar
    and banner:
    - click it to sync now;
    - it flashes "+N" when new calls arrive;
    - it turns amber if a sync fails.
  - Toasts appear only for syncs you start.
  - The Search view's "Rescan all logs" and the `import_history` action's new
    `full` option force a complete re-read.

## [0.8.3] - 2026-10-06

The canvas explorer now previews the non-markdown files in a vault.

### Added

- **File previews in the OIL Vault Activity canvas.** Selecting a file that
  isn't a note now shows a lightweight preview instead of a placeholder:
  - **PDF** opens in the webview's built-in viewer.
  - **HTML** renders in a sandboxed frame with scripts, forms and popups
    disabled. Remote images and styles load only after you opt in.
  - **PowerPoint, Word and Excel** (`.pptx`, `.docx`, `.xlsx`) are parsed
    locally, with no dependencies:
    - slides show as cards with titles, bullets, tables, images and speaker
      notes;
    - documents show as a page with headings, lists, quotes and tables;
    - workbooks show as sheet tabs with the first 200 rows.
  - **Audio and video** play natively.
  - **CSV and TSV** render as tables; **JSON** and other text files render as
    code.
  - Every preview has **Open externally**, which opens the file in its default
    app. This is limited to document and media types.
  - Office files protected by a sensitivity label (IRM-encrypted) say so
    instead of failing.

### Security

- Files are served from a token-scoped `/file/<token>/…` route. The route
  supports Range requests, blocks path traversal, and serves only an
  allow-list of types.
- HTML is served under a `sandbox` Content Security Policy with
  `default-src 'none'`.

## [0.8.2] - 2026-10-06

The Copilot plugin has clearer names, and the canvas keeps its history fresh
on its own.

### Changed

- **The plugin is now `oil-vault-kit`, from the `obsidian-intelligence-layer`
  marketplace.** The old names (`obsidian-intelligence-layer@oil-marketplace`)
  didn't say what the plugin bundles. The plugin folder moved to
  `plugins/oil-vault-kit`, and its description now names all three parts: the
  `oil` MCP server, the `oil-setup` skill and the OIL Vault Activity canvas.
  The MCP server name (`oil`), the npm package and its bin are unchanged.
  Existing installs must switch once:

  ```bash
  copilot plugin uninstall obsidian-intelligence-layer@oil-marketplace
  copilot plugin marketplace remove oil-marketplace
  copilot plugin marketplace add JinLee794/Obsidian-Intelligence-Layer
  copilot plugin install oil-vault-kit@obsidian-intelligence-layer
  ```

### Added

- **The canvas imports session history automatically when it's stale.**
  Opening the canvas now re-imports past Copilot session logs in the
  background if the last import, by any session, is more than 24 hours old or
  the importer has changed. Otherwise it skips the scan. Only one session
  imports at a time, and the manual import buttons still work.

## [0.8.1] - 2026-10-02

The OIL Vault Activity canvas now reports OIL's real tool latency.

### Fixed

- **Canvas latency was inflated by the tools that ran alongside OIL.** The
  runtime reports completions for a parallel tool batch only when the whole
  batch finishes, so an OIL call batched with a slow tool (for example a
  WorkIQ or sub-agent call) was charged for that tool's time. On a real
  history this showed `search_vault` at a p95 of 44 s against an actual 2.9 s.
  Timing now starts when OIL receives the call (`preMcpToolCall`), not when
  the agent issues it, so permission prompts are excluded too. Calls batched
  with non-OIL tools are left out of latency stats, and the timeline marks
  them `≤`, since only an upper bound is known. The latency cards say how
  many calls were excluded. History is re-imported once to backfill this.

## [0.8.0] - 2026-10-02

Vaults can now archive stale notes automatically. Archived notes leave the
search index but can still be found and restored. The published package is now
one self-contained bundle.

### Added

- **Vault archival, configured from the `archive:` block of `oil.config.yaml`.**
  Rules select stale notes by folder, age (date frontmatter, else mtime),
  frontmatter values and tags; protections keep customer hubs, `#keep` and
  `pinned: true` notes, protected folders, notes with recently edited
  backlinks and recently restored notes. Notes either move under `Archive/`
  keeping their original path (`mode: move`) or are flagged `archived: true` in
  place (`mode: flag`). Runs rewrite path-qualified links, leave an
  `## Archived Notes` breadcrumb on the customer hub, are capped by
  `max_per_run`, and are recorded in `.oil-archive.json` and the audit log.
  Runs are `manual`, `on_start` or `daily`. Off by default.
- **Archived notes leave the active index but stay retrievable.** BM25 and the
  fuzzy tiers keep a separate archive partition, and the semantic tier skips
  archived notes unless `index.embed_archived` is set. `search_vault` takes a
  `scope` — `active`, `archive`, `all` or `fallback` (active first, archive
  only to fill the page) — defaulting to `index.search`. Archived hits carry
  `archived: true`.
- **`manage_archive` tool** (`plan`, `apply`, `restore` by path or run id) — the
  tool surface grows to 16 — and `archive` / `restore` CLI commands with
  `--apply`, `--run=<id>` and `--json`. `get_health` reports archive status.

With `archive.enabled: false` (the default) search, indexing and every response
behave exactly as before.

### Changed

- **The published package is a single zero-dependency bundle.** The CLI is
  bundled with esbuild into `bundle/cli.js`, so installing it is a single
  registry request. On a proxied registry, a cold install drops from about 20s
  to about 2s. Former runtime dependencies are now devDependencies. The package
  is published as `@mcaps-microsoft/obsidian-intelligence-layer` to that org's
  GitHub Packages registry.

## [0.7.0] - 2026-10-01

OIL becomes an installable Copilot plugin, and the plugin ships a canvas that
shows what the agent did in your vault. The MCP tool surface is unchanged.

### Changed

- **`get_health` reports a `remedy`, not just a `reason`.** `semantic.reason`
  named the fault — `fetch failed (ECONNREFUSED)` — and left the caller to know
  that this means "install Ollama". `doctor` has carried remedies since it
  existed, but it is a CLI no MCP client runs, so the fix never reached an agent.
  An end-to-end run showed the cost directly: the agent reported the tier as down
  and stopped. `remedy` is `null` whenever the tier is healthy or merely warming,
  so the common response pays nothing for it.

  Deliberately *not* added: a `setup` or `install_semantic` tool. The remedy for
  a missing Ollama is a ~1 GB native install, which the host's shell already
  performs with approval prompts an MCP tool call has no equivalent of — and a
  16th tool would spend context on every request to serve one moment per machine.

### Added

- **OIL Vault Activity canvas.** The plugin now ships a Copilot canvas extension
  (`plugins/obsidian-intelligence-layer/extensions/oil-canvas/`). It shows which
  notes OIL changed, read, or surfaced in the current session, rendered with the
  vault's own theme and CSS snippets.
  - Each write gets a line-level before/after diff. A pre-tool hook snapshots
    the note just before the write runs.
  - Writes that OIL rejected, such as an mtime conflict, are reported as
    failures instead of changes.
  - The vault picker reads Obsidian's own vault list or lets you browse to a
    folder.
  - Analytics are stored in a local SQLite file under
    `~/.copilot/extensions/oil-canvas/artifacts/`, and can be backfilled from
    past Copilot session logs.
  - Obsidian itself is an Electron app and can't be proxied, so the canvas hands
    off to it with an `obsidian://` link.
  - Served on loopback only, behind a per-process token, a Host check and a
    strict CSP.
  - `.github/extensions/oil-canvas/` is a dev shim that imports the plugin copy.
    New manifest tests check that the extension stays where the CLI discovers
    it, and that it imports only Node built-ins and the SDK.
  - An Obsidian-style **Explorer**, with:
    - a vault file tree;
    - wikilink and tag navigation with back and forward;
    - hover previews;
    - a Ctrl+O quick switcher;
    - side panels for backlinks, related notes, a local graph, the outline,
      properties and history.
  - A **markdown editor** with syntax highlighting, `[[` autocomplete and split
    preview. Saves that conflict with a change on disk are refused.
  - Richer **analytics charts**: area chart, punchcard, heatmap, donut, latency
    histogram, treemap.
  - A **vault health** scan with a score and **Fix with Copilot**, which sends
    the findings into the session once you confirm.
  - **Search analytics**: how many searches the agent needed per prompt, how
    each search type performs (hits, zero-hit rate, how often a result was
    opened, latency), step-by-step search chains, and repeated zero-hit
    queries with **Fix with Copilot**. Also available to the agent as the
    `get_search_analytics` action.
  - **Lean across sessions.**
    - The store, server and importer load lazily, and sessions that don't call
      OIL never touch SQLite.
    - The server stops when the last panel closes, and the link graph is
      released after 5 minutes idle.
    - A shared-DB `busy_timeout` plus `BEGIN IMMEDIATE` took concurrent-writer
      `SQLITE_BUSY` failures to zero. A lock file allows one history import at a
      time.
    - A hidden panel defers refreshes and pauses animations.

- **Copilot plugin and marketplace.** `plugins/obsidian-intelligence-layer/`
  packages the MCP server as an installable Copilot plugin, and
  `.github/plugin/marketplace.json` makes this repository a marketplace, so the
  whole setup is two commands and no clone:

  ```bash
  copilot plugin marketplace add JinLee794/Obsidian-Intelligence-Layer
  copilot plugin install obsidian-intelligence-layer@oil-marketplace
  ```

  The plugin registers the server as `oil`, pinned to the latest **released**
  tag — not to `package.json`, which runs ahead of what is published. Its
  `.mcp.json` references exactly one variable, `OBSIDIAN_VAULT_PATH`; every other
  setting stays in `oil.config.yaml`, which survives plugin updates.
- **`oil-setup` skill — the only bundled skill, deliberately.** OIL's tools
  already document themselves: descriptions say when to call them, parameter
  schemas explain each option (`view: brief | full | write`), and a rejected
  write returns `agent_guidance.next_step` naming the exact recovery sequence. So
  the skill claims none of that territory. It covers what tool discovery cannot
  reach: the state where the server failed to start and there *are* no tools to
  consult, and remediation that lives in the user's shell — environment
  variables, `doctor`, and the fact that an MCP server is spawned once per
  session, so setting a variable mid-session fixes nothing.
- **`src/__tests__/plugin-manifest.test.ts`.** Asserts the plugin manifest, the
  marketplace entry and every documented `npx --package=...#v` invocation agree
  with the pin; that the pin names a released, non-prerelease version; and that
  the skill stays out of the tool surface's territory. None of it is
  hypothetical — an unpinned `doctor` command resolved to a branch without the
  `doctor` subcommand, and the prerelease tag the plugin first advertised was
  later deleted from the remote.

## [0.6.0] - 2026-08-20

Semantic search, incremental indexing, and reliable startup — plus a measurable
definition of "good results". The tool surface grows by one to 15 tools. With no
Ollama running, lexical and fuzzy search behave as they did in 0.5.5 —
including for terms that appear only in body prose, which is verified
with the semantic tier switched off — with one known exception noted under the
fuzzy tier below, where a query joins a word across a hyphen. `semantic_search`
returns an explained zero instead of lexical hits. Response *shapes* have
changed, though: see Migration, where four tools return a different container
than in 0.5.5.

### Added

- **A semantic tier in `search_vault`, backed by local Ollama embeddings.** It
  runs last in the cascade, only when the lexical tiers fail to cover the query,
  so entity lookups keep their millisecond path. Zero new npm dependencies, no
  native module, no vector database — normalised `Float32Array`s ranked by
  brute-force cosine, which stays well ahead of ANN territory below ~100k notes.
  The model is pulled on first run, vectors embed in the background, only changed
  notes are re-embedded, and the index persists to `_oil-vectors.json`. Without
  Ollama the tier reports itself unavailable and search continues.
- **BM25 lexical ranking** — an in-tree Okapi implementation (IDF, term-frequency
  saturation, length normalisation, field boosts) replacing hand-tuned constants.
- **Frontmatter is indexed.** Values flatten into dotted key paths
  (`opportunities.guid`) as their own weighted field; every TPID, account id and
  status was previously invisible to search. An exact-match tier ahead of BM25
  resolves identifier queries by whole-value equality and reports which field
  matched (`matched_by: ["frontmatter:tpid"]`).
- **`query_frontmatter` became a four-mode structured query** — no arguments to
  discover every key, `key` to list its values and counts, `key`+`value_fragment`
  to match a substring, or `where` to filter across fields. Adds `folder`,
  `order_by`, `limit`, and dotted paths in predicates.
- **`atomic_replace_section`** — overwrite one heading's body under the same
  `expected_mtime` check. Editing part of a note previously required
  `atomic_replace` with the whole file, which no read tool could produce. A
  missing heading is a `NOT_FOUND` listing `available_headings`, never a silently
  created section.
- **`obsidian-intelligence-layer doctor`** — reports whether the vault resolves,
  whether Ollama is reachable, and whether the embedding model is installed, then
  prints the *effective* settings after all configuration layers merge, annotating
  each one with the layer it came from. Exits `0` when everything checks out, `1`
  when a check failed, and `2` when a check could not be confirmed. An absent
  model is the last of those, and the distinction is not pedantry: OIL pulls the
  model on first use, which succeeds for a real name on a networked machine and
  fails permanently for anything else, and `doctor` cannot tell those apart from
  Ollama's tag list. Reporting either "fine" or "broken" there would be a guess.
- **Configuration from the MCP client**, which wires up a server through
  `command`/`args`/`env` and never through files inside the vault. Every semantic
  setting is reachable by CLI flag (`--no-semantic`, `--semantic-model`,
  `--semantic-endpoint`, `--semantic-min-score`, `--vault`) or environment
  variable. Resolution order is flags → environment → `oil.config.yaml` →
  defaults. Flags take the form `--flag=value`; a space-separated
  `--vault <path>` is rejected rather than silently ignored.
- **Configuration answers say which layer set them.** Every semantic setting
  carries derived provenance, so `get_health` and `doctor` name the layer that
  actually supplied a value instead of guessing at one. Turning the tier off via
  `OIL_SEMANTIC=off` now reports *"Disabled by OIL_SEMANTIC in the environment"*
  and `--no-semantic` reports the flag; both previously blamed
  `oil.config.yaml`, including on vaults that had no such file. Provenance is
  derived and never declared — a `provenance` key inside a vault's
  `oil.config.yaml` is stripped, so a vault cannot forge its own.
- **`get_health` reports startup and semantic state** — a `startup` block
  (`phase`, `attempts`, `duration_ms`, and a `reason` when not ready) plus the
  tier's `status`, `model`, `note_count`, `dimensions` and `reason`. It is
  deliberately ungated, so it is how a caller learns *why* other tools are
  waiting rather than guessing at a hang.
- **`get_related_entities` reports `hops` and `via` per entry, nearest first.**
  The traversal previously collapsed every hop into one flat set, leaving callers
  no way to rank or safely truncate.
- **Incremental index maintenance.** `GraphIndex` keeps a bounded log of changed
  notes, and derived indexes patch just those. Previously a one-character edit
  discarded every BM25 posting list and the whole fuzzy index: on a 10,000-note
  vault the next query stalled ~1.05 s (BM25) plus ~0.2 s (fuzzy). BM25 update
  overhead is now flat at ~0–5 ms regardless of vault size. The fuzzy index
  rebuilds outright once a delta exceeds 5% of the vault, because fuse.js
  renumbers its whole record array per removed document.
- **Startup and warm-start regression coverage.** `startup-contract.test.ts`
  asserts the ordering contract over an in-memory transport;
  `scripts/startup-contract.mjs` spawns the built artifact over real stdio and
  fails a handshake budget, run from outside the repo to prove cwd-independence.
  `warm-start.test.ts` asserts the work behind the handshake happens once.
  `scripts/verify-observed.mjs` checks these claims against the built artifact
  rather than in-process — it exists because the shutdown fix below was first
  written from the code and turned out to be false in the runtime a client
  drives. The startup gate was itself proven by injecting a warm-only delay
  proportional to persisted-index size: exactly one assertion fails, the scale
  one, so it detects the regression class it exists to prevent.
- **A CI workflow for pull requests** (`.github/workflows/ci.yml`) — lint, tests,
  startup contract and package smoke on Linux and Windows. Previously nothing ran
  until a push to `main`: the only workflow was `Publish`, and its run history
  contains no verification runs at all. The workflow ships *with* this release, so
  it has not yet executed on a pull request — the first PR against this branch is
  what will prove it.
- **Evaluation harnesses.** `bench/eval-golden.mjs` scores `search_vault` against
  scenarios with known answers, grouped so a change that helps one query kind
  while breaking another is visible instead of averaged away; baselines record to
  disk and `--compare` exits non-zero on a drop. `bench/ranking-strategies.mjs`
  isolates ranking policy from retrieval — it is what established that fusing
  beats any single tier. Its headline figure (93% hit rate versus 60%) predates
  the harness-honesty fix described under *Rank fusion* below and shares the
  mechanism that invalidated the other ranking numbers, so treat the margin as
  unconfirmed pending re-measurement; the ordering it establishes — fusion above
  every single tier — is a large enough gap that a degraded embedding tier would
  understate it rather than manufacture it. Also `index-liveness`,
  `semantic-probe`, `semantic-live-check`, `semantic-eval`, `rebuild-cost`,
  `tier-breakdown`, `floor-analysis` and `tool-surface-cost`.
- **A committed golden set anyone can reproduce.** A 54-note eval vault and a
  30-case golden set are checked into the repository rather than generated at
  run time, spanning eight domains that share no vocabulary so a paraphrase query
  has one defensible answer. The generator holds no PRNG, no UUID and no clock,
  so `npm run eval:vault:regen` followed by a clean `git diff` **and** a clean
  `git status` is the reproducibility check rather than a formality — both are
  needed, because `git diff` normalises line endings and will report success
  against a dirty tree on a `core.autocrlf=true` checkout. `.gitattributes` pins
  these fixtures to `text eol=lf` so the two agree. The CI gate scores both
  committed sets and asserts pass counts as fractions (`29/30`), so a failure
  names its denominator; `bench/README.md` records how to re-derive every
  published number and what one case is worth at each sample size. It exists
  because the previous fixture — 12 notes against a top-10 window — pinned hit
  rate at 100% and could not fail for a ranking regression at all.
- **Consistency and soak suites** — a multi-turn suite over a generated
  1,500-note vault (identical repeat results, smaller `limit` a prefix of a
  larger one, every ref valid input to the next tool, facet counts agreeing with
  predicate counts) and a 5,000-note 25-turn interleaved session asserting no
  drift between first and last turn.

### Changed

- **`semantic_search` is now actually semantic.** The tool is not new, but its
  meaning is: in 0.5.5 it combined fuzzy matching with full-content search, so
  the name promised something the implementation never did. It now queries the
  embedding tier directly, takes `filter_folder` and `filter_tags`, and reports
  *why* a result set is empty. `search_vault` remains the default for ordinary
  lookups and consults the same tier as part of its cascade.
- **The semantic tier counts the failures it swallows.** Graceful degradation is
  the correct runtime behaviour — an unreachable Ollama must not break a search
  — but it made two different events indistinguishable: a query that found
  nothing because the vault holds nothing similar, and one that found nothing
  because the embedding call failed. `SemanticIndex.degradation` now exposes
  `queryFailures`, `indexFailures` and `lastReason`, monotonic for the life of
  the index, so a caller can snapshot around a search and know whether that
  answer was a real one. Served behaviour is unchanged. This is what makes the
  distinction detectable at all: the failures are per call, and they do not move
  the tier's status, so a harness that samples status once at setup sees a
  healthy `ready` tier for an entire run in which individual embeddings were
  failing. `OIL_SEMANTIC_TIMEOUT_MS` is readable from the environment so the
  degradation path can be provoked deliberately rather than waited for.
- **Rank fusion is weighted by how much of the query each tier understood.**
  Equal weights let a tier that matched one word of a seven-word question outvote
  one that matched its meaning. The damping constant also drops from 60 to 10 —
  the classic value assumes many systems of similar quality, whereas these tiers
  differ by design and are now weighted by evidence, so damping their internal
  ordering discards signal twice.

  **Measured on the committed 30-case golden set: mean reciprocal rank improves
  from 0.875 to 0.894. Two of thirty cases improved, none regressed, twenty-eight
  are unchanged. Hit rate is unchanged at 30/30 and recall at 97.8%.** Both
  improvements are rank movements rather than new finds (`para-datacentre` 1→0,
  `para-machine-failure` 3→2), and primary accuracy holds at 9/9. The comparison
  was made by checking out the commit preceding both changes with `git archive`
  into a scratch tree, building it, and scoring **both** builds with the same
  external scorer against the same committed vault and dataset, so only `dist/`
  differed.

  **These numbers replace three earlier ones that were withdrawn, and the reason
  matters more than the correction.** Earlier drafts claimed hit rate 87%→93%,
  recall 72%→78% and MRR 0.664→0.707. Re-measurement shows hit rate and recall
  do not move **at all** — 30/30 and 97.8% on both builds, identical to the digit
  — and the MRR gain is **+0.019, not +0.043**. The original figures came from a
  harness that could not tell a ranking result from an infrastructure failure.
  The demonstration is direct: with a proxy that serves Ollama's `/api/tags`
  normally but returns HTTP 503 for embeddings after N calls, the pre-fix harness
  printed `hit rate 75%, MRR 0.688, recall 71%` and **exited 0**, with no
  warning. Per-call embedding failures were being scored as genuine, worse
  rankings. The fixed harness against the identical proxy refuses to score, names
  the affected cases, and exits non-zero.

  Two things were ruled out along the way, both by direct measurement. The
  embedding model is deterministic — the same query embedded eight times over
  raw HTTP, with no OIL code in the path, returns one distinct vector, bit for
  bit. And the ranking is deterministic given the same inputs: four rounds
  within one process and six separate processes produce byte-identical ranked
  lists with identical scores. The variance was never in the model or the
  cascade; it was load-dependent embedding failures being silently absorbed.

  **The new figures are reproducible under the conditions that broke the old
  ones.** Six consecutive runs on an idle machine are identical in every case
  line and all five aggregates, and three further runs at ~90% sustained CPU —
  the exact condition that produced the original 25-point spread — are
  byte-identical to that baseline, hashing to `0509C57F75368869` all four ways.
  That is nine identical scored runs spanning idle and saturated. The
  before-build is independently reproducible too (3/3 identical).

  One limitation is worth stating plainly: **hit rate is saturated at 100% on
  this set for both builds, so it can demonstrate a regression but not an
  improvement.** MRR is the only metric here with headroom. A set where hit rate
  can move would need queries harder than a human would call unambiguous, and a
  saturated honest set is preferable to a tuned one.

  The damping change remains a reasoned default rather than an observed
  improvement — and that now rests on measurement rather than on a fixture that
  could not answer. Patching the constant in the built artifact and diffing full
  ranked lists to nine decimal places across all 30 cases: every quality metric
  is byte-identical for k=10 and k=60 (30/30, MRR 0.894, recall 98%, primary 9/9).
  Scores change on 142 of 237 lines, but **ordering changes in exactly one case,
  at ranks 2–6, entirely among notes irrelevant to that query — no relevant
  document moves anywhere.** `ranking-strategies.mjs` agrees independently: k=10,
  k=60 and k=200 all give MRR 0.869, so a 20× spread in the constant is
  invisible. The earlier "0 of 12 cases differ" now has its explanation: the
  12-note fixture vault is smaller than the harness's own top-10 window, which
  pins hit rate at 100% and leaves a fusion constant nothing to move. That vault
  cannot fail for a ranking regression at all.
- **Responses are compact JSON.** Indentation was 25% of every payload
  (17,377 → 13,055 chars across ten representative calls) and nothing on the
  receiving end renders it.
- **`path` is the reference; `ref` appears only when it adds information.** Every
  list item and envelope carried the same string twice — about a quarter of a
  `get_related_entities` payload (measured 26.7–27.2%). `ref` is now emitted only for section-scoped
  results, as `path#heading`. Removed `customer_ref`, `orphaned_meeting_refs`,
  and `query_frontmatter`'s duplicate `matches` array.
- **The fuzzy tier no longer indexes note bodies by default.** BM25 already
  indexes them with term statistics, so fuse.js was making a slower second pass
  over the same text — 87–97% of that tier's work on a 1,200-note vault. But
  "BM25 already indexes them" holds only for words the query spells the way BM25
  stored them, and that is a narrower guarantee than it sounds. BM25 looks terms
  up exactly, so during development anything whose target appeared nowhere but
  body prose had no tier left to catch it. Misspellings were the obvious casualty
  — measured at **54.8%** of typo queries lost outright over an N=442 probe, or
  **78.6%** counting only those 0.5.5 could find. But **correctly spelled**
  queries were affected too, wherever BM25 tokenises differently than the reader
  types: `kube-proxy` is stored as two tokens so `kubeproxy` misses,
  `getUserById` is stored as one so `userById` misses, there is no stemming so
  `analysis` does not reach `analyses`, and prefix expansion is forward-only so
  an infix like `netes` does not reach `kubernetes`. Of 18 such probes, 7
  regressed and 4 of those were spelled correctly.
  This is repaired before release by a last-resort pass, gated on the same
  `fullCoverage === false` primitive the semantic tier uses, over a deduplicated
  term list rather than raw prose. It is built lazily, so a process whose queries
  never trip the gate never builds it, and it fires on about 6% of realistic
  queries. The cost win is kept and body-prose recall resolves again — verified
  over stdio with the semantic tier switched off, so the recovery cannot be
  attributed to embeddings. It repairs 6 of the 7 regressed probes; **`kubeproxy`
  still misses `kube-proxy`**, because joining a word across a hyphen is beyond
  what edit-distance fuzzy matching can reach. That case is a genuine remaining
  gap, not a rounding error.
  The three tiers are weighted toward different jobs rather than split cleanly
  between them: BM25 leads on exact terms and identifiers, fuzzy on misspelled
  names, semantic on meaning. They still overlap — a result routinely matches on
  more than one tier, which is why `matched_by` is a list.
- **`score` is comparable across code paths.** Escalated queries returned raw
  reciprocal-rank sums (~0.016–0.033) while direct answers returned a 0–1 value.
  Both now normalise to the top hit. Rank order is unaffected; it remains a
  relative ranking signal, not an absolute confidence.
- **`search.exclude_folders` / `OIL_EXCLUDE_FOLDERS`.** Vaults keeping tooling,
  templates or agent logs alongside notes had them competing for rank — on one
  vault, 4 of 10 results for a customer question were skill and prompt documents.
  Excluded folders drop out of every tier while graph traversal, frontmatter
  queries and the audit log still see them. An explicit `filter_folder` overrides.
- `GraphIndex` exposes `dirty` and `flush()`, and reads split into a parallel
  `readNote` and a synchronous `applyNote` applied in vault order, so concurrency
  cannot make an ambiguous wikilink resolve differently run to run.
- `get_health` no longer reports `tool_surface` — a hand-maintained literal
  restating a list the client already holds from `tools/list`.
- Removed `searchVault()` — live production code that `cascadeSearch()`
  superseded, not a dead test-only duplicate — along with the unregistered
  `orient` and `composite` modules and the superseded write-approval gate.
- `bench/`, `scripts/` and `src/__tests__/` are type-checked by `npm run lint`
  via `tsconfig.check.json`. They were excluded, which is how a benchmark kept
  calling a deleted API unnoticed.
- Wall-clock performance ceilings moved behind `OIL_PERF=1` (`npm run
  test:perf`). They assert absolute latency, which is only meaningful on an idle
  machine — under load they failed on unmodified `main` too, and a gate that
  cries wolf is one people learn to ignore.
- The last absolute ceiling still running in the default suite is now behind the
  same flag. `startup-contract.test.ts` asserted a 1,500 ms handshake budget on
  every `npm test`, which is why that file, not only the watcher, flaked under
  load. Downgrading it costs nothing, and that is worth stating precisely rather
  than asserting: with vault work deliberately moved back in front of the
  transport — the exact regression the budget existed to catch — the handshake
  took 446 ms, so the budget **passed** while the structural assertion beside it
  (`hydration.ready === false`) failed, along with six other cases. The ceiling
  was not merely noisy; on this fixture it was strictly weaker than the check it
  sat next to. Run `OIL_PERF=1` on an idle machine to assert it; by default a
  breach is reported as a warning.
- The end-to-end `scripts/startup-contract.mjs` gets the same treatment, and it
  was the one still failing releases. It asserted absolute handshake budgets on
  every `check:release` run. Across five consecutive runs of unmodified code on
  an idle machine the warm handshake ranged **1,506 ms to 25,003 ms** and the
  corrupt-index handshake **1,592 ms to 12,149 ms** — an 8,000 ms budget fails
  three of those five while the code is correct. Its own "is this machine busy?"
  guard could not save it for two reasons: it is sampled once before any work,
  so it cannot see load arriving later — and in `check:release` this script runs
  straight after a full vitest suite — and it was sampled immediately after the
  script writes 2,000 fixture notes, so it measured its own I/O storm rather
  than the machine, reading 5,464 ms against 1,259 ms for the identical
  handshake on the identical vault later in the same run. That inflated every
  derived ceiling fourfold *and* reported an idle box as loaded. The baseline is
  now taken before the fixture is built.
- Gating the E2E timings costs no coverage, and that is measured rather than
  argued. With vault hydration deliberately moved in front of the transport, the
  gated script still exits `1` — failing on the ordering assertion and on the
  missing-vault path. The same injection also retired the one timing check kept
  hard-asserted: "warm handshake is independent of vault size" read 668 ms for
  2,000 notes against 762 ms for 5 and **passed** while the ordering assertion
  failed. That is structural rather than a badly chosen threshold — by that
  point the large index is persisted, and loading a persisted index costs less
  than process-spawn noise, so a warm-versus-warm ratio cannot see a cost that
  is paid on a cold build. It is now reported, not asserted. What guards the
  contract is the ordering assertion, which needs no clock.
- These two entries and the harness fix above are the same defect wearing
  different clothes, and it is worth naming: **a gate that reports a number it
  cannot reproduce launders an environmental failure into what reads as a
  result.** That is not a figure of speech here: an HTTP 503 from Ollama was
  printed as `hit rate 75%, MRR 0.688` with a zero exit status, and machine load
  was printed as a contract failure on a correct build. Every remaining assertion in both startup-contract harnesses
  is structural — readiness is announced before the vault is read, the index
  hydrates behind the handshake, a missing vault is reported rather than fatal,
  a corrupt index is rebuilt, concurrent sessions report a coherent index, and
  closing stdin exits through the shutdown path. Those hold or fail regardless
  of how busy the machine is. The milliseconds only ever quantified them.
- Taken together these were the dominant source of `check:release` flakiness.
  With them gated, `npm run check:release` completed green end to end — lint,
  38 test files, the package smoke test, the E2E startup contract and
  `verify:observed` — which it had not previously managed on this machine, and
  it did so on two consecutive runs, the second with 57 new fixture files in
  scope. That is two observations rather than a determinism claim: a handful of
  watcher tests remain timing-sensitive and are declared with `{ retry: 2 }`, so
  "deterministic" is still the goal rather than a measured guarantee.
- **`npm run verify:observed` is now release-gating.** It runs nine assertions
  against a real server over stdio — the claims in these notes that are about
  runtime behaviour rather than code shape. It previously printed its findings
  and always exited `0`, so a contradiction was a line of text nobody's build
  read; it now sets a non-zero exit code and runs as the last stage of
  `check:release`. Proven by injection rather than assumed: with the persisted
  index deliberately prevented from loading, the run drops to `5/9`, names the
  four claims it contradicts, and exits `1`; reverted, it returns `9/9` and
  exits `0`. `bench/burst-cost.mjs` ships alongside it so the burst-coalescing
  figures have a script anyone can re-run.

### Fixed

- **The server no longer fails to start on a cold or slow vault.** The stdio
  transport was connected *last*, after the graph build, semantic load, watcher
  and tool registration — so a client's `initialize` sat behind a full vault
  index. Measured A/B against the pre-fix build over real stdio, three cold runs
  each, semantic off, on a local SSD:

  | notes | before | after |
  |-------|--------|-------|
  | 2,000 | 1,923 / 2,006 / 2,040 ms | 613 / 441 / 421 ms |
  | 6,000 | 5,107 / 9,172 / 9,780 ms | 752 / 1,165 / 969 ms |

  The point is the shape rather than any single number: before, the handshake
  scaled with vault size; after, it does not. The SDK gives up at 60 s
  (`DEFAULT_REQUEST_TIMEOUT_MSEC`), so a vault large enough — or storage slow
  enough, which is where synced and network folders bite — could extend that
  curve past the ceiling and never connect at all. That end of the curve is an
  extrapolation, not something reproduced here. A small vault stays far under it:
  a 273-note vault handshook in 446 ms even before the fix, so the intermittent
  failures reported on small vaults are **not** explained by this and their cause
  is not established. The transport now connects first and vault work runs behind
  a hydration gate.
- **A burst of file changes no longer costs O(vault) per file.** The watcher gave
  every changed path its own debounce timer, so a sync, a `git pull` or a bulk
  rename produced one re-index and one search invalidation per filesystem
  *event* — in practice more than one per file, since a newly synced note arrives
  as both an `add` and a `change`: a 12-file burst produced 18 of each, against 3
  now. Each of those rebuilt every backlink in the vault, 85% of the cost of an
  edit at 6,000 notes. Changes now collect into one window (300 ms trailing,
  shared across paths, capped at 2 s — measured from the first change of a
  window, not from the previous flush — so a continuous stream cannot defer
  indexing indefinitely) and apply as a batch that re-resolves only the edited
  notes' own links. The whole-vault pass is reserved for changes that alter what
  a wikilink can point at: a renamed title, a note appearing, a note deleted; a
  bulk delete costs one pass, not one per note. The durable result is the shape:
  a 200-note burst used to resolve 200 × vault-size notes (75,800 at 379 notes,
  1,200,000 at 6,000) and now resolves exactly 200 at every vault size. Wall
  clock on one machine, where the absolutes are I/O-bound: **2,278 ms → 133 ms at
  6,000 notes**, **427 ms → 97 ms at 379**.
- **A link whose target arrived later never resolved.** Re-resolution read from
  each note's already-resolved links, which by then held paths with anything
  unresolvable silently dropped — so the raw name was gone and no later pass could
  recover it. `[[Later]]` written before `Later.md` existed stayed broken for the
  life of the index, and the running index diverged permanently from what a
  rebuild produced. Resolution now reads the raw names that were being retained
  for persistence all along, making it idempotent. One divergence from a rebuild
  remains and predates this release: where several notes answer to the same name,
  which one an ambiguous link resolves to can still depend on the order the
  changes arrived in. Every link resolves, and always to a note that legitimately
  holds the name. See `KNOWN_ISSUES.md`.
- **A repeat connect no longer re-reads the whole vault.** The persisted index was
  working, but everything behind it repeated every session and could repeat
  forever. `buildIncremental` stat'd notes one at a time while chokidar's
  recursive scan ran concurrently, so each connect traversed the vault twice at
  once — stats now issue with bounded parallelism and the two walks are
  serialised. Worse, indexing was never persisted unless it finished before the
  client disconnected, so any vault slow enough that re-indexing outlasts a
  session *never converged*; the index now checkpoints during the rebuild, at the
  128-note batch boundary that follows every 500 notes indexed or two seconds
  elapsed — so a logged checkpoint lands at 512, not 500. Time to a hydrated
  2,000-note index fell about **5x** (measured 4,989 ms → 1,004 ms on one
  machine; the ratio is the durable result, the absolutes are I/O-bound and vary
  with the storage under the vault).
- **Revalidation no longer waits for the file watcher.** Serialising the two vault
  walks was right; the order was not. Gating revalidation behind the watcher's
  recursive scan meant any session shorter than that scan did no index work at
  all. Measured on 6,000 notes after a mass invalidation, outstanding work now
  falls monotonically to zero across short sessions (4592 → 4080 → 3056 → 2032 →
  1008 → 0) where before it did not move.
- **The server now notices, and survives, the end of a session.** A stdio client
  does not ask a server to stop, it kills it: `SIGTERM`, then `SIGKILL` two
  seconds later, and on Windows the first is a `TerminateProcess` that runs no
  handler. `StdioServerTransport` subscribes only to stdin's `data` and `error`,
  so its `onclose` never fires for a disconnect either. The server hung on stdin
  EOF until the client escalated, holding a watcher over the whole vault the
  entire time — observed leaking across sessions. stdin's hangup is now watched
  directly, and the exit is prompt: measured across adversarial closes at every
  point in the startup lifecycle, the process exits code 0 having run its
  shutdown path, typically within 60–230 ms and at worst around half a second
  mid-build. The one thing to know is that the clock starts when the transport
  connects, not when stdin closes: a client that closes stdin before the
  handshake completes waits for startup to reach the connect, then exits.
  Durability does not depend on any of this: checkpointing is the guarantee,
  because no shutdown path can be relied on.
- **A file-watcher error no longer kills the process.** `VaultWatcher` attached
  `add`/`change`/`unlink` handlers but no `error` handler, and a chokidar instance
  with zero `error` listeners *throws* on `emit("error")` — EMFILE, ENOSPC and
  EPERM are routine on Windows with OneDrive or antivirus in the path. The error
  is recorded in `get_health.watcher.last_error` and the watcher keeps serving.
- **A corrupt persisted index is rebuilt rather than fatal.** A truncated or
  malformed `_oil-graph.json` is discarded and the vault re-indexed; the server
  reaches `ready` and answers normally. Note that a *truncated* file is discarded
  silently — the "index corrupt, will rebuild" diagnostic covers version
  mismatches and bad node shapes, so do not rely on a log line to tell you a
  rebuild happened.
- **A missing or unreachable vault is diagnosed, not fatal.** A nonexistent path
  exited 1 with a raw `ENOENT ... scandir` stack. Startup now preflights the
  vault, completes the handshake regardless, and retries with backoff, so a drive
  that mounts late heals itself instead of requiring a restart.
- **Unhandled rejections and uncaught exceptions no longer end the session.**
  There were no process-level guards anywhere, and a background
  `void semantic.refresh(graph)` rejection terminates the process on Node 20+. A
  degraded server that reports its own state beats a dead one.
- **File-watcher readiness is reported.** chokidar observes nothing until its
  initial scan completes — seconds on a large vault — and edits made in that
  window were silently lost with no way to tell. `whenReady()` is exposed and
  `ready` appears in `get_health`. Found by an end-to-end liveness harness on a
  2,000-note vault, where an edit just after startup never reached the index.
  Both landed in `d08494e`, before the startup work above rather than as part of
  it; they are listed here because `d08494e` postdates 0.5.5 and this is the
  release that ships it.
- **The vector index only refreshed on queries that reached the semantic tier.**
  `ensureFresh` hung off the tier itself, which the cascade runs only when the
  lexical tiers fail to cover a query — rare in an entity-keyed vault. A vault
  could be edited all day and stay stale, and the query that finally needed
  meaning then ranked against stale vectors. Reconciliation now happens on every
  search, at the cost of a version comparison when nothing changed.
- **The semantic tier reported `ready` without ever reaching Ollama**, and a
  once-reachable Ollama was trusted forever. A complete vector sidecar lets the
  tier rank notes, but every *query* still has to be embedded — so `get_health`
  claimed health while searches silently returned nothing. Readiness now requires
  the endpoint to answer at least once, and a failed call clears the verification
  so the next refresh re-probes. Caught by the packaged smoke test.
- **Ollama failures are diagnosable.** Node's fetch describes every transport
  failure as a bare "fetch failed" and puts the useful part on `cause`; that
  string, and Ollama's own error body behind an `HTTP 400`, now reach users
  through `get_health`, `doctor` and search responses.
- **The semantic relevance floor never rejected anything.** Measured against
  `nomic-embed-text` on a 360-note vault, real queries score 0.554–0.749 against
  their best note, gibberish tops out at 0.531 and off-topic English at 0.454 — so
  the 0.45 default sat below every noise score and "no match" was unreachable. The
  default is now 0.5; `zzxqq wibblewobble` returns nothing where it previously
  returned five results.
- **The semantic tier fired on almost every query.** Escalation required *both*
  full term coverage and a full page of results, but a specific query rarely
  returns ten notes — so a query BM25 had completely understood still paid for an
  embedding round trip. It is now gated on term coverage alone: if every term
  matched, there simply are not more notes about it. On 5,000 notes an exact-title
  query went from 2 embedding calls to 0.
- **The fuzzy tier is restricted to name-shaped queries (≤ 3 terms).** At 5,000
  notes fuse.js costs 360x BM25 for a one-word query and 3,000x for four — roughly
  a second for a seven-word question — because bitap runs per token per document.
  A natural-language question is never a misspelled note title, so it was paying
  most for the tier least able to answer it. Cascade latency dropped from 438 ms
  to 10 ms (p50).
- **Ranking is deterministic.** BM25 ties now break by path, so an incrementally
  updated index cannot order two equal-scoring notes differently from a freshly
  built one. Exact frontmatter matches return in a deterministic order rather than
  index insertion order — a category query like `at-risk` previously returned a
  different window after unrelated writes — and report `total_matched` and
  `truncated`.
- **`appendToSection` writes to the section `read_note_section` reports.** It
  ended a section at the next same-or-higher heading while `parseSections` ended
  it at the next heading of any level, so a write to a heading with sub-headings
  landed outside that section, and a write to a note's H1 went to end-of-file. It
  reported `executed` either way, so an agent verifying its own write could not
  find it.
- **`npm run test:package` could not run under pnpm or on modern Node for
  Windows.** It drove the package manager named by `npm_execpath` — pnpm, for a
  pnpm developer, which does not implement `pack --pack-destination` — and the
  `npm.cmd` fallback fails with `EINVAL` on current Node. It now resolves npm's
  own `npm-cli.js` and runs it under the active Node. The release gate was
  silently unrunnable for pnpm users.
- **The idle-schema guard measured the wrong string.** `totalSchemaChars()`
  stringified raw zod internals and silently dropped every `.describe()`, so it
  could not catch description bloat. It now sizes the JSON Schema the client
  actually receives — real surface is 15 tools, 9,723 chars.
- Stop reporting a name-fragment match as an identifier match:
  `ACC-NORTHWIND-001` ranked a note because the token `northwind` appeared in its
  title, returning the same results as the meaningless `NORTHWIND-001` with no way
  to tell them apart.
- Retry the vector sidecar rename once on Windows, where a scanner can hold the
  destination open briefly (`EPERM`/`EBUSY`) and lose the save. The temp file is
  also suffixed randomly rather than by process id, which made two indexes over
  one vault race for the same path.
- Assert the server version matches `package.json`. It was duplicated in
  `src/version.ts` behind a comment asking people to keep them in sync, so a
  published server could report the wrong version through `get_health`.
- `query_frontmatter` reports `total_matched` before truncation; it previously
  returned the post-truncation length as `count`, so a capped result was
  indistinguishable from a complete one.
- Fix two latent type errors surfaced by the widened lint scope: a `ParsedNote`
  test fixture missing `title`, `wikilinks` and `tags`, and a benchmark calling a
  `graph.getAllNodes()` method that does not exist. Also drop a `tier` field that
  `logWrite` no longer accepts, which broke `tsc --noEmit`.
- A rejected `_oil-graph.json` now logs the same way whichever way it broke.
  The four rejection paths had drifted apart — three said *corrupt* or
  *mismatch* and *will rebuild*, while a parse failure said *unreadable* and
  *falling back to full build*, sharing no word with its siblings. The discard
  was always logged, but a search for the obvious terms did not find it. All
  four now read *"Graph index corrupt or unreadable (…) — will rebuild"*, which
  is equally true of a truncated file and an unreadable one. Worth knowing when
  reading for it: these lines come from background indexing, so they arrive
  *after* `[OIL] MCP server ready`.

### Migration

One tool is added (`atomic_replace_section`, 14 → 15) and none are removed or
renamed. Calls keep working, but **responses changed shape, and for four tools
the change removes a container a 0.5.5 caller indexes into** — that is a crash,
not a silent `undefined`, so read this list before upgrading:

| Tool | Change | A naive 0.5.5 caller |
| --- | --- | --- |
| `search_vault` | bare array → `{count, tiers_used, escalated, results}` | **breaks** — array methods on an object |
| `query_frontmatter` | `matches[]` removed | **breaks** — iterating `matches` |
| `check_vault_health` | `orphaned_meeting_refs[]` removed | **breaks** — iterating the array |
| `get_health` | `tool_surface{}` removed | **breaks** — property access on the object |
| nine others | `ref` / `customer_ref` narrowed or dropped | degrades to `undefined` |
| `atomic_append` | unchanged | unaffected |

Also worth knowing:

- **`matched_by` is always an array**, never a bare string — treat it as
  `string[]`. It carries two entries when tiers co-match (`lexical+fuzzy`,
  `lexical+semantic`).
- **`search_vault`'s envelope fields are not all unconditional** — `escalated` is
  present only when the cascade escalated. Read defensively.

- **`semantic_search` answers differently.** It was fuzzy-plus-full-text under a
  semantic name; it is now embedding-backed. Callers that wanted the old broad
  lexical recall want `search_vault(query, limit)`, whose response adds
  `tiers_used`, `escalated` and per-result `matched_by`. With no Ollama reachable
  `semantic_search` returns zero results and says why, where 0.5.5 returned
  lexical hits — this is the one behaviour that changes without Ollama present.
- **`search_vault` responses carry `tiers_ran` alongside `tiers_used`.**
  `tiers_used` is unchanged and still lists the tiers that *contributed* results;
  `tiers_ran` lists the tiers that *executed*, so a tier that ran and matched
  nothing is no longer indistinguishable from one that was never consulted. That
  ambiguity was not hypothetical — it caused a false report during this release's
  own validation, where `tiers_used: ["lexical"]` was read as "semantic never
  escalated" when semantic had in fact run and returned nothing. A tier appears
  in `tiers_ran` only if it was in a position to serve: a disabled or unreachable
  semantic tier is still called by the cascade, and counting that as a run would
  put the same untruth in a new field.
- Anything thresholding on the raw `score` number should switch to rank or
  `matched_by`.
- **The semantic tier is on by default** and will pull `nomic-embed-text`
  (~274 MB) the first time it runs if Ollama is reachable. `OIL_SEMANTIC=off`
  opts out entirely.
- **Search can now legitimately return zero results.** The relevance floor
  previously admitted everything, so a nonsense query still produced hits.
- `_oil-vectors.json` lives in the vault and grows with it — roughly 4 MB per
  1,000 notes. Vaults under git or Obsidian Sync should ignore it; it is a cache
  and is rebuilt from the notes.
- Vaults that keep tooling or archives alongside notes can set
  `search.exclude_folders` / `OIL_EXCLUDE_FOLDERS` to keep them out of rankings.
- `npm test` no longer runs the wall-clock performance ceilings; use
  `npm run test:perf` on an idle machine.

### Known limitations

Shipped deliberately, with the evidence that justified each call.

- **A query that joins a word across a hyphen does not reach its target.**
  `kubeproxy` still misses `kube-proxy`. BM25 stores the target as two tokens, and
  the last-resort fuzzy pass works by edit distance, which cannot concatenate
  across the boundary. It was one of 7 regressed probes out of 18; the other 6 are
  repaired. Concatenation-aware matching is a different mechanism than edit
  distance, so it is left for a release that can measure it rather than bolted on
  here.
- **The semantic relevance floor is corpus- and model-specific.** The 0.5 default
  was measured against `nomic-embed-text` on a 360-note vault; on the 12-note
  fixture it costs one rank position on a typo query, and on a very different
  corpus it may sit in the wrong place entirely. `bench/floor-analysis.mjs`
  measures the real-versus-noise separation for a given vault, and
  `OIL_SEMANTIC_MIN_SCORE` applies the answer. The floor governs embeddings, not
  BM25, so "no match" is reachable for gibberish but not guaranteed for
  everything irrelevant.
  Note also that 0.5 sits *inside* the noise band it was derived from, not above
  it: gibberish was measured at 0.451–0.531, so the top of that band still
  clears. Observed on a 273-note vault with the tuned model — `zzxqq
  wibblewobble` and `qwertyuiop asdfghjkl` both return nothing, but `zzzqqxwv
  nonexistent term` returns two notes at 0.5174 and 0.5044. Gibberish carrying
  ordinary English words embeds close enough to real prose to clear the floor.
  The separation is real but the margin is a few hundredths, so treat "no match"
  as reliable for pure nonsense and best-effort otherwise.
- **The golden set's typo cases assert the fuzzy tier but do not forbid escalation.**
  `expectTiers: ["fuzzy"]` passes today, and three of the five typo cases also
  escalate to the semantic tier. That is recorded in the dataset rather than
  hidden, but it means those cases assert "fuzzy participated", not "fuzzy alone
  answered this". A change that quietly made semantic do the work would still
  pass them.
- **Semantic hits can still rank mid-page on some queries.** Coverage weighting
  and a smaller `k` moved the worst cases up sharply — worst observed
  first-relevant rank fell from 9 to 7 — but a correct answer can still land
  around rank 6–7 when many notes share query vocabulary. The remaining lever is
  the coverage floor, which the golden set can score.
- **Some notes are genuinely not retrievable by meaning.** One golden case
  (`disaster recovery`) is absent from the tier's results under every
  representation tried, because its body is CRM metadata and its concept appears
  only as an abbreviation in the title. Expanding known abbreviations before
  embedding is the untested idea.
- **A second "identity" vector per note does not help.** On a 360-note vault,
  embedding title, tags and headings separately and scoring `max(full, identity)`
  left targets reachable in the top ten at 6 of 8 — exactly matching the single
  full-text vector — while regressing two cases. It is cheap (41 s versus ~6
  minutes for a full pass), so it is worth retrying if the embedding recipe
  changes, but on current evidence it buys nothing.
- **The tier recovers from an Ollama outage on the next vault change, not
  immediately.** A failed call marks it unavailable and forces re-verification,
  but nothing re-probes on a fixed interval, so a restarted Ollama with an
  otherwise idle vault stays unused until something is edited.
- **Shutdown does not drain an in-flight refresh.** A background embed can
  complete after the server stops accepting requests. The sidecar write is
  replace-by-rename, so the risk is a wasted write rather than a corrupt file.
- **fuse.js is the most expensive component on every axis** — query, build and
  update cost — for the narrow job of catching a misspelled name. At 5,000 notes
  it costs 360x BM25 for one word and 3,000x for four. The query-shape gate bounds
  the damage; replacing it with an in-tree bounded edit-distance match over the
  title vocabulary would be faster and one dependency lighter.

## [0.5.5] - 2026-08-07

### Fixes

- Build `dist` during Git dependency installation so the declared `obsidian-intelligence-layer` executable is present and runnable
- Document an explicit `npx --package` MCP configuration that resolves the packaged executable consistently

### Tests

- Pack and install the release artifact in a clean temporary project, verify the CLI entrypoint and platform shim, complete a real MCP initialization handshake, and list the server tools
- Require lint, unit tests, and the package startup smoke test in the publish workflow and before manual publication

## [0.5.4] - 2026-08-07

### Fixes

- Write the persisted graph index atomically (temp file + rename) so a concurrent reader can no longer observe a partially written file and discard the index, which forced repeated full rebuilds
- Await index persistence during cold start so an early shutdown cannot leave the vault without an index and trigger another full rebuild on the next start
- Retry the index rename on transient Windows `EPERM`/`EACCES` while another instance holds the file open
- Skip the redundant second index read during warm start, which re-parsed the whole file and discarded live watcher and write updates
- Reset the `building` flag when index persistence fails
- Sweep temp files orphaned by an interrupted save instead of leaving them in the vault

### Improvements

- Report why the graph index could not be read instead of silently falling back to a full rebuild

### Tests

- Add regression coverage for incremental startup: live-update preservation, insert and delete handling, temp-file cleanup, and building-flag reset

## [0.5.3] - 2026-08-04

### Fixes

- Normalize CRLF line endings across parser boundaries so section retrieval works for Windows-authored notes
- Prevent stale reads by normalizing Windows paths, fixing watcher exclusions for dotted vault roots, revalidating cached notes by modification time, and reindexing writes inline

### Tests

- Add regression coverage for CRLF parsing, retrieval, cache revalidation, watcher invalidation, write consistency, and response truncation

## [0.5.2] - 2026-04-21

### Fixes

- Adjust padding and dimensions in safe writes animation for improved layout

## [0.5.1] - 2026-04-13

### Docs

- Add animated HTML previews and GIFs for customer workflows, safe writes, search & inspect, and audit log
- Add GIF capture script (`capture-gifs.mjs`) for generating docs assets
- Update README with new showcase GIF references
- Migrate Showrunner skill to `showrunner-video`, add scene-types reference

## [0.5.0] - 2026-04-13

### Features

- Overhaul overview GIF and HTML preview with 10 animated scenes
- Add dedicated code-terminal scenes for install CLI and `.vscode/mcp.json` setup
- Add search capabilities showcase scene (`search_vault`, `semantic_search`, `query_frontmatter`)
- Add "How OIL Saves Tokens" pipeline funnel and updated KPI scorecard

### Docs

- Rewrite overview storyboard: title, problem statement, comparison, quick setup (section header + terminal + mcp.json config), search tools, token funnel, KPI stats, closing
- Highlight `OBSIDIAN_VAULT_PATH` as the only required configuration throughout setup scenes

## [0.4.0] - 2026-04-13

### Features

- Enhance frontmatter ID extraction and section parsing

### Fixes

- Add TPID auto-resolution to `get_customer_context`, fix test setup
- Skip real-vault bench when vault path missing (CI)

## [0.3.1] - 2026-04-07

### Performance

- Eliminate disk I/O from `contentSearch`, remove dead config

## [0.3.0] - 2026-04-04

### Features

- Add new retrieval tools for related entities and semantic search
- Enhance retrieval tools with search functionality and word count utility

### Refactors

- Simplify search functionality and remove semantic model support

## [0.2.0] - 2026-03-28

### Features

- Optimize MCP tool surface — consolidate tools, add domain routing
- Comprehensive account review workflows, delegation frameworks, and CSU commitment validation
- Add eval persistence and regression detection script
- Add Obsidian vault instructions for local knowledge management and CRM integration

### Fixes

- TPID auto-resolution for vault customer lookups + Windows path normalization
- Correct npm command in publish workflow and update subtree remote in sync script
