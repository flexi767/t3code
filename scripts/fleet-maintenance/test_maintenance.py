import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import maintain
import collect


class StorageTests(unittest.TestCase):
    def test_limit_protects_recent_and_linked_files(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t).resolve()
            old, hot, link = (d/name for name in ("old", "hot", "link"))
            old.write_text("a")
            os.utime(old, (10, 10))
            hot.write_text("b")
            link.symlink_to(hot)
            files = [(old,10), (hot,10), (link,10)]
            self.assertEqual(maintain.trim(files, 30, 20, True), 0)
            self.assertEqual(maintain.trim(files, 0, 20, False), 10)
            self.assertTrue(old.exists())
            self.assertEqual(maintain.trim(files, 0, 20, True), 10)
            self.assertTrue(link.is_symlink() and hot.exists() and not old.exists())

    def test_playwright_keeps_linked_and_platform_revisions(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t).resolve()
            (d/".links").mkdir()
            (d/".links"/"ref").write_text(str(d))
            (d/"browsers.json").write_text('{"browsers":[{"revision":"1","revisionOverrides":{"mac":"2"}}]}')
            for n in "123":
                b = d/("chromium-"+n)
                b.mkdir()
                (b/"INSTALLATION_COMPLETE").touch()
                os.utime(b,(10,10))
            with patch.object(maintain,"PLAYWRIGHT",d), patch("subprocess.run") as probe:
                probe.return_value = maintain.subprocess.CompletedProcess([],1,b"",b"")
                self.assertEqual(maintain.browsers(10**9,True), ["chromium-3"])

    def test_report_flags_staleness_and_preserves_signed_growth(self):
        lines = collect.metrics("r", dict(reportedAt=1000, lowDisk=True, freeBytes=1,
            totalBytes=50, errors={}, cacheBytes={"graph":1}, growthBytes={"graph":-10}), 200000)
        self.assertIn('t3_storage_stale{host="r"} 1', lines)
        self.assertIn('t3_storage_cache_growth_bytes{host="r",cache="graph"} -10', lines)

    def test_growth_uses_daily_baseline_across_extra_runs(self):
        day = 86400000
        old = dict(reportedAt=day, cacheBytes={'dev':1, 'scratch':0})
        second = dict(reportedAt=day+100, cacheBytes={'dev':6*maintain.GIB})
        maintain.daily_growth(second,old)
        self.assertEqual(second['largeGrowthBytes'],{})
        third = dict(reportedAt=2*day, cacheBytes={'dev':6*maintain.GIB,'scratch':5*maintain.GIB})
        maintain.daily_growth(third,second)
        self.assertEqual(third['largeGrowthBytes'],{'dev':6*maintain.GIB-1})
        late = dict(reportedAt=5*day,cacheBytes={'dev':15*maintain.GIB})
        maintain.daily_growth(late,third)
        self.assertEqual(late['largeGrowthBytes'],{})

    def test_docker_never_prunes_r(self):
        import retire
        with patch.object(retire.shutil,'which',return_value='docker'), patch.object(Path,'exists',return_value=True), \
                patch.object(retire.os,'uname') as name, patch.object(retire,'read',return_value='{"Images":[{"ID":"unused","Containers":"0"},{"ID":"busy","Containers":"1"}]}') as read:
            name.return_value.nodename='r'
            self.assertEqual(retire.docker(0,True),{'unused':['unused']})
            self.assertEqual(read.call_count,1)
            name.return_value.nodename='k'
            with patch.dict(os.environ,{'DOCKER_HOST':''}):
                retire.docker(0,True)
            self.assertIn('label=t3.maintenance.disposable=true',read.call_args.args)
            self.assertIn('until=720h',read.call_args.args)

    def test_runtime_keeps_hot_linked_and_current(self):
        import retire
        import time
        with tempfile.TemporaryDirectory() as t, patch.object(retire,'HOME',Path(t).resolve()):
            root = retire.HOME/'.t3/userdata/antigravity-tmp'
            d = root/'123456789abc.old-ABCdef'
            run = d/'runtime/run-ABCdef'
            run.mkdir(parents=True)
            current = root/'123456789abc'
            current.mkdir()
            (root/'123456789abc.old-linked').symlink_to(current)
            now=time.time()
            self.assertEqual(retire.runtimes(now,True),[])
            with patch.object(retire.subprocess,'run') as probe:
                probe.return_value=retire.subprocess.CompletedProcess([],0,os.fsencode(run),b'')
                self.assertEqual(retire.runtimes(now+8*86400,True),[])
                probe.return_value.stdout=b'n/other'
                self.assertEqual(retire.runtimes(now+8*86400,False),[d.name])
                self.assertTrue(d.exists())
                retire.runtimes(now+8*86400,True)
                self.assertFalse(d.exists())
                self.assertTrue(current.exists())

    def test_benchmark_preserves_results_and_unknown_changes(self):
        import retire
        with tempfile.TemporaryDirectory() as t, patch.object(retire,'TMP',Path(t).resolve()), \
                patch.object(retire,'idle',return_value=True),patch.object(retire,'benchmark_copy') as clean:
            b=retire.TMP/'cai-bench-abc123'
            for n in ('repo','gate','t54','results'):
                (b/n).mkdir(parents=True)
            (b/'bench.log').touch()
            clean.return_value=False
            self.assertEqual(retire.benchmarks(0,True),[])
            self.assertTrue((b/'repo').exists())
            clean.return_value=True
            with patch.object(retire,'git',return_value='changes'):
                self.assertEqual(retire.benchmarks(0,True),[b.name])
            self.assertEqual(sorted(p.name for p in b.iterdir()),['bench.log','gate.patch','repo.patch','results'])

    def test_rust_keeps_locked_or_recent_builds(self):
        import retire
        import time
        with tempfile.TemporaryDirectory() as t, patch.object(retire,'HOME',Path(t).resolve()):
            d=retire.HOME/'dev/example/target/debug'
            (d/'deps').mkdir(parents=True)
            (d/'.fingerprint').mkdir()
            (d.parent/'CACHEDIR.TAG').write_text('Signature: 8a477f597d28d172789f06886806bc55')
            (d.parent.parent/'Cargo.toml').touch()
            with (d/'.cargo-lock').open('w') as f:
                retire.fcntl.flock(f,retire.fcntl.LOCK_EX)
                self.assertEqual(retire.rust(time.time()+15*86400,True),[])
            self.assertEqual(retire.rust(time.time(),True),[])
            self.assertTrue((d/'deps').exists())

    def test_usage_tolerates_disappearing_files_only(self):
        import subprocess
        with patch.object(maintain.subprocess,'run') as probe:
            probe.return_value=subprocess.CompletedProcess([],1,b'12 path',b'du: file: No such file or directory\n')
            self.assertEqual(maintain.size(Path.cwd()),12*1024)
            probe.return_value.stderr=b'du: file: Permission denied\n'
            with self.assertRaises(subprocess.CalledProcessError):
                maintain.size(Path.cwd())

    def test_measure_never_calls_cleanup_or_advances_weekly(self):
        import json
        with tempfile.TemporaryDirectory() as t, patch.object(maintain,'STATE',Path(t)), \
                patch.object(maintain,'REPORT',Path(t)/'report'), patch.object(maintain,'size',return_value=1), \
                patch.object(maintain.retire,'TMP',Path(t)), patch.object(maintain,'graph') as graph, \
                patch.object(maintain.retire,'docker') as docker, patch('sys.argv',['maintain.py','--measure','--weekly']), \
                patch('builtins.print'), patch('subprocess.run'):
            self.assertEqual(maintain.main(),0)
            report=json.loads(maintain.REPORT.read_text())
            self.assertEqual(report['weeklyAt'],0)
            self.assertEqual(report['actions'],{})
            self.assertIn('factoryPacks',report['cacheBytes'])
            graph.assert_not_called()
            docker.assert_not_called()
