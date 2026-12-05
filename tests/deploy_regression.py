"""Run with python3 tests/deploy_regression.py (Bash/Linux, GNU coreutils, jq).

Use --script to test another revision and --wall-clock for the ~60-second test.
The copied script gets a synthetic checkout and an allowlisted PATH, never an
actual git remote, Deno runtime, service manager, database, or HTTP client.
"""
import argparse
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

OLD = "a" * 40
NEW = "b" * 40
SERVICE = "synthetic-deploy.service"
URL = "http://127.0.0.1:9/api/health"
SCRIPT = Path(__file__).resolve().parents[1] / "scripts/deploy.sh"


def health(schema="ok", http=None, *, delay=0):
    ready = schema == "ok"
    return {
        "body": json.dumps(
            {"status": "ok" if ready else "degraded", "schema": schema},
            separators=(",", ":"),
        ),
        "http": http if http is not None else 200 if ready else 503,
        "delay": delay,
    }


def stub(command, args):
    """The subprocess entry point for the test's replacement commands."""
    base = Path(os.environ["DEPLOY_FIXTURE"])
    config = json.loads((base / "config.json").read_text())
    clock = base / "clock"
    real_time = not os.environ.get("BASH_ENV")

    def elapsed():
        return float(clock.read_text())

    def advance(seconds):
        if real_time:
            time.sleep(seconds)
        else:
            clock.write_text(f"{elapsed() + seconds:.2f}")

    with (base / "commands.jsonl").open("a") as log:
        log.write(json.dumps([command, args, elapsed()]) + "\n")

    if command == "git":
        head = base / "head"
        if args == ["status", "--porcelain", "--untracked-files=no"]:
            return 0
        if args == ["fetch", "--quiet", "origin", "production"]:
            return 0
        if args == ["rev-parse", "HEAD"]:
            print(head.read_text())
        elif args == ["rev-parse", "FETCH_HEAD"]:
            print(NEW)
        elif args == ["merge-base", "--is-ancestor", OLD, NEW]:
            return 0
        elif args == ["archive", NEW]:
            with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
                for name, content in (
                    ("deno.json", b"{}\n"),
                    ("scripts/check-schema.ts", b"// fixture, never executed\n"),
                    ("migrations/fixture.sql", b"-- fixture, never executed\n"),
                ):
                    member = tarfile.TarInfo(name)
                    member.size = len(content)
                    archive.addfile(member, io.BytesIO(content))
        elif args == ["merge", "--ff-only", "--quiet", NEW]:
            head.write_text(NEW)
        else:
            raise AssertionError(args)
    elif command == "deno":
        assert args[:5] == [
            "run", "--allow-net", "--allow-env", "--allow-read", "--config"
        ], args
        assert len(args) == 7 and Path.cwd() == base / "app with spaces", args
        assert Path(args[5]).read_text() == "{}\n"
        script = Path(args[6])
        assert script.read_text() == "// fixture, never executed\n"
        assert (script.parents[1] / "migrations/fixture.sql").is_file()
        return config["preflight"]
    elif command == "sudo":
        assert args == ["systemctl", "restart", SERVICE], args
        return subprocess.run(args, check=False).returncode
    elif command == "systemctl":
        assert args == ["restart", SERVICE], args
        (base / "restart_time").write_text(str(time.monotonic()))
        return config["restart"]
    elif command == "sleep":
        assert len(args) == 1 and 0 < float(args[0]) <= 2, args
        advance(float(args[0]))
    elif command == "curl":
        assert args[-1] == URL and "--max-time" in args, args
        if "--write-out" in args:
            assert args[0] == "-q" and args[-2] == "--", args
            assert args[args.index("--write-out") + 1] == "%{http_code}", args
        limit = float(args[args.index("--max-time") + 1])
        assert 0 < limit <= 5, args
        seq = base / "probe"
        index = int(seq.read_text())
        seq.write_text(str(index + 1))
        if config["recover_at"] is not None:
            response = health("ok" if elapsed() >= config["recover_at"] else "unknown")
        else:
            choices = config["responses"]
            response = choices[min(index, len(choices) - 1)]
        duration = response.get("delay", 0)
        advance(min(duration, limit))
        if "--write-out" in args:
            output = Path(args[args.index("--output") + 1])
            assert output.is_file() and output.is_relative_to(base), args
            output.write_text(response["body"])
            print(response["http"], end="")
        else:
            print(response["body"], end="")
        return 28 if duration >= limit else response.get("exit", 0)
    else:
        raise AssertionError(command)
    return 0


class Fixture:
    def __init__(self, case, *, real_time=False, jq=True):
        tmp = tempfile.TemporaryDirectory(prefix="deploy-regression-")
        case.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.app = self.path / "app with spaces"
        self.app.mkdir()
        self.bin = self.path / "bin"
        self.bin.mkdir()
        self.bash = shutil.which("bash")
        if not self.bash:
            raise RuntimeError("bash must be installed to run the harness")
        # Explicit allowlist: do not fall through to the host PATH.
        for name in ["grep", "mktemp", "rm", "seq", "tar"] + (["jq"] if jq else []):
            executable = shutil.which(name)
            if not executable:
                raise RuntimeError(f"{name} must be installed to run the harness")
            (self.bin / name).symlink_to(executable)
        for name in ("git", "deno", "sudo", "systemctl", "sleep", "curl"):
            wrapper = self.bin / name
            wrapper.write_text(
                f"#!{self.bash}\nexec {shlex.quote(sys.executable)} "
                f"{shlex.quote(str(Path(__file__).resolve()))} --stub "
                f"{name} \"$@\"\n"
            )
            wrapper.chmod(0o700)
        self.env = {
            "PATH": str(self.bin),
            "HOME": str(self.path),
            "TMPDIR": str(self.path),
            "LC_ALL": "C",
            "APP_DIR": str(self.app),
            "BRANCH": "production",
            "SERVICE": SERVICE,
            "HEALTH_URL": URL,
            "DEPLOY_FIXTURE": str(self.path),
        }
        if not real_time:
            mock_clock = self.path / "bash-env"
            mock_clock.write_text(
                'read() {\n'
                '  if [[ "$*" == "-r uptime _" ]]; then\n'
                '    printf -v uptime "%s" "$(<"$DEPLOY_FIXTURE/clock")"\n'
                '  else\n'
                '    builtin read "$@"\n'
                '  fi\n'
                '}\n'
            )
            self.env["BASH_ENV"] = str(mock_clock)
        self.real_time = real_time
        (self.path / "head").write_text(OLD)
        self.script = self.path / "deploy.sh"
        shutil.copyfile(SCRIPT, self.script)

    def run(self, *responses, preflight=0, restart=0, recover_at=None):
        (self.path / "config.json").write_text(json.dumps({
            "responses": responses or [health()],
            "recover_at": recover_at,
            "preflight": preflight,
            "restart": restart,
        }))
        for file, content in (("clock", "0.00"), ("probe", "0"), ("commands.jsonl", "")):
            (self.path / file).write_text(content)
        start = time.monotonic()
        self.result = subprocess.run(
            [self.bash, str(self.script)], cwd=self.app, env=self.env,
            capture_output=True, text=True, timeout=85 if self.real_time else 25,
        )
        end = time.monotonic()
        self.wall_seconds = end - start
        restart_time = self.path / "restart_time"
        self.wall_poll_seconds = end - float(restart_time.read_text()) if (
            self.real_time and restart_time.exists()
        ) else None
        self.seconds = float((self.path / "clock").read_text())
        self.trace = [
            json.loads(line)
            for line in (self.path / "commands.jsonl").read_text().splitlines()
        ]
        self.head = (self.path / "head").read_text()
        self.output = self.result.stdout + self.result.stderr
        return self.result.returncode

    def calls(self, command):
        return [(args, at) for name, args, at in self.trace if name == command]

    def merges(self):
        return [args for args, _ in self.calls("git") if args[0] == "merge"]


class DeployTests(unittest.TestCase):
    def assert_failed(self, fixture):
        self.assertEqual(fixture.result.returncode, 1, fixture.output)
        self.assertNotIn("live and healthy", fixture.output)

    def test_recovery_after_ten_second_unknown_cache(self):
        fixture = Fixture(self)
        self.assertEqual(fixture.run(recover_at=12), 0, fixture.output)
        self.assertEqual([at for _, at in fixture.calls("curl")], [2, 4, 6, 8, 10, 12])
        order = [(name, args[0]) for name, args, _ in fixture.trace]
        self.assertLess(order.index(("git", "archive")), order.index(("deno", "run")))
        self.assertLess(order.index(("deno", "run")), order.index(("git", "merge")))
        self.assertLess(order.index(("git", "merge")), order.index(("systemctl", "restart")))
        first_probe = next(i for i, (name, _) in enumerate(order) if name == "curl")
        self.assertLess(order.index(("systemctl", "restart")), first_probe)
        self.assertEqual(fixture.head, NEW)

    def test_recovery_on_last_scheduled_probe(self):
        fixture = Fixture(self)
        fixture.run(recover_at=58)
        self.assertEqual(fixture.result.returncode, 0, fixture.output)
        self.assertEqual(fixture.seconds, 58)

    def test_persistent_unknown_leaves_revision_and_prints_manual_rollback(self):
        fixture = Fixture(self)
        fixture.run(health("unknown"))
        self.assert_failed(fixture)
        self.assertEqual(fixture.seconds, 60)
        self.assertEqual(fixture.head, NEW)
        self.assertEqual(len(fixture.calls("systemctl")), 1)
        self.assertEqual(len(fixture.merges()), 1)
        self.assertIn("HTTP 503 (schema unknown)", fixture.output)
        rollback = next(line for line in fixture.output.splitlines() if "reset --hard" in line)
        command = rollback.split("first): ", 1)[-1]
        self.assertEqual(shlex.split(command), [
            "git", "-C", str(fixture.app), "reset", "--hard", OLD,
            "&&", "sudo", "systemctl", "restart", SERVICE,
        ])

    def test_non_200_with_healthy_json_is_not_ready(self):
        for status in (302, 503):
            with self.subTest(status=status):
                fixture = Fixture(self)
                fixture.run(health(http=status))
                self.assert_failed(fixture)

    def test_transport_truncation_is_retried_even_if_body_looks_ready(self):
        fixture = Fixture(self)
        fixture.run(dict(health(), exit=18), health())
        self.assertEqual(fixture.result.returncode, 0, fixture.output)
        self.assertEqual(len(fixture.calls("curl")), 2)

    def test_complete_transport_with_bad_json_or_wrong_contract_is_not_ready(self):
        bogus_bodies = (
            '{"status":"ok","schema":"ok"',
            '{"nested":{"status":"ok","schema":"ok"}}',
            '{"status":"ok","schema":"ok"} {"status":"degraded"}',
            '{"status":"o\x00k","schema":"ok"}',
            '{"status":"ok"}',
            '{"status":"ok","schema":"unknown"}',
        )
        for body in bogus_bodies:
            with self.subTest(body=body):
                fixture = Fixture(self)
                fixture.run(dict(health(), body=body))
                self.assert_failed(fixture)

    def test_pretty_reordered_json_is_ready(self):
        fixture = Fixture(self)
        fixture.run(dict(health(), body='{\n  "schema": "ok",\n  "status": "ok"\n}'))
        self.assertEqual(fixture.result.returncode, 0, fixture.output)
        self.assertEqual(len(fixture.calls("curl")), 1)

    def test_incoming_schema_drift_blocks_restart_and_merge(self):
        fixture = Fixture(self)
        fixture.run(preflight=1)
        self.assert_failed(fixture)
        self.assertIn("schema drift", fixture.output)
        self.assertEqual(fixture.head, OLD)
        self.assertFalse(fixture.merges() or fixture.calls("sudo") or fixture.calls("curl"))
        self.assertEqual(len(list(fixture.path.glob("tmp.*"))), 0, "staging directory leaked")

    def test_incoming_schema_check_error_blocks_restart_and_merge(self):
        fixture = Fixture(self)
        fixture.run(preflight=2)
        self.assert_failed(fixture)
        self.assertIn("schema check could not run (status 2)", fixture.output)
        self.assertEqual(fixture.head, OLD)
        self.assertFalse(fixture.merges() or fixture.calls("sudo") or fixture.calls("curl"))

    def test_runtime_drift_does_not_report_ready_after_clean_preflight(self):
        fixture = Fixture(self)
        fixture.run(health("drift"))
        self.assert_failed(fixture)
        self.assertEqual(fixture.head, NEW)
        self.assertEqual(len(fixture.calls("deno")), 1)
        self.assertEqual(len(fixture.calls("systemctl")), 1)
        self.assertEqual(fixture.seconds, 60)
        self.assertIn("HTTP 503 (schema drift)", fixture.output)

    def test_stalled_requests_spend_only_remaining_poll_budget(self):
        fixture = Fixture(self)
        fixture.run(health("unknown", delay=5))
        self.assert_failed(fixture)
        self.assertEqual(fixture.seconds, 60)
        limits = [(float(args[args.index("--max-time") + 1]), at)
                  for args, at in fixture.calls("curl")]
        self.assertEqual(limits, [(5, at) for at in range(2, 52, 7)] + [(2, 58)])
        self.assertIn("curl exit 28", fixture.output)

    def test_rerun_rechecks_and_does_not_suggest_noop_rollback(self):
        fixture = Fixture(self)
        fixture.run(health("unknown"))
        self.assert_failed(fixture)
        self.assertEqual(fixture.head, NEW)
        fixture.run(health("unknown"))
        self.assert_failed(fixture)
        self.assertFalse(fixture.merges())
        self.assertIn("no revision changed", fixture.output)
        self.assertNotIn("reset --hard", fixture.output)
        self.assertEqual(len(fixture.calls("deno")), 1)
        self.assertEqual(len(fixture.calls("systemctl")), 1)
        fixture.run(health())
        self.assertEqual(fixture.result.returncode, 0, fixture.output)
        self.assertFalse(fixture.merges())
        self.assertEqual(len(fixture.calls("deno")), 1)
        self.assertEqual(len(fixture.calls("systemctl")), 1)
        self.assertEqual(len(fixture.calls("curl")), 1)

    def test_restart_failure_gives_rollback_and_rerun_recovers(self):
        fixture = Fixture(self)
        fixture.run(restart=5)
        self.assert_failed(fixture)
        self.assertIn("restart of", fixture.output)
        self.assertIn(OLD, fixture.output)
        self.assertEqual(fixture.head, NEW)
        self.assertFalse(fixture.calls("curl"))
        fixture.run()
        self.assertEqual(fixture.result.returncode, 0, fixture.output)
        self.assertFalse(fixture.merges())
        self.assertEqual(len(fixture.calls("systemctl")), 1)

    def test_missing_json_parser_is_caught_before_any_deploy_action(self):
        fixture = Fixture(self, jq=False)
        fixture.run()
        self.assert_failed(fixture)
        self.assertIn("jq is required", fixture.output)
        self.assertEqual(fixture.trace, [])
        self.assertEqual(fixture.head, OLD)


class WallClockTests(unittest.TestCase):
    def test_persistent_503_with_real_sleeps_and_measurable_request_latency(self):
        fixture = Fixture(self, real_time=True)
        fixture.run(health("unknown", delay=0.30))
        print(f"\npoll elapsed: {fixture.wall_poll_seconds:.2f} s; "
              f"total elapsed: {fixture.wall_seconds:.2f} s; "
              f"probes: {len(fixture.calls('curl'))}", flush=True)
        self.assertEqual(fixture.result.returncode, 1, fixture.output)
        self.assertGreaterEqual(fixture.wall_poll_seconds, 59.5)
        self.assertLess(fixture.wall_poll_seconds, 62.5)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--stub"]:
        sys.exit(stub(sys.argv[2], sys.argv[3:]))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--script", type=Path, default=SCRIPT)
    parser.add_argument("--wall-clock", action="store_true", help="run only the real-time test")
    options = parser.parse_args()
    SCRIPT = options.script.resolve(strict=True)
    group = WallClockTests if options.wall_clock else DeployTests
    tests = unittest.defaultTestLoader.loadTestsFromTestCase(group)
    sys.exit(not unittest.TextTestRunner(verbosity=2).run(tests).wasSuccessful())
