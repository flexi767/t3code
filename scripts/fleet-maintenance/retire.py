"""Conservative cleanup of generated files. All age gates use last writes."""
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

HOME = Path.home()
TMP = Path('/tmp').resolve()
DAY = 86400


def read(*cmd):
    return subprocess.check_output(cmd, text=True, timeout=120, stderr=subprocess.PIPE).strip()


def local(p):
    return p.is_dir() and p.resolve() == p and p.stat().st_uid == os.getuid()


def idle(p, cutoff):
    if not local(p) or p.stat().st_mtime >= cutoff:
        return False
    def fail(error):
        raise error
    device = p.stat().st_dev
    for root, dirs, files in os.walk(p, onerror=fail):
        for name in dirs + files:
            s = (Path(root)/name).lstat()
            if s.st_uid != os.getuid() or s.st_mtime >= cutoff or s.st_dev != device:
                return False
    # Exclude our own advisory lock, but fail closed on probe errors.
    result = subprocess.run(['lsof','-nP','-p','^'+str(os.getpid()),'-Fn'],
                            capture_output=True, timeout=45)
    return (result.returncode == 0 and result.stdout and all(
                line.startswith((b"lsof: WARNING: can't stat() overlay file system /var/lib/docker/",
                                 b"      Output information may be incomplete."))
                for line in result.stderr.splitlines())
            and os.fsencode(p) not in result.stdout)


def discard(p):
    # Some generated database fixtures are read-only.
    for root, dirs, files in os.walk(p):
        d = Path(root)
        if not os.access(d, os.W_OK):
            d.chmod(d.stat().st_mode | 0o700)
    shutil.rmtree(p)


def rust(now, apply):
    removed = []
    for pattern in ('dev/*/target/debug', 'dev/*/native/*/target/debug',
                    '.t3/worktrees/*/*/target/debug'):
        for d in HOME.glob(pattern):
            if not local(d) or not (d/'deps').is_dir() or not (d/'.fingerprint').is_dir():
                continue
            tag = d.parent/'CACHEDIR.TAG'
            lock = d/'.cargo-lock'
            if not tag.is_file() or not tag.read_bytes().startswith(b'Signature: 8a477f597d28d172789f06886806bc55'):
                continue
            if not lock.is_file() or lock.is_symlink() or not (d.parent.parent/'Cargo.toml').is_file():
                continue
            with lock.open('rb') as fd:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                if idle(d, now-14*DAY):
                    # Keep the locked inode in place while other cargo invocations queue.
                    for name in ['deps','incremental','.fingerprint','build','examples']:
                        child = d/name
                        if local(child):
                            if apply:
                                discard(child)
                            removed.append(str(child.relative_to(HOME)))
    return removed


def runtimes(now, apply):
    removed = []
    for d in (HOME/'.t3/userdata/antigravity-tmp').glob('*.old-*'):
        if (re.fullmatch(r'[a-f0-9]{12}\.old-[a-zA-Z0-9]{6}',d.name)
                and local(d) and list(d.iterdir()) == [d/'runtime'] and local(d/'runtime')
                and all(re.fullmatch('run-[a-zA-Z0-9]{6}',f.name) for f in (d/'runtime').iterdir())
                and idle(d, now-7*DAY)):
            if apply:
                discard(d)
            removed.append(d.name)
    return removed


def git(d, *args):
    return read('git','--no-optional-locks','-C',str(d),*args)


def benchmark_copy(d):
    if not local(d) or not local(d/'.git'):
        return False
    head = git(d,'rev-parse','HEAD')
    if git(d,'stash','list') or len(git(d,'worktree','list','--porcelain').split('worktree ')) != 2:
        return False
    if not git(HOME/'dev/caria','for-each-ref','--count=1','--contains',head,'refs/remotes/origin/'):
        return False
    if git(d,'branch','--show-current') or git(d,'log','-1','--format=%H','--branches','--not','--remotes'):
        return False
    changed = git(d,'status','--porcelain','--untracked-files=all')
    if not changed:
        return True
    if d.name == 'gate':
        return changed == 'M test-timings.json'
    if changed != 'M  packages/web/src/admin-reservations.ts':
        return False
    diff = git(d,'diff','HEAD','--unified=0')
    lines = [s for s in diff.splitlines() if s.startswith(('+','-')) and not s.startswith(('+++','---'))]
    return lines == ['+Reflect.set(globalThis, "caiBenchSample", 1);']


def benchmarks(now, apply):
    removed = []
    for d in TMP.glob('cai-bench-*'):
        if not re.fullmatch('cai-bench-[a-zA-Z0-9]{6}',d.name) or not local(d) or not (d/'bench.log').is_file():
            continue
        if not local(d/'repo') or not local(d/'gate') or (d/'repo.patch').exists() or (d/'gate.patch').exists():
            continue
        if not idle(d, now-2*DAY) or not all(benchmark_copy(d/n) for n in ('repo','gate')):
            continue
        targets = [p for p in d.iterdir() if local(p) and re.fullmatch(r'repo|gate|t\d+|commit-bases-[a-zA-Z0-9]{6}',p.name)]
        if apply:
            # Keep the timing result, logs and benchmark patch outside disposable trees.
            for name in ('repo','gate'):
                with (d/(name+'.patch')).open('x') as out:
                    out.write(git(d/name,'diff','--binary','HEAD')+'\n')
            for p in targets:
                discard(p)
        removed.append(d.name)
    return removed


def temporary(now, apply, protected=()):
    repo = HOME/'dev/caria'
    if not (repo/'.git').is_dir():
        return []
    removed = []
    for p in TMP.glob('caria-*'):
        match = re.fullmatch(r'caria-(release|verify)-(\d+)(?:-[a-zA-Z0-9]{6})?',p.name)
        if not match or not local(p) or not (p/'.git').is_file() or p.stat().st_mtime >= now-7*DAY:
            continue
        if any(Path(v).resolve()==p or p in Path(v).resolve().parents for v in protected):
            continue
        if git(p,'rev-parse','--git-common-dir') != str(repo/'.git'):
            continue
        branch = git(p,'branch','--show-current')
        if not re.fullmatch(r'agent/issue-\d+',branch):
            continue
        if match[1]=='release' and branch.split('-')[-1]!=match[2]:
            continue
        ref = 'origin/production' if match[1]=='release' else 'origin/main'
        head = git(p,'rev-parse','HEAD')
        if subprocess.run(['git','-C',str(repo),'merge-base','--is-ancestor',head,ref],
                          capture_output=True,timeout=10).returncode:
            continue
        issue = json.loads(read('gh','api','repos/flexi767/caria/issues/'+branch.split('-')[-1],
                                '--jq','{state,labels:[.labels[].name]}'))
        if issue['state']!='closed' or any(x.startswith(('on:', 'in-progress','wait','stopped')) for x in issue['labels']):
            continue
        if git(p,'status','--porcelain') or not idle(p,now-7*DAY):
            continue
        ignored = git(p,'ls-files','--others','--ignored','--exclude-standard','--directory').splitlines()
        if any(s.split('/')[-2:] != ['node_modules',''] for s in ignored):
            continue
        if git(p,'rev-parse','HEAD') != head:
            continue
        if apply:
            git(repo,'worktree','remove',str(p))
        removed.append(p.name)
    return removed


def packages(now, apply):
    actions = {}
    if shutil.which('uv') and local(HOME/'.cache/uv'):
        if apply:
            read('uv','cache','prune','--cache-dir',str(HOME/'.cache/uv'))
        actions['uv'] = 'prune'
    if shutil.which('brew') and local(HOME/'Library/Caches/Homebrew'):
        if apply:
            read('env','HOMEBREW_NO_AUTO_UPDATE=1','HOMEBREW_NO_AUTOREMOVE=1','brew','cleanup','--prune=30','-q')
        actions['brew'] = 'cleanup'
    for d in (HOME/'Library/Caches/lima/download/by-url-sha256').glob('*'):
        if re.fullmatch('[a-f0-9]{64}',d.name) and idle(d,now-30*DAY):
            if apply:
                discard(d)
            actions['lima'] = actions.get('lima',0)+1
    return actions


def docker(now, apply):
    if not shutil.which('docker'):
        return {}
    # All unreferenced images are reportable. Only explicitly disposable
    # images outside R may expire. Docker rejects any newly referenced image.
    if not Path('/var/run/docker.sock').exists():
        return {}
    rows = read('docker','--host','unix:///var/run/docker.sock','system','df','--verbose','--format','{{json .}}')
    images = json.loads(rows)['Images'] or []
    ids = sorted({i['ID'] for i in images if int(i['Containers']) == 0})
    if apply and ids and os.uname().nodename.split('.')[0].lower() in {'k','r2','s'} and not os.getenv('DOCKER_HOST'):
        read('docker','--host','unix:///var/run/docker.sock','image','prune','--all','--force','--filter','until=720h',
             '--filter','label=t3.maintenance.disposable=true')
    return {'unused':ids}


def chromium(now, apply):
    marker = HOME/'.local/state/t3-clean-chromium-once'
    if not marker.is_file() or marker.is_symlink():
        return 'not requested'
    if subprocess.run(['pgrep','-u',str(os.getuid()),'-x','chromium'],capture_output=True).returncode != 1:
        return 'busy'
    for name in ['Cache/Cache_Data','Code Cache']:
        p = HOME/'.cache/chromium/Default'/name
        if p.exists():
            if not idle(p,now-600):
                return 'busy'
            if apply:
                discard(p)
    if apply:
        marker.unlink()
    return 'cleared' if apply else 'eligible'
