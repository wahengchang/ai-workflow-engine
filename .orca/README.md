# AWE Issue to Draft PR

1. In GitHub, open an Issue with the **開發任務** form. Fill in **目標**, **背景**, and **驗收條件**.
2. After reviewing the Issue, a maintainer adds `ai:ready`. Follow the run in Orca under **Automations → Issue to Draft PR · wahengchang/ai-workflow-engine → Recent Runs**. The worker runs on M2 in an isolated `issue-<number>` worktree.
3. Check the generated Draft PR and CI. Merging the PR to `main` closes the linked Issue through `Closes #<number>`.

The M2 setup reuses the **Issue to Draft PR** Bot. Its dedicated signing secret lives in Orca and the GitHub repo webhook, which subscribes only to **Issues**. The filter matches `issues`, `labeled`, `ai:ready`, and repo ID `1448097652`. The installed prompt resolves the Orca repo selector, the Node 22 bin directory, and a host-local copy of `issue-claim.py`. Update the installed prompt or copy deliberately after reviewing changes here. Worker test and PR requirements are in [AGENTS.md](../AGENTS.md).

The gate compares the signed title and body with GitHub and saves the approved text to a host-local receipt. The worker checks that receipt against GitHub again before pushing or opening a PR. If an approval is stale, review the current Issue and apply `ai:ready` again. For an Issue already claimed, inspect the Orca worktree, worker and PR before retrying. Once the old worker has stopped and no PR exists, archive the claim directory under `~/.local/state/orca-issue-pilot/1448097652/<number>` before relabeling. If a PR already exists, review and update that PR.
