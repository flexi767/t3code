"""R collects numeric counters only, using the existing fleet SSH inventory."""
import json
from pathlib import Path
import subprocess
import time

HOSTS = ("m5", "m3", "k", "r", "r2", "s")
ENDPOINT = "http://10.77.0.6:8428/api/v1/import/prometheus"
REPORT = ".t3/userdata/host-disk-v1.json"


def metrics(host, data, now):
    def gauge(name, value, cache=None):
        label = f'host="{host}"'
        if cache:
            label += f',cache="{cache}"'
        return f't3_storage_{name}{{{label}}} {int(value)}'

    stamp = int(data["reportedAt"]) // 1000
    lines = [gauge("report_timestamp_seconds", stamp),
             gauge("stale", not 0 <= now-stamp < 36*3600),
             gauge("low_disk", data["lowDisk"]), gauge("free_bytes", data["freeBytes"]),
             gauge("total_bytes", data["totalBytes"]), gauge("errors", len(data["errors"]))]
    for key in ("builds", "staging", "npm", "bun", "playwright", "graph", "fixtures",
                "worktrees", "userdata", "scratch", "cargo", "uv", "brew", "lima", "dev", "cariaVolume", "pnpm", "temporary",
                "factoryPacks", "cariaPacks", "backups", "webBuild", "rawrust"):
        if key in data.get("largeGrowthBytes", {}):
            lines.append(gauge("large_daily_growth_bytes", data["largeGrowthBytes"][key], key))
        if key in data["cacheBytes"]:
            lines.append(gauge("cache_bytes", data["cacheBytes"][key], key))
        if key in data["growthBytes"]:
            lines.append(gauge("cache_growth_bytes", data["growthBytes"][key], key))
    return lines


def main():
    lines = []
    for host in HOSTS:
        try:
            raw = (Path.home()/REPORT).read_text() if host == "r" else subprocess.check_output(
                ["ssh", "-oBatchMode=yes", "-oConnectTimeout=6", "-oStrictHostKeyChecking=yes",
                 host, "cat", REPORT], timeout=15)
            lines.extend(metrics(host, json.loads(raw), time.time()))
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            lines.append(f't3_storage_stale{{host="{host}"}} 1')
    subprocess.run(["curl", "--noproxy", "*", "--max-time", "15", "-fsS", "--data-binary",
                    "@-", ENDPOINT], input="\n".join(lines)+"\n", text=True, check=True)


if __name__ == "__main__":
    main()
