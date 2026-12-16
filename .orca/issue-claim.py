#!/usr/bin/env python3
"""Claim one GitHub issue on the Orca host before dispatching a worker."""

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys


READY_LABEL = "ai:ready"
REQUIRED_SECTIONS = ("目標", "背景", "驗收條件")
CLAIM_ROOT = Path.home() / ".local" / "state" / "orca-issue-pilot"


def github(endpoint, *fields):
    command = ["gh", "api", "--hostname", "github.com", "--method", "GET", endpoint]
    for field in fields:
        command.extend(["-f", field])
    result = subprocess.run(command, capture_output=True, text=True, check=True, timeout=30)
    return json.loads(result.stdout)


def missing_sections(body):
    body = re.sub(r"<!--.*?-->", "", body, flags=re.DOTALL)
    answers = {}
    section = None
    fence = None
    for line in body.splitlines():
        marker = re.match(r"^[ \t]*(`{3,}|~{3,})(.*)$", line)
        if fence:
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence) and not marker[2].strip():
                fence = None
                continue
        elif marker:
            fence = marker[1]
            continue
        else:
            heading = re.fullmatch(r"###\s+(.+?)\s*", line)
            if heading and heading[1] in REQUIRED_SECTIONS:
                section = heading[1]
                answers.setdefault(section, [])
                continue
        if section:
            answers[section].append(line)
    missing = []
    for heading in REQUIRED_SECTIONS:
        answer = "\n".join(answers.get(heading, [])).strip()
        if answer in ("", "_No response_"):
            missing.append(heading)
    return missing


def issue_snapshot(issue):
    return {"title": issue["title"], "body": issue["body"]}


def is_ready(issue):
    return (
        "pull_request" not in issue
        and issue["state"] == "open"
        and any(label["name"] == READY_LABEL for label in issue["labels"])
    )


def verify(args):
    claim_dir = CLAIM_ROOT / str(args.repo_id) / str(args.verify_issue)
    approved = json.loads((claim_dir / "approval.json").read_text(encoding="utf-8"))
    current_repo = github(f"repos/{args.repo}")
    issue = github(f"repos/{args.repo}/issues/{args.verify_issue}")
    if (
        current_repo["id"] != args.repo_id
        or not is_ready(issue)
        or issue_snapshot(issue) != approved
    ):
        return {"status": "stale_approval", "reason": "Issue changed or is no longer open and ready"}
    return {"status": "verified"}


def claim(args):
    # Orca verifies the GitHub signature before it writes this call file.
    call = json.loads(args.call_file.read_text(encoding="utf-8"))["payload"]
    body = call["body"]["value"]
    if (
        call["headers"].get("x-github-event") != "issues"
        or call["body"].get("kind") != "json"
        or body.get("action") != "labeled"
        or body.get("label", {}).get("name") != READY_LABEL
        or body.get("repository", {}).get("id") != args.repo_id
        or body.get("repository", {}).get("full_name", "").casefold() != args.repo.casefold()
    ):
        return {"status": "ignored", "reason": "Event does not match this repository and label"}

    number = body.get("issue", {}).get("number")
    actor = body.get("sender", {}).get("login", "")
    if type(number) is not int or number < 1 or not re.fullmatch(r"[A-Za-z0-9-]{1,39}", actor):
        return {"status": "ignored", "reason": "Invalid issue number or sender"}

    repository = f"repos/{args.repo}"
    current_repo = github(repository)
    if current_repo["id"] != args.repo_id:
        return {"status": "ignored", "reason": "Current GitHub repository ID differs"}

    issue = github(f"{repository}/issues/{number}")
    if not is_ready(issue):
        return {"status": "ignored", "reason": "Issue is no longer open and ready"}

    role = github(f"{repository}/collaborators/{actor}/permission")
    if role.get("permission") != "admin" and role.get("role_name") != "maintain":
        return {"status": "ignored", "reason": "Label sender is not a repository administrator or maintainer"}

    approved = issue_snapshot(body["issue"])
    if issue_snapshot(issue) != approved:
        return {"status": "stale_approval", "reason": "Issue changed after the label event"}

    missing = missing_sections(approved["body"] or "")
    if missing:
        return {"status": "needs_details", "issue": issue["html_url"], "missing": missing}

    branch = f"ai/issue-{number}"
    prs = github(f"{repository}/pulls", "state=all", f"head={args.repo.split('/')[0]}:{branch}", "per_page=1")
    if prs:
        return {"status": "already_claimed", "pull_request": prs[0]["html_url"]}

    claim_dir = CLAIM_ROOT / str(args.repo_id) / str(number)
    claim_dir.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        claim_dir.mkdir(mode=0o700)
    except FileExistsError:
        return {"status": "already_claimed", "claim_dir": str(claim_dir)}

    approval_file = claim_dir / "approval.json"
    approval_file.write_text(json.dumps(approved, ensure_ascii=False), encoding="utf-8")
    return {
        "status": "claimed",
        "issue": issue["html_url"],
        "number": number,
        "repository": current_repo["full_name"],
        "base_branch": current_repo["default_branch"],
        "branch": branch,
        "claim_dir": str(claim_dir),
        "approval_file": str(approval_file),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="Trusted GitHub owner/repository")
    parser.add_argument("--repo-id", required=True, type=int, help="Trusted numeric GitHub repository ID")
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--call-file", type=Path, help="Call file written by Orca")
    action.add_argument("--verify-issue", type=int, help="Issue number with an existing claim")
    args = parser.parse_args()
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", args.repo, flags=re.ASCII) or args.repo_id < 1:
        parser.error("Invalid repository configuration")
    if args.verify_issue is not None and args.verify_issue < 1:
        parser.error("Invalid issue number")
    try:
        result = claim(args) if args.call_file is not None else verify(args)
        print(json.dumps(result, ensure_ascii=False))
    except subprocess.CalledProcessError as error:
        print(f"GitHub CLI failed for {error.cmd[6]} (exit {error.returncode})", file=sys.stderr)
        return 1
    except (OSError, ValueError, AttributeError, TypeError, KeyError, subprocess.TimeoutExpired) as error:
        print(f"Unable to verify or claim issue: {type(error).__name__}", file=sys.stderr)
        return 1
    return int(args.verify_issue is not None and result["status"] != "verified")


if __name__ == "__main__":
    sys.exit(main())
