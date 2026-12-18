"""Daily storage report from T3 telemetry. Only --apply permits mutations."""
import argparse
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

HOME = Path.home()
STATE = HOME / ".t3/userdata"
REPORT = STATE / "host-disk-v1.json"
CACHE = HOME / ("Library/Caches" if sys.platform == "darwin" else ".cache")
GRAPH = HOME / ".cache/caria/test-graph"
FIXTURES = Path(tempfile.gettempdir()).resolve() / "caria-fixture-states-v1"
PLAYWRIGHT = CACHE / "ms-playwright"
DAY = 86400
GIB = 1024**3


def run(args, **kw):
    return subprocess.check_output(args, timeout=300, text=True, stderr=subprocess.PIPE, **kw).strip()


def owned(p):
    return p.resolve() == p and p.stat().st_uid == os.getuid()


def size(p):
    if not p.exists():
        return 0
    # A fixture can disappear while du is traversing the cache.
    for attempt in range(3):
        try:
            return int(run(["du", "-sk", str(p)]).split()[0]) * 1024
        except subprocess.CalledProcessError:
            if attempt == 2:
                raise


def trim(entries, budget, cutoff, apply):
    # Oldest first. Never evict hot entries just to meet the target.
    rows = []
    for p, n in entries:
        try:
            rows.append((p.stat().st_mtime_ns, p, n))
        except FileNotFoundError:
            continue
    rows.sort()
    remaining = sum(n for _, _, n in rows)
    removed = 0
    for stamp, p, n in rows:
        if remaining <= budget or stamp >= cutoff * 1e9:
            break
        if not p.exists() or not owned(p) or p.stat().st_mtime_ns != stamp:
            continue
        if apply:
            if p.is_dir():
                shutil.rmtree(p)
            else:
                p.unlink()
        removed += n
        remaining -= n
    return removed


def graph(now, apply):
    # Only complete tree snapshots. Parsed blobs, resolution keys and marks stay.
    rows = []
    for path in [GRAPH, *GRAPH.glob("keyer-*")]:
        if not path.is_dir() or not owned(path):
            continue
        for p in path.glob("v*-*.json"):
            if re.fullmatch(r"v\d+-[a-f0-9]{40}(?:\^\{tree\})?\.json", p.name) and p.is_file():
                rows.append((p, p.stat().st_size))
    return trim(rows, 2 * GIB, now - 1800, apply)


def fixtures(now, apply):
    if not FIXTURES.is_dir() or not owned(FIXTURES):
        return 0
    # Factory handles seed locking and rebuilds on a state cache miss.
    dirs = [d for d in FIXTURES.iterdir() if re.fullmatch("[a-f0-9]{32}", d.name)
            and d.is_dir() and owned(d) and (d / "ready").is_file()]
    return trim([(d, size(d)) for d in dirs], 3 * GIB, now - 1800, apply)


def browsers(now, apply):
    links = PLAYWRIGHT / ".links"
    if not links.is_dir() or not owned(links) or (PLAYWRIGHT / "__dirlock").exists():
        return []
    link_stamp = links.stat().st_mtime_ns
    keep = set()
    for link in links.iterdir():
        pkg = Path(link.read_text().strip())
        if not pkg.is_absolute():
            return []
        if not pkg.exists():
            continue
        for b in json.loads((pkg / "browsers.json").read_text())["browsers"]:
            keep.update([str(b["revision"]), *map(str, b.get("revisionOverrides", {}).values())])
    if not keep:
        return []
    candidates = [p for p in PLAYWRIGHT.iterdir() if
                  re.fullmatch(r"(chromium|chromium_headless_shell|webkit|firefox)-\d+", p.name)
                  and p.name.split("-")[-1] not in keep and owned(p)
                  and (p / "INSTALLATION_COMPLETE").is_file() and p.stat().st_mtime < now - 7 * DAY]
    removed = []
    for p in candidates:
        probe = subprocess.run(["lsof", "-nP", "+D", str(p)], capture_output=True, timeout=30)
        if probe.returncode != 1 or probe.stdout or probe.stderr:
            continue
        if apply:
            if (PLAYWRIGHT / "__dirlock").exists() or links.stat().st_mtime_ns != link_stamp:
                break
            shutil.rmtree(p)
        removed.append(p.name)
    return removed


def packages(now, apply):
    result = {}
    piles = CACHE / "bun/@t@"
    if piles.is_dir() and owned(piles):
        result["bunBytes"] = trim([(p, p.stat().st_size) for p in piles.glob("*.pile")
                                   if p.is_file() and p.stat().st_atime < now - 7*DAY],
                                  0, now - 7*DAY, apply)
    if apply:
        if Path("/usr/bin/apt-get").exists():
            run(["sudo", "-n", "/usr/bin/apt-get", "autoclean"])
            result["apt"] = "autoclean"
        if Path("/usr/bin/paccache").exists():
            for mode in ["-ruk0", "-rk1"]:
                run(["sudo", "-n", "/usr/bin/paccache", mode])
            result["pacman"] = "kept current installed packages"
    if (HOME / ".npm/_cacache").is_dir():
        result["npm"] = json.loads(run(["node", str(Path(__file__).with_name("npm.cjs")),
                                        "apply" if apply else "preview"]))
    return result


def eligible(p, repo, now):
    if not p.is_dir() or not owned(p) or not (p / ".git").is_file() or p.stat().st_mtime > now-7*DAY:
        return False
    git = ["git", "--no-optional-locks", "-C", str(p)]
    prefix = "sf-" if repo in ("factory", "SF") else ""
    match = re.fullmatch("agent/issue-" + prefix + r"(\d+)", run(git + ["branch", "--show-current"]))
    if not match or run(git + ["status", "--porcelain"]):
        return False
    if subprocess.run(git + ["merge-base", "--is-ancestor", "HEAD", "origin/main"],
                      capture_output=True, timeout=15).returncode:
        return False
    tracker = "SF" if prefix else repo
    issue = json.loads(run(["gh", "api", f"repos/flexi767/{tracker}/issues/{match[1]}",
                            "--jq", "{state,closed_at,labels:[.labels[].name]}"]))
    if issue["state"] != "closed" or any(x.startswith(("on:", "in-progress", "stopped", "wait"))
                                        for x in issue["labels"]):
        return False
    return datetime.datetime.fromisoformat(issue["closed_at"].replace("Z", "+00:00")).timestamp() < now-7*DAY


def worktrees(now, apply):
    # Factory owns normal issue cleanup. Only consider missed checkouts linked to closed issues.
    roots = HOME / ".t3/worktrees"
    found = {}
    for repo in ["caria", "factory", "SF", "rawrust"]:
        directory = roots / repo
        if not directory.is_dir() or not owned(directory):
            continue
        candidates = [str(p) for p in directory.iterdir() if eligible(p, repo, now)]
        if not candidates:
            continue
        with sqlite3.connect((STATE / "statev2.sqlite").as_uri()+"?mode=ro", uri=True) as db:
            protected = [v for v, in db.execute("select workspace_root from projection_projects where deleted_at is null") if v]
            for row, in db.execute("select payload_json from orchestration_v2_projection_threads where deleted_at is null"):
                t = json.loads(row)
                if t.get("worktreePath") and not t.get("archivedAt"):
                    protected.append(t["worktreePath"])
        allowed = [p for p in candidates if not any(os.path.realpath(v)==p or
                   os.path.realpath(v).startswith(p+"/") for v in protected)]
        if allowed:
            found[repo] = json.loads(run(["bun", str(Path(__file__).with_name("worktrees.mjs")),
                                          str(HOME / "dev" / repo), json.dumps(allowed),
                                          "apply" if apply else "preview"], cwd=HOME/"dev/factory"))
    return found


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--weekly", action="store_true")
    args = parser.parse_args()
    now = time.time()
    old = json.loads(REPORT.read_text()) if REPORT.exists() else {}
    last_weekly = datetime.date.fromtimestamp(old.get("weeklyAt", 0))
    weekly = args.weekly or (datetime.date.today() - last_weekly).days >= 7
    report = dict(version=1, reportedAt=int(now*1000), weeklyAt=old.get("weeklyAt", 0),
                  errors={}, actions={}, cacheBytes={}, growthBytes={})
    try:
        snapshot = json.loads((STATE / "host-status-v1.json").read_text())
        if not 0 <= now - snapshot["reportedAt"]/1000 < 600:
            raise ValueError("stale")
        r = snapshot["resources"]
        total, free = r["diskTotalBytes"], r["diskFreeBytes"]
        if not 0 <= free <= total or total <= 0:
            raise ValueError("invalid")
        report["source"] = "host-status-v1"
    except (OSError, KeyError, TypeError, ValueError):
        total, _, free = shutil.disk_usage(STATE)
        report["source"] = "disk_usage"
    report.update(freeBytes=free, totalBytes=total, lowDisk=free < max(total*.1, 20*GIB))
    jobs = {"graphBytes": graph, "fixtureBytes": fixtures, "worktrees": worktrees}
    if weekly:
        jobs.update(browsers=browsers, packages=packages)
    for name, fn in jobs.items():
        try:
            report["actions"][name] = fn(now, args.apply)
        except Exception as e:
            report["errors"][name] = type(e).__name__ + (f" exit {e.returncode}" if isinstance(e, subprocess.CalledProcessError) else "")
    if weekly and not {"packages","browsers"}.intersection(report["errors"]) and not report["actions"]["packages"].get("npm", {}).get("busy"):
        report["weeklyAt"] = int(now)
    for key, path in dict(graph=GRAPH, fixtures=FIXTURES, playwright=PLAYWRIGHT,
                          npm=HOME/".npm/_cacache", bun=CACHE/"bun", builds=HOME/".t3/builds",
                          staging=HOME/".t3/fleet-staging").items():
        try:
            value = size(path)
            report["cacheBytes"][key] = value
            if key in old.get("cacheBytes", {}):
                report["growthBytes"][key] = value - old["cacheBytes"][key]
        except Exception as e:
            report["errors"][key] = type(e).__name__
    report["previousAt"] = old.get("reportedAt")
    report["weeklyActions"] = ({k: report["actions"][k] for k in ("browsers", "packages")
                                if k in report["actions"]} if weekly else old.get("weeklyActions", {}))
    if args.apply:
        with tempfile.NamedTemporaryFile(mode="w", dir=STATE, delete=False) as out:
            json.dump(report, out)
        os.replace(out.name, REPORT)
        if report["lowDisk"] or report["errors"]:
            subprocess.run(["logger", "-t", "t3-fleet-maintenance",
                            f"lowDisk={report['lowDisk']} freeGiB={free/GIB:.1f} errors={report['errors']}"])
    print(json.dumps(report))
    return int(bool(report["errors"]))


if __name__ == "__main__":
    os.umask(0o077)
    with (STATE / ".disk-maintenance.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.exit(main())
