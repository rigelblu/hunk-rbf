---
title: hunk-rbf
---

Fork-specific product guidance for Hunk. The upstream project README remains at the repository root.

# 🔵⋯ Undo keeps the edits jj already recorded — local release 0.21.4

In `hunk log`, pressing `u` no longer throws away your working copy's latest edits. jj records them as a working-copy snapshot whenever a jj command runs after you edit: opening a review, `jj status`, or an agent's `jj describe`. Undo used to undo that snapshot and put the files on disk back, with no confirmation. Now Hunk refuses with jj's own `Error: Nothing to undo` when the operation it would undo is a working-copy snapshot. After an agent's `jj describe`, the first `u` undoes the describe and keeps your edits, and the second reaches the snapshot and refuses. Any other Undo still runs at once, with no prompt.

No configuration migration is required.

# 🔵⋯ Describe again on jj 0.47.1, with steadier history — included from 0.21.3

`e` and `E` work again on jj 0.47.1. Describe runs only on the jj version its native tests have measured, and 0.47.1 now passes them. On jj 0.46.0, `e` and `E` stay off: upgrade jj to use them.

Automatic history refresh keeps working in a new Git repository, where your first commit appears without a manual refresh, and in a secondary jj workspace, where it now watches the shared operation log. Each Git history check reads only hashes and refs, so large repositories stay light.

In `hunk log`, extending a selection with `v` refuses to take in a revision from another branch, so a range review always covers exactly the rows you selected. PageUp, Home and PageDown work at the first and last rows, short terminals keep the status line, the cutoff graph keeps lanes in parent order, and changing `trunk()` with `jj config set --repo` refreshes history.

No configuration migration is required.

# 🔵⋯ Trust `(empty)` while an agent edits — included from 0.21.2

In `hunk log`, a working copy, meaning any workspace's `@`, no longer shows `(empty)`. History reads without recording working-copy edits, so Hunk can't tell whether a working copy is empty while you or an agent edit it. Committed revisions with no changes keep their yellow `(empty)`. See _Empty JJ revisions_ below.

For extension authors: the bundled JJ provider omits `isEmpty` for working copies. Detect the field by presence, and read `undefined` as unknown.

No configuration migration is required.

# 🔵⋯ Rebase from the highlighted revision — included from 0.21.1

In `hunk log`, highlight a revision and press `R`. Rebase starts from it, with no separate source step. Its line starts with `<< move >>`, and the `<< onto >>` caption names the source and the destination. A revision the move leaves empty stays in history, as in JJ; abandon it with `a` if you don't want it.

The history view holds still while you rebase, squash or abandon: rows keep their layout when an operation starts or ends, and cancelling returns the exact view you started from. The mouse wheel only scrolls history. It never moves the highlight, the Rebase destination or Squash's Into target. A choice scrolled out of view stays pinned under the history with its own `⧉`, and Enter still acts on it.

`⧉` copies the full change ID and says `Copied <change ID>`. `y` and **Copy commit ID** copy the commit ID and say `Copied commit <id>`. During Abandon, moving the highlight moves the target, so Enter abandons the highlighted row. A ready Rebase, Squash, Abandon or Describe runs even while Hunk checks history for changes.

No configuration migration is required.

# 🔵⋯ Squash selected JJ revisions — included from 0.21.0

In `hunk log`, highlight a revision or mark the revisions to squash, then press `S` or choose **Commit → Squash revision…**. Choose **Into**, check the effective sources, then confirm. If the destination is selected, it stays out of the sources. JJ’s configured editor opens the combined description. Save and exit to finish; Esc cancels before execution.

Completion reports only the number squashed. **Retry refresh** rereads history without running Squash again. Conflicts and other problems remain inline. Existing Undo/Redo is available through `u`/`r` after returning to history.

Includes the shared HK-46 and HK-28.2 Rebase changes; their feature acceptance remains separately owned. No configuration migration is required. The previous installed binary and skill assets are preserved in the local release receipt’s rollback directory.

# 🔵⋯ Edit the highlighted JJ version — included from 0.20.1

Press `e` to edit the highlighted revision’s first line while retaining its description body. Press `E` to edit its complete description in JJ’s configured editor. Other Selected marks stay intact; leave an active review range before editing.

Divergent revisions show a readable red `(divergent)` label and a qualified version ID. Editing captures the highlighted physical version; another selected version does not redirect it. Selected labels and summary columns stay stable during entry. Full-editor saves and no-ops return directly to history.

# 🔵⋯ Switch checkouts without quitting Hunk — included from 0.20.0

Choose a nested or linked JJ/Git checkout from the folder you are already in. **File → Switch repository…** lets you change checkouts while Hunk stays open.

After installing this local release, run Hunk from a parent folder:

```sh
hunk log
hunk diff -- src
hunk show HEAD
```

## 🟠⋯ Choose a checkout at startup

A complete search with exactly one validated result opens it automatically and continues your original `log`, `diff` or `show` command. For multiple results, type to filter, use Up/Down to select, then press Enter. Click a row to select it; double-click it or click **Enter Open** to open it. **Detected** identifies JJ or Git, and **Target** shows the selected checkout's resolved path. Filtering to one result still requires Open.

## 🟠⋯ Switch during a review

In native JJ/Git history or a repository review, press **Ctrl+O** or open **File → Switch repository…** with the mouse or F10. Select a different checkout, then use Enter/Open or double-click it. Every in-session switch requires Open, including a sole result. **Current** identifies the active checkout; its row says **Already open** and does not reload it.

Switching from history opens fresh history. Switching from a review opens the target's fresh working-copy diff. The old revision, path filter and history query do not carry over. Returning to the previous checkout also starts fresh.

While editing or running a history action, **Switch repository…** remains visible but disabled. Finish or cancel editing first; the shortcut follows the same restriction. Once editing ends, selecting a target opens it directly. Saved Hunk notes close with the old review after the target is ready. Cancelling or failing to open the target keeps the current review and notes. JJ revisions, commit descriptions and supplied context files remain unchanged. Rebind or disable `hunk.app.switchRepository` through `[keybindings]`; File and Help show the effective shortcut.

## 🟠⋯ Change where Hunk searches

The live chooser's **Search in** folder stays the same as you move between checkouts, including external links. A session started directly inside a checkout begins with that checkout's parent as its search folder.

Press **F2 Change folder…** to enter another directory. Home paths expand, and relative paths start from the displayed **Search in** folder. A valid submission clears the old filter and searches there; the current review changes only after you explicitly Open a result. Invalid input keeps the entered text and previous search scope. Esc returns to the previous list and filter. A valid chosen folder remains for the next chooser in this session.

## 🟠⋯ Search limits and recovery

Search follows directory symlinks, including links outside the starting folder, and lists each resolved checkout once. Distinct nested repositories, Git worktrees and JJ workspaces remain separate results. It skips `.git`, `.jj` and `node_modules` directories. At 20,000 directories, 1,000 results or ten seconds, Hunk stops admitting search work and waits for cleanup. An incomplete search explains why and requires an explicit choice, even with one result.

Use Ctrl+R to retry when offered. At startup, Esc/Cancel returns to the shell; in-session, Esc/Back retains the current review. If a target fails, go Back or retry the search and choose again. You can always launch directly inside the desired checkout. Finish or cancel an active history action before switching.

## 🟠⋯ Paths and supported commands

Startup repository pathspecs such as `src` use the selected checkout. Explicit `--agent-context` files and CLI `--extension` files keep their original launch-folder meaning. Refresh can read the exact original notes file; it does not gain access to other files outside the checkout. Piped notes (`--agent-context -`) stay unread during selection and survive a failed startup followed by Retry. A later live switch retains explicit CLI tools at their original paths, while old review content and notes-file access do not carry to the new checkout.

Startup discovery applies to interactive repository-backed `log`, `diff` and `show` when no supported repository contains the launch folder. Existing repository launches, custom/Sapling provider startup, static output, patch/pager, file comparisons and administrative commands keep their existing startup behavior. Discovery and selected-root validation use bundled JJ/Git helpers. Explicit non-native `--vcs` invocations keep their ordinary startup path; normal provider configuration remains authoritative for direct launches and selected roots.

# 🔵⋯ Versions

The prepared 0.21.4 executable prints the same single line for `hunk --version`, `hunk -v`, and `hunk version`, naming both identities. An older installed executable continues to report its own version:

```text
$ hunk --version
hunk 0.23.0 (Hunk RBF 0.21.4)
```

The first number is the upstream Hunk release this fork is built against. The parenthetical is the fork's own release. They advance independently, so neither is "ahead" of the other — quote the whole line in a bug report and it says exactly which build you have.

If one source is malformed, only that value reads `0.0.0-unknown`. The other still shows its real version, and neither ever substitutes for the other.

## 🟠⋯ HK-84 local release

Hunk RBF `0.20.0` prepares repository discovery and switching for local use. It retains the accepted creation, native full-description editing and direct Undo/Redo behavior. No configuration migration is needed. A live switch starts a fresh destination view; finish or cancel editing first. Repository switching is retained in 0.20.1.

## 🟠⋯ HK-35 local release

Hunk RBF `0.19.0` runs native **Undo** (`u`) and **Redo** (`r`) directly from the Commit menu. Verified completion returns quietly; problems appear inline. Pending or unreadable files refuse recovery to protect your work. **Ctrl+R** refreshes history and **Ctrl+U** moves up half a page.

Full-description editing with **E** remains available alongside inline **e**. Verified editor saves and no-ops now return to normal history without a success notice or dismissal. Existing keybinding configuration, JJ editor configuration and extension API36 remain compatible.

## 🟠⋯ HK-44 local release

Fork v0.18.0 adds full-description editing with `E` alongside inline summary editing with `e`. Configure the editor through JJ; GUI editor commands must wait until editing finishes, such as `zed --wait`. That release contained earlier HK43/HK35 source. The later direct recovery and quiet editor amendments are included in the current0.19.0 release above.

## 🟠⋯ HK-50 local release

Hunk RBF `0.17.0` adds Abandon directly in JJ history. Highlight one mutable revision, press `a` or choose Commit > Abandon revision…, inspect the captured target, then press Enter to abandon or Esc to cancel. One marked revision takes precedence over the highlight; multiple marked revisions are refused. Browsing does not change the captured target. Its content is struck through while the action is active.

The actual result appears beside history. If history cannot refresh afterward, Retry refresh rereads it without repeating Abandon. Squash and Abandon show errors inline; the saved Operation result viewer and detailed result reports have been removed. The current0.19.0 release adds direct Undo/Redo recovery below. Local installation is verified in the release receipt; remote integration and publication remain pending.

## 🟠⋯ HK-94 local release

Hunk RBF `0.16.1` adds startup selection of timeline, Hunk Graph or JJ-style Graph, plus initial author visibility. It retains the configured root theme, exact interactive startup revset and refresh repairs from `0.16.0`. Remote integration and publication remain pending.

Put root keys above the first TOML table in user or repository config:

```toml
history_view = "jj"
history_show_author = false
history_revset = "@"
theme = "nord"
```

`history_revset = "@"` opens only the current revision. Explicit CLI query selectors override the saved expression. `L` changes the query for this session; Reset restores the effective launch query. View changes remain session-only. Remove the saved keys to restore the default launch. Static output is unchanged.

## 🟠⋯ Reading a version from a script

**From `v0.7.0` on, no version command prints a bare semver.** A script that runs `hunk --version` and compares the output to a version number will stop matching. There is no flag to restore the old shape; read the value you want instead:

| What you want                          | How to read it                                                  |
| :------------------------------------- | :-------------------------------------------------------------- |
| Upstream compatibility version         | `hunk --version \| awk '{print $2}'`                            |
| Fork release, from an installed binary | `hunk --version \| awk -F'Hunk RBF ' '{print $2}' \| tr -d ')'` |
| Fork release, inside a checkout        | `cat rbf/RBF_VERSION`                                           |

The middle read is the one to use when all you have is the binary — an installed Hunk RBF does not ship `rbf/RBF_VERSION`.

One known consequence: the upstream `install.sh` already-current check reduces this line to a value that never matches a bare version, so it re-downloads instead of skipping. It prints no error and installs correctly; it just does redundant work. Hunk RBF is installed with `bun run install:bin`, so this affects only an upstream installer pointed at a fork binary.

## 🟠⋯ Where each version lives

- The fork release version lives in `rbf/RBF_VERSION`
- The upstream package version lives in `packages/hunk/package.json`, which upstream owns for its packaging and synchronization
- Local fork releases update `rbf/RBF_VERSION` and `rbf/CHANGELOG.md` together without rewriting upstream release metadata

# 🔵⋯ Scroll and move through history

In `hunk log`, the mouse wheel or trackpad scrolls history three rows per event and never moves
the highlight, in ordinary history and during an operation alike. The highlight may scroll out of
view; Enter, copy and the operation keys still act on it. **↑/↓** and **PgUp/PgDn** move the
highlight from where it is, one row or one page, and scroll it back into view. A wheel turn never
ends an operation, closes a result or asks to leave a summary draft.

# 🔵⋯ Focus JJ working history

Ordinary `hunk log --vcs jj` keeps the configured JJ `trunk()` revision and work on every
visible branch while hiding older mainline ancestry. Protected branches and branches based
before mainline remain visible. Filters and limits narrow that working history.

Each deliberately omitted direct parent ends with a nonselectable `~` row. The explanation
`~ older history hidden` appears once above the status line, or after static output. Graph
mode preserves the connection; the ordinary timeline shows the same markers. If an entry
is taller than the window, use Page Up/Down or the mouse wheel to scroll its cutoff rows.
Arrow keys still select real commits, and Enter compares the selected commit with its real parent.
Multi-commit visual and range selection stays on one contiguous parent chain and refuses extending
across interleaved branches.

When `trunk()` has no usable revision or resolves to several revisions, Hunk shows visible
history and keeps an unavailable or ambiguous explanation above the status line. Static
output writes it once to stderr, including when filters produce no commits. Invalid JJ
configuration and process/read failures remain errors. A failed refresh retains the previous
rows and their explanation.

Use `hunk log --vcs jj --all` for full visible ancestry, or pass a revision/revset explicitly
to inspect its ancestry. Those explicit requests keep their previous behavior. Git and
Sapling history are unchanged.

# 🔵⋯ Recognize divergent JJ versions (local release 0.20.1)

History marks native divergent revisions with a red **(divergent)** before their summary, including when
only one version is visible. The marker keeps contrast on highlighted rows; color-disabled output stays plain. A revision that is also empty shows **(empty) (divergent)**. IDs such
as `kkkkkkkk/0` and `kkkkkkkk/1` distinguish JJ’s versions; their offsets can change after repository
operations. Copy still copies the exact physical commit ID.

Local release 0.20.1 also supports **e** and **E** on the exact highlighted divergent
version. Editing keeps the other versions; it does not resolve divergence. A changing `/0` or `/1`
offset never changes the captured edit target. Nearby revision rows stay unchanged while typing.
After a verified Save, an existing mark on the edited version follows its exact rewritten successor.
Marks on other revisions stay unchanged. Both edit actions use the highlighted revision.
This behavior is included in local release 0.20.1. Public integration and publication remain separate.

# 🔵⋯ Edit a JJ summary in history (local release 0.20.1)

Highlight one mutable revision and press **e**, or choose **Commit > Edit summary…**. Both **e** and
**E** edit the highlighted revision, keeping ordinary selection marks on other revisions. Multiple
or unresolved marks do not change the edit target. Leave any active review range before editing.
During inline editing, the edited row carries
the active highlight and keeps any explicit **Selected** marker. The marker also stays in place while `e` or `E` starts, so the summary does not shift sideways. Type directly in its first-line field. The existing separator
and every remaining character of the description are retained. A failed description read never
opens a blank writable field. Before RBF 0.21.3, this qualified description-editing profile required macOS and JJ 0.46.0. From 0.21.3 it requires macOS and JJ 0.47.1.

**Enter Save** becomes available only after the exact draft and its effects have been checked.
Typing stays quiet, with fixed shortcut positions. Native effects and raw readback are checked
internally. Resizing below 60×16 keeps the draft and disables Save. Typing or pressing Enter
during a check never queues a Save.

**Ctrl+U Clear** clears only the summary; **Ctrl+Y Recover** restores its last cleared text at the
caret. Arrow/Home/End, Shift selection and local Undo/Redo edit the draft. A multiline paste is
rejected as a whole. While the field is focused, letters such as **e**, **E** and **q** are text.
**Esc Cancel**, a menu command or navigating elsewhere protects a changed draft with **Keep
editing** and **Discard**. Keep returns to the exact draft; Discard performs the requested
navigation or quit without saving it.

A changed revision keeps the draft and disables Save. **F3 Retry** keeps your typed summary,
caret, selection, Clear buffer and local Undo/Redo, then checks a new Save against the current
description body. For an edit that began on a divergent revision, Retry rereads that exact
physical commit while it remains visible. If it has been rewritten or hidden, Retry refuses and
keeps the draft; it never follows another version of the logical change. Ordinary nondivergent
edits retain their unique-current-version Retry. Retry never saves automatically. Missing,
ambiguous or changing versions stay refused inline. Successful Save
refreshes history and shows a compact notice; actual refusals or exceptional outcomes stay inline
with their available recovery and Close actions. Refresh never replays a started Save.
**Esc Hide** during Save leaves settlement running; **Ctrl+C Interrupt** requests interruption.
The shared Commit-menu Undo/Redo handles completed native operations.

If the selected divergent version is also the working copy with unrecorded file changes, both
edit actions refuse before writing or opening the editor. Native JJ would snapshot its files and
describe the old commit into another version. Editing a different version can still let JJ
record the working copy's pending files; Hunk checks those snapshot effects and keeps that
version's description. Unsupported or unprovable content, ancestry, bookmark or signing effects
remain refused.

## 🟠⋯ Edit the full description in your configured editor (local release)

Press **E** (Shift+E), or choose **Commit > Edit full description…**. It uses the same single
revision selection rule as **e**. JJ opens its configured editor with the complete stored message.
Save and quit using that editor's normal commands. Hunk returns directly to history and reads what
JJ recorded. There is no extra Apply or return-key acknowledgement. Both commands can be remapped
independently; **E** typed in the inline summary stays literal text.

Configure the editor through JJ, for example:

```toml
[ui]
editor = ["nvim"]
```

JJ's native configuration and environment, including `JJ_EDITOR`, choose the command. Hunk adds no
editor setting. A GUI editor command must wait until its editing buffer closes; for Zed, use
`editor = ["zed", "--wait"]`. A nonwaiting launcher may return before you finish editing. If the command is unavailable, correct
the JJ configuration and verify `jj describe --editor` in a disposable repository before retrying.

To switch from an unsaved inline summary, use the Commit menu. **Keep editing** returns to that
draft. **Discard** opens the full editor with stored text, without saving or transferring the draft.

Verified clean save or no-op returns quietly, without a success notice or dismissal. Actual editor failure,
interruption, pending-file snapshots and uncertain results stay inline. Close dismisses attention;
Refresh rereads history and never launches the editor again. Commit-menu Undo/Redo uses JJ's native
operation history. Unconfirmed terminal cleanup blocks further input until the original owner settles.

Before RBF 0.21.3, this profile required macOS and JJ 0.46.0. From 0.21.3 it requires macOS and JJ 0.47.1. It refuses configurations whose content, identity
or signing effects cannot be verified before opening the editor. SSH signing requires standard
`ssh-keygen`, an absolute configured key or public key, and an absolute allowed-signers file with
exact principal/public-key rows. Signing profiles with unsupported verifier options, patterns,
revocation lists or other backends remain unavailable. The native command uses the same captured
host environment as its observation and checks; explicit read-environment overrides cannot select
a different writer. This profile is included in the local0.19.0 release.

Extension API **36** adds the separate `describe-editor` request with `source` and
`originalObservationId`, without description text or stdin. Its actual readback uses
`comparison: "editor-authored"`; this identifies native authoring and does not alone establish a
saved verdict. Captured `describe` keeps its exact UTF-8 input contract, including an empty string
to clear the description. The environment and terminal cleanup context remain private host data.

# 🔵⋯ Create a JJ revision from history (unreleased candidate)

Press **n**, **Ctrl+N**, or choose **Commit > New revision** in interactive JJ history.
Hunk creates the revision immediately and starts editing it. Existing marked revisions
supply its parents; otherwise the highlighted revision does. A review range is separate:
clear it before creating without marks. JJ records pending file changes in the previous
working-copy revision before switching. There is no secondary Create action.

Press **Alt+N** or choose **Commit > New between…** to insert while keeping the
current logical working copy. Descendant rewrites can still change that revision's files.
Targets are marked in the graph. The bottom row shows selection, Create when ready, and Cancel.
Routine creation returns quietly to history. Warnings and required recovery remain inline; an outside-view notice retains the actual created identity when needed.
The captured revisions stay fixed in **After**. Browse to the other boundary and press
**Space Select Before** or click **Select Before**. Space toggles that Before selection;
row clicks only move the highlight. Both boundaries are required. The same revision cannot
be both; choose another revision if prompted. There are no separate Before/After commands.

Insertion prepares the exact targets automatically and shows their effects beside history.
Read the checkout consequence, rewrites and conflicts, then press **Enter Create** or click
**Create** once ready. Enter while checking runs nothing and is never queued. Editing targets
discards obsolete preparation. **Esc Cancel** waits for cleanup and exits. Small terminals
withhold hidden insertion actions; long target sets and diagnostics scroll inline with
**PgUp/PgDn** or the mouse wheel. Ordinary creation can be cancelled while preparation is pending.
If its final validation finds changed history, close the feedback and choose New revision
again; the refreshed plan is never applied automatically.

The history shortcut **n** now creates a revision. **Next match** remains in Navigate and
can be remapped through `hunk.history.nextMatch`; **N** still selects the previous match.
Search, revset and text editors keep typed **n** as input.

Clean completion returns to browsing with the created identity and checkout notice.
Errors and conflicts stay inline with **Esc Close** and necessary **r Retry refresh**.
There is no separate creation confirmation, Details or result overlay.

After refresh, the actual created revision is selected when present. An active filter
stays in place; an excluded created revision is identified in the notice. Native
conflicts remain visible inline. Refresh recovery never reruns creation.
This candidate is separate from the installed release; no release is cut by this change.

# 🔵⋯ Abandon one JJ revision from history

In interactive JJ history, press **a** or choose **Commit > Abandon revision…** to remove one revision
without leaving history. One marked revision takes precedence over the highlight and a
separate review range. Without marks, highlight one revision and clear any review range.
The target is tagged **Abandon** and its content is struck through while the action is
prepared or running. Without a mark, the target follows the highlight: moving it with the keys
or a click moves the tag, the strike-through and the heading to the highlighted row (the wheel
only scrolls), and **Enter Abandon** returns once that row is prepared. A marked target stays put while you
browse. A highlighted row that can't be abandoned, such as an immutable one, shows why and
offers no **Enter Abandon**. The graph, fixed target heading and controls stay unstruck. When
ready, **Enter Abandon** runs it once;
**Esc Cancel** leaves it and restores normal styling. There is no separate confirmation. File edits belong to the
working-copy revision and leave your files when that revision is abandoned.

Clean verified completion returns to browsing with a persistent actual-count notice;
**Esc Dismiss** clears the notice. There is no saved-result viewer. Attention outcomes
show actual errors directly beside history with **Esc Close**. **PgUp/PgDn** or the
mouse wheel scroll long errors while actions stay visible. Close clears the current
result and preparation even when recovery is unresolved. If history cannot be refreshed,
**r Retry refresh** rereads it without repeating the command. After Close, ordinary
**Ctrl+R / File > Refresh history** still retries that recovery. Old rows remain labelled
out of date and new mutations stay blocked until refresh and cleanup succeed.

Ctrl+C before dispatch cancels the attempt. During a captured command it requests
interruption, waits for readback and cleanup, then shows the actual outcome while Hunk stays
open. Interruption does not undo changes. JJ and its editors keep their native terminal
input behavior. Other Hunk windows and tools can still change the repository after the
final check; the result retains observed operations and identifies other writers. Latest-operation recovery is a separate Commit-menu action, not an automatic inverse of the displayed result. A stale working copy refuses mutation. Before Abandon, Hunk shows JJ's
native error and `jj workspace update-stale` hint, omitting the operation reference and
documentation link. Hunk does not run the repair
automatically. JJ 0.46.0 or newer is
required; immutable revisions and unsupported requests explain their refusal.

# 🔵⋯ Undo or Redo a JJ repository operation

Hunk RBF0.19.0 provides **Commit > Undo** and **Commit > Redo** at the top
of the Commit menu in interactive JJ history. These actions use native JJ recovery, including
eligible operations made outside Hunk. They work with an empty filtered history and do not use
the highlighted revision or marks. Press **u** for Undo or **r** for Redo, open the menu with **F10**,
or click it. **Ctrl+R** refreshes history; **Ctrl+U** moves up half a page. Bindings are configurable,
and menu/help hints show the effective keys. Editors, dialogs and explicitly displayed
**r Retry refresh** / **r Review unresolved** retain their input ownership. In a short terminal, scroll the menu with the mouse wheel or use Up/Down.

Choosing Undo or Redo runs it directly. Hunk checks the next native target internally and
refreshes history after verified completion. There is no confirmation, Details screen, routine
progress message or success notice. Repeated invocations resolve each next native target anew.
If the target, restored state or effects change before execution, recovery stops with an inline
reason instead of applying the replacement. Choose the action again when ready.

Both directions refuse unrecorded file edits, additions or deletions, and refuse when pending
file state cannot be read. These are changes since JJ last recorded the working copy, rather
than every change already in that revision. Hunk preserves the current operation and files
during preparation/refusal; it does not stash, discard or repair them. Handle pending files
before retrying, bearing in mind that recording new work may make Redo unavailable. Pending-file
refusal reads **Error: Nothing to undo** or **Error: Nothing to redo**, matching jjUI’s wording;
unreadable file state keeps its distinct diagnostic. Undo also refuses, with the same message, when
the operation it would undo is JJ's recording of working-copy edits, so it doesn't put recorded
edits back; `jj undo` in a terminal still can. A stale
workspace, multiple operation heads, unavailable native recovery or another workspace's native
restriction produces a refusal. Hunk never skips or overrides those guards.

Errors and uncertain outcomes show actual diagnostics directly beside history, with **Esc Close**.
Interruption still waits for readback and cleanup and does not promise rollback. Failed refresh
offers **r Retry refresh**, which rereads history without repeating recovery. Other tools may still
write after the final check. This feature provides no arbitrary operation restore or saved-result viewer.

Both direct recovery slices are included in the local0.19.0 release. Remote integration and publication remain separate.

# 🔵⋯ Start history auto-refresh from config

Put `history_auto_refresh = true` at the top level of `~/.config/hunk/config.toml` or a repository's `.hunk/config.toml` to start interactive `hunk log` with automatic refresh on. The built-in default is off. Repository config takes precedence over user config. Write the key above the first `[table]` header in the file: below a header, TOML assigns it to that table, where Hunk ignores it or rejects it.

F10 can turn automatic refresh on or off for the current log session without changing either config file. This setting applies only to interactive history; review `watch` is separate. If a history provider cannot report changes, manual Refresh remains available.

# 🔵⋯ Open history in Graph view from config

Put `history_graph = true` at the top level of `~/.config/hunk/config.toml` or a repository's `.hunk/config.toml` to open interactive `hunk log` in Graph view instead of the default day-grouped timeline. The built-in default is off. Repository config takes precedence over user config.

The line must sit above the first `[table]` line. In TOML, every key after a table header belongs to that table. Below most tables Hunk then ignores `history_graph` without a notice. Below `[keybindings]` it shows a startup notice, and below a `[theme]` table Hunk does not start. Write the value as `true` or `false` without quotes: a quoted value is ignored, and a bare word such as `yes` is a TOML error that stops every launch.

```toml
# Top-level keys go above the first [table] line.
history_graph = true

[show]
mode = "split"
```

The View menu's **Graph view** item still switches the layout for the current session without changing either config file. This setting applies only to interactive history; `hunk log --static` is unchanged.

# 🔵⋯ Choose the startup view and author visibility

Since Hunk RBF `0.16.1`, choose the history layout and hide authors without opening the View menu on every launch. Add these root keys above the first `[table]` header in `~/.config/hunk/config.toml` or your repository's `.hunk/config.toml`:

```toml
history_view = "jj"
history_show_author = false
```

Run `hunk log --vcs jj`. It opens **Graph view (jj style)** with authors hidden. `history_view` accepts exactly `"timeline"`, `"graph"` (Hunk's Graph view), or `"jj"`. The default is timeline unless `history_graph` chooses Graph view. Authors are shown by default; use the unquoted Boolean `true` or `false`.

Repository config wins over user config. Within one file, a valid `history_view` wins over `history_graph`. A repository's `history_graph = false` therefore overrides a user's `history_view = "jj"`. An invalid new value is ignored with a notice, leaving a valid legacy choice, lower layer or default in effect.

If the provider cannot supply JJ-style Graph, Hunk opens its Graph view with a notice. A provider that supplies only native Graph keeps that view with a notice when Hunk's Graph is requested. If acquiring a configured graph fails, startup reports the reason and the config setting to correct. The same applies when the first page of JJ-style Graph fails.

The View menu still changes the active view and **Show author** for this session. Refresh, revset Apply/Reset and return from a review keep those session choices. They do not save these keys or trigger a save prompt. The settings affect only interactive history; static and piped output keep their existing layout and author fields.

To choose the initial revisions too, add the optional `history_revset` described below. Hunk does not define `log_ours()`; that expression works when you define the alias in JJ.

# 🔵⋯ Start history with an exact revset

Add `history_revset` above the first `[table]` header in your user or repository config:

```toml
history_revset = "@"
```

Interactive `hunk log --vcs jj` now opens only the current revision. The expression selects exact results, just like the `L` editor. Repository config overrides user config. Without this key, history keeps its existing launch query.

An explicit CLI revision, `--all`, `--first-parent`, `--author`, `--grep`, `--since`, `--until` or path filter overrides the saved query. `-n` remains a separate result limit. Forced static and piped output keep their existing behavior. Providers without expression support show their normal history with a notice.

`L` can apply another expression for the session. Reset restores the saved launch expression, and refresh and return from a review keep the accepted query. These actions leave your config files unchanged. Custom revsets keep range review unavailable.

Blank or non-string values are ignored with a notice; a valid lower config layer still applies. If a selected expression cannot load, startup reports the reason. Correct `history_revset` or remove it to return to the default query.

# 🔵⋯ Follow appearance

`theme = "system"` and `--theme system` choose `github-light-default` for light appearance and `github-dark-default` for dark appearance. On macOS, Hunk treats the system appearance as authoritative and switches an open review live when macOS changes between light and dark. Elsewhere, or when native appearance is unavailable, Hunk follows the controlling terminal background. Existing `auto` values remain accepted as an alias for `system`. If `theme` is absent, Hunk keeps its existing `github-dark-default` default without following appearance.

To follow appearance with your own exact built-in themes, configure a complete pair:

```toml
theme = { light = "catppuccin-latte", dark = "nord" }
```

Both members are required and must name available themes, including built-in, named custom, and `terminal` themes. Each config layer replaces the whole `theme` value, so a later scalar or complete pair wins without inheriting one member from an earlier pair. Hunk switches between the configured members as the authoritative appearance changes. A failed native refresh keeps the last known appearance; when neither native nor terminal appearance is available at startup, Hunk selects the configured dark member.

# 🔵⋯ Configure the history theme

`hunk log` reads the root `theme` value from global and repository configuration. A `[show]` theme applies to `hunk show` and leaves history's palette unchanged. A review opened from history keeps the theme history is showing. An explicit `hunk log --theme <id>` takes precedence over configuration.

For example, this configuration opens history and the reviews opened from it in Nord, and `hunk show` in GitHub Dark Dimmed:

```toml
theme = "nord"

[show]
theme = "github-dark-dimmed"
```

History retains its existing startup behavior for complete appearance pairs: it selects the configured dark member. Press `t` to inspect or change the active history theme. Color suppression, including `--color never`, still applies.

# 🔵⋯ Use the terminal palette

Set `theme = "terminal"` or pass `--theme terminal` to draw from the terminal's foreground, background, and ANSI palette. Palette notifications and window resizes refresh those colors during the session, including changes between two palettes with the same light/dark mode. Terminals that do not answer color queries use a bounded xterm-style fallback palette.

A complete appearance pair can include `terminal`. Successful macOS reads choose the pair member; the terminal member draws from the terminal's actual colors even when its palette differs from macOS appearance. Later native read failures keep the last native mode. A theme accepted in the picker overrides the configured preference until quit; automatic appearance changes do not create a preference-save request.

# 🔵⋯ Use multiple named custom themes

Define personal or project-owned palettes in Hunk's normal global or repository config, then select a named id directly or use named ids in the startup appearance pair:

```toml
theme = { light = "my-light", dark = "my-dark" }

[themes.my-light]
base = "github-light-default"
label = "My Light"
background = "#f8f8f8"

[themes.my-dark]
base = "github-dark-default"
label = "My Dark"
background = "#181818"
```

Named ids appear in the theme selector and work anywhere a theme id is accepted. Global and repository definitions merge field-by-field, with repository values taking precedence. Custom themes inherit only from built-in themes. The existing singular `[custom_theme]` table and `theme = "custom"` remain supported.

# 🔵⋯ Dogfood a personal light/dark pair

Use the focused theme fixture to compare both members of a personal pair against the same review:

```sh
hunk diff --files test/fixtures/themes/rose-pine/before.ts test/fixtures/themes/rose-pine/after.ts
```

Inside a jj repository, `hunk diff <a> <b>` compares two revisions, so `--files` is what compares two files.

Press `t` to select each named theme, then inspect diff meaning, selection, line numbers, and syntax in light and dark terminal appearances. Keep personal palette values in user configuration rather than copying them into Hunk source or release artifacts.

# 🔵⋯ Derive readable diff surfaces

Named custom themes can provide semantic add and remove colors instead of hand-tuning every diff surface:

```toml
[themes.my-light]
base = "github-light-default"
diffAddedColor = "#3daa8e"
diffRemovedColor = "#b4647a"
```

Hunk derives omitted row and word-highlight backgrounds from those colors. Explicit component values such as `addedBg`, `removedBg`, `addedContentBg`, and `removedContentBg` still take precedence. Before terminal output, syntax foregrounds that would fail Hunk's 4.5:1 readability target are adjusted by the smallest passing amount across row, word, selection, interactive, and static review states.

# 🔵⋯ Reuse alpha word-highlight colors

Custom themes accept alpha-last `#RRGGBBAA` values for added and removed word highlights:

```toml
[themes.my-dark]
base = "github-dark-default"
addedContentBg = "#2e9e4859"
removedContentBg = "#78081acc"
```

Hunk composites partial alpha over the actual ordinary or moved diff row, then applies selection and readable foreground contrast. Existing six-digit colors remain exact, and opaque eight-digit colors are accepted anywhere a custom-theme color is valid. Partial alpha is intentionally limited to `addedContentBg` and `removedContentBg`; validation errors name any unsupported key.

# 🔵⋯ Empty JJ revisions

Since Hunk RBF 0.10.0, Hunk shows `(empty)` before a JJ revision's description in interactive, compact, and medium history. JJ reports whether the whole revision contributes changes against its auto-merged parents. A described revision can be empty; an undescribed revision can contain changes. Ref, graph, and ASCII controls leave the empty label visible.

Both `(empty)` and `(no description set)` are yellow, readable on the selected row, and plain with color off. A working copy, meaning any workspace's `@`, never shows `(empty)`: history reads without recording working-copy edits, so Hunk can't know whether a working copy is empty.

Git reporting remains unknown in this slice. Hunk RBF product work covers JJ and Git; Sapling is out of scope.

# 🔵⋯ Identify workspace heads in JJ history

HK-92 is recorded in local Hunk RBF 0.15.0. The accepted candidate is built and verified; installation and public delivery remain pending.

Run `hunk log --vcs jj` to see where each workspace's recorded head sits in history. The default view labels every workspace head it includes; add `--all` to reach heads on the older history that view hides. Repositories with multiple workspaces show names such as `@default` and `@feature` on their revisions. A repository with one workspace shows only the current-revision marker `@`.

Several workspace names can share a revision. The separate `@` marker identifies the current revision; it does not identify which named workspace opened Hunk. A recorded head can be stale, so its label does not mean someone is actively working there.

Interactive history uses two rows normally. Workspace names fit beside author/time when possible, with a separate current/bookmark group such as `(@, main)`. In jj history a bookmark or tag shows once, as in `jj log`: a remote copy such as `main@origin` shows only where it differs from its local bookmark or isn't tracked, and `name??` marks a conflicted bookmark or tag on each revision it points to. Names that need more space use one extra row, shared with any real graph join. Plain graph continuations add no row. An ending `…` marks a clipped list. **View → Decorations** controls their visibility. Press `Ctrl+R` to refresh, or enable **File → Auto-refresh history** to follow workspace moves. Refresh keeps the focused revision near its previous screen row; press **Home** to see new commits above it.

`hunk log --vcs jj --static` uses the existing scrollback format. Terminal output fits the terminal width; output piped to a file includes every name.

### Workspace-name visibility

Use **View → Show workspace names** in history to hide or restore recorded workspace labels. It starts enabled. The current `(@)`, bookmarks and tags retain their existing visibility; **Show decorations** controls all labels. Hiding names removes a row they alone required; graph joins and other labels retain their space. When you save view preferences on quit, Hunk writes the top-level `history_workspace_names = false` or `true` setting. A repository with one workspace still omits its name.

# 🔵⋯ Filter review files with inclusion and exclusion

During interactive review, press **Tab** to focus the file filter. The filter matches case-insensitively across normalized current file paths, previous paths (for renamed files), and agent summaries.

- **Inclusion (default):** Type text to show only matching files, for example `README.md`.
- **Exclusion (`!`):** Prefix with `!` to hide matching files, for example `!README.md`.
- **Substring matching:** Matching is literal substring matching on the joined text, so `!README.md` also excludes `README.md.bak` or files whose agent summaries mention `README.md`. Wildcards (`*`, `?`) and spaces are treated as literal text. This is simple substring filtering, not JJ filesets or glob syntax.
- **Lone `!`:** A bare `!` leaves all files visible so you can start typing an exclusion without hiding the entire review stream.
- **Literal leading `!`:** Prefix with a single backslash (`\!`) to search for text starting with a literal `!`, such as `\!foo`.
- **Excluding literal `!`:** Type `!!foo` to exclude files matching literal `!foo`.
- **Two-step Escape:** Press **Escape** once while focused in the filter to clear the search text; press **Escape** a second time to leave the filter and return keyboard ownership to review navigation.

# 🔵⋯ Edit the active JJ revset

In interactive `hunk log --vcs jj`, history shows the complete revset above the list, with the mode and the row limit:

```text
Revset: (((trunk()..visible_heads()) | trunk()) ~ root())
Launch policy · Limit: 100
```

Press `L`, or choose **View → Edit revset…**, to edit that revset. `F2` applies it exactly as written: no hidden author, date or path filters and no extra ancestry are added, and the row limit from `-n` stays separate. Applying text that has not changed closes the editor and changes nothing. `F3` restores the launch policy, including the mainline default and its fallback. `Esc`, `Ctrl-C` or a click outside cancels, and none of them quits Hunk from the editor. While a revset is being applied or restored, the first `Esc` or `Ctrl-C` aborts it and keeps your draft; a second one closes the editor.

Revsets you applied earlier in this session are listed under **Previous inputs**, newest first. `Tab`/`Shift+Tab`, `Up`/`Down` or `Ctrl-N`/`Ctrl-P` highlight one, and `Enter` inserts it into the field without applying it; `Enter` with nothing highlighted applies the field. The list holds up to 50 revsets, survives opening a diff from history and returning, and is cleared when you quit. Nothing is saved to disk. A failed apply, a Reset and the launch revset are not added.

If JJ rejects a revset, the editor stays open with your draft and shows JJ's reason as `Revset not applied: …`, without the source-diagram rows; `PgUp`/`PgDn` scroll a long reason. History behind the editor does not change.

After a successful apply, focus stays on the revision you had selected if it is among the first rows of the new result; otherwise the newest row is selected and the status line says `Selected newest; previous not loaded.` In **Graph view**, custom revsets retain connections between selected direct parents. A `~` ends an edge whose parent the revset omits; Hunk never connects across that gap. The regular view keeps its day-group rails and shows the same omission marker. Range selection and range review stay unavailable because a custom set can leave out commits between two rows (`Custom revset: range review unavailable. ~ omitted parent`). Single-revision review and Squash still use real revision and parent identities. **Reset** restores launch policy and its range eligibility. On terminals shorter than 15 rows, launch policy adds nothing to the history screen, and a custom revset adds one `Custom revset: …` row.

Other providers do not offer the editor. Completion of revset functions, aliases and names is not part of this change.

# 🔵⋯ Select revisions and Squash

In interactive `hunk log --vcs jj`, press **m** to select or unselect the highlighted revision. **M** clears selected revisions while preserving focus and any review range. The **Navigate** menu offers the same selection commands. **Selected** labels and a quiet row tint show membership; the stronger row fill shows focus. Monochrome retains the full words. Space still pages and Enter still opens the highlighted revision or review range. Review-range commands and their count remain separate; Esc clears only that range.

Selection status appears above the graph. During destination choice, **Squash** stays in that upper position. Preparation, refusal and refresh messages remain above the lower actions.

Choose **Commit → Squash revision…** (`S`). Hunk captures your resolved explicit selection once. With no explicit selection or review range, it captures the settled highlight. Explicit selection wins over a separate range; an active range alone refuses. Checking, failed or unresolved selection never falls back to another revision. Review unresolved intent with **r**, or clear it with **M**.

Choose Into directly, with fixed **From** sources. Squash has no source picker, Continue or Inspect step. A selected Into is excluded from the effective From set: selecting A/B then choosing B transfers A into B. RBF0.21.0 supports several effective JJ sources in one operation: selecting A/B/C and choosing B transfers A/C, in provider history order, without including unselected gaps. It refuses the complete request if any member or exact effect cannot be verified; it never runs a selected subset. Esc Cancel preserves live explicit selection; primary capture creates no persistent selection.

Hunk checks the destination immediately and shows “Checking squash…” only after the same check has remained pending for400ms. The ready footer says **1 revision will be squashed.** or **N revisions will be squashed.**, counting the effective From sources and excluding Into and rewritten descendants. It offers **Enter Squash** and **Esc Cancel**. Enter runs the provider-owned JJ command once, without forcing a final message or editor. JJ opens its configured editor when its native description rules need one, and may otherwise finish directly. Changed confirmed targets or effects require reviewing the updated preview and pressing Enter again. Execution requires at least28×14; visible From/Into rows reserve abbreviated IDs before description text.

After a verified clean Squash, the notice says **1 revision was squashed.** or **N revisions were squashed.** Routine preview and completion omit bookmark-movement narration; conflicts and other actionable warnings remain visible. Browse, select or open review immediately; the notice persists until you dismiss it with **Esc Dismiss** or start another operation. Dismissing it preserves selection and the review range. The count excludes Into and rewritten descendants; it does not mean every source disappeared.

Warnings, failures, unread outcomes and refresh trouble show the actual outcome and available error text directly beside the graph. **PgUp/PgDn** or the mouse wheel scroll overflowing messages while **Esc Close** and necessary **r Retry refresh** stay visible. Retry refresh repeats reads/cleanup only and remains reachable through Ctrl+R / File > Refresh history after Close. Close clears result and preparation data even during unresolved recovery, preserving only the facts needed to finish that recovery. After shared refresh/reconciliation, only exact pre-run identities that actual readback proves removed lose selection; surviving and unresolved intent, including selected Into, remain. An editor exit code alone never clears selection or proves no repository effects.

**Unreleased Rebase amendment:** the inline workflow below is a development change, not the Rebase workflow already installed in0.21.0. Choose **Commit → Rebase revision…** (`R`), which takes the selected revision (or highlighted row) directly into the destination step. Choose **o Onto** (child of the destination), **A After** (between destination and children) or **B Before** (between destination and parents). Native preview starts automatically; **Enter Rebase** executes only the exact ready choice once and clears the source’s mark. Busy Enter never queues a later write. Changed final facts require inspecting the updated consequences and pressing Enter again. After a failed preview of an otherwise eligible same target, **Enter Retry** rebuilds the preview without writing; readiness still requires a separate **Enter Rebase**. **Esc Cancel** and refusals end the visit before dispatch and keep the mark. Built-in Rebase has no separate Confirm/Apply/Details or result modal; custom extension UI remains unchanged.

**F Find** searches bookmark/tag names or a revision ID without changing the history query, source or placement. Type text and press **Enter Search**; arrows select a match, and **Enter Choose** or a primary click makes it the destination and starts previewing, never executes. A loaded match receives focus. While the chosen match is out of view it says **not in view**, exposes a `⧉` control to copy its full change ID, and stays pinned until ordinary destination movement replaces it, including during preparation; a chosen match in view shows no pin. **Esc Back** keeps the previous candidate. Find shows at most20 deduplicated matches with overflow disclosure; separate name/ID reads preserve valid names when an ID prefix is ambiguous. ID-only matches say **by id**. Quoted text and Unicode are accepted, control characters are rejected, and text is never interpreted as a revset.

Ordinary configured row order, identity placement, graph glyphs/connectors and gutter remain stable; operation marks and graph-local placement annotations explain the move. Material native preview messages include pending paths, rewritten counts, bookmark effects, conflicts, retained-empty revisions, source removal and divergent-version qualifications. **PgUp/PgDn Messages** scroll overflowing messages while the arrows, Home and End move the destination. The mouse wheel scrolls history without moving the destination; a destination scrolled out of view stays pinned under the history as **Destination (not in view): `<id>` ⧉** with its subject, and Squash's Into target as **Into (not in view): `<id>` ⧉ · `<subject>`**. Enter acts on the pinned choice, and an arrow moves it one step from where it is and scrolls it back into view. In a terminal too small for Rebase's pin (it depends on the height and the highlighted entry), the wheel does nothing while you choose a destination, and if room runs out while you're scrolled away, history jumps back to the destination. A row's `⧉` copies the revision's full change ID and never changes the destination; `y` and **Copy commit ID** copy the commit ID, and say `Copied commit <short commit ID>`. A divergent row's `⧉`, or one from a provider without change IDs, copies the commit ID too, since a divergent change ID names more than one revision. During Rebase a copy shows ` · Copied <change ID>` at the end of the Rebase line for 2.5 s, or ` · Can't copy: no clipboard` when the terminal has none; the words show only when the whole line fits. Rebase follows JJ's default for a source the move empties: the preview says it will become empty and stay in history, nothing asks, and you can abandon it afterwards with **a**. **e** and **s** do nothing during Rebase. Layout budgets actual history chrome and a complete focused entry or essential off-view target alongside visible actions; if they cannot fit, **Resize to continue.** and **Esc Cancel** remain, with no hidden or stale execution action. No fixed row count is promised.

Only fully verified clean completion, with successful refresh and cleanup, shows **Rebased.** and **Esc Dismiss**. No-op, failed, interrupted, uncertain, conflicting, empty/removal, divergent, stale or competing outcomes retain truthful inline attention and actual diagnostics with **Esc Close** and necessary refresh-only recovery. Captured **Ctrl+C** requests interruption and waits for actual settlement; cancellation does not roll back history. An actual result outside the query retains refreshed focus and reports that it is outside the view. There is no saved-result/report viewer or reverse-command UI; ordinary Undo/Redo belongs to separate history actions.

Refresh preserves exact selection IDs first. A unique logical change can follow a rewrite only under complete, unlimited, unfiltered history with unchanged traversal scope. Missing or ambiguous intent remains unresolved. Selections are process-local. Automatic refresh waits during an operation. The shared provider runtime owns freshness, editor terminal handoff and actual readback. Unix supports interactive execution; Windows refuses it before execution. Providers without mutation capability report Squash/Rebase unavailable. No extension API or session protocol changes are introduced by these controls.

# 🔵⋯ Recognize JJ's graph in history

In interactive `hunk log --vcs jj`, press `Ctrl+G` or choose **View → Graph view (jj style)** to switch between Hunk's default history layout and JJ's native commit order and drawn graph lines.

When active, Hunk presents JJ's exact graph prefixes, node glyphs, and connector lines alongside Hunk's three-line commit entries. JJ configuration controls native graph characters and node symbols. The View menu command **Unicode lines** is disabled while native graph is active (`Unicode lines (JJ config)`), and Hunk's prior Unicode preference is retained for default mode.

Graph view (jj style) is session-local and applies to the active log view. If a custom revset is active, native graph continues to draw JJ's connectors, while range review remains unavailable (`Custom revset: range review unavailable.`). Bounded scope notes (`Older mainline history hidden.`) remain visible above the status line.

The View menu checks only the visible graph style: **Graph view** for Hunk's graph, **Graph view (jj style)** for JJ's graph, and neither in grouped history. Choosing **Graph view** from grouped or JJ history selects Hunk's graph; choosing it again returns to grouped history. **Graph view (jj style)** or `Ctrl+G` selects JJ's graph from grouped or Hunk history, and returns to Hunk's graph when JJ's graph is already visible. Switching graph requires the currently selected revision, anchor, and marks to remain within the loaded history limit; if excluded, Hunk explains the refusal and keeps the accepted view. If JJ configuration changes while a session is running, Hunk requests a normal refresh (`Ctrl+R`) before switching graph styles.

# 🔵⋯ Edit the active JJ revset

In JJ history, press `L` or choose View → Edit revset. Edit the complete expression, use F2 to apply it, or F3 to restore launch policy. Successful inputs remain available for this session, including after opening and returning from a review. Completion is not available yet.

Custom revsets preserve direct graph connections between displayed revisions. A `~` marks an omitted real parent; Hunk does not draw a direct relationship across a missing revision. Range review remains unavailable for a custom query. Single-revision review and explicit exact revision selections retain real revision identities. Reset restores launch policy and its range eligibility.

# 🔵⋯ Choose a history graph style

View → Graph view selects Hunk's graph. View → Graph view (jj style), or Ctrl+G, selects JJ's native graph. Only the active graph style is checked; grouped history checks neither. A grouped date dot connects to its revision rail. Display style changes do not expand range-review or mutation eligibility.

## 🟠⋯ Rebase graph cues — Unreleased amendment

The development amendment preserves ordinary configured history rows and graph geometry while adding source marks and Onto/After/Before placement annotations. Direct destination selection and native preview remain; exact-ready **Enter Rebase** replaces the built-in modal journey. Find retains the accepted query and exact off-view destination/copy, material consequences scroll inline, and a layout that cannot preserve essential context exposes only resize/cancel. These changes are uninstalled and still require complete qualification and focused human acceptance; the earlier0.21.0 Rebase display and its historical receipts are separate.
