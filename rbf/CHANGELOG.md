---
title: Changelog
---

Fork releases use the version in `rbf/RBF_VERSION`; upstream release history remains in the root `CHANGELOG.md`.

# 🔵⋯ [Unreleased]

# 🔵⋯ v0.36.0 (2027-01-01)

Upstream Hunk 0.27.0 is in, with everything Hunk RBF adds. It's the last of three steps, and Hunk RBF is level with upstream's newest release.

## 🟠⋯ 🚨 Breaking Changes for End Users

- 2027-01-01 - feat (ux) | `Ctrl+C` copies while text is selected in a review, and clears the selection. It used to quit (#hk-212)
- 2027-01-01 - fix (technical) | Hunk no longer reads `.env` and `bunfig.toml` from the folder you start it in (#hk-212)

## 🟠⋯ Added for End Users

- 2027-01-01 - feat (ux) | open a whole file in your browser with `hunk open <file> --web`, and write notes on any line (#hk-212)
- 2027-01-01 - feat (ux) | copy the selected hunk with `Y` in the browser too, and see `+` and `-` there beside changed lines (#hk-212)

## 🟠⋯ Changed for End Users

- 2027-01-01 - improve (perf) | open large reviews sooner, and move, search, resize and preview themes in them with less waiting (#hk-212)
- 2027-01-01 - improve (ux) | quitting saves only the settings that its question lists, and leaves your light and dark pair alone (#hk-212)
- 2027-01-01 - improve (ux) | a refresh waits while you write a note, and keeps the note beside its code when lines move (#hk-212)
- 2027-01-01 - improve (ux) | a hunk's header names its function once, not twice (#hk-212)

## 🟠⋯ Fixed for End Users

- 2027-01-01 - fix (ux) | see a file renamed in JJ as a rename, with its old name (#hk-212)
- 2027-01-01 - fix (ux) | see the right history with `hunk log -- <path>` from a subfolder, also after an operation removes that folder (#hk-212)
- 2027-01-01 - fix (ux) | open a review when an untracked file can't be read. Hunk used to stop with an error (#hk-212)
- 2027-01-01 - fix (ux) | copy the whole line when it runs past the edge of the window (#hk-212)
- 2027-01-01 - fix (ux) | files stay drawn in the browser after a fast scroll (#hk-212)

## 🟠⋯ Changed for Technical Users

- 2027-01-01 - feat (technical) | `return` and `enter` are one key in `[keybindings]`, and `ctrl+j` and `cmd` keys work in more terminals (#hk-212)
- 2027-01-01 - fix (technical) | `hunk session reload` keeps the review open when it would discard a draft note (#hk-212)

# 🔵⋯ v0.35.0 (2027-01-01)

Upstream Hunk 0.26.0-beta.1 is in, with everything Hunk RBF adds. It's the second of three steps to 0.27.0.

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2027-01-01 - feat (technical) | `Y` and the command name `resume` belong to Hunk now. An extension that binds `Y` loses that key, and one can no longer add a command called `resume`. Move `hunk.review.copySelectedHunk` off `Y` in your keybindings to free it (#hk-212)

## 🟠⋯ Added for End Users

- 2027-01-01 - feat (ux) | review a diff in your browser with `hunk diff --web`, or open a running review there with File > Open in browser. It has the keys and the theme of your terminal, and follows macOS between light and dark (#hk-212)
- 2027-01-01 - feat (ux) | copy the selected hunk with `Y` (#hk-212)
- 2027-01-01 - feat (ux) | get your review back after the terminal restarts, in a terminal that supports it (#hk-212)

## 🟠⋯ Fixed for End Users

- 2027-01-01 - fix (perf) | reload a long-running review without it using more memory each time (#hk-212)
- 2027-01-01 - fix (ux) | the line above a revision's title is back. 0.34.0 had lost it (#hk-212)
- 2027-01-01 - fix (ux) | `jj status` and other short output print and exit when Hunk is jj's pager (#hk-212)
- 2027-01-01 - fix (ux) | a review that is too large for the session service says so (#hk-212)

## 🟠⋯ Added for Technical Users

- 2027-01-01 - feat (technical) | choose where Hunk keeps its session files with `HUNK_RUNTIME_DIR` (#hk-212)
- 2027-01-01 - feat (technical) | stage hunks in LazyGit 0.66 or later with Hunk as its pager (#hk-212)

# 🔵⋯ v0.34.0 (2027-01-01)

Upstream Hunk 0.25.0 is in, with everything Hunk RBF adds. It's the first of three steps to 0.27.0.

## 🟠⋯ 🚨 Breaking Changes for End Users

- 2026-12-31 - feat (ux) | stepping through a review keeps five rows clear above and below the current line. `scroll_off = 0` in your config turns it off (#hk-212)
- 2026-12-31 - feat (ux) | `auto` layout shows two columns only when the diff itself has 160 columns. `auto_split_min_width` changes that. `split` and `unified` stay as they are (#hk-212)
- 2026-12-31 - chore | `--fast` is gone. It had stopped doing anything (#hk-212)

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2026-12-31 - feat (technical) | an extension asks for what the fork added with `rbfApiVersion`, 45 today. `apiVersion` is upstream's number now, 33. An extension that asks for more than Hunk has is refused, with both numbers (#hk-212, #hk-127)

## 🟠⋯ Added for End Users

- 2026-12-31 - feat (ux) | read a whole file, or browse a folder, with `hunk open`, in your theme (#hk-212)
- 2026-12-31 - feat (ux) | see changed PNG, JPEG, GIF and WebP files in a review with `i` (#hk-212)
- 2026-12-31 - feat (ux) | see a Git repository's changed files and other worktrees with `hunk status`. In a JJ repository it names `hunk log` instead (#hk-212)
- 2026-12-31 - feat | complete Hunk's commands in your shell: `hunk completion zsh` and `hunk completion bash` print the script (#hk-212)

## 🟠⋯ Changed for End Users

- 2026-12-31 - improve (ux) | `n` and `N` stop at every match of a search in a review, not once per hunk (#hk-212)
- 2026-12-31 - improve (ux) | on a narrow window the menu names get shorter before the title is cut: `Nav`, `?` (#hk-212)
- 2026-12-31 - improve (perf) | press the first key in a review without waiting for its colors (#hk-212)

## 🟠⋯ Fixed for End Users

- 2026-12-31 - fix (perf) | leave `hunk diff --watch` open for long without it keeping every earlier review in memory (#hk-212)
- 2026-12-31 - fix (ux) | an empty revision says "No changes to review." It used to blame a filter (#hk-212)
- 2026-12-31 - fix (ux) | keep what you type right after opening a note, or after `Tab` into the filter (#hk-212)
- 2026-12-31 - fix | see a merge's or a rebase's conflicts in `git diff` through Hunk (#hk-212)

## 🟠⋯ Changed for Builders

- 2026-12-31 - chore (technical) | take upstream's releases in one change at a time with `rbf/scripts/sync-upstream.ts`, and keep the next sync small: each part lands as a merge commit. `rbf/scripts/upstream-sync.sh`, which rebased the fork, is gone (#hk-212)
- 2026-12-31 - chore (technical) | build with Bun 1.4.4 (#hk-212)

# 🔵⋯ v0.33.4 (2026-12-31)

Change IDs and bookmarks in history have one bright magenta, from the first moment it opens.

## 🟠⋯ Fixed for End Users

- 2026-12-31 - fix (ux) | see one bright magenta for change IDs and bookmarks from the first moment history opens: it no longer turns into the terminal's own color a moment later. The `terminal` theme still uses the terminal's magenta (#hk-211)

# 🔵⋯ v0.33.3 (2026-12-31)

The last row of history names the keys that work right now, Rebase and Abandon too.

## 🟠⋯ Changed for End Users

- 2026-12-31 - improve (ux) | see the keys for Edit summary, New, Rebase, Abandon, Undo and Switch repository in history's footer, as many as fit on one row. With revisions selected, it shows only the keys that help (#hk-210)

## 🟠⋯ Fixed for End Users

- 2026-12-31 - fix | keep selecting and changing revisions after a refresh is interrupted: opening Switch repository during one no longer counts as a failed refresh, and `m` works again when you clear the selection between two failed ones (#hk-210)

# 🔵⋯ v0.33.2 (2026-12-30)

History is as easy to read as in jjui, in the colors of your theme.

## 🟠⋯ Changed for End Users

- 2026-12-30 - improve (ux) | read history as easily as in jjui, in the colors of my theme: the change ID and JJ's graph have its text color, `conflict` and `(empty)` its red and yellow, and the lines above and below the list are readable too. A color that's too faint keeps its hue (#hk-209)

# 🔵⋯ v0.33.1 (2026-12-30)

Selected revisions in history have a colored `✓`, like in jjui.

## 🟠⋯ Changed for End Users

- 2026-12-30 - improve (ux) | see which revisions I selected by a colored `✓` before the change ID, instead of the word `Selected`. A selected file's `✓` has the same color (#hk-207)

# 🔵⋯ v0.33.0 (2026-12-30)

Select files of a revision in JJ history, press `s`, then Enter: Hunk splits them off without an editor. A mixed revision becomes two clean ones.

## 🟠⋯ Added for End Users

- 2026-12-30 - feat (ux) | split a revision by the files I choose: select them in its list and press `s`. They stay in the original revision, the rest moves to a new one on top, and both keep the description. `u` takes it back (#hk-49.3)

## 🟠⋯ Added for Technical Users

- 2026-12-30 - feat | let a history provider split by files: `files` on a split request and `splitScopes` from `availability()`, extension API 45 (#hk-49.3)

# 🔵⋯ v0.32.0 (2026-12-30)

Press `l` twice in JJ history to go into a revision's files, walk through all of them and select some with `m`. Splitting the selected ones comes next.

## 🟠⋯ Added for End Users

- 2026-12-30 - feat (ux) | go into a revision's file list and select files: a second `l` goes in, `j` and `k` reach every file of a long list, `m` selects with a `✓`, and `h` or Esc goes back with the selection kept (#hk-51)

# 🔵⋯ v0.31.0 (2026-12-30)

Press `l` in JJ history to see which files a revision changed, without leaving the graph. The list follows as you move.

## 🟠⋯ Added for End Users

- 2026-12-30 - feat (ux) | see which files a revision changed without leaving the graph: `l` or → shows them under the highlighted revision, with a red `conflict` where there is one, the list follows as I move, and `h`, ← or Esc hides it (#hk-20)

## 🟠⋯ Added for Technical Users

- 2026-12-30 - feat (technical) | list a revision's changed files from a history provider with `readChangedFiles`, in extension API 44 (#hk-20)

# 🔵⋯ v0.30.1 (2026-12-30)

Your own working copy says `(empty)` in old repositories and moved folders too.

## 🟠⋯ Fixed for End Users

- 2026-12-30 - fix (ux) | see `(empty)` on my working copy in a repository made before jj 0.38, and after I moved its folder. On a working copy the label needs jj 0.47 or newer now (#hk-203)

# 🔵⋯ v0.30.0 (2026-12-30)

History says in red which revisions have conflicts, your working copy too. In jj style the word stands where jjui has it.

## 🟠⋯ Added for End Users

- 2026-12-30 - feat (ux) | see which revisions have conflicts, my working copy included: a red `conflict` at the end of the change ID's line in jj style, as in jjui, and `(conflict)` before the title in the other views (#hk-136)

## 🟠⋯ Added for Technical Users

- 2026-12-26 - feat (technical) | mark a revision with conflicts from a history provider with `hasConflict`, in extension API 43 (#hk-136)

# 🔵⋯ v0.29.1 (2026-12-30)

Abandon says what else it takes before you press Enter: your unsaved files, and the conflicts it leaves in later revisions.

## 🟠⋯ Fixed for End Users

- 2026-12-26 - fix (ux) | see which unsaved files abandoning my working copy takes before I press Enter, and be asked again when another one was saved meanwhile (#hk-152)

- 2026-12-26 - fix (ux) | see before I press Enter that an Abandon leaves conflicts in later revisions (#hk-170)

# 🔵⋯ v0.29.0 (2026-12-30)

Operations in JJ history finish in about half the time, with every check kept.

## 🟠⋯ Improved for End Users

- 2026-12-29 - improve (perf) | see an operation in JJ history finish in about half the time, with every check kept: changing the working copy, Rebase, Squash, Abandon, New, Split, Undo and Redo. Rebase is also ready about as soon with ten marked revisions as with one (#hk-200)

# 🔵⋯ v0.28.0 (2026-12-29)

Change your working copy from history with `e`, as in jjui, and save a summary with Enter right after typing it. `i` and `D` edit the summary and the description now.

## 🟠⋯ Added for End Users

- 2026-12-29 - feat (ux) | change my JJ working copy from history: highlight a revision and press e, as in jjui, or choose Commit → Change working copy, and `@` moves there (#hk-115)

## 🟠⋯ Changed for End Users

- 2026-12-29 - change (BREAKING ux) | press i to edit a revision's summary and D for its full description: `e` and `E` did that before, and `e` changes the working copy now (#hk-115)

## 🟠⋯ Added for Technical Users

- 2026-12-26 - feat (technical) | make a revision the working copy from a VCS extension with an `edit` request, and read which workspaces have a revision checked out in `workspaceNames`, in extension API 42 (#hk-115)

## 🟠⋯ Fixed for End Users

- 2026-12-26 - fix (ux) | save a summary with Enter right after typing it: Hunk shows `Saving summary…` while it checks, instead of dropping that Enter (#hk-109)

# 🔵⋯ v0.27.0 (2026-12-29)

Rebase moves several revisions in one step, alone or with everything on top of them, and says which stay behind.

## 🟠⋯ Added for End Users

- 2026-12-29 - feat (ux) | move JJ revisions with everything on top of them: press s while choosing the place. Without it, Rebase now says how many revisions stay behind (#hk-88.3)

- 2026-12-26 - feat (ux) | move several JJ revisions in one step: select them, press R and choose the place. They keep their order, and one Undo takes them back (#hk-88.1)

## 🟠⋯ Added for Technical Users

- 2026-12-29 - feat (extensions) | let a history provider move everything on top of a revision: `rebaseScopes`, `scope` and `facts.moved`, in extension API 41 (#hk-88.3)

## 🟠⋯ Removed for End Users

- 2026-12-29 - feat (ux) | the Rebase scope window, its Commit menu item and the command `hunk.history.rebaseScope`: `s` takes their place, and a key bound to that command stops working (#hk-88.3)

## 🟠⋯ Fixed for End Users

- 2026-12-26 - fix (ux) | go on with Enter when another jj command recorded my edits while a Rebase waited: Hunk asked for Enter and didn't take it (#hk-88.1)

- 2026-12-26 - fix (ux) | keep my marks when JJ fails a Rebase and nothing moved (#hk-88.1)

# 🔵⋯ v0.26.0 (2026-12-28)

History says which workspaces hold no changes, can sit on your terminal's own background, and keeps the keys you press while it refreshes.

## 🟠⋯ Added for End Users

- 2026-12-28 - feat (ux) | see my terminal's own background behind history too with `transparent_background = true`; before, only reviews followed it (#hk-191)

- 2026-12-28 - feat (ux) | see `(empty)` on a working copy too, in every workspace, and only while its folder holds no edits, recorded or not (#hk-192)

## 🟠⋯ Fixed for End Users

- 2026-12-28 - fix (ux) | edit a summary or description, or mark a revision, while history refreshes: `e`, `E` and `m` wait for the refresh and refuse if that revision is gone or divergent, where they used to do nothing (#hk-194)

- 2026-12-28 - fix (ux) | start Rebase, Squash or New, or switch the graph, while history refreshes: the key waits for the refresh, where it used to do nothing (#hk-193)

# 🔵⋯ v0.25.0 (2026-12-28)

History has a minimal mode: your revisions start in the top left corner of the screen, with the menu and header one key away.

## 🟠⋯ Added for End Users

- 2026-12-28 - feat (ux) | see only my revisions in history: `Alt+M`, View → Minimal or `history_minimal = true` hides the menu and the lines around the list, and `F10` still opens the menus (#hk-185)

## 🟠⋯ Fixed for End Users

- 2026-12-28 - fix (ux) | get back the row under history: "Custom revset: range review unavailable." leaves after 2.5 seconds, and the header no longer offers `v Review range` where it can't work (#hk-185)

- 2026-12-28 - fix (ux) | hide the menu in history too with `menu_bar = false`; before, only reviews followed it (#hk-185)

# 🔵⋯ v0.24.1 (2026-12-28)

Two fixes to where names and change IDs sit in the jj-style graph.

## 🟠⋯ Fixed for End Users

- 2026-12-28 - fix (ux) | see which workspace is on a revision on its first line in the jj-style graph, also when its bookmarks are too long to fit there: they move to the third row alone, and `(@)` and the workspace name stay (#hk-184)

- 2026-12-28 - fix (ux) | read a revision right beside its graph line in the jj-style graph, as in jjui, also above `~  (elided revisions)`, where it started about 18 columns too far right (#hk-176)

# 🔵⋯ v0.24.0 (2026-12-28)

Local release of everything on `main`, the first one cut from it since 0.17.0. History refreshes by itself and keeps your place, a revision's diff updates while an agent changes it, and you can rebase, squash, split, create and describe revisions from history. The jj-style graph draws two rows per revision, each title indented under its change ID, as in jjui.

Versions 0.18.0 to 0.23.0 were local releases that never reached `main`. This section holds their changes too, so an entry may already be in your installed Hunk.

## 🟠⋯ 🔒 Security Fixes for End Users

- 2026-12-06 - fix (SECURITY ux) | show a failed history_revset's error as plain text, so control sequences in the revset can't reach my terminal or clipboard (#hk-94)

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2026-12-25 - change (BREAKING technical) | tell from `hunk.apiVersion` 38 that a `rebase` mutation request no longer carries `skipEmptied`: a revision the move empties stays, as in JJ (#hk-122, #hk-124)

- 2026-11-23 - feat (BREAKING technical) | expect a local bookmark's or tag's label in `hunk log --static` and the bundled JJ provider's decorations to end with `*` when it differs from a tracked remote copy (#hk-111)

- 2026-11-23 - fix (BREAKING technical) | expect no in-sync `@git`, `@origin` or other remote copies in `hunk log --static` or the bundled JJ provider's decorations, and `??` at the end of a conflicted bookmark's or tag's label, local or remote, and quotes around names that jj quotes (#hk-116)

- 2026-11-16 - fix (BREAKING technical) | expect no `isEmpty` on a working-copy commit from the JJ provider: detect the field by presence and read `undefined` as unknown (#hk-91.2)

## 🟠⋯ Added for End Users

- 2026-12-25 - feat (ux) | open history without dates, or without bookmarks and tags, every time: `history_show_date = false` and `history_show_decorations = false` in my config; View still changes them for the session (#hk-94.5)

- 2026-12-25 - feat (ux) | watch an agent's or my own working copy change while I read it: open it from `hunk log` with auto-refresh on in my config or through F10, and its diff updates by itself, says when, waits while I write a note, and keeps my place (#hk-113.1)

- 2026-12-25 - feat (ux) | split a mixed JJ revision into two from history with Commit → Split revision…: pick what stays in JJ's diff editor, and keep reviewing from the first part (#hk-49.1)

- 2026-11-23 - feat (ux) | see more revisions at once in the jj-style graph: it draws two rows for most of them, like `jj log`; a revision keeps a third row for bookmarks or workspace names that don't fit, a graph connector or `~` (#hk-110)

- 2026-11-23 - feat (ux) | switch between the timeline and Graph view with `Alt+G` in history, as `Ctrl+G` reaches Graph view (jj style): View and `?` help show it, `"hunk.history.toggleGraph" = "<chord>"` under `[keybindings]` changes the key, and `false` unbinds it (#hk-102)

- 2026-11-23 - feat (ux) | spot bookmarks on the jj-style graph the way jjui shows them: bare names after the time, in their own color (#hk-101)

- 2026-11-23 - feat (ux) | see which bookmarks have changes their remote doesn't, marked `name*` as in `jj log` and jjui (#hk-111)

- 2026-11-11 - feat (ux) | copy a revision ID during a rebase and see `Copied <change ID>` on the Rebase line, while the destination I chose stays put (#hk-46.5)

- 2026-11-11 - feat (ux) | read a rebase the way jjui shows it: `<< move >>` starts the source's line in every history view, and only the two revision IDs in the `<< onto >>` line are colored (#hk-46.3)

- 2026-11-10 - feat (ux) | start a rebase straight from the revision I selected or highlighted, with no source step and no question about a revision the move leaves empty: it stays, as in JJ, and I can abandon it with `a` (#hk-46.4, #hk-122)

- 2026-11-02 - feat (ux) | run a ready rebase with Enter from history itself, with its destination and what will happen shown beside the graph, and no confirmation or result dialog (#hk-46, #hk-28.2)

- 2026-10-31 - feat (ux) | edit one version of a divergent JJ revision with e or E and keep its other versions as they are; needs macOS and jj 0.47.1 (#hk-43.3)

- 2026-10-31 - feat (ux) | see which JJ revisions are divergent, with a readable red `(divergent)` before the summary, and tell their versions apart by ids like `kkkkkkkk/0` (#hk-43.2)

- 2026-10-31 - feat (ux) | insert a revision between two others with Alt+N or New between: the revisions I start from stay fixed, and Space picks the ones to put it before, in the graph (#hk-40)

- 2026-10-29 - feat (ux) | edit a JJ revision's full description in your configured editor with E, and come straight back to history; needs macOS and jj 0.47.1 (#hk-44)

- 2026-10-29 - feat (ux) | create a JJ revision on the highlighted or selected ones and start editing it, with n, Ctrl+N or New revision; history stays quiet, and JJ's conflict warnings show inline (#hk-40)

- 2026-12-24 - feat (ux) | read history in your theme's colors on every row: the graph line, workspace and bookmark names, times, `(elided revisions)` and `⧉` no longer fade into the background or the highlight (#hk-112)

- 2026-12-23 - feat (ux) | tell changes apart at a glance in history and Abandon's caption: each change id's unique letters bold the way jj log marks them, and every id readable on its row in any theme (#hk-106)

- 2026-12-23 - feat (ux) | spot Undo or Redo, and the letters that name each commit, at a glance in the question: the verb bold in the band's colour, each change id's unique part bold the way jj log marks it, every colour readable on the band (#hk-35)

- 2026-12-14 - feat (ux) | see which change Undo or Redo will take back, with JJ's warnings, and say yes with Enter first, so a stray `u` or a held key can't undo anything (#hk-35)

- 2026-10-29 - feat (ux) | undo or redo a JJ operation from Commit, with quiet success and inline problems; refuse unrecorded or unreadable files (#hk-35)

- 2026-10-29 - feat (ux) | edit one highlighted JJ summary in history with e, keeping its description body; an unsaved draft stays when the revision changes under it, and problems show inline; needs macOS and jj 0.47.1 (#hk-43)

- 2026-10-28 - feat (ux) | switch to another JJ or Git checkout without quitting Hunk, with Ctrl+O or File > Switch repository…; pick the folder to search with F2 (#hk-84)

- 2026-10-27 - feat (ux) | find a rebase destination by bookmark, tag or revision ID with F, without changing the history I'm looking at (#hk-46.2)

- 2026-10-27 - feat (ux) | squash several selected JJ revisions into one in a single step; Hunk verifies every one of them first, and never runs only a part (#hk-47)

- 2026-10-24 - feat (ux) | run `hunk log`, `diff` or `show` in a parent folder and choose which nested or linked JJ or Git checkout to open (#hk-84)

## 🟠⋯ Added for Technical Users

- 2026-12-25 - feat (technical) | let a history provider record the working copy when the user refreshes by hand, with `history.recordWorkingCopy` from `hunk.apiVersion` 40 (#hk-153)

- 2026-12-25 - feat (technical) | mark a history review as following its logical change with `followsLogicalChange` on a `revision-show` action, from `hunk.apiVersion` 39, so Hunk keeps the open review current (#hk-113.1)

- 2026-12-23 - feat (technical) | tell history how many leading letters of `displayId` are unique with the optional `displayIdUniqueLength` on `ExtensionVcsHistoryCommit`, still extension API 34 (#hk-106)

- 2026-12-23 - feat (technical) | read where each change id sits in an Undo/Redo question's headline, and how many of its letters are unique, from the optional `changeIds` on `ExtensionVcsMutationProjection`, still extension API 34 (#hk-35)

- 2026-10-30 - feat (technical) | tell history that a revision is divergent with the optional `isDivergent` on `ExtensionVcsHistoryCommit`, in extension API 37 (#hk-43.2)

- 2026-10-29 - feat (technical) | ask for editor-written descriptions with a `describe-editor` request, separate from captured text, and read back what the editor recorded, in extension API 36 (#hk-44)

- 2026-10-28 - feat (technical) | edit an exact JJ description through a one-use captured-input contract with verified native readback (#hk-43)

- 2026-10-27 - feat (technical) | use provider-selected Undo/Redo requests through the existing mutation lifecycle in extension API 34 (#hk-35)

## 🟠⋯ Improved for End Users

- 2026-12-25 - improve (perf) | check a jj repository for changes several times faster, and see pushes, fetches and working-copy moves too; in Git, index writes by an editor or prompt no longer wake the check (#hk-85.5)

- 2026-12-25 - improve (ux) | see my latest edits in history when I press `Ctrl+R` in a jj repository, without running a jj command first; opening history and auto-refresh still only read (#hk-153)

- 2026-12-25 - change (ux) | keep the line I'm reading at the top when a review reloads, with `r` or `--watch`, also when files or lines above it come or go (#hk-113.3)

- 2026-12-25 - improve (ux) | spot my working copy in history at a glance, as I can in jjui: its row is bold and its `@` is filled green (#hk-128)

- 2026-12-24 - improve (ux) | see Abandon's footer question on the same pale band as Undo and Redo's, so one kind of question has one look (#hk-160)

- 2026-12-25 - improve (ux) | see which revision Abandon will remove in its footer question, as Undo's question names its change: `Abandon yxsxwuko "fix: try a shorter answer"?` (#hk-160)

- 2026-11-16 - improve (perf) | check large Git repositories for history changes with far less memory, so automatic history refresh stays light (#hk-85.4)

- 2026-11-01 - improve (ux) | read a Squash that went wrong as a short report: a red `Error:` first, and no recap of the bookmarks JJ moves as usual (#hk-47)

## 🟠⋯ Fixed for End Users

- 2026-12-27 - fix (ux) | tell one revision from the next at a glance in the jj-style graph: its description sits indented under its first line, as in jjui, and the first line has room for two more characters (#hk-110.2)

- 2026-12-27 - fix (ux) | mark several revisions fast with `m`, and extend upward with Shift+↑ right after `End` while history is still loading, without dropping keys (#hk-178)

- 2026-12-26 - fix (ux) | move, squash or build on the revision I pressed `R`, `S` or `n` on, also when I press an arrow key right after it: Hunk could take the row I moved to (#hk-46)

- 2026-12-26 - fix (ux) | keep After, Before and Find when I press `A`, `B` or `F` fast, and never run what I type for Find as a history key (#hk-46)

- 2026-12-26 - fix (ux) | keep what I type right after `e`, while Hunk is still reading the summary (#hk-46)

- 2026-12-27 - fix (ux) | start a range where I land when I press Shift+↑ or Shift+↓ right after `End`, Find or a jump, while history is still loading, instead of on the row I came from (#hk-93.2)

- 2026-12-27 - fix (ux) | choose the revision I click right after `R`, `S` or `a`, while Hunk is still opening the operation, instead of ignoring the click (#hk-46)

- 2026-12-26 - fix (ux) | edit the revision I jump to when I press `e` or `E` before a long history has loaded: Hunk opened the one I came from (#hk-46)

- 2026-12-26 - fix (ux) | abandon only the row I'm on: Enter is ignored while the highlight is still on its way to a row that's loading (#hk-118)

- 2026-12-26 - fix (ux) | read that a revision is already in place when I rebase it after or before its neighbour, or with files JJ hasn't recorded (#hk-46)

- 2026-12-26 - fix (ux) | find one version of a divergent revision as a Rebase destination by the id its row shows, like `kkkkkkkk/0` (#hk-46.2)

- 2026-12-26 - fix (ux) | edit a revision that came from a clone or a Git import with `e` or `E`: `e` refused it, and `E` saved it but said the result was unknown (#hk-43.3)

- 2026-12-26 - fix (ux) | read that my description is saved after `E` on a revision I had pushed, instead of "Edit changed more than the description." (#hk-43.3)

- 2026-12-26 - fix (ux) | edit a divergent revision's summary with GPG set up but signing turned off (#hk-43.3)

- 2026-12-26 - fix (ux) | see the "Choose repository" screen at launch in the theme from my config, light or dark like my Mac, instead of always in `github-dark-default` (#hk-84)

- 2026-12-25 - fix | see changes at once in a watched folder that appears just as Hunk starts watching for it — before, only the check every 10 seconds noticed them, on Linux (#hk-164)

- 2026-12-25 - fix (ux) | switch to Graph view (jj style) while history refreshes, and see it switch: the key was lost (#hk-85.5)

- 2026-12-25 - fix (ux) | keep automatic history refresh on when a check fails, and read about a lasting failure once, not every 10 seconds (#hk-85.5)

- 2026-12-25 - fix (ux) | see a commit made while automatic history refresh was off as soon as I turn it on (#hk-85.5)

- 2026-12-25 - fix (ux) | keep refreshing after a menu, prompt or review closes, with one refresh for several changes made while it was open (#hk-85.5)

- 2026-12-25 - fix (ux) | read why my selected range shrank when a refresh lost one end of it (#hk-85.5)

- 2026-12-25 - fix (ux) | keep reading `No commits found.` in an empty history after a refresh or another notice (#hk-85.5)

- 2026-12-25 - fix (perf) | refresh quickly after I amend the selected commit in a long Git history: Hunk stops reading where that commit would have been (#hk-85.5)

- 2026-12-25 - fix (ux) | know which version Undo or Redo is about when a change is divergent: the question says `wpzmkppz/2`, as its row does (#hk-167)

- 2026-12-25 - fix (ux) | never have Squash, Rebase or Abandon act on a revision I didn't mark: a mark on one of two divergent versions moved to the other one when mine was abandoned (#hk-96)

- 2026-12-25 - fix (ux) | keep my `m` marks on a revision after it is rewritten, also in a view I chose with a revset or a limit — before, the mark was lost there and Squash refused to start (#hk-96)

- 2026-12-25 - fix (ux) | see the newest version when I press `r` in a jj revision opened from `hunk log` — before, it stayed at the version from when I opened it (#hk-113.1)

- 2026-12-25 - fix (perf) | type and scroll freely in `hunk diff --watch` and `hunk show --watch` in a jj repository — before, every check for changes stopped the screen until `jj` was done (#hk-137)

- 2026-12-25 - fix | see a merge's own parents in Graph view: an unrelated head that comes between them no longer takes the merge's line, and a line that crosses another no longer ends it (#hk-139)

- 2026-12-25 - fix (ux) | read `just now` on a commit that just landed in history, instead of `in a moment`, as if it were still to come (#hk-156)

- 2026-12-25 - fix | use history with jj 0.48 as with jj 0.47.1: edit descriptions with `e` and `E` on a Mac, and see an Abandon, Squash or Rebase finish cleanly after another jj command left a bookmark out of Git (#hk-144)

- 2026-12-25 - fix (ux) | keep Abandon open on my row when I pass over a revision that can't be abandoned and come straight back — before, it could close with the other revision's reason (#hk-118)

- 2026-12-25 - fix (ux) | remove the revision Abandon names after I move off its row and straight back — before, **Enter** could answer `This preview is no longer valid` (#hk-118)

- 2026-12-25 - fix (ux) | bring back a view I scrolled away with ↑, k, PgUp, g or Home also when the first revision is highlighted, and with ↓, j, PgDn, G or End on the last one (#hk-105)

- 2026-12-25 - fix (ux) | open Rebase's scope with a click right after I change where the revision goes, while Hunk still checks the new place (#hk-168, #hk-149)

- 2026-12-25 - fix (ux) | keep the message that a Rebase's result couldn't be read until I close it, also after history refreshes (#hk-165)

- 2026-12-25 - fix (ux) | see why a Squash can't run when a revision changed before I pressed Enter, instead of "Review the updated squash" with none to review, and no "The actual changes differ from the preview." after a Squash that changed nothing (#hk-47)

- 2026-12-25 - fix (ux) | get my terminal back at once when a program my editor started keeps it after JJ is done: Hunk quits, instead of hanging on a blank screen (#hk-44)

- 2026-12-25 - fix (ux) | type normally after my editor crashed or was killed during `E` or a Squash: Hunk turns off the keyboard and mouse modes the editor left on (#hk-44)

- 2026-12-25 - fix (ux) | read that my description is unchanged when the edit stopped before JJ recorded my unsaved files, instead of "Edit changed more than the description." (#hk-44)

- 2026-12-25 - fix (ux) | open the repository I picked when I press Enter twice, instead of cancelling the switch with the second press (#hk-84)

- 2026-12-25 - fix (ux) | quit with Ctrl-C while a repository is opening at launch, instead of having it open anyway (#hk-84)

- 2026-12-25 - fix (ux) | see why Hunk stopped when it crashes after a repository switch, with an exit code that isn't 0 (#hk-84)

- 2026-12-25 - fix (ux) | see that a new merge revision has conflicts, also when one of its parents already had some (#hk-40)

- 2026-12-25 - fix (ux) | return to history once `r` refreshes it after I created a revision, instead of an empty footer with only `Esc Close` (#hk-40)

- 2026-12-25 - fix (ux) | read why New between can't create any more when a chosen revision or my working copy changed, instead of only that something changed (#hk-40)

- 2026-12-25 - fix (ux) | press `r` to retry a revision summary when saving it failed before JJ wrote anything, for example because signing failed: the draft stays, and Hunk no longer says the description changed differently (#hk-43.1)

- 2026-12-25 - fix (ux) | press Esc on "Discard summary?" to keep editing, as a click on its `[Esc]` does (#hk-43.1)

- 2026-12-25 - fix (ux) | quit history when a JJ command it started can't be stopped: within 10 seconds Hunk gives the prompt back and says that the command may still be running (#hk-43.1)

- 2026-12-25 - fix (ux) | start Hunk again after I save a theme picked with `t` over a pair written as a `[theme]` table — before, the save left a config Hunk refused to read. A config with Windows line endings keeps them, and one that's already broken is named as the reason (#hk-163)

- 2026-12-25 - fix (ux) | keep my light and dark theme pair in config when I save another view preference on quit — before, saving line wrap also replaced the pair with one theme and wrote every other option (#hk-163)

- 2026-12-25 - fix (ux) | get my prompt back at once when I quit Hunk while it's reading a folder it watches, right after launch for example, instead of up to a second later (#hk-147)

- 2026-12-24 - fix (ux) | keep `hunk log` in my light or dark theme when macOS switches appearance, as `hunk diff` does — before, it always opened in the dark one and stayed there (#hk-162)

- 2026-12-14 - fix (ux) | press `u` in history right after a Redo, or after a new change that follows an Undo, and have it run instead of refusing with "JJ's recorded recovery does not match its target." (#hk-140)

- 2026-12-13 - fix (ux) | see the new commit auto-refresh found, or every revision the revset editor's Reset brings back, when they fit on screen, instead of blank rows below and revisions hidden above (#hk-155)

- 2026-12-10 - fix (ux) | abandon a marked revision while automatic refresh is still checking history, instead of a false "History refresh failed" refusal (#hk-50.5)

- 2026-12-10 - fix (ux) | know when abandoning my working copy also took edits that history wasn't showing yet: the notice reads "1 revision was abandoned (including unsaved edits)." (#hk-50.5)

- 2026-12-10 - fix (ux) | see "History out of date" clear on its own once a later automatic refresh succeeds, instead of staying until I refresh (#hk-50.5)

- 2026-12-10 - fix (ux) | keep stray characters from my terminal out of JJ's editor when I start an editor Squash right after resizing the terminal or switching between light and dark mode (#hk-50.5)

- 2026-12-10 - fix (doc) | find the real Squash and Abandon result keys in the keybindings guide, which no longer lists the removed `o Error output` (#hk-50.5)

- 2026-12-06 - fix (ux) | switch between my paired light and dark themes when tmux changes theme and macOS appearance is unavailable (#hk-94)

- 2026-12-06 - fix (ux) | keep automatic history refresh running after I close a menu or the revset editor while a held-back refresh is still finishing (#hk-94)

- 2026-12-06 - fix (ux) | keep history opening in my configured graph view when the default history it replaced fails to close (#hk-94)

- 2026-11-23 - fix | see my jj history, and `hunk show`, when jj's log word-wrap is on, even with spaces in a workspace name or a merge in view (#hk-92.2)

- 2026-11-23 - fix | open jj history in a repository with a workspace whose name is only whitespace (#hk-92.2)

- 2026-11-23 - fix | open jj history when 256 or more workspaces share a commit; the names that don't fit show as `+N workspaces` (#hk-92.2)

- 2026-11-23 - fix (ux) | tell which revision is current in a narrow history pane: the summary keeps `(@…)` or `(main…)` instead of `(…)` or `(mai…)` (#hk-92.2)

- 2026-11-23 - fix (ux) | see the end of history fill the screen when the terminal grows there, with no jump on the next redraw, keep my place everywhere else, and page by the commits on screen (#hk-92.2)

- 2026-11-23 - fix | quit a review an agent reloaded without a prompt to save workspace names I never changed (#hk-92.2)

- 2026-11-23 - fix (doc) | know that auto-refresh can miss a workspace move until its fix lands, and that `Ctrl+R` catches it (#hk-92.2)

- 2026-11-23 - fix (ux) | see each bookmark and tag once in jj history, with a remote copy only where it points somewhere else, `??` on a conflicted bookmark, and names quoted the way jj quotes them (#hk-116)

- 2026-11-23 - fix (data) | press `u` in history after jj recorded my working copy's edits and get `Error: Nothing to undo`, instead of Undo putting the files on disk back (#hk-135)

- 2026-11-21 - fix (ux) | trust focused JJ history when branches interleave, terminals shrink, or repo `trunk()` changes: range selection stays on one parent chain, oversized first and last commits page cleanly with the keyboard, merge cutoffs render once in parent order, short viewports keep the focused commit and status bar visible, and repo-local `trunk()` edits auto-refresh (#hk-93.2)

- 2026-11-16 - fix (ux) | trust `(empty)` while an agent edits: committed revisions with no changes keep it, and working copies — mine and every other workspace's `@` — no longer show it, because history can't see their unrecorded edits (#hk-91.2)

- 2026-11-16 - fix (ux) | keep automatic history refresh on in a new Git repository, so my first commit appears without a manual refresh (#hk-85.4)

- 2026-11-12 - fix (ux) | scroll history with the mouse wheel without moving my highlight, my Rebase destination or Squash's Into target; a choice I scroll out of view stays pinned under history and Enter still acts on it (#hk-105)

- 2026-11-12 - fix (ux) | abandon the revision I highlight, even after moving to another row with the keys or a click, instead of the one highlighted when I pressed `a` (#hk-118)

- 2026-11-12 - fix (ux) | find on my clipboard what the copy notice names: `⧉` copies the change ID and says `Copied <change ID>`, while `y` and Copy commit ID copy the commit ID and say `Copied commit <id>` (#hk-123)

- 2026-11-12 - fix (ux) | press Enter on a ready Undo, Redo, Squash, Rebase, Abandon or summary Save and have it run, even while Hunk is checking history for changes, instead of being refused as "Another history change is still running" (#hk-117)

- 2026-11-11 - fix (ux) | see every row after a rebase moves a revision before another, instead of rows above it scrolled off with blank space below (#hk-46)

- 2026-11-10 - fix (ux) | read every JJ-view row jj style, with change ID, author and time first and the description below, and keep that layout while I rebase, squash or abandon (#hk-108)

- 2026-11-10 - fix (ux) | get back the exact history view I started from when I cancel an operation or it changes nothing, while my own scrolling, clicks and Find always stand (#hk-108)

- 2026-10-31 - fix (ux) | use jjUI’s compact pending-file Undo/Redo messages; add u Undo, r Redo and Ctrl+R Refresh history (#hk-35)

- 2026-10-29 - fix (ux) | keep menu commands under the pointer and scroll clipped menus with the mouse wheel (#hk-35)

- 2026-10-25 - fix (ux) | submit the complete extension-dialog value when typing and Enter arrive together (#hk-84)

- 2026-10-25 - fix (ux) | keep the note button on the newly hovered line after hunk navigation (#hk-84)

- 2026-10-23 - fix (ux) | see how many revisions a rebase rewrites, counted in full, when I move a revision after its descendant (#hk-46)

## 🟠⋯ Removed for End Users

- 2026-12-10 - refactor (ux) | stop seeing "JJ recorded your pending file changes first." after a Squash, a Rebase or abandoning a revision other than my working copy: those edits stay on disk, so there was nothing for me to do about it (#hk-50.5)

## 🟠⋯ Fixed for Technical Users

- 2026-12-25 - fix (technical) | get a clear error when my extension's `history.watchSignature` or `history.watchPlan` returns the wrong shape, and have a provider without a plan checked every 2 seconds (#hk-85.5)

- 2026-12-25 - fix (technical) | install a new build with `bun run install:bin` while Hunk windows are open: they keep the program they started with. On macOS the install used to overwrite it under them, and on Linux it failed (#hk-131)

- 2026-12-10 - fix (technical) | send Hunk SIGINT while a JJ command such as JJ's editor has the terminal, and Hunk keeps working even when the system won't let Hunk pass the signal on to that command: it takes the terminal back once that command ends (#hk-50.5)

- 2026-11-23 - fix (technical) | expect the bundled JJ provider to send at most 256 decorations per commit, ending a long workspace-name group with one `+N workspaces` ref whose `workspaceName` is the first omitted workspace, not a workspace head of its own (#hk-92.2)

- 2026-11-16 - fix (doc technical) | declare the API version my extension really needs for syntax paint (28), and know that only `watchSignature` receives a cancellation signal (#hk-85.4)

# 🔵⋯ v0.17.0 (2026-10-27)

Local release of HK-50.1–HK-50.4: abandon one revision in history and use the shared mutation runtime. The build also includes the previously uncut Squash, selection, Rebase and related fixes listed below; inclusion does not establish new verification or human acceptance for those features. Remote integration and publication remain pending.

## 🟠⋯ Fixed for End Users

- 2026-10-27 - fix (ux) | show JJ's stale-working-copy error and repair hint before Abandon without the operation reference or documentation link (#hk-50)

- 2026-10-27 - fix (ux) | explain immutable Abandon refusal once while retaining the captured revision's identity (#hk-50)

## 🟠⋯ Removed for End Users

- 2026-10-27 - refactor (ux) | remove Squash and Abandon result reports and their backing state; show errors directly with Close and refresh recovery (#hk-50)

## 🟠⋯ Added for End Users

- 2026-10-26 - feat (ux) | enter Abandon with a and preview removal by striking only the captured revision's content (#hk-50)

- 2026-10-25 - feat (ux) | abandon one JJ revision in history with Enter or Esc and read the actual outcome and errors inline (#hk-50.1)

- 2026-10-20 - feat (ux) | select separate history revisions with keyboard or mouse, clear them independently of a review range, and capture them directly for Squash (#hk-27)

- 2026-10-15 - feat (ux) | see Squash From and Into beside the graph, write the combined description in my configured JJ editor, and return to the actual result (#hk-27)

- 2026-10-14 - feat (ux) | select exact revisions with Space or checkmarks after choosing Rebase, inspect the highlighted diff with I, and preview one-source Rebase operations before Apply (#hk-27)

## 🟠⋯ Added for Technical Users

- 2026-10-14 - feat (technical) | let opted-in history providers prepare, confirm and report mutation results through extension API 33, with JJ Squash and Rebase using the shared runtime (#hk-27)

## 🟠⋯ Fixed for End Users

- 2026-10-23 - fix (ux) | stay in Hunk with the actual outcome after an interrupted command settles (#hk-50)
- 2026-10-23 - fix (ux) | wait for a mutation's owned helpers to exit, retain available diagnostics, and retry failed history refresh without repeating the command (#hk-50)

- 2026-10-21 - fix (ux) | keep large unwrapped diffs responsive during their initial render (#hk-27.2)

- 2026-10-21 - fix (ux) | return to history with a short revision-count message after a clean Squash that rewrites descendants (#hk-27.2)

- 2026-10-21 - fix (ux) | see how many source revisions will be squashed when the destination is ready (#hk-27.2)

- 2026-10-21 - fix (ux) | keep selection status and Squash above the history graph while retaining preparation and refusal messages above the lower actions (#hk-27.2)

- 2026-10-20 - fix (ux) | wait 400 ms before showing Squash preparation feedback while checking the destination immediately (#hk-27)

- 2026-10-20 - fix (ux) | resume history review immediately after a clean Squash and keep concise feedback visible; current errors and refresh recovery remain inline (#hk-27)

- 2026-10-20 - fix (ux) | keep surviving selections after actual Squash readback and refresh, including a selected destination, and prevent delayed input from restoring cleared selections (#hk-27)

- 2026-10-15 - fix (ux) | keep Squash actions compact and read contextual messages and failures inline (#hk-27)
- 2026-10-16 - fix (ux) | browse Squash destinations without flashing progress for checks that finish within 200 ms (#hk-27)

- 2026-10-11 - fix (ux) | retain history cursor ownership and the highlighted terminal row while refresh stages replacement pages (#hk-28 dependency for hk-27)
- 2026-10-12 - fix (ux) | refresh history automatically without a delay or an error notice when Hunk runs in a secondary JJ workspace (#hk-85)
- 2026-10-12 - fix (ux) | move the selection on every PageDown and wheel step in a terminal too short to show one history entry (#hk-93)
- 2026-10-12 - fix (ux) | give a narrow static history row's cells to the subject when its ref list is clipped too far to name any ref (#hk-92)
- 2026-10-12 - fix (ux) | never move a history mark to a different revision under a revision expression or `--first-parent`; the cost is that a mark on a rewritten revision shows as incomplete there and is not followed (#hk-27)

# 🔵⋯ v0.16.1 (2026-10-23)

## 🟠⋯ Added for End Users

- 2026-10-23 - feat (ux) | open history in my configured timeline, Hunk Graph or JJ Graph, with authors shown or hidden (#hk-94)

## 🟠⋯ Fixed for End Users

- 2026-10-23 - fix (ux) | report the original graph startup failure when closing a rejected source also fails (#hk-94)

# 🔵⋯ v0.16.0 (2026-10-23)

Local HK-94.1, HK-94.2 and HK-94.3 release. Includes the verified refresh and appearance repairs below. Remote integration and publication remain pending. Unrelated entries remain Unreleased.

## 🟠⋯ Added for End Users

- 2026-10-23 - feat (ux) | open interactive history with exact results from `history_revset` in config, and restore that query with Reset (#hk-94)
- 2026-10-12 - feat (ux) | open interactive history in Graph view from a top-level `history_graph = true` config line; the View menu still switches the layout for the current session (#hk-94)

## 🟠⋯ Fixed for End Users

- 2026-10-23 - fix (ux) | follow macOS Light appearance when its appearance preference is unset, and retain live terminal appearance through palette refreshes when macOS appearance is unavailable (#hk-3)
- 2026-10-23 - fix (ux) | detect history changes during return-from-review refresh without leaving workspace labels stale or interrupting an active prompt (#hk-85)
- 2026-10-11 - fix (ux) | use the configured root theme in history even when revision reviews have a different `[show]` theme (#hk-95)

# 🔵⋯ v0.15.0 (2026-10-22)

Local HK-98 release records; remote integration and publication remain pending. Includes the previously cut HK-19.1; installation follows staged binary verification.

## 🟠⋯ Fixed for Builders

- 2026-10-22 - fix (technical) | avoid false terminal-test failures after signal termination or partial startup output (#hk-98)

## 🟠⋯ Improved for End Users

- 2026-10-14 - improve (ux) | identify the JJ presentation choice in View as “Graph view (jj style)”; keep Ctrl+G and the remembered style preference (#hk-98)

## 🟠⋯ Fixed for End Users

- 2026-10-22 - fix (ux) | check only the active graph style in View and select Hunk's graph with Graph view (#hk-98)

## 🟠⋯ Fixed for Technical Users

- 2026-10-22 - fix (technical) | restore native history parser budget coverage and wait for accepted history state in terminal tests (#hk-98)

# 🔵⋯ v0.14.0 (2026-10-22)

Local HK-19.1 release records; remote integration and publication remain pending. This metadata cut is not separately installed; the combined successor is installed once.

## 🟠⋯ Added for End Users

- 2026-10-12 - feat (ux) | edit the complete active JJ revset in `hunk log` with `L`, reuse earlier revsets from this session, and restore launch policy with Reset; completion is not available yet (#hk-19)

## 🟠⋯ Added for Technical Users

- 2026-10-12 - feat (technical) | let a history provider opt in to complete expression input and report the exact query text through extension API 32; providers without `acceptsExpression` keep today's behavior (#hk-19)

## 🟠⋯ Fixed for End Users

- 2026-10-22 - fix (ux) | keep grouped-history date dots connected to their revision rails while preserving selection controls (#hk-19)
- 2026-10-21 - fix (ux) | preserve direct graph connections in custom revsets and mark omitted parents without enabling unsafe range review (#hk-19)
- 2026-10-12 - fix (ux) | preserve native revset editing when opening and typing arrive together, block input at unsupported terminal sizes, and move the caret to the end when reusing a previous input (#hk-19)

# 🔵⋯ v0.13.0 (2026-10-16)

Local HK-99 release records; publication remains pending.

## 🟠⋯ 🚨 Breaking Changes for End Users

- 2026-10-15 - feat (BREAKING) | search for a literal leading `!` with `\!` after `!` becomes the exclusion operator (#hk-99)

## 🟠⋯ Added for End Users

- 2026-10-15 - feat | exclude matching files from a review with `!text` in the Tab filter (#hk-99)

# 🔵⋯ v0.12.0 (2026-10-14)

Local HK-92 release records; installation and publication remain pending.

## 🟠⋯ Added for End Users

- 2026-10-14 - feat (ux) | see recorded workspace heads in multi-workspace JJ history while retaining the separate current-revision marker (#hk-92)
- 2026-10-14 - feat (ux) | hide or restore workspace names through View and save that preference without hiding bookmarks or the current marker (#hk-92)

## 🟠⋯ Added for Technical Users

- 2026-10-14 - feat (technical) | distinguish workspace membership from ordinary generic history refs using optional workspaceName metadata and configure visibility with history_workspace_names (#hk-92)

## 🟠⋯ Fixed for End Users

- 2026-10-14 - fix (ux) | scan more history with two base rows, fitting workspace names beside metadata and adding a row only for label spill or a graph join, while keeping bookmarks and my reading position (#hk-92)

# 🔵⋯ v0.11.0 (2026-10-13)

Local HK-93 release records; installation, remote integration and publication remain pending.

## 🟠⋯ Added for End Users

- 2026-10-10 - feat (ux) | focus JJ history on mainline and every visible working branch, with local `~` markers for hidden older ancestry and persistent explanations when mainline is unavailable or ambiguous (#hk-93)

## 🟠⋯ Added for Technical Users

- 2026-10-10 - feat (technical) | publish optional immutable history scope and direct cutoff-parent facts through extension API 31; existing providers remain compatible (#hk-93)

# 🔵⋯ v0.10.2 (2026-10-11)

Local dogfood patch; remote integration and publication remain pending.

## 🟠⋯ Added for End Users

- 2026-10-11 - feat (ux) | start interactive `hunk log` with automatic refresh enabled from user or repository config, while F10 remains a session-only override (#hk-85)

# 🔵⋯ v0.10.1 (2026-10-11)

Local dogfood amendment; remote integration and publication remain pending.

## 🟠⋯ Improved for End Users

- 2026-10-11 - feat (ux) | highlight `(empty)` and `(no description set)` labels in yellow while scanning history (#hk-91)

# 🔵⋯ v0.10.0 (2026-10-11)

Local dogfood release; remote integration and publication remain pending.

## 🟠⋯ Added for End Users

- 2026-10-11 - feat (ux) | recognize empty JJ revisions from the leading `(empty)` marker while scanning history, including revisions without descriptions (#hk-91)

## 🟠⋯ Added for Technical Users

- 2026-10-11 - feat (technical) | provide optional authoritative whole-revision emptiness to history consumers through extension API 30; omitted facts remain unknown (#hk-91)

## 🟠⋯ Fixed for Technical Users

- 2026-10-11 - fix (technical) | load installed package dependencies from external extensions in the compiled Hunk binary (#hk-91)

# 🔵⋯ v0.9.0 (2026-10-10)

## 🟠⋯ Added for End Users

- 2026-10-10 - feat (ux) | keep my place in history while `hunk log` refreshes automatically when opted in (#hk-85)
- 2026-10-07 - feat (ux) | use upstream Hunk 0.23.0 plus pinned fixes (`252f59dd`) while retaining the fork's configured appearance pairs, named themes, derived diff colors, alpha highlights and dual version identity (#hk-14)
- 2026-10-07 - feat (ux) | choose `terminal` to draw from the terminal's live palette, including as a member of an appearance pair (#hk-14)

## 🟠⋯ Added for Technical Users

- 2026-10-10 - feat (technical) | declare optional history watch plans and cancellable signatures through extension API 29 (#hk-85)

## 🟠⋯ Improved for Technical Users

- 2026-10-07 - feat (technical) | use upstream's bundled GitHub review, extension selection switches and clearer session selector errors with the exact-match v16 daemon protocol (#hk-14)

## 🟠⋯ Fixed for Technical Users

- 2026-09-14 - doc (fix technical) | the generated config reference lists the `custom_theme.diffAddedColor` and `custom_theme.diffRemovedColor` keys the fork added, so the website check passes again (#hk-13)
- 2026-09-14 - ci (fix technical) | `rbf/scripts/upstream-sync.sh` runs `check:docs` in its default verify command, so a sync can't pass with stale generated docs (#hk-13)

---

# 🔵⋯ v0.8.0 (2026-09-14)

## 🟠⋯ 🚨 Breaking Changes for End Users

- 2026-09-14 - feat (BREAKING ux) | compare two files inside a jj repository with `hunk diff --files <a> <b>` — there, `hunk diff <a> <b>` now compares two revisions (#hk-13)
- 2026-09-14 - feat (BREAKING ux) | press `1` for the unified layout and `2` for split, and read `unified` where the layout used to say `stack` — `mode = "stack"` still works (#hk-13)

## 🟠⋯ Added for End Users

- 2026-09-14 - big feat (ux) | use upstream Hunk 0.22.0 plus ten unreleased upstream commits (`ee556ac8`), with every Hunk RBF feature working as before (#hk-13)
- 2026-09-14 - feat (ux) | find text in a review with `/` search (#hk-13)
- 2026-09-14 - feat (ux) | browse history in the redesigned `hunk log`, with its menu and theme picker (#hk-13)
- 2026-09-14 - feat (ux) | see review status and answer inline prompts in the new status line (#hk-13)
- 2026-09-14 - feat (ux) | set how far the mouse wheel scrolls (#hk-13)
- 2026-09-14 - feat (ux) | check or restart the session daemon with `hunk daemon status` and `hunk daemon restart` (#hk-13)
- 2026-09-14 - feat (ux) | read syntax-highlighted code in extension file views (#hk-13)

## 🟠⋯ Improved for End Users

The sync changed these Hunk RBF behaviors to fit upstream's new code. Their commits keep their original messages, so this list records what each one does now.

- 2026-09-14 - feat (improve ux) | a review opened from `hunk log` follows macOS appearance with your light/dark pair, unless you picked a theme or passed `hunk log --theme`; the history list itself uses the pair's dark theme — ported in `hk-3` and `hk-1` (#hk-13)
- 2026-09-14 - feat (improve ux) | a custom theme's word-highlight backgrounds come from its explicit `addedContentBg` or `removedContentBg`, then from `diffAddedColor` or `diffRemovedColor`, then from its base theme's upstream-tinted backgrounds — ported in `hk-6` (#hk-13)
- 2026-09-14 - feat (improve ux) | highlighted code keeps 4.5:1 contrast on the extension current line under `--transparent-background`, and text an extension dims on purpose can drop to upstream's 1.6:1 floor — ported in `hk-6` (#hk-13)
- 2026-09-14 - feat (improve ux) | diff signs keep Hunk RBF's 1%-step contrast rescue instead of upstream's 2% steps, so 10 of 65 built-in themes differ from upstream by at most 4 RGB units in sign-derived colors — ported in `hk-6` (#hk-13)

## 🟠⋯ Fixed for End Users

- 2026-09-14 - fix (ux) | a light/dark pair keeps following macOS appearance after `r`, a watch reload, or returning from the editor — before, the first refresh froze it — ported in `hk-3` (#hk-13)
- 2026-09-14 - fix (ux) | Hunk exits cleanly when its terminal disconnects, instead of exiting 1 while turning focus reporting off — ported in `hk-3` (#hk-13)

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2026-09-14 - feat (BREAKING technical) | extensions receive `theme_changed` only when the user commits a theme, as upstream documents — an appearance switch no longer sends it — ported in `hk-3` (#hk-13)

## 🟠⋯ Improved for Technical Users

- 2026-09-14 - feat (improve technical) | an extension line mark that sets a background replaces the alpha word overlay, and a dim mark keeps it — ported in `hk-7` (#hk-13)

---

# 🔵⋯ v0.7.0 (2026-08-24)

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2026-08-24 - feat (technical) | read either version from a script without a bare semver to parse — no version command prints one any more; take the first field after `hunk` for upstream, or the `Hunk RBF` parenthetical for the fork (#hk-10)

## 🟠⋯ Added for End Users

- 2026-08-24 - feat (ux) | see both upstream compatibility and fork release identity when I check the version (#hk-10)

---

# 🔵⋯ v0.6.0 (2026-08-23)

## 🟠⋯ 🚨 Breaking Changes for End Users

- 2026-08-23 - config (technical) | rename `[custom_themes.<id>]` tables to the upstream-native `[themes.<id>]` form (#hk-9)

## 🟠⋯ Fixed for Technical Users

- 2026-08-23 - fix (technical) | report the fork release version instead of the upstream package version

---

# 🔵⋯ v0.5.0 (2026-07-22)

## 🟠⋯ Added for End Users

- 2026-07-22 - feat (ux) | keep appearance-following themes synchronized with macOS light and dark mode while a review stays open (#hk-3)

---

# 🔵⋯ v0.4.0 (2026-07-22)

## 🟠⋯ Added for End Users

- 2026-07-22 - feat (ux) | reuse editor alpha-last colors for added and removed word highlights without manually flattening them (#hk-7)

## 🟠⋯ Improved for Technical Users

- 2026-07-22 - config (technical) | accept opaque eight-digit colors across custom themes and role-aware partial alpha for word highlights (#hk-7)

---

# 🔵⋯ v0.3.0 (2026-07-22)

## 🟠⋯ Improved for End Users

- 2026-07-22 - feat (ux) | keep custom-theme syntax readable across derived row, word, and selection highlights (#hk-6)

## 🟠⋯ Added for Technical Users

- 2026-07-22 - config (technical) | derive omitted add and remove surfaces from semantic theme colors while preserving explicit overrides (#hk-6)

---

# 🔵⋯ v0.2.1 (2026-07-22)

## 🟠⋯ Added for Builders

- 2026-07-22 - data (ux) | compare a personal light/dark theme pair against the same focused review fixture (#hk-5)

---

# 🔵⋯ v0.2.0 (2026-07-22)

## 🟠⋯ Added for End Users

- 2026-07-22 - feat (ux) | load multiple named custom themes and use them directly or in a light/dark pair (#hk-2)

---

# 🔵⋯ v0.1.0 (2026-07-16)

## 🟠⋯ Added for End Users

- 2026-07-22 - feat (ux) | open each review in the chosen light or dark theme for the current terminal appearance (#hk-1)

## 🟠⋯ Improved for Technical Users

- 2026-07-22 - config (technical) | identify the installed fork release independently from upstream Hunk
