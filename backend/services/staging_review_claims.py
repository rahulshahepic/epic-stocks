"""Read live owner-authored review routing from the one official public repo."""
import re
from datetime import datetime

import httpx

from services.diagnostic_sources import _json

REPO = "rahulshahepic/epic-stocks"
OWNER = "rahulshahepic"
AGENTS = frozenset({"Codex", "Claude", "Muse"})
SHA = r"[0-9a-f]{40}"
REQUEST = re.compile(rf"Review request: (?:(Codex|Claude|Muse), )?head ({SHA})")
CLAIM = re.compile(rf"Review (claim|release): (Codex|Claude|Muse) \(([^()\n]{{1,120}})\), head ({SHA})")


def validate_target(number, head):
    if type(number) is not int or not 1 <= number <= 2_147_483_647:
        raise ValueError("A valid PR number is required.")
    if not isinstance(head, str) or not re.fullmatch(SHA, head):
        raise ValueError("The current full PR head SHA is required.")


def _pull(number):
    return _json("GET", f"https://api.github.com/repos/{REPO}/pulls/{number}")


def _comments(number):
    for page in range(1, 6):
        rows = _json("GET", f"https://api.github.com/repos/{REPO}/issues/{number}/comments",
                     params={"per_page": 100, "page": page})
        if not isinstance(rows, list) or len(rows) > 100:
            raise ValueError("Invalid review-claim response.")
        yield from rows
        if len(rows) < 100:
            return
    raise ValueError("Review discussion is too large to verify safely.")


def _pr_state(pr, number, head, *, reviewer):
    if (pr["number"] != number or pr["base"]["ref"] != "staging"
            or pr["base"]["repo"]["full_name"] != REPO or pr["head"]["repo"]["full_name"] != REPO
            or pr["head"]["sha"] != head):
        raise ValueError("PR is unrelated or the requested head is stale.")
    # An independently reviewed merged feature can be verified against the
    # deployed staging build before promotion. Implementers can prepare drafts.
    if pr["state"] != "open" and pr.get("merged") is not True:
        raise ValueError("PR is not an eligible staging feature.")
    if reviewer and pr.get("draft"):
        raise ValueError("Draft PRs cannot be independently reviewed.")
    body = pr.get("body") or ""
    implementers = {m.group(1).strip() for m in re.finditer(r"^Implemented by:\s*([^\n]+)$", body, re.M)}
    labels = {label["name"] for label in pr["labels"]}
    named = {name.removeprefix("Implemented by: ") for name in labels if name.startswith("Implemented by: ")}
    if not implementers or (implementers & AGENTS) != named or not named or not named <= AGENTS:
        raise ValueError("PR implementation authorship is missing or inconsistent.")
    return implementers, labels


def _time(comment):
    return datetime.fromisoformat(comment["created_at"].replace("Z", "+00:00"))


def _review_owner(comments, head, implementers, labels):
    request = active = None
    routes = {label.removeprefix("Review: ") for label in labels if label.startswith("Review: ")}
    for comment in comments:
        if comment.get("user", {}).get("login") != OWNER:
            continue
        line = (comment.get("body") or "").split("\n", 1)[0].strip()
        if match := REQUEST.fullmatch(line):
            request = (match[1], match[2], _time(comment))
        elif match := CLAIM.fullmatch(line):
            action, agent, session, claim_head = match.groups()
            if action == "release" and active == (agent, session):
                active = None
            elif (action == "claim" and active is None and request
                  and request[1] == claim_head and request[0] in (None, agent)
                  and agent not in implementers
                  and (_time(comment) - request[2]).total_seconds() >= 15):
                active = (agent, session)
    if not request or request[1] != head or not active or request[0] not in (None, active[0]):
        raise ValueError("No current-head independent review claim.")
    if routes and routes != {active[0]}:
        raise ValueError("Legacy reviewer routing conflicts with the claim.")
    return active[0]


def verify(number, head, agent, *, reviewer):
    validate_target(number, head)
    try:
        pr = _pull(number)
        implementers, labels = _pr_state(pr, number, head, reviewer=reviewer)
        if reviewer:
            if agent in implementers or _review_owner(_comments(number), head, implementers, labels) != agent:
                raise ValueError("This assistant does not own the independent review claim.")
            if not labels.intersection({"Under Review", "Waiting for Changes", "Ready to merge", "Needs Review"}):
                raise ValueError("The PR is not in an active review state.")
            # Re-read after paging the discussion; don't mix a newer head or
            # changed authorship with the comments for an older PR snapshot.
            if _pr_state(_pull(number), number, head, reviewer=True) != (implementers, labels):
                raise ValueError("PR routing changed; read its current state again.")
        elif agent not in implementers:
            raise ValueError("Only an actual PR implementer can prepare the review fixture.")
    except (httpx.HTTPError, KeyError, TypeError, AttributeError, IndexError) as exc:
        raise ValueError("Live GitHub PR routing could not be verified.") from exc
