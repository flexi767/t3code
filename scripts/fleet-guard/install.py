"""Install the T3 Rust monitor as the single guard owner, or return ownership to T3."""
import argparse
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

home = Path.home()
root = home / ".local/lib/t3-fleet-guard"
exe = root / "t3-resource-monitor"
name = "t3-fleet-guard"
parser = argparse.ArgumentParser(description=__doc__)
action = parser.add_mutually_exclusive_group(required=True)
action.add_argument("--install", type=Path)
action.add_argument("--remove", action="store_true")
args = parser.parse_args()
os.umask(0o077)
if args.install:
    if not (home / ".local/state/memory-observe/observe.json").is_file():
        parser.error("install a guard policy first")
    if not args.install.is_file() or not os.access(args.install, os.X_OK):
        parser.error("missing executable")
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=root,delete=False) as out:
        with args.install.open("rb") as src:
            shutil.copyfileobj(src,out)
        os.fchmod(out.fileno(),0o700)
    os.replace(out.name,exe)

if sys.platform=="darwin":
    label="com.t3tools."+name
    domain="gui/"+str(os.getuid())
    file=home/"Library/LaunchAgents"/(label+".plist")
    if file.exists():
        subprocess.run(["launchctl","bootout",domain+"/"+label],check=False)
        file.unlink()
    if args.install:
        file.parent.mkdir(parents=True,exist_ok=True)
        file.write_bytes(plistlib.dumps(dict(Label=label,ProgramArguments=[str(exe),"--guard"],
            KeepAlive=True,RunAtLoad=True,ThrottleInterval=5,ProcessType="Background",
            EnvironmentVariables={"HOME":str(home)})))
        subprocess.run(["launchctl","bootstrap",domain,str(file)],check=True)
else:
    file=home/".config/systemd/user"/(name+".service")
    def ctl(*args):
        subprocess.run(["systemctl","--user",*args],check=True)
    if args.install:
        file.parent.mkdir(parents=True,exist_ok=True)
        file.write_text("""[Unit]
Description=T3 native memory guard
StartLimitIntervalSec=0
[Service]
ExecStart=%h/.local/lib/t3-fleet-guard/t3-resource-monitor --guard
Restart=always
RestartSec=5
NoNewPrivileges=yes
UMask=0077
[Install]
WantedBy=default.target
""")
        ctl("daemon-reload")
        ctl("enable",file.name)
        ctl("restart",file.name)
    elif file.exists():
        ctl("disable","--now",file.name)
        file.unlink()
        ctl("daemon-reload")
if args.remove:
    exe.unlink(missing_ok=True)

# A bounded pre-dispatch read of existing snapshots on the coordinator only.
# Failure must never block the real dispatcher. No new timer or polling loop.
if sys.platform=="linux":
    import json
    config=home/".local/state/memory-observe/observe.json"
    hook=home/".config/systemd/user/caria-dispatch.service.d/72-t3-capacity.conf"
    if args.remove and hook.exists():
        hook.unlink()
        ctl("daemon-reload")
    elif args.install and json.loads(config.read_text())["host"]=="r":
        hook.parent.mkdir(parents=True,exist_ok=True)
        hook.write_text("[Service]\nExecStartPre=-/usr/bin/timeout -k 2 10 %h/.local/lib/t3-fleet-guard/t3-resource-monitor --dispatch-plan\n")
        ctl("daemon-reload")
