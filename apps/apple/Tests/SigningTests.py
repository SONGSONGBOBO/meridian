"""Offline signing/installation tests. Never use the Mac's device or profile stores."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1] / "Signing/MeridianSigning.py"
SPEC = importlib.util.spec_from_file_location("signing", MODULE)
signing = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(signing)
TEAM = "A123456789"
NOW = 1_800_000_000
DEVICE = dict(id="tv", udid="1234567890ABCDEF", identifier="tv-device", name="Test TV",
              platform="tvOS", model="Apple TV 4K", kind="Apple TV", online=True, osVersion="27")
OLD = dict(installed=True, team=TEAM, profile="OLD", version="0.2.0", build="1",
           location="original", expiry=NOW + 3600)
NEW = dict(team=TEAM, profile="NEW", version="0.2.0", build="1", expiry=NOW + 7 * 86400)


class SigningTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.product = self.home / "build.app"
        self.product.mkdir()
        (self.product / "Info.plist").write_text("fixture")
        self.present = OLD.copy()
        self.now = NOW
        self.mock("paired_devices", return_value={"tv": dict(DEVICE)})
        self.read_status = signing.app_status
        self.mock("app_status", side_effect=lambda *args: self.present.copy())
        self.mock("activity", return_value="idle")
        self.mock("snapshot", return_value="trusted-project")
        self.mock("project_copy", return_value=self.home)
        self.mock("build_app", return_value=(self.product, NEW.copy()))
        self.mock("check_app", return_value=NEW.copy())
        self.mock("install_app", side_effect=self.installed)
        clock = patch.object(signing.time, "sleep")
        self.sleep = clock.start()
        self.addCleanup(clock.stop)
        self.load()
        self.manager.run("enable", "tv", self.home)
        self.activity.reset_mock()

    def mock(self, function, **kwargs):
        p = patch.object(signing, function, **kwargs)
        setattr(self, function, p.start())
        self.addCleanup(p.stop)

    def installed(self, device, path):
        self.present = dict(NEW, installed=True, location="replacement")

    def load(self):
        self.manager = signing.Manager(self.home)
        self.manager.now = lambda: self.now

    @property
    def record(self):
        return self.manager.records["tv"]

    def test_same_validity_never_reinstalls(self):
        self.build_app.return_value = self.product, dict(NEW, profile="OTHER", expiry=OLD["expiry"])
        self.manager.run("tick")
        self.assertEqual(self.record["outcome"], "unchanged")
        self.install_app.assert_not_called()
        self.assertNotIn("candidate", self.record)
        self.manager.run("tick")
        self.build_app.assert_called_once()

    def test_longer_expiry_after_idle_checks_and_device_verification(self):
        self.manager.run("tick")
        self.install_app.assert_called_once()
        self.sleep.assert_called_once_with(12)
        self.assertEqual(self.record["outcome"], "installed")
        self.assertEqual(self.record["verified"], NOW)
        self.assertEqual(self.record["status"]["expiry"], NEW["expiry"])
        self.assertFalse(self.manager.stage_path(DEVICE).exists())
        self.assertNotIn(TEAM, json.dumps(self.manager.report()))
        self.assertNotIn(DEVICE["udid"], self.manager.file.read_text())

    def test_running_player_queues_and_reuses_verified_build_after_restart(self):
        self.activity.return_value = "running"
        self.manager.run("tick")
        self.assertEqual(self.record["outcome"], "waiting")
        self.assertTrue(self.manager.stage_path(DEVICE).is_dir())
        self.install_app.assert_not_called()
        self.load()
        self.activity.return_value = "idle"
        self.now += signing.RETRY
        self.manager.run("tick")
        self.build_app.assert_called_once()
        self.install_app.assert_called_once()
        self.assertEqual(self.record["outcome"], "installed")

    def test_playback_started_between_checks(self):
        self.activity.side_effect = ["idle", "idle", "running"]
        self.manager.run("tick")
        self.install_app.assert_not_called()
        self.assertEqual(self.record["outcome"], "waiting")
        self.assertEqual(self.record["activity"], "running")

    def test_cannot_install_when_process_state_unknown(self):
        self.activity.return_value = "unknown"
        self.manager.run("tick")
        self.manager.run("install", "tv")
        self.manager.run("update", "tv", self.home)
        self.install_app.assert_not_called()

    def test_manual_tv_update_closes_app_before_install(self):
        self.mock("close_tv_app")
        self.manager.run("update", "1234567890ABCDEF", self.home, television=True, close_tv=True)
        self.close_tv_app.assert_called_once()
        self.install_app.assert_called_once()

    def test_manual_tv_update_does_not_install_if_close_fails(self):
        self.mock("close_tv_app", side_effect=signing.Problem("无法关闭应用"))
        with self.assertRaises(signing.Problem):
            self.manager.run("update", "1234567890ABCDEF", self.home, television=True, close_tv=True)
        self.install_app.assert_not_called()

    def test_manual_same_profile_requires_idle_and_cannot_claim_success_on_timeout(self):
        self.build_app.return_value = self.product, dict(NEW, expiry=OLD["expiry"], profile="OLD")
        self.check_app.return_value = self.build_app.return_value[1]
        self.install_app.side_effect = signing.Problem("disconnected")
        self.manager.run("update", "tv", self.home)
        self.assertEqual(self.record["outcome"], "uncertain")
        self.assertNotIn("verified", self.record)

    def test_failure_after_submission_only_rechecks_device(self):
        self.install_app.side_effect = signing.Problem("disconnected")
        self.manager.run("tick")
        self.assertTrue(self.record["submitted"])
        self.now += signing.RETRY
        self.load()
        self.manager.run("tick")
        self.install_app.assert_called_once()
        self.assertEqual(self.record["outcome"], "uncertain")
        self.installed(DEVICE, self.product)
        self.manager.run("status")
        self.assertEqual(self.record["outcome"], "installed")
        self.install_app.assert_called_once()

    def test_spawn_failure_retries_only_after_backoff_and_new_idle_checks(self):
        self.install_app.side_effect = signing.NotStarted("spawn failed")
        self.manager.run("tick")
        self.load()
        self.assertFalse(self.record.get("submitted"))
        self.assertFalse(self.record.get("acknowledged"))
        self.assertEqual(self.record["next"], NOW + signing.RETRY)
        self.assertIn("candidate", self.record)
        self.install_app.side_effect = self.installed
        self.manager.run("tick")
        self.now += signing.RETRY
        self.activity.return_value = "running"
        self.manager.run("tick")
        self.install_app.assert_called_once()
        self.now += signing.RETRY
        self.activity.return_value = "idle"
        self.manager.run("tick")
        self.assertEqual(self.install_app.call_count, 2)
        self.build_app.assert_called_once()
        self.assertEqual(self.record["outcome"], "installed")

    def test_profile_change_alone_does_not_resolve_timeout_or_authorize_retry(self):
        def timeout(device, path):
            self.present = dict(NEW, installed=True, location=OLD["location"])
            raise signing.Problem("timeout")
        self.install_app.side_effect = timeout
        self.manager.run("tick")
        self.load()
        self.now += signing.RETRY
        self.manager.run("tick")
        self.assertEqual(self.record["outcome"], "uncertain")
        self.assertEqual(self.record["status"], OLD)
        self.assertTrue(self.manager.report()["devices"][0]["historical"])
        self.assertNotIn("verified", self.record)
        self.app_status.side_effect = signing.Problem("ambiguous")
        self.paired_devices.return_value = {}
        self.manager.run("discard", "tv")
        self.load()
        self.assertFalse(self.record["enabled"])
        self.assertNotIn("candidate", self.record)
        self.now += signing.RECHECK
        self.manager.run("tick")
        self.install_app.assert_called_once()

    def test_multiple_profiles_follow_same_install_then_acknowledged_candidate(self):
        url = "file:///apps/one/Meridian%20Viewer.app"
        app = dict(bundleIdentifier=signing.BUNDLE, builtByDeveloper=True, url=url,
                   version=OLD["version"], bundleVersion=OLD["build"])
        def profile(metadata):
            date = signing.dt.datetime.fromtimestamp(metadata["expiry"], signing.dt.timezone.utc)
            return dict(teamIdentifier=TEAM, appIdentifier=signing.BUNDLE,
                        uuid=metadata["profile"], expirationDate=date.isoformat())
        rows = [profile(OLD)]
        def inventory(args, device):
            if args[2] == "apps":
                return {"apps": [app]}
            return {"provisioningProfiles": rows}
        self.app_status.side_effect = self.read_status
        with patch.object(signing, "core", side_effect=inventory):
            self.manager.run("enable", "tv", self.home)
            rows.extend([profile(NEW), profile(dict(NEW, profile="OTHER", expiry=NEW["expiry"] + 500))])
            self.manager.run("status")
            self.assertEqual(self.record["status"]["profile"], "OLD")
            self.manager.run("tick")
            self.assertEqual(self.record["outcome"], "installed")
            self.load()
            self.manager.run("status")
            self.assertEqual(self.record["status"]["profile"], "NEW")
            app["url"] = "file:///apps/other/Meridian%20Viewer.app"
            self.manager.run("status")
            self.assertIn("issue", self.record)
            self.assertEqual(self.record["activity"], "unknown")

    def test_uncertain_tv_does_not_block_another_managed_device(self):
        other = dict(DEVICE, id="second", udid="B" * 24)
        self.paired_devices.return_value["second"] = other
        self.manager.run("enable", "second", self.home)
        statuses = {"tv": OLD, "second": OLD}

        def submit(device, path):
            if device["id"] == "tv":
                raise signing.Problem("timeout")
            statuses["second"] = dict(NEW, installed=True, location="other-install")

        self.app_status.side_effect = lambda device, *args: statuses[device["id"]].copy()
        self.install_app.side_effect = submit
        self.manager.run("tick")
        self.load()
        self.now += signing.RETRY
        self.manager.run("tick")
        self.assertEqual(self.record["outcome"], "uncertain")
        self.assertEqual(self.manager.records["second"]["outcome"], "installed")
        self.assertCountEqual([call.args[0]["id"] for call in self.install_app.call_args_list], ["tv", "second"])
        self.assertTrue(self.manager.stage_path(DEVICE).exists())
        self.assertFalse(self.manager.stage_path(other).exists())

    def enable_phone(self):
        self.manager.run("disable", "tv")
        phone = dict(DEVICE, id="phone", platform="iOS", kind="iPhone", udid="B" * 24)
        self.paired_devices.return_value["phone"] = phone
        self.manager.run("enable", "phone", self.home)

    def test_watch_expiry_survives_install_refresh_and_restart_and_drives_renewal(self):
        self.enable_phone()
        watch = NOW + signing.LEAD + 60
        new = dict(NEW, watchExpiry=watch)
        self.build_app.return_value = self.product, new
        self.check_app.return_value = new
        self.manager.run("tick")
        self.load()
        previous = self.present.copy()
        del self.present["team"], self.present["expiry"], self.present["profile"]
        self.manager.run("status", "phone")
        self.assertIn("issue", self.manager.records["phone"])
        self.present = previous
        self.manager.run("status", "phone")
        record = self.manager.records["phone"]
        self.assertEqual(record["status"]["expiry"], NEW["expiry"])
        self.assertEqual(record["status"]["watchExpiry"], watch)
        self.assertEqual(record["next"], watch - signing.LEAD)
        self.assertEqual(self.manager.report()["devices"][0]["expiry"], watch)
        self.manager.run("enable", "phone", self.home)
        self.assertEqual(record["next"], watch - signing.LEAD)
        self.now = watch - signing.LEAD
        # Xcode reuses the phone profile but extends the companion.
        renewed = dict(new, watchExpiry=watch + 86400)
        self.build_app.return_value = self.product, renewed
        self.check_app.return_value = renewed
        self.manager.run("tick")
        self.assertEqual(self.install_app.call_count, 2)
        self.assertEqual(record["status"]["watchExpiry"], renewed["watchExpiry"])
        self.present["location"] = "external-replacement"
        self.manager.run("status", "phone")
        self.assertNotIn("watchExpiry", record["status"])

    def test_deferred_phone_package_rebuilt_when_only_companion_expires(self):
        self.enable_phone()
        short = dict(NEW, watchExpiry=NOW + 7200)
        self.build_app.return_value = self.product, short
        self.activity.return_value = "running"
        self.manager.run("tick")
        self.install_app.assert_not_called()
        self.assertEqual(self.manager.report()["devices"][0]["candidate"], short["watchExpiry"])
        self.load()
        self.now = short["watchExpiry"]
        self.activity.return_value = "idle"
        fresh = dict(NEW, watchExpiry=NOW + 6 * 86400)
        self.build_app.return_value = self.product, fresh
        self.check_app.return_value = fresh
        self.manager.run("tick")
        self.assertEqual(self.build_app.call_count, 2)
        self.install_app.assert_called_once()
        self.assertEqual(self.manager.records["phone"]["status"]["watchExpiry"], fresh["watchExpiry"])

    def test_renewal_cannot_regress_either_signature_or_reuse_effective_date(self):
        old = dict(OLD, watchExpiry=NOW + 1800)
        self.assertFalse(signing.can_replace(old, dict(NEW, watchExpiry=old["watchExpiry"]), True, NOW))
        for new in (dict(NEW, watchExpiry=NOW + 1200),
                    dict(NEW, expiry=NOW + 3000, watchExpiry=NOW + 4000)):
            with self.assertRaises(signing.Problem):
                signing.can_replace(old, new, True, NOW)

    def test_companion_expires_during_final_process_read(self):
        self.enable_phone()
        new = dict(NEW, watchExpiry=NOW + 7200)
        self.build_app.return_value = self.product, new
        self.check_app.return_value = new

        def read_activity(device):
            if self.activity.call_count == 3:
                self.now = new["watchExpiry"]
            return "idle"

        self.activity.side_effect = read_activity
        self.manager.run("tick")
        self.install_app.assert_not_called()
        record = self.manager.records["phone"]
        self.assertEqual(record["outcome"], "error")
        self.assertNotIn("candidate", record)

    def test_disabled_does_not_poll_or_install(self):
        self.manager.run("disable", "tv")
        self.paired_devices.reset_mock()
        self.manager.run("tick")
        self.paired_devices.assert_not_called()
        self.install_app.assert_not_called()

    def test_auto_check_ignores_newly_paired_unmanaged_devices(self):
        self.paired_devices.return_value["other"] = dict(DEVICE, id="other", udid="C" * 24)
        self.manager.run("tick")
        self.assertNotIn("other", self.manager.records)
        self.assertEqual([r["id"] for r in self.manager.report()["devices"]], ["tv"])
        self.assertEqual(self.install_app.call_args[0][0], DEVICE)

    def test_48_hour_boundary(self):
        self.present["expiry"] = NOW + signing.LEAD + 1
        self.manager.run("enable", "tv", self.home)
        self.manager.run("tick")
        self.build_app.assert_not_called()
        self.now += 1
        self.manager.run("tick")
        self.install_app.assert_called_once()

    def test_no_unattended_first_install_or_change_of_team(self):
        for changed in [dict(installed=False), dict(OLD, team="B123456789"), dict(OLD, location="another")]:
            self.present = changed
            self.manager.run("tick")
            self.now += signing.RECHECK
            self.assertEqual(self.record["outcome"], "changed")
        self.build_app.assert_not_called()
        self.install_app.assert_not_called()

    def test_app_changes_while_waiting(self):
        self.app_status.side_effect = [OLD, dict(OLD, location="reinstalled")]
        self.manager.run("tick")
        self.install_app.assert_not_called()
        self.assertEqual(self.record["outcome"], "error")

    def test_do_not_install_other_team_downgrade_or_damaged_stage(self):
        for candidate in [dict(NEW, team="B123456789"), dict(NEW, expiry=OLD["expiry"] - 1),
                          dict(NEW, build="0"), dict(NEW, expiry=NOW - 1)]:
            self.build_app.return_value = self.product, candidate
            self.manager.run("tick")
            self.assertEqual(self.record["outcome"], "error")
            self.now += signing.RECHECK
        self.build_app.return_value = self.product, NEW
        self.check_app.return_value = dict(NEW, profile="DIFFERENT")
        self.manager.run("tick")
        self.assertEqual(self.record["outcome"], "error")
        self.install_app.assert_not_called()

    def test_offline_and_unpaired_devices(self):
        self.paired_devices.return_value = {}
        self.manager.run("tick")
        self.assertFalse(self.record["online"])
        self.assertTrue(self.record["enabled"])
        self.build_app.assert_not_called()
        self.install_app.assert_not_called()
        self.manager.run("disable", "tv")
        self.assertFalse(self.record["enabled"])

    def test_signed_in_device_missing_expired_profile(self):
        self.now = OLD["expiry"] + 1
        self.present = {k: v for k, v in OLD.items() if k not in ("expiry", "team", "profile")}
        self.manager.run("tick")
        self.assertEqual(self.record["outcome"], "installed")

    def test_manual_build_cannot_become_an_unattended_update(self):
        self.activity.return_value = "running"
        self.manager.run("update", "tv", self.home)
        self.activity.return_value = "idle"
        self.now += signing.RETRY
        self.manager.run("tick")
        self.install_app.assert_not_called()
        self.manager.run("discard", "tv")
        self.assertNotIn("candidate", self.record)


class AppleToolTests(unittest.TestCase):
    def test_manual_close_targets_only_verified_installed_app(self):
        url = "file:///private/Apps/Meridian%20Viewer.app/"
        current = dict(OLD, location=signing.token(url))
        app = {"bundleIdentifier": signing.BUNDLE, "builtByDeveloper": True, "url": url}
        rows = [dict(executable=url + "Meridian%20Viewer", processIdentifier=800)]
        with patch.object(signing, "core", side_effect=[{"apps": [app]}, {"runningProcesses": rows}, {}]) as core:
            signing.close_tv_app(DEVICE, current)
            self.assertEqual(core.call_args.args[0],
                             ["device", "process", "terminate", "--pid", "800", "--kill", "--wait"])
        with patch.object(signing, "core", return_value={"apps": [app]}) as core:
            with self.assertRaises(signing.Problem):
                signing.close_tv_app(DEVICE, dict(current, location="different"))
            self.assertEqual(core.call_count, 1)

    def test_manual_close_does_not_terminate_another_installation(self):
        url = "file:///private/Apps/Meridian%20Viewer.app/"
        current = dict(OLD, location=signing.token(url))
        app = {"bundleIdentifier": signing.BUNDLE, "builtByDeveloper": True, "url": url}
        rows = [dict(executable="file:///other/Meridian%20Viewer.app/Meridian%20Viewer", processIdentifier=801)]
        with patch.object(signing, "core", side_effect=[{"apps": [app]}, {"runningProcesses": rows}]) as core:
            signing.close_tv_app(DEVICE, current)
            self.assertEqual(core.call_count, 2)

    def test_first_install_uses_only_configured_viewer_for_chosen_sdk(self):
        def target(name, platform, bundle, team):
            return dict(target=name, buildSettings=dict(PLATFORM_NAME=platform,
                        PRODUCT_BUNDLE_IDENTIFIER=bundle, DEVELOPMENT_TEAM=team))
        rows = [target("Meridian", "appletvos", signing.BUNDLE, TEAM),
                target("Meridian Watch", "watchos", signing.WATCH, "B123456789"),
                target("Meridian", "iphoneos", signing.BUNDLE + ".qa", "C123456789")]
        with patch.object(signing, "command", return_value=json.dumps(rows).encode()):
            self.assertEqual(signing.configured_team(Path("repo"), "tvOS"), TEAM)
            self.assertIsNone(signing.configured_team(Path("repo"), "iOS"))
            self.assertIsNone(signing.configured_team(Path("repo"), "watchOS"))

    def test_incomplete_process_list_fails_closed(self):
        ordinary = dict(executable="file:///sbin/launchd", processIdentifier=1)
        player = dict(executable="file:///private/Apps/Meridian%20Viewer.app/Meridian%20Viewer",
                      processIdentifier=800)
        for rows in ([], None, [{}], [ordinary], [ordinary, {}], [dict(processIdentifier=99)]):
            self.assertEqual(signing.process_state(rows), "unknown")
        self.assertEqual(signing.process_state([dict(executable="file:///bin/foo", processIdentifier=80)]), "unknown")
        self.assertEqual(signing.process_state([ordinary, player]), "running")
        for platform, ui in (("tvOS", "PineBoard"), ("iOS", "SpringBoard")):
            device = dict(DEVICE, platform=platform)
            rows = [ordinary, dict(executable="/usr/libexec/runningboardd", processIdentifier=20),
                    dict(executable="file:///usr/libexec/backboardd", processIdentifier=21),
                    dict(executable=f"/System/Library/CoreServices/{ui}.app/{ui}", processIdentifier=22)]
            with patch.object(signing, "core", return_value={"runningProcesses": rows}):
                self.assertEqual(signing.activity(device), "idle")
                other = "iOS" if platform == "tvOS" else "tvOS"
                self.assertEqual(signing.activity(dict(device, platform=other)), "unknown")
            for i in range(len(rows)):
                self.assertEqual(signing.process_state(rows[:i] + rows[i+1:], platform), "unknown")
            self.assertEqual(signing.process_state(rows + [{}], platform), "unknown")
            self.assertEqual(signing.process_state(rows + [player], platform), "running")

    def test_only_spawn_error_guarantees_no_submission(self):
        with patch.object(signing.subprocess, "Popen", side_effect=FileNotFoundError()):
            with self.assertRaises(signing.NotStarted):
                signing.command(["mock"])
        for error in (OSError(), signing.subprocess.TimeoutExpired("mock", 1), None):
            with patch.object(signing.subprocess, "Popen") as popen:
                process = popen.return_value
                process.communicate.side_effect = error
                process.communicate.return_value = (b"", b"")
                process.returncode = 1
                with self.assertRaises(signing.Problem) as caught:
                    signing.command(["mock"])
                self.assertNotIsInstance(caught.exception, signing.NotStarted)

    def test_only_paired_physical_devices(self):
        def make(fidelity, pairing, identifier):
            return {"identifier": identifier, "properties": {
                "state": {"name": "Test"}, "hardware": {"platform": "tvOS", "udid": identifier, "fidelity": fidelity},
                "connection": {"pairingState": pairing, "state": "connected"},
                "software": {"osVersionNumber": {"stringValue": "27.3"}}}}
        devices = [make("physical", "paired", "A" * 24), make("physical", "unpaired", "B" * 24),
                   make("simulated", "paired", "C" * 24)]
        with patch.object(signing, "core", return_value={"devices": devices}):
            actual = list(signing.paired_devices().values())
        self.assertEqual(len(actual), 1)
        self.assertEqual(actual[0]["kind"], "Apple TV")
        self.assertEqual(actual[0]["osVersion"], "27.3")

    def test_profile_matching_uses_exact_bundle(self):
        profile = {"name": "tvOS Team Provisioning Profile: " + signing.BUNDLE, "uuid": "a",
                   "appIdentifier": "XC dev meridian viewer", "teamIdentifier": TEAM,
                   "expirationDate": "2027-01-09T05:35:32.000Z"}
        self.assertEqual(signing.profile_from_device([profile], signing.BUNDLE)["profile"], "A")
        self.assertFalse(signing.profile_from_device([profile], signing.WATCH))
        with self.assertRaises(signing.Problem):
            signing.profile_from_device([profile, dict(profile, teamIdentifier="Z123456789")], signing.BUNDLE)
        rows = [profile, dict(profile, uuid="b", expirationDate="2027-01-10T05:35:32.000Z")]
        first = signing.profile_from_device([profile], signing.BUNDLE)
        for hint in (None, dict(first, expiry=first["expiry"] + 1), dict(first, team="Z123456789")):
            with self.assertRaises(signing.Problem):
                signing.profile_from_device(rows, signing.BUNDLE, hint)

    def test_profile_cache_restored_on_failure_and_after_crash(self):
        p = dict(UUID="OLD", TeamIdentifier=[TEAM], Platform=["tvOS"], IsXcodeManaged=True,
                 ProvisionedDevices=[DEVICE["udid"]], Entitlements={"application-identifier":TEAM + "." + signing.BUNDLE})
        with tempfile.TemporaryDirectory() as folder, patch.object(signing.time, "time", return_value=NOW):
            home = Path(folder)
            cache = home / "Profiles"
            cache.mkdir()
            local = cache / "OLD.mobileprovision"
            other = cache / "OTHER.mobileprovision"
            local.write_bytes(b"original")
            other.write_bytes(b"other")
            with patch.object(signing, "PROFILE_FOLDERS", [cache]), patch.object(signing, "profile_file", return_value=p):
                with signing.request_fresh_profile(home, DEVICE, dict(OLD, expiry=NOW+signing.LEAD+1)):
                    self.assertTrue(local.exists())
                with self.assertRaises(RuntimeError):
                    with signing.request_fresh_profile(home, DEVICE, OLD):
                        self.assertFalse(local.exists())
                        self.assertTrue(other.exists())
                        raise RuntimeError("simulated build failure")
                self.assertEqual(local.read_bytes(), b"original")
                local.rename(home / "Recovery/0/OLD.mobileprovision")
                signing.restore_profiles(home)
                self.assertEqual(local.read_bytes(), b"original")
                with signing.request_fresh_profile(home, DEVICE, OLD):
                    local.write_bytes(b"new file from Xcode")
                self.assertEqual(local.read_bytes(), b"new file from Xcode")
                self.assertEqual(other.read_bytes(), b"other")

    def test_installer_has_no_launch_or_termination_commands(self):
        with patch.object(signing, "core") as core:
            signing.install_app(DEVICE, Path("test.app"))
            core.assert_called_once_with(["device", "install", "app", "test.app"], DEVICE, timeout=150)

    def test_project_copy_excludes_local_account_and_detects_changes(self):
        root = MODULE.parents[3]
        if not (root / "apps/apple/Meridian.xcodeproj").is_dir():
            self.fail("Missing Meridian project")
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            key = signing.snapshot(home, root)
            copy = signing.project_copy(home, key)
            self.assertFalse(list(copy.rglob("xcuserdata")))
            file = copy / "apps/apple/Sources/Meridian.swift"
            file.write_text("unexpected change")
            with self.assertRaises(signing.Problem):
                signing.project_copy(home, key)


if __name__ == "__main__":
    unittest.main()
