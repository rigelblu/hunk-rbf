---
title: Changelog
---

Fork releases use the version in `rbf/RBF_VERSION`; upstream release history remains in the root `CHANGELOG.md`.

# 🔵⋯ [Unreleased]

## 🟠⋯ 🔒 Security Fixes for End Users

- 2026-12-06 - fix (SECURITY ux) | show a failed history_revset's error as plain text, so control sequences in the revset can't reach my terminal or clipboard (#hk-94)

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2026-11-23 - fix (BREAKING technical) | expect no in-sync `@git`, `@origin` or other remote copies in `hunk log --static` or the bundled JJ provider's decorations, and `??` at the end of a conflicted bookmark's or tag's label, local or remote, and quotes around names that jj quotes (#hk-116)

## 🟠⋯ Fixed for End Users

- 2026-12-06 - fix (ux) | switch between my paired light and dark themes when tmux changes theme and macOS appearance is unavailable (#hk-94)

- 2026-12-06 - fix (ux) | keep automatic history refresh running after I close a menu or the revset editor while a held-back refresh is still finishing (#hk-94)

- 2026-12-06 - fix (ux) | keep history opening in my configured graph view when the default history it replaced fails to close (#hk-94)

- 2026-11-23 - fix (ux) | see each bookmark and tag once in jj history, with a remote copy only where it points somewhere else, `??` on a conflicted bookmark, and names quoted the way jj quotes them (#hk-116)

# 🔵⋯ v0.21.4 (2026-12-05)

Local release of HK-135. Pressing `u` in history no longer undoes the working-copy snapshot jj recorded for your latest edits. Hunk now shows jj's own `Error: Nothing to undo` and leaves your files alone. Any other Undo still runs at once.

## 🟠⋯ Fixed for End Users

- 2026-11-23 - fix (data) | press `u` in history after jj recorded my working copy's edits and get `Error: Nothing to undo`, instead of Undo putting the files on disk back (#hk-135)

# 🔵⋯ v0.21.3 (2026-11-22)

Local release of HK-43.4, HK-85.4 and HK-93.2. `e` and `E` work again on jj 0.47.1, which Describe now requires. Auto-refresh keeps working in a new Git repository and in a secondary jj workspace, and each Git history check stays light. In history, a multi-commit range refuses to take in revisions from other branches, and paging, short terminals and the cutoff graph behave.

## 🟠⋯ 🚨 Breaking Changes for End Users

- 2026-11-22 - fix (BREAKING) | know that `e` and `E` now need jj 0.47.1, and stay off on jj 0.46.0 (#hk-43.4)

## 🟠⋯ Improved for End Users

- 2026-11-16 - improve (perf) | check large Git repositories for history changes with far less memory, so automatic history refresh stays light (#hk-85.4)

## 🟠⋯ Fixed for End Users

- 2026-11-21 - fix (ux) | trust focused JJ history when branches interleave, terminals shrink, or repo `trunk()` changes: range selection stays on one parent chain, oversized first and last commits page cleanly with the keyboard, merge cutoffs render once in parent order, short viewports keep the focused commit and status bar visible, and repo-local `trunk()` edits auto-refresh (#hk-93.2)
- 2026-11-16 - fix (ux) | keep automatic history refresh on in a new Git repository, so my first commit appears without a manual refresh (#hk-85.4)
- 2026-11-22 - fix (ux) | describe my JJ revisions with `e` and `E` again on jj 0.47.1 (#hk-43.4)

## 🟠⋯ Fixed for Technical Users

- 2026-11-16 - fix (doc technical) | declare the API version my extension really needs for syntax paint (28), and know that only `watchSignature` receives a cancellation signal (#hk-85.4)

# 🔵⋯ v0.21.2 (2026-11-16)

Local release of HK-91.2. No working copy, in any workspace, shows `(empty)` any more: history reads without recording working-copy edits, so the label could be false while an agent edits. Committed revisions with no changes keep their yellow `(empty)`. The bundled JJ provider now omits `isEmpty` on working copies. No configuration migration is required. Remote integration and publication remain separate.

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2026-11-16 - fix (technical) | expect no `isEmpty` on a working-copy commit from the JJ provider: detect the field by presence and read `undefined` as unknown (#hk-91.2)

## 🟠⋯ Fixed for End Users

- 2026-11-16 - fix (ux) | trust `(empty)` while an agent edits: committed revisions with no changes keep it, and working copies — mine and every other workspace's `@` — no longer show it, because history can't see their unrecorded edits (#hk-91.2)

# 🔵⋯ v0.21.1 (2026-11-13)

Local release of HK-46.3–HK-46.5 and HK-108, with fixes HK-105, HK-117, HK-118, HK-122 and HK-123. Rebase starts from the highlighted revision and reads the way jjui shows it. The history view holds still through Rebase, Squash and Abandon. The mouse wheel only scrolls. Copy notices name what was copied. Abandon acts on the highlighted row. A ready change runs while history is being checked for changes. Also includes HK-47's 2026-11-02 Squash readback fix, covered by its unit test and the full suite but not by a scenario of its own. No configuration migration is required. Remote integration and publication remain separate.

## 🟠⋯ 🚨 Breaking Changes for Technical Users

- 2026-11-13 - fix (technical) | expect no `skipEmptied` on a `rebase` mutation request: the field is gone while extension API stays 37, so a provider that still reads it gets `undefined`, and a revision the move empties stays in history as JJ's default (#hk-122)

## 🟠⋯ Improved for End Users

- 2026-11-11 - feat (ux) | copy a revision ID during a rebase and see `Copied <change ID>` on the Rebase line, while the destination I chose stays put (#hk-46.5)

- 2026-11-11 - feat (ux) | read a rebase the way jjui shows it: `<< move >>` starts the source's line in every history view, and only the two revision IDs in the `<< onto >>` caption are colored, with no `>` mark (#hk-46.3)

- 2026-11-10 - feat (ux) | start a rebase straight from the revision I selected, with no source step and no question about a revision the move leaves empty: it stays, as in JJ, and I can abandon it with `a` (#hk-46.4, #hk-122)

## 🟠⋯ Fixed for End Users

- 2026-11-12 - fix (ux) | scroll history with the mouse wheel without moving my highlight, my Rebase destination or Squash's Into target; a choice I scroll out of view stays pinned under history and Enter still acts on it (#hk-105)

- 2026-11-12 - fix (ux) | abandon the revision I highlight, even after moving to another row with the keys or a click, instead of the one highlighted when I pressed `a` (#hk-118)

- 2026-11-12 - fix (ux) | find on my clipboard what the copy notice names: `⧉` copies the change ID and says `Copied <change ID>`, while `y` and Copy commit ID copy the commit ID and say `Copied commit <id>` (#hk-123)

- 2026-11-12 - fix (ux) | press Enter on a ready Rebase, Squash, Abandon or Describe and have it run, even while history is being checked for changes, instead of being refused as "Another history change is still running" (#hk-117)

- 2026-11-11 - fix (ux) | see every row after a rebase moves a revision before another, instead of rows above it scrolled off with blank space below (#hk-46)

- 2026-11-10 - fix (ux) | read every JJ-view row jj style — change ID, author and time first, the description below — and keep that layout while I rebase, squash or abandon (#hk-108)

- 2026-11-10 - fix (ux) | get back the exact history view I started from when I cancel an operation or it changes nothing, while my own scrolling, clicks and Find always stand (#hk-108)

- 2026-11-03 - fix (ux) | honor the selected graph style in Rebase, with metadata-first source labels in JJ style and ordinary rows in Hunk style (#hk-46)

- 2026-11-02 - fix (ux) | keep the chosen history layout through Rebase and execute the ready move inline without confirmation or result dialogs (#hk-46)

- 2026-11-02 - fix (ux) | retain native Squash failure details when repository readback also fails (#hk-47)

# 🔵⋯ v0.21.0 (2026-11-01)

Local release of HK-47.1–HK-47.3: squash one or several exact selected JJ revisions into a chosen destination, edit the combined description in JJ’s configured editor, and recover history reads without repeating the mutation. Routine results show only the squashed count; errors remain concise. Preserves all code and release records from installed0.20.1. Includes HK-46 and HK-28.2 Rebase changes already present in the shared candidate; this release does not establish their human acceptance. Qualification retains failed full batches alongside passing case rechecks. Remote integration and publication remain separate.

- 2026-11-01 - fix (ux) | omit redundant bookmark-movement narration from Squash previews while retaining actionable warnings (#hk-47)

## 🟠⋯ Added for End Users

- 2026-10-27 - feat (ux) | squash several exact selected JJ revisions into one destination in a single operation, preserving surviving selections (#hk-47.3)

- 2026-10-29 - feat (ux) | explain a Rebase move beside its graph with metadata-first rows, compact destination and Find, and quiet progress (#hk-28.2)

- 2026-10-27 - feat (ux) | find a Rebase destination by bookmark, tag or revision ID without changing the current history view (#hk-46)

## 🟠⋯ Fixed for End Users

- 2026-11-01 - fix (ux) | report unverified Squash concisely while retaining actionable error details (#hk-47)

- 2026-11-01 - fix (ux) | identify Squash errors with a red Error: prefix while keeping the message readable (#hk-47)

- 2026-11-01 - fix (ux) | report successful Squash with the revision count and no routine bookmark explanation (#hk-47)

- 2026-10-27 - fix (ux) | keep exact Squash source identities through renewed previews and distinguish removed versions from surviving divergent revisions (#hk-47)

- 2026-10-23 - fix (ux) | keep unrelated working-copy snapshot conflicts and empty revisions out of Rebase effect wording (#hk-46)

- 2026-10-23 - fix (ux) | see the complete rewritten-revision count before and after rebasing a revision after its descendant (#hk-46)

## 🟠⋯ Added for Builders

- 2026-10-27 - feat (technical) | reuse a private history destination host with placements, actions, found candidates and measured dock rows (#hk-47.2)

# 🔵⋯ v0.20.1 (2026-11-01)

Local release of HK-43.2–HK-43.3: recognize divergent JJ versions with readable red labels and qualified IDs, edit the highlighted version’s summary with e or complete description with E, and preserve other selected revisions. Inline editing keeps the description body; the full editor returns quietly to history. Both edit flows and Selected-label entry stability have human acceptance at their recorded candidate pins. Retains the 0.20.0 repository-switching and native recovery composition. Remote integration and publication remain separate.

## 🟠⋯ Added for End Users

- 2026-10-31 - feat (ux) | edit the exact highlighted divergent JJ summary or full description while preserving its other versions (#hk-43.3)

- 2026-10-30 - feat (ux) | recognize native divergent JJ revisions and distinguish their versions in history (#hk-43.2)

## 🟠⋯ Fixed for End Users

- 2026-11-01 - fix (ux) | edit the highlighted JJ revision with e or E while preserving other selected revisions (#hk-43.3)

- 2026-11-01 - fix (ux) | keep Selected labels and summary columns stable while inline or full-description editing starts (#hk-43.3)

- 2026-10-31 - fix (ux) | keep inline summary focus and selection markers on the revision being edited (#hk-43.3)

- 2026-10-31 - fix (ux) | keep nearby revisions stable while typing and edit the same selected version again after saving (#hk-43.3)

- 2026-10-31 - fix (ux) | show native divergent revision labels in red while keeping them readable on selected rows (#hk-43.2)

## 🟠⋯ Added for Technical Users

- 2026-10-30 - feat (technical) | supply optional native divergence metadata through extension API 37 without changing exact revision identity (#hk-43.2)

# 🔵⋯ v0.20.0 (2026-11-01)

Local release preparation for HK-84.1–HK-84.2: discover nested or linked JJ/Git checkouts and switch repositories without restarting Hunk. Includes the accepted HK-40 creation and HK-44 native-editor composition, preserving direct Undo/Redo and extension API 36. Combined machine qualification and H8 human acceptance are recorded against their original source and artifact pins. Installation, remote integration and publication remain separate. Earlier HK-84 entries under 0.17.0 and 0.18.0 record inclusion in those builds; this release cuts the completed feature.

## 🟠⋯ Added for End Users

- 2026-11-01 - feat (ux) | start log, diff or show from a parent folder and choose a nested or linked JJ/Git checkout (#hk-84.1)
- 2026-11-01 - feat (ux) | switch repositories with Ctrl+O or File → Switch repository… and choose another search folder without restarting Hunk (#hk-84.2)

## 🟠⋯ Improved for End Users

- 2026-11-01 - refactor (ux) | keep repository switching visible but disabled during editing and history actions, without an explanatory menu message (#hk-84.2)

## 🟠⋯ Fixed for End Users

- 2026-10-31 - fix (ux) | return quietly after editing the first description of a newly created JJ revision (#hk-84)

# 🔵⋯ v0.19.0 (2026-10-31)

Local release of HK-35.1 Undo and HK-35.2 Redo: run native recovery directly from Commit or u/r, with quiet verified completion and protected pending files. Retains installed0.18.0 full-description editing/API36 and adds the accepted quiet editor return. Both recovery slices and the editor refinement have recorded agent and human acceptance. Remote integration and publication remain separate.

## 🟠⋯ Added for End Users

- 2026-10-31 - feat (ux) | undo and redo native JJ operations directly from the Commit menu without confirmation or success overlays (#hk-35.1, #hk-35.2)

## 🟠⋯ Fixed for End Users

- 2026-10-31 - fix (ux) | return quietly after a verified full-description editor save or no-op (#hk-44.1)
- 2026-10-31 - fix (ux) | use compact pending-file Undo/Redo messages and u Undo, r Redo, Ctrl+R Refresh history (#hk-35)
- 2026-10-31 - fix (ux) | preserve command identity and enabled selection while scrolling clipped menus (#hk-35)

# 🔵⋯ v0.18.0 (2026-10-30)

Local release of HK-44.1: open the configured JJ editor with E and return directly to history. Includes the frozen HK-43 inline-summary and HK-35 recovery code already present in this qualified build; inclusion does not establish new acceptance or release of their remaining scenarios. HK-44 H1–H4 passed. Five unchanged inherited formatting findings are accepted as a release exception. Installation, remote integration and publication are separate steps.

## 🟠⋯ Added for End Users

- 2026-10-29 - feat (ux) | edit a full JJ description in the configured editor with E and return directly to history (#hk-44.1)

- 2026-10-31 - feat (ux) | place New between beside New revision, open it with Alt+N, and select Before with Space while starting revisions stay fixed (#hk-40)
- 2026-10-29 - feat (ux) | create and start editing a revision immediately with n, Ctrl+N or New revision; choose New between for placement (#hk-40)

- 2026-10-28 - feat (ux) | create a child or merge and start editing it, or insert between chosen graph boundaries, using in-history controls and inline feedback (#hk-40)

- 2026-10-29 - feat (ux) | edit one highlighted JJ summary in history with e, keeping its description body and protecting an unsaved draft (#hk-43.1)

- 2026-10-27 - feat (ux) | preview and confirm native JJ Undo/Redo from history's File menu, refusing unrecorded or unreadable file state to protect work (#hk-35)

## 🟠⋯ Changed for End Users

- 2026-10-28 - refactor (ux) | switch repositories with a rebindable Ctrl+O, disable switching during editing without an inline menu message, and remove the repository-switch discard dialog (#hk-84)

## 🟠⋯ Fixed for End Users

- 2026-10-29 - fix (ux) | honor one explicitly selected revision for summary and full-description editing, preserving plural selections and review ranges on refusal (#hk-44.1)

- 2026-10-31 - fix (ux) | keep routine revision creation quiet and show conflict warnings without repeating the completed action (#hk-40)

- 2026-10-31 - fix (ux) | keep New between targets in the graph, show only placement actions, and confirm creation with the actual revision ID (#hk-40)

- 2026-10-30 - fix (ux) | confirm direct creation concisely with Create revision at the actual revision ID (#hk-40)

- 2026-10-29 - fix (ux) | keep summary typing quiet and shortcuts fixed; show real problems inline and retry a changed revision without losing the draft or editing history (#hk-43.1)

## 🟠⋯ Added for Technical Users

- 2026-10-29 - feat (technical) | request native full-description authoring separately from captured text and read the actual editor-authored result in extension API 36 (#hk-44.1)

- 2026-10-27 - feat (technical) | use provider-selected Undo/Redo requests through the existing mutation lifecycle in extension API 34 (#hk-35)

- 2026-10-28 - feat (technical) | edit an exact JJ description through a one-use captured-input contract with verified native readback (#hk-43.1)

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
- 2026-10-25 - feat (ux) | switch JJ/Git checkouts without quitting Hunk, change the search folder, and confirm before discarding review notes (#hk-84)

- 2026-10-24 - feat (ux) | start log, diff or show from a parent folder and choose a nested or linked JJ/Git checkout (#hk-84)

- 2026-10-20 - feat (ux) | select separate history revisions with keyboard or mouse, clear them independently of a review range, and capture them directly for Squash (#hk-27)

- 2026-10-15 - feat (ux) | see Squash From and Into beside the graph, write the combined description in my configured JJ editor, and return to the actual result (#hk-27)

- 2026-10-14 - feat (ux) | select exact revisions with Space or checkmarks after choosing Rebase, inspect the highlighted diff with I, and preview one-source Rebase operations before Apply (#hk-27)

## 🟠⋯ Added for Technical Users

- 2026-10-14 - feat (technical) | let opted-in history providers prepare, confirm and report mutation results through extension API 33, with JJ Squash and Rebase using the shared runtime (#hk-27)

## 🟠⋯ Fixed for End Users

- 2026-10-23 - fix (ux) | stay in Hunk with the actual outcome after an interrupted command settles (#hk-50)
- 2026-10-23 - fix (ux) | wait for a mutation's owned helpers to exit, retain available diagnostics, and retry failed history refresh without repeating the command (#hk-50)
- 2026-10-25 - fix (ux) | open commits and ranges from the chosen checkout after startup selection or repository switching (#hk-84)

- 2026-10-25 - fix (ux) | submit the complete extension-dialog value when typing and Enter arrive together (#hk-84)
- 2026-10-25 - fix (ux) | keep the note button on the newly hovered line after hunk navigation (#hk-84)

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
