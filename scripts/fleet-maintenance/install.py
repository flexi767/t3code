"""Install a per-user daily run. Use --remove to unregister it."""
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

home = Path.home()
root = home / ".local/lib/t3-fleet-maintenance"
name = "t3-fleet-maintenance"
remove = "--remove" in sys.argv
path = ":".join([str(home/".local/bin"), str(home/".bun/bin"), "/opt/homebrew/bin",
                 str(home/".local/share/mise/shims"), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
if not remove:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    for file in ("retire.py", "maintain.py", "npm.cjs", "worktrees.mjs", "collect.py", "install.py"):
        src = Path(__file__).with_name(file)
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            tmp.write(src.read_bytes())
        os.replace(tmp.name, root/file)
python = shutil.which("python3", path=path)
if sys.platform == "darwin":
    label = "com.t3tools." + name
    plist = home / "Library/LaunchAgents" / (label + ".plist")
    gui = "gui/" + str(os.getuid())
    if plist.exists():
        subprocess.run(["launchctl","bootout",gui+"/"+label],check=False)
        plist.unlink()
    if not remove:
        plist.parent.mkdir(parents=True,exist_ok=True)
        plist.write_bytes(plistlib.dumps(dict(Label=label,ProgramArguments=[python,str(root/"maintain.py"),"--apply"],
            EnvironmentVariables={"PATH":path},StartCalendarInterval={"Hour":4,"Minute":37},
            ProcessType="Background",Nice=15,LowPriorityIO=True)))
        subprocess.run(["launchctl","bootstrap",gui,str(plist)],check=True)
else:
    unit = home/".config/systemd/user"
    unit.mkdir(parents=True,exist_ok=True)
    timer = unit/(name+".timer")
    service = unit/(name+".service")
    def systemctl(*args):
        subprocess.run(["systemctl","--user",*args],check=True)
    if remove:
        systemctl("disable","--now",timer.name)
        timer.unlink(missing_ok=True)
        service.unlink(missing_ok=True)
    else:
        service.write_text(f"""[Unit]
Description=T3 storage telemetry and cache maintenance
[Service]
Type=oneshot
Nice=15
IOSchedulingClass=idle
Environment=PATH={path}
ExecStart={python} {root}/maintain.py --apply
TimeoutStartSec=20min
""")
        timer.write_text("""[Unit]
Description=Daily T3 storage report and maintenance
[Timer]
OnCalendar=*-*-* 04:37:00
RandomizedDelaySec=20min
Persistent=true
[Install]
WantedBy=timers.target
""")
    if os.uname().nodename.split(".")[0] == "r":
        pull = unit/"t3-storage-collect.service"
        schedule = unit/"t3-storage-collect.timer"
        if remove:
            systemctl("disable", "--now", schedule.name)
            pull.unlink(missing_ok=True)
            schedule.unlink(missing_ok=True)
        else:
            pull.write_text(f"""[Service]
Type=oneshot
ExecStart={python} {root}/collect.py
TimeoutStartSec=3min
""")
            schedule.write_text("""[Timer]
OnCalendar=*-*-* 06:15:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
""")
    systemctl("daemon-reload")
    if not remove:
        systemctl("enable","--now",timer.name)
        if os.uname().nodename.split(".")[0] == "r":
            systemctl("enable","--now",schedule.name)
if remove:
    for file in ("retire.py", "maintain.py", "npm.cjs", "worktrees.mjs", "collect.py", "install.py"):
        (root/file).unlink(missing_ok=True)
