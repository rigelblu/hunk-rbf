---
title: hunk-rbf
---

Fork-specific product guidance for Hunk. The upstream project README remains at the repository root.

# 🔵⋯ Switch checkouts without quitting Hunk

Choose a nested or linked JJ/Git checkout from the folder you are already in. **File → Switch repository…** lets you change checkouts while Hunk stays open.

Run Hunk in a parent folder of your checkouts:

```sh
hunk log
hunk diff -- src
hunk show HEAD
```

## 🟠⋯ Choose a checkout at startup

A complete search with exactly one validated result opens it automatically and continues your original `log`, `diff` or `show` command. For multiple results, type to filter, use Up/Down to select, then press Enter. Click a row to select it; double-click it or click **Enter Open** to open it. **Detected** identifies JJ or Git, and **Target** shows the selected checkout's resolved path. Filtering to one result still requires Open.

This screen uses the theme from your own config, or `--theme`, and follows light and dark with it. A checkout that sets its own theme shows it once you open it.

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

`hunk --version`, `hunk -v`, and `hunk version` all print the same single line, naming both identities:

```text
$ hunk --version
hunk 0.27.0 (Hunk RBF 0.36.0)
```

The first number is the upstream Hunk release this fork is built against. The parenthetical is the fork's own release. They advance independently, so neither is "ahead" of the other — quote the whole line in a bug report and it says exactly which build you have.

If one source is malformed, only that value reads `0.0.0-unknown`. The other still shows its real version, and neither ever substitutes for the other.

## 🟠⋯ Local release 0.36.0

Hunk RBF `0.36.0` holds everything on `main`, and upstream Hunk 0.27.0. Large reviews open and move faster, a file renamed in JJ shows as renamed, and **Ctrl+C** copies while text is selected. `hunk diff --web` opens a review in your browser, and **Y** copies the selected hunk. `hunk open` shows whole files and folders, and a review shows changed images with **i**. Stepping through a review keeps five rows clear around the current line; `scroll_off = 0` turns that off. Everything Hunk RBF adds works as before. The last row of history names the keys that work right now. History is easier to read, in the colors of your theme, with change IDs and bookmarks in a bright magenta. Selected revisions have a colored `✓`. **l** in JJ history shows which files a revision changed, a second **l** goes into them to select some, and **s** splits the selected ones off. Your own working copy says `(empty)` in a repository made before jj 0.38 and after its folder was moved, too. History says in red which revisions have conflicts, your working copy too, and Abandon's question names the unsaved files and the conflicts that come with it. `0.24.0` was the first release cut from `main` since `0.17.0`; `0.18.0` to `0.23.0` were local releases. `rbf/CHANGELOG.md` lists what changed.

Hunk windows that are open during the install keep the version they started with. After this one, close every Hunk window, run `hunk daemon restart`, then open them again. Until then `hunk session` doesn't see the new windows, because the session service speaks a newer version.

## 🟠⋯ HK-50 local release

Hunk RBF `0.17.0` adds Abandon directly in JJ history. Highlight one mutable revision, press `a` or choose Commit > Abandon revision…, inspect the captured target, then press Enter to abandon or Esc to cancel. One marked revision takes precedence over the highlight; multiple marked revisions are refused. Browsing does not change the captured target. Its content is struck through while the action is active.

The actual result appears beside history. If history cannot refresh afterward, Retry refresh rereads it without repeating Abandon. Squash and Abandon show errors inline; the saved Operation result viewer and detailed result reports have been removed. This 0.17.0 release did not include Undo; [Undo or Redo a JJ repository operation](#-undo-or-redo-a-jj-repository-operation) came later. Local installation is verified in the release receipt; remote integration and publication remain pending.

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

# 🔵⋯ Take in upstream's releases

`rbf/scripts/sync-upstream.ts` merges upstream one change at a time. It stops where a change collides with ours or fails a check, and it remembers where it was.

Work in a copy of the repository made for the sync, never in the one you use. Every step is a JJ operation there, and would sit in reach of your Undo.

```sh
bun rbf/scripts/sync-upstream.ts start 2 --from v0.25.0 --to v0.26.0 --ledger ~/sync
bun rbf/scripts/sync-upstream.ts next     # merge on to the next collision
bun rbf/scripts/sync-upstream.ts status   # where we are
```

1. `next` stops and writes `.sync/step.md`: what upstream changed, where it collides, and which of our features are there.
2. Settle it in the files. Write in `.sync/note.md` what you kept of each side.
3. `next` again. It checks types, module boundaries, lint, the tests near the change, and that no test of either side is gone or changed without a line in the note. Then it goes on.

`serve` answers `.sync/check` for a builder in a sandbox that can't run JJ. `main <commit>` takes our own new commits in. `land <commit>` makes the finished part one merge commit, and refuses if it would undo something on `main`.

**Ours stays.** Where both sides can't hold, the fork's behavior wins, and the note says what of upstream's was left out.

**Merge the pull request with a merge commit, never by rebase.** Otherwise Git forgets that we have upstream's commits, and the next sync meets every old collision again:

```sh
gh pr merge <number> --repo rigelblu/hunk-rbf --merge
```

# 🔵⋯ Scroll and move through history

In `hunk log`, the mouse wheel or trackpad scrolls history three rows per event and never moves
the highlight, in ordinary history and during an operation alike. While Split waits for Enter,
history stays where it is. The highlight may scroll out of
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
Sapling show the same history as before; the range rule applies to them too.

# 🔵⋯ Recognize divergent JJ versions

History marks each divergent JJ revision with a red **(divergent)** before its summary, also when
only one version is visible. An empty one shows **(empty) (divergent)**. Without color the label
stays, in plain text.

IDs such as `kkkkkkkk/0` and `kkkkkkkk/1` tell the versions apart. The number after the slash can
change after a repository operation. Copy still copies the exact commit ID.

**i** and **D** edit the description of the version you highlighted and keep the others as they are. The revision stays
divergent. If that version is your working copy or sits above it, and you changed files JJ hasn't
recorded yet, both keys refuse: JJ would describe the old commit and leave one more version. Run
`jj status` to record the files, then try again.

# 🔵⋯ See which JJ revisions have conflicts

Every revision that has conflicts says so in red. In jj style the line with the change ID ends in
**conflict**, as in jjui. When that line gets narrow, long names move to a line of their own
and the time gets shorter, so the word stays. It's the only sign on your working copy, where `@` takes the
place of `×`, and on an immutable revision, where `◆` does.

The timeline, Hunk's own graph and `hunk log --static` have no such line. There **(conflict)** stands before
the title, after **(empty)** and **(divergent)**. So it does in jj style when a window is too narrow for the
word beside the change ID. Without color it's plain text.

It says what jj last recorded. After you fixed the files, press **Ctrl+R** or run a jj command, and it's
gone. On another workspace's working copy it goes when a jj command runs there.

# 🔵⋯ See which files a JJ revision changed

Press **l** (or **→**) in history. The highlighted revision shows its changed files right under its title,
without opening the review:

```text
│ ×  tsyypxmu ⧉ 4 days ago conflict
├─╯    feat(ux): abandon several marked revisions in one step
│        A .changeset/hk-86-abandon-several.md
│        M packages/hunk/src/ui/log/LogApp.tsx conflict
│        R docs/old-name.md -> docs/new-name.md
│        … and 15 more, 2 with conflicts
```

- `j`, `k` and every other move work as before, and the list follows the highlight
- **h**, **←** or **Esc** hides it again. **View**, **Changed files** does both. With a review range on, the first
  **Esc** hides the files and the next one clears the range
- `A` is an added file, `M` a changed one, `D` a removed one and `R` a renamed one
- A file with a conflict ends in a red **conflict**. A file without a letter has its conflict from a revision
  below, and this revision doesn't change it
- The list takes at most half of history's height, and the last line counts the rest. **Enter** opens the
  review with all of them

## 🟠⋯ Go into the files and select some

Press **l** again to go into the list. Now the keys mean files:

- **j**, **k**, the page keys, **g** and **G** move through all of them. A long list scrolls, and its first and last
  lines count the rest
- **m** selects the highlighted file or unselects it. A selected file has a **✓**
- **h**, **←** or **Esc** goes back to the revision. Once more closes the list
- A click highlights a file, and a click where the **✓** stands selects it

Your selection stays when you go back or close the list, and it follows the revision through a refresh. It ends when
the list opens under another revision. If a selected file leaves the revision, history says so. Press
**s** to split them off: [Split a revision by files](#-split-a-revision-by-files). Abandon, Rebase and the others still
take the whole revision.

## 🟠⋯ How the list behaves

While the list is on, the lower half of the window stays free for it. So the highlight goes down to about the
middle, and from there history scrolls under it. Near the end of history that can leave blank lines.

The files of your working copy are those JJ last recorded. **Ctrl+R** records your newest edits first. While
an action such as Abandon or Rebase is open, the list is hidden, and it comes back afterwards. Only a split by
files leaves it on screen.

`[keybindings]` can change both keys: `hunk.history.showFiles` and `hunk.history.hideFiles`. **Esc** always hides
the files. Git history
can't list a revision's files yet, and says so.

# 🔵⋯ Edit a JJ summary in history

Highlight a mutable revision and press **i**, or choose **Commit > Edit summary…**. Type directly
in its first-line field. The highlighted revision is always the one you edit. Selected revisions stay
selected, and keep their **✓** while you type. Leave an active review range first. The existing separator
and every remaining character of the description are retained. A failed description read never
opens a blank writable field. Editing requires macOS and JJ 0.47.1 or 0.48.0.

Hunk checks the exact text and its effects after every change, and shows **Enter Save** once that
is done. You don't have to wait for it: press **Enter** right after typing and Hunk shows
**Saving summary…**, locks the text and saves it when its check passes. **Esc Keep editing** takes
you back to the text until the save itself starts. If the check fails or the revision changed,
nothing is saved: your text stays, with the reason. A second or a held Enter does nothing more.
Typing stays quiet, with fixed shortcut positions. Resizing below 60×16 keeps the draft and
disables Save, except for one that already waits.

**Ctrl+U Clear** clears only the summary; **Ctrl+Y Recover** restores its last cleared text at the
caret. Arrow/Home/End, Shift selection and local Undo/Redo edit the draft. A multiline paste is
rejected as a whole. While the field is focused, letters such as **e**, **i** and **q** are text.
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
**Undo** and **Redo** in the Commit menu take back or repeat a completed save.

## 🟠⋯ Edit the full description in your configured editor

Press **D** (Shift+D), or choose **Commit > Edit full description…**. It uses the same single
revision selection rule as **i**. JJ opens its configured editor with the complete stored message.
Save and quit using that editor's normal commands. Hunk returns directly to history and reads what
JJ recorded. There is no extra Apply or return-key acknowledgement. Both commands can be remapped
independently; **D** typed in the inline summary stays literal text.

Configure the editor through JJ, for example:

```toml
[ui]
editor = ["nvim"]
```

JJ's native configuration and environment, including `JJ_EDITOR`, choose the command. Hunk adds no
editor setting. A GUI editor command must wait until its editing buffer closes; for Zed, use
`editor = ["zed", "--wait"]`. A nonwaiting launcher may return before you finish editing. If the
command is unavailable, correct the JJ configuration and verify `jj describe --editor` in a
disposable repository before retrying.

To switch from an unsaved inline summary, use the Commit menu. **Keep editing** returns to that
draft. **Discard** opens the full editor with stored text, without saving or transferring the draft.

A verified clean save or no-op returns quietly, without a success notice or dismissal. An actual
editor failure, interruption, pending-file snapshots and uncertain results stay inline. Close
dismisses them; Refresh rereads history and never launches the editor again. Commit-menu Undo/Redo
uses JJ's native operation history. Unconfirmed terminal cleanup blocks further input until the
original owner settles.

This also requires macOS and JJ 0.47.1 or 0.48.0. It refuses configurations whose content, identity or
signing effects cannot be verified before opening the editor. SSH signing requires standard
`ssh-keygen`, an absolute configured key or public key, and an absolute allowed-signers file with
exact principal/public-key rows. Signing profiles with unsupported verifier options, patterns,
revocation lists or other backends remain unavailable.

# 🔵⋯ Create a JJ revision from history

Press **n** or **Ctrl+N**, or choose **Commit > New revision**. Hunk creates the revision at once and
starts editing it. Selected revisions become its parents; without any, the highlighted one does.
Clear a review range first. JJ records unsaved file changes in the working copy you leave, as
`jj new` does.

Press **Alt+N**, or choose **Commit > New between…**, to insert a revision between others and keep
your working copy where it is.

1. The revisions you start from are tagged **After** and stay fixed
2. Move to a revision the new one should come before, and press **Space** to select or unselect it.
   A click only moves the highlight, and a revision can't be on both sides
3. Hunk checks the result by itself. **Enter Create** appears once it's ready; Enter does nothing
   before that. Changing a target starts a new check
4. **Esc** cancels

Both return quietly to history with the new revision highlighted. These stay on screen instead:

- JJ left conflicts, or something failed: **Esc Close** closes it, and **r Retry refresh** rereads
  history without creating again
- Your revset or filter hides the new revision: a notice names it
- History changed since the check: nothing was created. For a new revision, close and choose it again.
  New between checks again by itself

**n** used to jump to the next search match. **Next match** is still in the Navigate menu, and you can
give it a key with `hunk.history.nextMatch`. **N** still jumps to the previous one.

# 🔵⋯ Change your JJ working copy from history

Press **e**, or choose **Commit > Change working copy**, to make the highlighted revision your
working copy, as `jj edit` does and as **e** does in jjui. There's no question: `@` moves to that row, and your files are that revision's.
It takes the highlighted revision, whatever is selected.

- JJ records your unsaved changes in the revision you leave
- An empty revision without a description goes when you leave it, unless it has a bookmark or a child.
  **u** brings it back
- The revision has conflicts: your files contain conflict markers, and Hunk says so
- A file on disk that JJ hadn't recorded, such as an ignored one, stays when the revision has another
  version of it. The next jj command puts yours into the revision. Hunk says so, with the command that
  takes the revision's version instead
- An immutable revision, or another workspace's working copy, stays as it is. Press **n** for a new
  revision on top
- A divergent revision waits while you have unsaved changes: record them with a jj command first

What you change in your files from then on goes into that revision, and the ones on top of it follow.
To leave it as it is, use **n**.

**e** used to edit the summary and **E** the full description. Those are **i** and **D** now. To have
the old keys back, set `hunk.history.editSummary`, `hunk.history.editDescription` and
`hunk.history.changeWorkingCopy` under `[keybindings]`.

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
ready, the footer names the revision and asks: `Abandon yxsxwuko "fix: try a shorter answer"?`
**Enter Abandon** runs it once;
**Esc Cancel** leaves it and restores normal styling. There is no separate confirmation.

Under the question Hunk says what else goes, when something does:

- **`Unsaved edits go with it: notes.txt, src/app.ts`** when you abandon your working copy. File edits
  belong to that revision and leave your files with it. It names three files and counts the rest
- **`JJ will create conflicts in 2 descendants.`** when the revisions on top can't do without this one

When another file joins or leaves that list before you press Enter, or the conflicts change, nothing
runs. The question comes again with the new files first, and ends with `This changed. Check again, then
press Enter.` More edits in a file it named already don't ask again. In a very small window these lines
can sit below the edge: **Enter Abandon** appears once **PgDn** has shown the last one. Below 32 by 12
characters Hunk asks for a larger window. A question that came again takes no Enter within a second of
the last one, so that a held key can't answer it.

Clean verified completion returns to browsing with a persistent notice of how many revisions
were abandoned; after abandoning your working copy it adds "(including unsaved edits)" when
the abandon also took edits that history wasn't showing yet. **Esc Dismiss** clears the notice.
There is no saved-result viewer. Attention outcomes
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

In interactive JJ history, press **u** or choose **Commit > Undo** to undo the latest JJ operation.
Press **r** or choose **Commit > Redo** to redo what you undid. Both use JJ's own undo stack, so they
also cover operations made outside Hunk in this workspace. Press again to go further back or
forward.

Both ask first, in the footer, and change nothing until you say yes. The question names the
operation in JJ's own words, with each commit shown by its change id and first line, then any
warning JJ gives, such as `Warning: Undoing a push operation often leads to conflicted bookmarks.`:

```text
Undo rebase commit zskonqns "sort dates newest first"?
Enter Undo · Esc Cancel
```

**Enter** runs it once. **Esc**, or a click on **Esc Cancel**, changes nothing. While the question
shows, **u** and **r** do nothing, so holding either one opens one question and runs nothing. Below
32×12 the question gives way to `Resize to continue.` until the window is bigger.

After Enter there is no confirmation and no success message: history refreshes to the restored
state. The highlighted revision and marks don't matter, and they work when a filter hides every
revision. If history or files change before you press Enter, nothing happens and Hunk says why.
Press **u** or **r** again to be asked about the new latest operation.

## 🟠⋯ Keys that moved

**r** used to refresh history and **u** used to move up half a page. Refresh is now **Ctrl+R**, and
half a page up is **Ctrl+U**. You can remap all of them, and menus and help show the keys in effect.
Text editors and dialogs keep their own keys, and so do **r Retry refresh** and **r Review unresolved**
while they're on screen. In a short terminal, scroll the menu with the mouse wheel or Up/Down.

## 🟠⋯ When Hunk refuses

- **Files changed since JJ last recorded them** — Hunk shows `Error: Nothing to undo` or
  `Error: Nothing to redo` and leaves the files alone. Recording that work can make Redo unavailable
- **The latest operation is JJ's own recording of your file edits** — Undo shows the same
  `Error: Nothing to undo`, so it can't put those files back. `jj undo` in a terminal still can
- **Anything Hunk can't verify** — unreadable file state, a stale workspace, several operation heads,
  or an operation JJ itself won't undo, like one made in another workspace. Hunk shows the reason
  and never overrides JJ

Problems appear beside history, with **Esc Close**. If history can't refresh afterward,
**r Retry refresh** reads it again without repeating the Undo or Redo. Another tool can still write
after Hunk's last check. Hunk can't restore an operation further back in one step: use
`jj op restore` for that.

# 🔵⋯ Start history auto-refresh from config

Put `history_auto_refresh = true` at the top level of `~/.config/hunk/config.toml` or a repository's `.hunk/config.toml` to start interactive `hunk log` with automatic refresh on. The built-in default is off. Repository config takes precedence over user config. Write the key above the first `[table]` header in the file: below a header, TOML assigns it to that table, where Hunk ignores it or rejects it.

F10 can turn automatic refresh on or off for the current log session without changing either config file. A repository's config refreshes history only. Set in your own config, or turned on with F10, it also keeps a jj revision you open from history current: see the next section. Review `watch` is separate. If a history provider cannot report changes, manual Refresh remains available.

While a menu, a dialog or a prompt is open, a refresh waits, and one refresh then covers everything that changed meanwhile. A check or a refresh that keeps failing says so once and is tried again, a refresh once a minute until the repository changes. Only you turn automatic refresh off.

In a jj repository, `Ctrl+R` also shows edits that jj hasn't recorded yet. It lets jj record your working copy first, as `jj st` does. Opening history and its automatic refresh only read, so they never record files an agent is halfway through writing. Only a revision you watch live does, as the next section says. When jj can't record, for example because the working copy is stale, history still refreshes and says why your latest edits are missing.

# 🔵⋯ Watch a revision's diff update live

Open a revision from `hunk log` in a jj repository, and its review shows the newest version of that
change: when you open it, and each time you press `r`.

Turn auto-refresh on, and the review updates by itself, about 2 seconds after a file changes. This
is made for watching an agent work:

1. Put `history_auto_refresh = true` in `~/.config/hunk/config.toml`, above the first `[table]`
   header. Or choose F10 → File → **Auto-refresh history** for this session only
2. Run `hunk log`, and press Enter on your working copy, marked `(@)`, or on an agent's in another
   workspace, marked `(agent@)`
3. The bottom row ends with `● live`. After an update it also shows the time

| The bottom row says               | What it means                                                                                            |
| :-------------------------------- | :------------------------------------------------------------------------------------------------------- |
| `● live`                          | Hunk watches this change                                                                                 |
| `● live · updated 14:02:31`       | The newest version arrived then                                                                          |
| `● live · update waiting`         | There's a newer version. It comes when you finish your note, or close the menu, the dialog or the prompt |
| `○ live · can't update: <reason>` | The last good version stays on screen, and Hunk keeps trying                                             |

- **Your place:** the line at the top stays at the top, also when files or lines above it come or go. When that line itself goes, the next one takes its place
- **What Hunk writes:** while you watch a working copy live, jj records its edits, as `jj st` there
  would. Hunk lets jj do that only for the working copy you watch, and only when you turned
  auto-refresh on yourself. A repository's own `.hunk/config.toml` never starts it. As before,
  opening or refreshing your own working copy's review records it once
- **Undo after that:** `u` in history doesn't undo a recorded edit. In your workspace it says
  "Nothing to undo". After an agent's workspace it says "Undo is unavailable"
- **With auto-refresh off,** `r` on an agent's working copy shows what jj recorded there last
- **An agent's workspace made before jj 0.38** has no recorded folder. Its edits show after its next
  jj command
- **What stays as you opened it:** ranges, immutable and divergent revisions, and Git commits
- `watch = true` in the config is for reviews you start from the command line, and doesn't count here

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

# 🔵⋯ Choose the startup view, and what each row shows

Since Hunk RBF `0.16.1`, choose the history layout and hide authors without opening the View menu on every launch. Add these root keys above the first `[table]` header in `~/.config/hunk/config.toml` or your repository's `.hunk/config.toml`:

```toml
history_view = "jj"
history_show_author = false
history_show_date = false
history_show_decorations = true
```

`history_show_date = false` leaves out each revision's age; the timeline keeps its day headings. `history_show_decorations = false` leaves out bookmarks, branches, tags and the `(@)` mark. Workspace names have their own key, `history_workspace_names`. Each key works on its own, and all three are `true` by default.

Run `hunk log --vcs jj`. It opens **Graph view (jj style)** with authors hidden. `history_view` accepts exactly `"timeline"`, `"graph"` (Hunk's Graph view), or `"jj"`. The default is timeline unless `history_graph` chooses Graph view. Authors are shown by default; use the unquoted Boolean `true` or `false`.

Repository config wins over user config. Within one file, a valid `history_view` wins over `history_graph`. A repository's `history_graph = false` therefore overrides a user's `history_view = "jj"`. An invalid new value is ignored with a notice, leaving a valid legacy choice, lower layer or default in effect.

If the provider cannot supply JJ-style Graph, Hunk opens its Graph view with a notice. A provider that supplies only native Graph keeps that view with a notice when Hunk's Graph is requested. If acquiring a configured graph fails, startup reports the reason and the config setting to correct. The same applies when the first page of JJ-style Graph fails.

The View menu still changes the active view, **Show author**, **Show date** and **Show decorations** for this session. Refresh, revset Apply/Reset and return from a review keep those session choices. They do not save these keys or trigger a save prompt. The settings affect only interactive history; static and piped output keep their existing layout and fields.

To choose the initial revisions too, add the optional `history_revset` described below. Hunk does not define `log_ours()`; that expression works when you define the alias in JJ.

# 🔵⋯ Two rows per revision in jj style

**Graph view (jj style)** draws two rows for most revisions, as `jj log` does: the change ID line and the description. A third row comes only when it holds something: bookmarks or workspace names that don't fit on the first line, a graph connector, or the `~` that marks an elided parent. So nothing is hidden, and the graph lines match `jj log`'s default drawing. With `ui.log-synthetic-elided-nodes = false` in your jj config, jj draws `╷` spacer lines that Hunk keeps, so those rows stay one row taller than `jj log`'s.

The description sits two columns right of the change ID, as in jjui, so you can tell where each revision starts. During a rebase the `<< onto >>` line starts level with the change IDs. On a window so narrow that the graph is cut with `…`, both lines start at the same column. JJ's `~  (elided revisions)` line doesn't move the revision above it: its change ID stays right beside the graph.

When the names don't all fit on the first line, the bookmarks and tags move to the third row and `(@)` and the workspace names stay, so you still see which workspace is on a revision. When the workspace names are too long for the first line themselves, they move down too, and a bookmark that still fits there stays.

There's no setting for it. The timeline and Hunk's Graph view keep their own spacing, and `hunk log --static` and piped output are unchanged.

# 🔵⋯ See the keys that work right now

The last row of history names the keys you can press, as many as fit your window:

```
m Select · i Edit summary · n New · S Squash · R Rebase · a Abandon · F10 Menu
```

A wider window adds **u** Undo, **Enter** Open and **Ctrl+O** Switch repository. A key that doesn't fit still works, and **F10** has everything.

The row follows what you do. Select a revision with **m** and it shows **M** Clear, and leaves out Edit summary, which always edits the highlighted revision. With two or more selected, Abandon leaves too. Git history shows no key that changes history. You can click each key too.

# 🔵⋯ See only your revisions in history

Press `Alt+M`, or choose **View → Minimal**, to hide the menu, the revset and status lines above the list, and the standing lines below it. Your revisions start in the top left corner of the screen, as in jjui, and about two more fit. The keys at the bottom stay ([which ones](#-see-the-keys-that-work-right-now)). Press it again to bring everything back.

`2 selected`, `Squash` or `Rebase · 1 revision` show below the list, above the keys. So your revisions stay where they are when you mark one or start a step. Only when you're on the last one on screen does the list scroll, to keep it in view.

Minimal also leaves out the two cells beside the graph, where a review range draws `|` and Rebase draws `✓`. The range's background and `<< move >>` say the same. With `--color never` those cells stay.

`F10` opens the menus as before. The menu row shows over the first row while a menu is open. In minimal mode the header no longer says which revset filters the list; press `L` to see it.

To open history this way every time, add this above the first `[table]` in `~/.config/hunk/config.toml` or your repository's `.hunk/config.toml`:

```toml
history_minimal = true
```

If `Alt+M` types a character in your terminal instead, use the View menu, or set another key: `"hunk.history.toggleMinimal" = "<chord>"` under `[keybindings]`.

`menu_bar = false` hides the menu row in history too, as it does in reviews, whether minimal is on or off. In a review `M` shows or hides the menu; in history `M` clears your selected revisions.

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

History opens in the member of a complete appearance pair that matches macOS and switches when macOS does, while `hunk log --static` still prints with the dark member. Press `t` to inspect or change the active history theme. Color suppression, including `--color never`, still applies.

History takes its colors from your theme:

- **Your text color:** titles, change IDs and the graph as JJ draws it
- **Hunk's own magenta:** bookmarks and an ID's unique letters. Only the `terminal` theme uses your terminal's magenta
- **`removedSignColor`:** `conflict`, `(divergent)`, and the `×` of a conflicted revision
- **`fileModified`, where it is a yellow:** `(empty)` and `(no description set)`. In a theme without one they keep Hunk's yellow
- **`muted`:** the time. **`accent`:** the `✓` and the keys below the list

It makes only those lighter or darker that are too faint to read where they're drawn, up to 4.5:1 for text and 3:1 for the graph and marks. Their hue stays, so a faint color can look a little different there than in review. The highlight stays your theme's `selectedHunk`, and a color that already reads is drawn exactly as you set it.

# 🔵⋯ Use the terminal palette

Set `theme = "terminal"` or pass `--theme terminal` to draw from the terminal's foreground, background, and ANSI palette. Palette notifications and window resizes refresh those colors during the session, including changes between two palettes with the same light/dark mode. Terminals that do not answer color queries use a bounded xterm-style fallback palette.

A complete appearance pair can include `terminal`. Successful macOS reads choose the pair member; the terminal member draws from the terminal's actual colors even when its palette differs from macOS appearance. Later native read failures keep the last native mode. A theme accepted in the picker overrides the configured preference until quit; automatic appearance changes do not create a preference-save request. Saving other view preferences on quit writes only the lines the prompt lists, so the pair stays as you wrote it; saving a theme you picked replaces it.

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

# 🔵⋯ See your terminal's background behind history

`transparent_background = true` at the top level of `~/.config/hunk/config.toml` covers history as well as reviews. Your terminal's own background then shows behind the header, the revisions and the key row.

- **What keeps its color:** the highlighted revision, marked revisions and a range
- **What stays solid:** menus, dialogs, and the panels at the bottom, so they read on any background
- **Text colors don't change.** Hunk picks them for the theme's own background, so choose a light theme on a light terminal and a dark one on a dark terminal

# 🔵⋯ Empty JJ revisions

Since Hunk RBF 0.10.0, Hunk shows `(empty)` before a JJ revision's description in interactive, compact, and medium history. JJ reports whether the whole revision contributes changes against its auto-merged parents. A described revision can be empty; an undescribed revision can contain changes. Ref, graph, and ASCII controls leave the empty label visible.

Both `(empty)` and `(no description set)` are yellow, readable on the selected row, and plain with color off.

A working copy, meaning any workspace's `@`, shows `(empty)` too, but only while its folder holds no edits, recorded or not:

- **How Hunk knows:** it asks jj about each workspace whose `@` jj recorded as empty. Nothing is recorded for it: no entry in `jj op log`, and no file in a workspace changes
- **When it goes away:** with automatic refresh on, within about ten seconds of the first edit. Without it, on `Ctrl+R`
- **When it comes back:** once the edits are gone, on `Ctrl+R`. With automatic refresh on, also after the next jj command that changes the repository, such as `jj commit`
- **When Hunk can't tell, there's no label:** a workspace's files are behind the repository, a Git change waits for jj to import it, or jj doesn't answer quickly. Another workspace than yours also goes without one when jj doesn't know its folder: it was moved, it's missing, or it was made before jj 0.38
- **In your own workspace** Hunk looks in the folder it runs in, so an old repository or a moved folder makes no difference
- **It needs jj 0.47 or newer.** With an older one, no working copy shows it

Git reporting remains unknown in this slice. Hunk RBF product work covers JJ and Git; Sapling is out of scope.

# 🔵⋯ Identify workspace heads in JJ history

HK-92 is recorded in local Hunk RBF 0.15.0. The accepted candidate is built and verified; installation and public delivery remain pending.

Run `hunk log --vcs jj` to see where each workspace's recorded head sits in history. The default view labels every workspace head it includes; add `--all` to reach heads on the older history that view hides. Repositories with multiple workspaces show names such as `@default` and `@feature` on their revisions. A repository with one workspace shows only the current-revision marker `@`.

Several workspace names can share a revision. The separate `@` marker identifies the current revision; it does not identify which named workspace opened Hunk. A recorded head can be stale, so its label does not mean someone is actively working there.

Interactive history uses two rows normally. Workspace names fit beside author/time when possible, with a separate current/bookmark group: the timeline and Hunk's Graph view print it as `(@, main)`, and Graph view (jj style) as `(@) main`. In jj history a bookmark or tag shows once, as in `jj log`: a remote copy such as `main@origin` shows only where it differs from its local bookmark or isn't tracked, and `name??` marks a conflicted bookmark or tag on each revision it points to. `name*` marks a bookmark or tag whose target differs from its remote (ahead, behind or sideways), as in `jj log`. On a bookmark that is ahead, its remote copy shows where the remote is, so the revisions between are what a push would send. After you rewrite the pushed commit, jj hides the commit the remote still points at, so only `name*` shows. Pushing a bookmark that is behind or sideways moves the remote back or across: pushing a backwards bookmark rewinds the remote, and the revisions between are not what it sends. A bookmark that tracks no remote but `@git` carries no mark; once it tracks a remote, even before its first push, jj prints `name*`. A bookmark on a working copy shows its state as jj last recorded it; run any jj command, such as `jj st`, to record new edits. In Graph view (jj style), as in jjui, bookmarks and tags print bare after the time in their own color, magenta, such as `21 minutes ago feat-ahead* v0.9`; `(@)` and workspace names look as before, and the timeline and Graph view keep the `(…)` group. Names that need more space use one extra row, shared with any real graph join. Plain graph continuations add no row beyond the revision's own rows. An ending `…` marks a clipped list. **View → Decorations** controls their visibility. Press `Ctrl+R` to refresh, or enable **File → Auto-refresh history** to follow workspace moves. Until a pending auto-refresh fix lands, it can miss a move; press `Ctrl+R` if a workspace label looks stale. Refresh keeps the focused revision near its previous screen row and fills any blank rows with the commits above it; in a longer history, press **Home** to see new commits.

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

After a successful apply, focus stays on the revision you had selected if it is among the first rows of the new result; otherwise the newest row is selected and the status line says `Selected newest; previous not loaded.` In **Graph view**, custom revsets retain connections between selected direct parents. A `~` ends an edge whose parent the revset omits; Hunk never connects across that gap. The regular view keeps its day-group rails and shows the same omission marker. Range selection and range review stay unavailable because a custom set can leave out commits between two rows. History says so for 2.5 seconds (`Custom revset: range review unavailable.`), and `~ omitted parent` stays below the list to explain the mark. Single-revision review and Squash still use real revision and parent identities. **Reset** restores launch policy and its range eligibility. On terminals shorter than 15 rows, launch policy adds nothing to the history screen, and a custom revset adds one `Custom revset: …` row.

Other providers do not offer the editor. Completion of revset functions, aliases and names is not part of this change.

# 🔵⋯ Select revisions and Squash

In interactive `hunk log --vcs jj`, press **m** to select or unselect the highlighted revision. **M** clears selected revisions while preserving focus and any review range. The **Navigate** menu offers the same selection commands. A colored **✓** before the change ID, or before the title in Graph view and the timeline, and a quiet row tint show what's selected; the stronger row fill shows the highlight. Without colors the **✓** stays. Space still pages and Enter still opens the highlighted revision or review range. Review-range commands and their count remain separate; Esc clears only that range.

Selection status appears above the graph. During destination choice, **Squash** stays in that upper position. Preparation, refusal and refresh messages remain above the lower actions.

Choose **Commit → Squash revision…** (`S`). Hunk captures your resolved explicit selection once. With no explicit selection or review range, it captures the settled highlight. Explicit selection wins over a separate range; an active range alone refuses. Checking, failed or unresolved selection never falls back to another revision. Review unresolved intent with **r**, or clear it with **M**.

Choose Into directly, with fixed **From** sources. Squash has no source picker, Continue or Inspect step. A selected Into is excluded from the effective From set: selecting A/B then choosing B transfers A into B. Several sources go in one operation: selecting A/B/C and choosing B transfers A and C, in history order, without the revisions between them. If Hunk can't verify one of them, it refuses the whole request and never runs a part of it. Esc Cancel preserves live explicit selection; primary capture creates no persistent selection.

Hunk checks the destination immediately and shows “Checking squash…” only after the same check has remained pending for400ms. The ready footer says **1 revision will be squashed.** or **N revisions will be squashed.**, counting the effective From sources and excluding Into and rewritten descendants. It offers **Enter Squash** and **Esc Cancel**. Enter runs the provider-owned JJ command once, without forcing a final message or editor. JJ opens its configured editor when its native description rules need one, and may otherwise finish directly. Changed confirmed targets or effects require reviewing the updated preview and pressing Enter again. Execution requires at least28×14; visible From/Into rows reserve abbreviated IDs before description text.

After a verified clean Squash, the notice says **1 revision was squashed.** or **N revisions were squashed.** Neither line mentions bookmarks JJ moves as usual; a bookmark Git can't hold is a warning. Browse, select or open review immediately; the notice persists until you dismiss it with **Esc Dismiss** or start another operation. Dismissing it preserves selection and the review range. The count excludes Into and rewritten descendants; it does not mean every source disappeared.

Warnings, failures, unread outcomes and refresh trouble show the actual outcome and available error text directly beside the graph. **PgUp/PgDn** or the mouse wheel scroll overflowing messages while **Esc Close** and necessary **r Retry refresh** stay visible. Retry refresh repeats reads/cleanup only and remains reachable through Ctrl+R / File > Refresh history after Close. Close clears result and preparation data even during unresolved recovery, preserving only the facts needed to finish that recovery. After shared refresh/reconciliation, only exact pre-run identities that actual readback proves removed lose selection; surviving and unresolved intent, including selected Into, remain. An editor exit code alone never clears selection or proves no repository effects.

## 🟠⋯ Rebase revisions

Press **R**, or choose **Commit → Rebase revision…**. Hunk takes every revision you selected with **m** or with a **Shift-↑↓** range, or the highlighted one. With marks and a range at once it moves nothing and says which key clears which. It also moves nothing when history refreshes just as you press **R** and your range no longer holds the same revisions.

Several revisions move in one step. They keep their order, and what sat between them closes up. One **u** takes them all back.

What sits on top of them stays behind, and Hunk says how many: `2 revisions above stay behind.` Press **s** to take everything on top along, in the same shape. Marked revisions that sit on each other then move as one stack. **s** again turns it off, and each new Rebase starts without it. When your view leaves out some of what moves, a line says so: `6 revisions will move, 2 of them not in this view.`

- **Choose where it goes** with the arrows. **o** puts it on top of the destination, **A** between the destination and its children, **B** between the destination and its parents
- **Scroll with the mouse wheel** and the destination stays put. When it leaves the screen, **Destination (not in view)** shows it under history with its own `⧉`, and Enter still uses it. Squash does the same with **Into**
- **Read what will happen** beside the graph: `<< move >>` marks every revision that moves, and a line between the rows says where it goes. Conflicts, files JJ hasn't recorded yet and moved bookmarks show below. **PgUp/PgDn** scroll them
- **A revision that moves can't be the destination,** and one that can't be changed refuses the whole move. Hunk says which one
- **Enter Rebase** runs it once, when the preview is ready. When your history or files changed since the preview, Hunk shows the new preview and waits for another Enter
- **Esc Cancel** leaves everything as it was, and gives you back the view and the highlight you had
- **A revision the move leaves empty stays in history,** as in JJ, and the preview says so. Press **a** later to abandon it

**F Find** finds a destination by bookmark, tag or revision ID. Type, press **Enter Search**, choose a match with the arrows and press **Enter Choose**. It only chooses: nothing runs. A match outside the view says **not in view** and stays chosen until you move the highlight. **Esc Back** keeps the destination you had.

**Click a row's `⧉`** to copy its full change ID (a divergent version's commit ID), or press **y** to copy the destination's commit ID. The destination stays where it is, and the Rebase line says what was copied.

A clean Rebase ends with **Rebased.**, or **3 revisions rebased.**, and **Esc Dismiss**. Anything else stays on screen with what JJ said, **Esc Close**, and **r Retry refresh** when history couldn't be read again. Retry never runs the Rebase twice. **u** undoes a Rebase.

Rows, IDs and graph lines stay in the view you chose while an operation runs.

## 🟠⋯ Your selection after history refreshes

Refresh preserves exact selection IDs first. A unique logical change can follow a rewrite only under complete, unlimited, unfiltered history with unchanged traversal scope. Missing or ambiguous intent remains unresolved. Selections are process-local. Automatic refresh waits during an operation. The shared provider runtime owns freshness, editor terminal handoff and actual readback. Unix supports interactive execution; Windows refuses it before execution. Providers without mutation capability report these actions unavailable.

# 🔵⋯ Split a revision by files

In a revision's files (press **l** twice), select the ones that belong together with **m**, then press **s**. Hunk asks `2 selected files stay in the original revision.` with the files and their `✓` still on screen.

- **Enter Split** keeps the selected files in the original revision. The others move to a new revision on top of it. No editor opens, and both keep the whole description. Change either one with **i**
- **Nothing selected?** Then it's about the highlighted file
- **Esc Cancel** goes back to the files, with everything still selected. **u** undoes a split
- **Edits JJ hasn't recorded yet** go along with their file when you split your working copy, and the question lists them. No file on disk changes, and `@` moves to the second revision
- **Hunk refuses** when nothing would be left for the second revision, or when a selected file changed so that something else would be split
- **The list has to be open.** Files you selected in a list you've closed don't count, because you can't see them
- To split by lines, use **Commit → Split revision…** below

It works in JJ history. The key is `hunk.history.splitFiles` under `[keybindings]`, and **Commit → Split selected files…** does the same.

# 🔵⋯ Split one revision

In JJ history, choose **Commit → Split revision…** to turn one mixed revision into two. Hunk takes the one revision you selected with **m**, or the highlighted one. It has no key of its own: bind `hunk.history.splitRevision` under `[keybindings]` if you want one.

- **Enter Split** hands the terminal to the diff editor and then the description editor you set up in JJ. **Esc Cancel** goes back to the view you had, and nothing changes
- **What you choose in the editor stays in the original revision.** The rest becomes a new revision on top of it. If you split your working copy, `@` moves to the second one
- A clean split ends with **1 revision was split.**, with the first part highlighted
- An error, a conflict or an empty part stays on screen with what JJ said, until **Esc Close**
- **r Retry refresh** shows when history couldn't be read again. It never runs the split twice. **u** undoes a split

Hunk refuses a revision that can't be changed, a review range and an unresolved selection, and says why. On Windows it refuses to open the editors. It needs jj 0.46.0 or newer.

# 🔵⋯ Recognize JJ's graph in history

In interactive `hunk log --vcs jj`, press `Ctrl+G` or choose **View → Graph view (jj style)** to switch between Hunk's default history layout and JJ's native commit order and drawn graph lines.

Press `Alt+G` (**View → Graph view**) to switch between the timeline and Hunk's Graph view, or to select Hunk's Graph view from Graph view (jj style). `Ctrl+G` is unchanged. If `Alt+G` does nothing on macOS, the terminal is typing `©` instead of sending Alt: turn on Option-as-Meta (Ghostty: `macos-option-as-alt = true`) or bind another chord with `"hunk.history.toggleGraph" = "<chord>"` under `[keybindings]`.

When active, Hunk presents JJ's exact graph prefixes, node glyphs, and connector lines alongside Hunk's two-line commit entries, which take a third line only when they need it. JJ configuration controls native graph characters and node symbols. The View menu command **Unicode lines** is disabled while native graph is active (`Unicode lines (JJ config)`), and Hunk's prior Unicode preference is retained for default mode.

Graph view (jj style) is session-local and applies to the active log view. If a custom revset is active, native graph continues to draw JJ's connectors, while range review remains unavailable. History says so for 2.5 seconds when it opens and when you apply another revset (`Custom revset: range review unavailable.`). Press `v` to read why. Bounded scope notes (`Older mainline history hidden.`) remain visible above the status line.

The View menu checks only the visible graph style: **Graph view** for Hunk's graph, **Graph view (jj style)** for JJ's graph, and neither in grouped history. Choosing **Graph view** from grouped or JJ history selects Hunk's graph; choosing it again returns to grouped history. **Graph view (jj style)** or `Ctrl+G` selects JJ's graph from grouped or Hunk history, and returns to Hunk's graph when JJ's graph is already visible. Switching graph requires the currently selected revision, anchor, and marks to remain within the loaded history limit; if excluded, Hunk explains the refusal and keeps the accepted view. If JJ configuration changes while a session is running, Hunk requests a normal refresh (`Ctrl+R`) before switching graph styles.

# 🔵⋯ Edit the active JJ revset

In JJ history, press `L` or choose View → Edit revset. Edit the complete expression, use F2 to apply it, or F3 to restore launch policy. Successful inputs remain available for this session, including after opening and returning from a review. Completion is not available yet.

Custom revsets preserve direct graph connections between displayed revisions. A `~` marks an omitted real parent; Hunk does not draw a direct relationship across a missing revision. Range review remains unavailable for a custom query. Single-revision review and explicit exact revision selections retain real revision identities. Reset restores launch policy and its range eligibility.

# 🔵⋯ Choose a history graph style

View → Graph view, or Alt+G, selects Hunk's graph. View → Graph view (jj style), or Ctrl+G, selects JJ's native graph. Only the active graph style is checked; grouped history checks neither. A grouped date dot connects to its revision rail. Display style changes do not expand range-review or mutation eligibility.
