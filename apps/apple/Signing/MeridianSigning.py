"""Meridian's macOS signing worker. One bounded operation per invocation.

Use Apple's Xcode account, Keychain and CoreDevice. No passwords, network
listeners or background daemons. Manual TV updates can close the installed app.
"""
import argparse
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse

BUNDLE = "dev.meridian.viewer"
WATCH = BUNDLE + ".watchkitapp"
APP = "Meridian Viewer.app"
HOME = Path.home() / "Library/Application Support/Meridian/AppleSigning"
PROFILE_FOLDERS = [Path.home() / path for path in (
    "Library/Developer/Xcode/UserData/Provisioning Profiles",
    "Library/MobileDevice/Provisioning Profiles",
)]
HOUR = 3600
LEAD = 48 * HOUR
RECHECK = 6 * HOUR
RETRY = 15 * 60
QUIET_SECONDS = 12
TARGETS = {"tvOS": "appletvos", "iOS": "iphoneos", "watchOS": "watchos"}


class Problem(Exception):
    """Only short, controlled messages are allowed across the UI boundary."""


class NotStarted(Problem):
    """The local executable could not be started. No request was submitted."""


def require(condition, message):
    if not condition:
        raise Problem(message)


def token(value):
    return hashlib.sha256(value.encode()).hexdigest()[:24]


def timestamp(value):
    if isinstance(value, str):
        value = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return int(value.timestamp())


def atomic_json(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as output:
        json.dump(data, output, ensure_ascii=False)
        output.flush()
        os.fsync(output.fileno())
    os.replace(output.name, path)


def read_json(path):
    if not path.exists():
        return {}
    data = json.loads(path.read_text())
    require(isinstance(data, dict), "签名管理记录损坏，已停止操作。")
    return data


def command(args, timeout=30, error="无法使用 Xcode 命令行工具。", build=False):
    # Never send raw xcodebuild output, device metadata, or signing IDs to the UI.
    env = {k: v for k, v in os.environ.items() if k in
           ("HOME", "USER", "LOGNAME", "TMPDIR", "__CF_USER_TEXT_ENCODING")}
    env.update(PATH="/usr/bin:/bin:/usr/sbin:/sbin", LANG="en_US.UTF-8")
    try:
        process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, env=env)
    except OSError:
        raise NotStarted(error) from None
    # Only failure to spawn is safe to retry. Even a pipe error after spawn
    # can occur after the device has accepted the install.
    with process:
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except (subprocess.TimeoutExpired, OSError):
            process.kill()
            raise Problem(error) from None
    if process.returncode != 0:
        if build:
            report = (stdout + stderr).decode(errors="ignore").lower()
            for words, reason in [
                (("no accounts", "log in", "authentication", "session has expired", "credentials"),
                 "请在 Xcode 的 Apple Accounts 中重新登录，再重试。"),
                (("register", "maximum number of devices", "device limit"),
                 "请检查开发团队的设备注册和数量限制。"),
                (("provision", "signing", "certificate", "development team"),
                 "请在 Xcode 中检查开发团队、证书及自动签名。"),
                (("network", "internet connection", "could not connect"),
                 "暂时无法连接 Apple，请检查 Mac 的网络。"),
            ]:
                if any(word in report for word in words):
                    raise Problem(reason)
        raise Problem(error)
    return stdout


def core(arguments, device=None, timeout=16):
    args = ["/usr/bin/xcrun", "devicectl", *arguments]
    if device:
        args.extend(["--device", device["udid"]])
    args.extend(["--timeout", str(timeout), "--quiet", "--json-output", "-"])
    output = command(args, timeout + 8, "无法读取设备，检查 Xcode 配对、连接和设备解锁状态。")
    try:
        doc = json.loads(output)
        require(doc["info"]["outcome"] == "success", "设备命令未成功。")
        result = doc["result"]
        require(isinstance(result, dict), "无法识别设备返回的数据。")
        if device and result.get("deviceIdentifier"):
            require(result["deviceIdentifier"].lower() in
                    (device["identifier"].lower(), device["udid"].lower()), "设备身份变化，已停止操作。")
        return result
    except (ValueError, TypeError, KeyError, AttributeError):
        raise Problem("Xcode 设备信息不完整，已暂停。") from None


def paired_devices():
    result = core(["list", "devices"])
    devices = {}
    for item in result["devices"]:
        props = item.get("properties", {})
        hw = props.get("hardware") or item.get("hardwareProperties", {})
        link = props.get("connection") or item.get("connectionProperties", {})
        platform = hw.get("platform")
        udid = hw.get("udid", "")
        if (platform not in TARGETS or hw.get("fidelity", hw.get("reality")) != "physical"
                or link.get("pairingState") != "paired" or not re.fullmatch(r"[a-fA-F0-9-]{16,64}", udid)):
            continue
        state = props.get("state") or item.get("deviceProperties", {})
        system = (props.get("software") or state).get("osVersionNumber", "")
        if isinstance(system, dict):
            system = system.get("stringValue", "")
        kind = {"tvOS": "Apple TV", "watchOS": "Apple Watch"}.get(platform, "iPhone")
        if "ipad" in str(hw.get("productFamily", "")).lower() or hw.get("deviceType") == "iPad":
            kind = "iPad"
        identifier = token(udid)
        devices[identifier] = dict(id=identifier, udid=udid, identifier=item.get("identifier", udid),
                                   name=str(state.get("name") or kind)[:72], platform=platform,
                                   model=hw.get("marketingName") or kind, kind=kind, osVersion=system,
                                   online=link.get("state", link.get("tunnelState")) == "connected")
    return devices


def profile_from_device(rows, bundle, preferred=None):
    matches = []
    for row in rows:
        team = row.get("teamIdentifier", "")
        if not re.fullmatch("[A-Z0-9]{10}", team):
            continue
        # CoreDevice may return a portal display name ("XC dev meridian ...")
        # in appIdentifier. Match a full bundle ID, never a substring or wildcard.
        if not (row.get("appIdentifier") in (bundle, team + "." + bundle)
                or row.get("name", "").endswith(": " + bundle)):
            continue
        matches.append(dict(team=team, expiry=timestamp(row["expirationDate"]),
                            profile=row["uuid"].upper()))
    if not matches:
        return {}
    require(len({m["team"] for m in matches}) == 1, "发现多个开发团队的描述文件，请在 Xcode 中确认。")
    if len(matches) == 1:
        return matches[0]
    # Device-wide inventory does not tell us which profile the app uses.
    # Resolve ties only with an exact profile for this installation.
    if preferred:
        for match in matches:
            if all(preferred.get(k) == v for k, v in match.items()):
                return match
    raise Problem("发现多个匹配的描述文件，无法确认应用签名，已暂停。")


def app_status(device, previous=None, acknowledged=None):
    bundle = WATCH if device["platform"] == "watchOS" else BUNDLE
    result = core(["device", "info", "apps", "--bundle-id", bundle, "--include-default-apps"], device)
    apps = [app for app in result["apps"] if app.get("bundleIdentifier") == bundle]
    if not apps:
        return {"installed": False}
    require(len(apps) == 1 and apps[0].get("builtByDeveloper") is True,
            "设备上的应用不是可管理的开发版，已保留现有应用。")
    app = apps[0]
    require(app.get("url"), "无法核实已安装应用的位置。")
    product = Path(urllib.parse.unquote(urllib.parse.urlsplit(app["url"]).path)).name
    require(product == ("Meridian Watch.app" if bundle == WATCH else APP),
            "已安装的应用名称与播放保护规则不匹配，暂不覆盖。")
    status = dict(installed=True, version=str(app.get("version", "")),
                  build=str(app.get("bundleVersion", "")), location=token(app["url"]))
    result = core(["device", "profile", "list", "--type", "provisioning"], device)
    require(not result.get("partialProvisioningProfiles"), "描述文件信息不完整，稍后重试。")
    preferred = None
    if acknowledged and all(status[k] == acknowledged[k] for k in ("version", "build")):
        preferred = acknowledged
    elif previous and all(status[k] == previous.get(k) for k in ("location", "version", "build")):
        preferred = previous
    status.update(profile_from_device(result["provisioningProfiles"], bundle, preferred))
    return status


def process_state(rows, platform="tvOS"):
    # Any running Viewer (including an inactive, paused or suspended one)
    # blocks replacement. Never infer safety from an empty/filtered process list.
    if not isinstance(rows, list) or not rows:
        return "unknown"
    complete = True
    ui = {"tvOS": "pineboard", "iOS": "springboard"}.get(platform)
    launchd = False
    required = {"runningboardd", "backboardd", ui}
    seen = set()
    for row in rows:
        path = row.get("executable") if isinstance(row, dict) else None
        if not isinstance(path, str) or not path:
            complete = False
            continue
        path = urllib.parse.unquote(path).casefold()
        if ("/meridian viewer.app/" in path or "/meridian.app/" in path
                or path.endswith(("/meridian viewer", "/meridian", "/meridian watch"))):
            return "running"
        pid = row.get("processIdentifier")
        if (not path.startswith(("file:///", "/")) or path.endswith("/") or
                type(pid) is not int or pid < 0 or pid in seen):
            complete = False
            continue
        seen.add(pid)
        if pid == 1 and path.endswith("/sbin/launchd"):
            launchd = True
        elif pid > 1:
            required.discard(path.rsplit("/", 1)[-1])
    return "idle" if complete and launchd and not required else "unknown"


def activity(device):
    try:
        result = core(["device", "info", "processes"], device, timeout=10)
        return process_state(result.get("runningProcesses"), device["platform"])
    except Problem:
        return "unknown"


def close_tv_app(device, current):
    """Close only the verified installation selected for a manual TV update."""
    require(device["platform"] == "tvOS", "只能为 Apple TV 手动关闭应用。")
    if not current.get("installed"):
        return
    result = core(["device", "info", "apps", "--bundle-id", BUNDLE, "--include-default-apps"], device)
    apps = [app for app in result["apps"] if app.get("bundleIdentifier") == BUNDLE]
    require(len(apps) == 1 and apps[0].get("builtByDeveloper") is True and
            isinstance(apps[0].get("url"), str) and token(apps[0]["url"]) == current.get("location"),
            "无法确认电视上安装的应用，已停止更新。")
    location = urllib.parse.urlsplit(apps[0]["url"])
    path = urllib.parse.unquote(location.path).rstrip("/")
    require(location.scheme == "file" and not location.netloc and Path(path).name == APP,
            "无法确认电视上的应用路径，已停止更新。")
    result = core(["device", "info", "processes"], device, timeout=10)
    rows = result.get("runningProcesses")
    require(isinstance(rows, list) and process_state(rows, "tvOS") != "unknown",
            "无法确认电视上的进程，已停止更新。")
    executable = path + "/Meridian Viewer"
    matches = [row for row in rows if isinstance(row, dict) and
               urllib.parse.unquote(urllib.parse.urlsplit(str(row.get("executable", ""))).path) == executable]
    require(len(matches) <= 1, "发现多个应用进程，已停止更新。")
    if matches:
        pid = matches[0].get("processIdentifier")
        require(type(pid) is int and pid > 1, "无法确认应用进程，已停止更新。")
        core(["device", "process", "terminate", "--pid", str(pid), "--kill", "--wait"], device, timeout=15)


def profile_file(path):
    return plistlib.loads(command(["/usr/bin/security", "cms", "-D", "-i", str(path)],
                                   error="无法核验描述文件。"))


def check_app(path, device, team, now, companion=False):
    bundle = WATCH if companion else BUNDLE
    platform = "watchOS" if companion else device["platform"]
    require(path.is_dir() and not path.is_symlink(), "没有可安装的签名包。")
    command(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(path)],
            error="代码签名验证失败，已阻止安装。")
    info = plistlib.loads((path / "Info.plist").read_bytes())
    require(info["CFBundleIdentifier"] == bundle and
            TARGETS[platform] in [s.lower() for s in info["CFBundleSupportedPlatforms"]],
            "应用标识或目标平台不匹配。")
    profile = profile_file(path / "embedded.mobileprovision")
    teams = profile["TeamIdentifier"]
    require(len(teams) == 1 and teams[0] == team, "签名团队与设备原授权不一致。")
    entitlements = plistlib.loads(command(
        ["/usr/bin/codesign", "-d", "--entitlements", "-", "--xml", str(path)],
        error="无法读取签名权限。"))
    for values in [entitlements, profile["Entitlements"]]:
        require(values.get("application-identifier") == team + "." + bundle and
                values.get("com.apple.developer.team-identifier") == team and
                values.get("get-task-allow") is True, "只允许匹配的 Meridian 开发签名。")
    require(companion or device["udid"] in profile.get("ProvisionedDevices", []),
            "新描述文件没有包含目标设备，请在 Xcode 中核对注册。")
    expiry = timestamp(profile["ExpirationDate"])
    require(expiry > now, "新描述文件已经过期。")
    result = dict(team=team, profile=profile["UUID"].upper(), expiry=expiry,
                  version=info["CFBundleShortVersionString"], build=info["CFBundleVersion"])
    if not companion and platform == "iOS":
        watch = path / "Watch/Meridian Watch.app"
        child = check_app(watch, device, team, now, True)
        result["watchExpiry"] = child["expiry"]
    return result

def source_files(root):
    # Only include the Viewer, companion, scheme and their local resources.
    # Never bring account settings, xcuserdata, build products or media into it.
    apple = root / "apps/apple"
    project = apple / "Meridian.xcodeproj"
    files = [apple / filename for filename in ("Common.xcconfig", "Viewer.xcconfig", "Watch.xcconfig",
                                                   "Info.plist", "Signing/MeridianSigning.py")]
    files.extend([project / "project.pbxproj", project / "xcshareddata/xcschemes/Meridian.xcscheme",
                  root / "apps/desktop/src-tauri/icons/icon.icns"])
    art = root / "apps/android-tv/app/src/main/res/drawable-nodpi"
    files.extend([art / "fjords.webp", art / "scenes.webp"])
    for folder in ("Sources", "Watch", "Shared", "UITests"):
        for path in sorted((apple / folder).rglob("*")):
            if path.is_file() and path.suffix in (".swift", ".json", ".png", ".strings", ".xcstrings"):
                files.append(path)
    for file in files:
        require(file.is_file() and file.resolve() == file, "工程不完整或包含外部链接，请选择本机 Meridian 工程。")
        yield file.relative_to(root), file


def fingerprint(root):
    digest = hashlib.sha256()
    for relative, file in source_files(root):
        digest.update(str(relative).encode() + b"\0" + hashlib.sha256(file.read_bytes()).digest())
    return digest.hexdigest()


def snapshot(home, root):
    require(root is not None, "请先选择本机的 Meridian 工程。")
    root = root.resolve()
    key = fingerprint(root)
    parent = home.resolve() / "Projects"
    parent.mkdir(parents=True, exist_ok=True)
    target = parent / key
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=parent) as work:
            copy = Path(work) / "project"
            for relative, file in source_files(root):
                destination = copy / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(file, destination)
            require(fingerprint(copy) == key, "工程正在变化，请完成编辑后重试。")
            copy.rename(target)
    require(fingerprint(target) == key, "保存的工程已变化，请重新开启管理。")
    return key


def project_copy(home, key):
    require(re.fullmatch(r"[0-9a-f]{64}", key or ""), "请先保存工程副本。")
    path = home.resolve() / "Projects" / key
    require(path.is_dir() and path.resolve() == path and fingerprint(path) == key,
            "工程副本已变动，请在 Mac 上重新开启自动续签。")
    return path


def configured_team(root, platform):
    if not root or platform not in ("iOS", "tvOS"):
        return None
    # Resolve Xcode's real target settings, including SDK-specific xcconfig
    # overrides. Never infer the team from a Watch, test or unrelated target.
    project = root / "apps/apple/Meridian.xcodeproj"
    settings = command(["/usr/bin/xcodebuild", "-project", str(project), "-scheme", "Meridian",
                        "-configuration", "Debug", "-destination", "generic/platform=" + platform,
                        "-showBuildSettings", "-json"], timeout=60, error="无法读取工程签名设置。")
    teams = set()
    for target in json.loads(settings):
        values = target.get("buildSettings", {})
        team = values.get("DEVELOPMENT_TEAM", "")
        if (target.get("target") == "Meridian" and values.get("PRODUCT_BUNDLE_IDENTIFIER") == BUNDLE
                and values.get("PLATFORM_NAME") == TARGETS[platform] and re.fullmatch("[A-Z0-9]{10}", team)):
            teams.add(team)
    return next(iter(teams)) if len(teams) == 1 else None


def restore_profiles(home):
    # Recovery also runs on the next invocation after a power loss. An updated
    # file written by Xcode at the same path always wins.
    for i, folder in enumerate(PROFILE_FOLDERS):
        for saved in (home / "Recovery" / str(i)).glob("*.mobileprovision"):
            if not saved.is_file() or saved.is_symlink():
                continue
            dest = folder / saved.name
            if folder.is_dir():
                try:
                    os.link(saved, dest)  # Atomic, never overwrite a profile Xcode just issued.
                except FileExistsError:
                    pass
            if dest.is_file() and not dest.is_symlink() and dest.read_bytes() == saved.read_bytes():
                saved.unlink()


@contextlib.contextmanager
def request_fresh_profile(home, device, installed):
    # Xcode normally reuses eligible cached profiles. Temporarily set aside
    # only the exact Xcode-managed profile already verified on this device.
    # No certificate deletion, Keychain access or device profile changes.
    profile_id = installed.get("profile")
    try:
        if profile_id and installed.get("expiry", 0) <= time.time() + LEAD:
            for i, folder in enumerate(PROFILE_FOLDERS):
                for file in folder.glob("*.mobileprovision"):
                    if file.stem.upper() != profile_id or file.is_symlink():
                        continue
                    p = profile_file(file)
                    if (p.get("IsXcodeManaged") is not True or p["UUID"].upper() != profile_id
                            or p["TeamIdentifier"] != [installed["team"]]
                            or device["platform"] not in p["Platform"]
                            or device["udid"] not in p.get("ProvisionedDevices", [])
                            or p["Entitlements"].get("application-identifier") != installed["team"] + "." + BUNDLE):
                        continue
                    saved = home / "Recovery" / str(i) / file.name
                    saved.parent.mkdir(parents=True, exist_ok=True)
                    require(not saved.exists(), "已有待恢复的描述文件，请检查本地 Xcode 缓存。")
                    file.rename(saved)
        yield
    finally:
        restore_profiles(home)


def build_app(home, root, device, team, installed, renew):
    platform = device["platform"]
    require(platform in ("iOS", "tvOS"), "Apple Watch 伴侣应用随 iPhone 构建和分发。")
    require(team and re.fullmatch("[A-Z0-9]{10}", team), "请在 Xcode 设置本机开发团队并安装首个签名版本。")
    require(not installed.get("team") or installed["team"] == team, "目标签名团队已改变，已停止操作。")
    derived = home / "Build" / device["id"]
    destination = "generic/platform=" + platform
    options = ["-allowProvisioningUpdates"]
    if not installed.get("installed"):
        destination = "platform=" + platform + ",id=" + device["udid"]
        options.append("-allowProvisioningDeviceRegistration")
    cmd = ["/usr/bin/xcodebuild", "-project", str(root / "apps/apple/Meridian.xcodeproj"),
           "-scheme", "Meridian", "-configuration", "Debug", "-destination", destination,
           "-destination-timeout", "25", "-derivedDataPath", str(derived), *options,
           "DEVELOPMENT_TEAM=" + team, "CODE_SIGN_STYLE=Automatic", "build"]
    with request_fresh_profile(home, device, installed if renew else {}):
        command(cmd, timeout=600, error="Xcode 构建失败，请打开 Meridian 工程检查签名和 SDK。", build=True)
    product = derived / "Build/Products" / ("Debug-" + TARGETS[platform]) / APP
    candidate = check_app(product, device, team, time.time())
    return product, candidate


def effective_expiry(status):
    # Keep the phone's actual profile date for UUID verification and cache
    # recovery. The embedded companion can shorten the usable lifetime.
    return min(status["expiry"], status.get("watchExpiry", status["expiry"]))


def can_replace(current, candidate, renewal, now):
    require(effective_expiry(candidate) > now, "已准备的签名已过期，请重新构建。")
    if current.get("installed"):
        require(current.get("team") == candidate["team"], "设备的签名团队发生变化，已停止安装。")
        require(current.get("expiry") is not None, "无法核实当前有效期，暂不覆盖。")
        if renewal:
            require(current.get("version") == candidate["version"] and current.get("build") == candidate["build"],
                    "设备版本与工程副本不符，请用当前版本重新开启管理。")
        require(candidate["expiry"] >= current["expiry"], "新签名更早到期，已保留原应用。")
        if "watchExpiry" in current:
            require(candidate.get("watchExpiry", 0) >= current["watchExpiry"],
                    "手表签名更早到期，已保留原应用。")
        if renewal and effective_expiry(candidate) <= effective_expiry(current):
            return False
    else:
        require(not renewal, "未找到原应用，自动续签不会执行首次安装。")
    return True


def quiet(activity_state):
    if activity_state == "running":
        return "Meridian 仍在运行，含暂停或后台驻留。退出应用后再安装。"
    if activity_state != "idle":
        return "无法确认应用已退出，已推迟安装。"
    return None


def install_app(device, app):
    core(["device", "install", "app", str(app)], device, timeout=150)


def identity(status):
    return [status.get(k) for k in ("installed", "team", "location", "version", "build")]


class Manager:
    def __init__(self, home=HOME):
        self.home = home.resolve()
        self.file = self.home / "devices.json"
        self.records = read_json(self.file)
        self.now = lambda: int(time.time())
        self.message = ""

    def save(self):
        atomic_json(self.file, self.records)

    def event(self, record, outcome, message, retry=None):
        record["outcome"] = outcome
        record["message"] = message
        record["lastAction"] = self.now()
        if retry:
            record["next"] = self.now() + retry
        self.message = message
        self.save()

    def probe(self, device, record):
        last = record.get("status", {})
        acknowledged = record["candidate"]["metadata"] if record.get("acknowledged") else None
        status = app_status(device, last, acknowledged)
        if (status.get("installed") and not status.get("team")
                and last.get("team") and status["location"] == last.get("location")
                and status["version"] == last.get("version") and status["build"] == last.get("build")):
            # A transient gap must not erase the known profile or companion deadline.
            require(last["expiry"] <= self.now(), "未能读取当前描述文件，保留上次核验结果。")
            # Some OS versions discard an expired profile. Keep a last verified
            # record only for this exact unchanged installation, flagged as stale.
            status = dict(last, historical=True)
        if ("watchExpiry" in last and identity(status) == identity(last)
                and status.get("profile") == last.get("profile") and status.get("expiry") == last.get("expiry")):
            status["watchExpiry"] = last["watchExpiry"]
        # A partial result must not become a trusted profile on the next poll.
        if not record.get("submitted"):
            record["status"] = status
        record.update(checked=self.now(), activity=activity(device))
        record.pop("issue", None)
        return status

    def enable(self, device, record, root):
        old = record["status"]
        require(device["platform"] != "watchOS" and old.get("installed") and old.get("team")
                and old.get("expiry"), "请先通过 Xcode 安装可验证的 Meridian 开发版。")
        require(not record.get("submitted"), "请先核实上次安装结果。")
        key = snapshot(self.home, root)
        self.clear_stage(record)
        record.update(enabled=True, source=key, authorized=identity(old),
                      next=min(self.now() + RECHECK, max(self.now(), effective_expiry(old) - LEAD)))
        self.event(record, "enabled", "已开启自动续签，使用本次保存的工程副本。")

    def stage_path(self, device):
        return self.home / "Prepared" / device["id"] / APP

    def clear_stage(self, record):
        record.pop("candidate", None)
        path = self.stage_path(record)
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)

    def prepare(self, device, record, root, renewal):
        require(not record.get("submitted"), "请先核实上次安装结果。")
        old = record["status"]
        if renewal:
            require(old.get("installed") and old.get("team") and old.get("expiry"),
                    "没有可核实的签名，请先在 Xcode 安装开发版。")
        team = old.get("team") or configured_team(root, device["platform"])
        if renewal and record.get("enabled"):
            require(identity(old) == record["authorized"], "目标应用已变化，请确认后重新开启管理。")
            source = record["source"]
        else:
            source = snapshot(self.home, root)
        project = project_copy(self.home, source)
        path, new = build_app(self.home, project, device, team, old, renewal)
        if not can_replace(old, new, renewal, self.now()):
            self.event(record, "unchanged", "Xcode 仍在使用原有效期，未覆盖安装。", RECHECK)
            return False
        self.clear_stage(record)
        staged = self.stage_path(device)
        staged.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(path, staged, symlinks=True)
        record["candidate"] = dict(metadata=new, original=identity(old), source=source, renewal=renewal)
        self.event(record, "prepared", "已验证签名包，等待安全安装。", RETRY)
        return True

    def verify_install(self, device, record):
        candidate = record["candidate"]
        new = candidate["metadata"]
        for attempt in range(3):
            if attempt:
                time.sleep(2)
            try:
                status = self.probe(device, record)
                changed = status.get("location") != candidate["original"][2]
                if ((changed or record.get("acknowledged")) and
                        status.get("profile") == new["profile"] and status.get("team") == new["team"]
                        and status.get("expiry") == new["expiry"] and not status.get("historical")
                        and status.get("version") == new["version"] and status.get("build") == new["build"]):
                    if "watchExpiry" in new:
                        status["watchExpiry"] = new["watchExpiry"]
                    record["status"] = status
                    if record.get("enabled"):
                        record.update(authorized=identity(status), source=candidate["source"])
                    record["verified"] = self.now()
                    record.pop("submitted", None)
                    record.pop("acknowledged", None)
                    self.clear_stage(record)
                    until_due = effective_expiry(status) - LEAD - self.now()
                    delay = min(RECHECK, until_due) if until_due > 0 else RETRY
                    self.event(record, "installed", "覆盖安装成功，已核对设备上的签名有效期。", delay)
                    return True
            except Problem:
                continue
        self.event(record, "uncertain", "安装结果尚未核实，暂不重复安装。请连接设备后重新检查，或在核实后清除待安装包。", RETRY)
        return False

    def install(self, device, record, close_tv=False):
        # Both manual and automatic replacement go through the same final gate.
        require("candidate" in record, "尚无已验证的签名包，请先准备签名。")
        if record.get("submitted"):
            return self.verify_install(device, record)
        candidate = record["candidate"]
        updated = candidate["metadata"]
        current = record["status"]
        require(identity(current) == candidate["original"], "目标安装已改变，请重新检查。")
        if not can_replace(current, updated, candidate["renewal"], self.now()):
            self.clear_stage(record)
            self.event(record, "unchanged", "设备已使用相同有效期的签名，未覆盖。", RECHECK)
            return False
        if close_tv:
            close_tv_app(device, current)
        record["activity"] = activity(device)
        blocked = quiet(record["activity"])
        if blocked:
            self.event(record, "waiting", blocked, RETRY)
            return False
        time.sleep(QUIET_SECONDS)
        fresh = app_status(device, current)
        if not fresh.get("team") and current.get("historical") and fresh.get("location") == current.get("location"):
            fresh = dict(fresh, team=current["team"], expiry=current["expiry"], profile=current["profile"])
        require(identity(fresh) == candidate["original"] and fresh.get("profile") == current.get("profile"),
                "等待期间目标安装发生变化，已暂停。")
        path = self.stage_path(device)
        require(path.resolve() == path and check_app(path, device, updated["team"], self.now()) == updated,
                "签名包已变化，已阻止安装。")
        # Final read immediately before the only install command. On a failed
        # read, disconnect or resumed player the staged build remains untouched.
        state = activity(device)
        record["activity"] = state
        blocked = quiet(state)
        if blocked:
            self.event(record, "waiting", blocked, RETRY)
            return False
        if effective_expiry(updated) <= self.now():
            self.clear_stage(record)
            raise Problem("等待期间签名已到期，已清除待安装包，请重新构建。")
        candidate["previousProfile"] = current.get("profile")
        record["submitted"] = True
        record["acknowledged"] = False
        self.save()
        try:
            install_app(device, path)
            record["acknowledged"] = True
            self.save()
        except NotStarted:
            record.pop("submitted", None)
            record.pop("acknowledged", None)
            raise NotStarted("无法启动安装工具，尚未提交安装。请检查 Xcode 后重试。") from None
        except Problem:
            # A lost connection can occur after a successful installation.
            # Verify first. A timeout is never permission to blindly reinstall.
            pass
        return self.verify_install(device, record)

    def tick(self, device, record):
        if not record.get("enabled") or record.get("next", 0) > self.now():
            return
        if record.get("submitted"):
            self.verify_install(device, record)
            return
        current = record["status"]
        if identity(current) != record["authorized"]:
            self.event(record, "changed", "原应用已更换或移除，请重新确认授权。", RECHECK)
            return
        require(current.get("expiry"), "无法核实到期时间。")
        expiry = effective_expiry(current)
        if expiry > self.now() + LEAD:
            record["next"] = min(self.now() + RECHECK, expiry - LEAD)
            return
        candidate = record.get("candidate")
        if candidate:
            deadline = effective_expiry(candidate["metadata"])
            if not candidate.get("renewal") and deadline > self.now():
                # A one-off manual update must not become an automatic install.
                self.event(record, "manual", "手动更新尚未安装，请在管理窗口中处理。", RECHECK)
                return
            if deadline <= max(expiry, self.now()):
                self.clear_stage(record)
                candidate = None
        if not candidate and not self.prepare(device, record, None, True):
            return
        self.install(device, record)

    def discard(self, record):
        # Forgetting an uncertain submission must not authorize a new one.
        self.clear_stage(record)
        if record.pop("submitted", None):
            record["enabled"] = False
            record["status"]["historical"] = True
            record.pop("issue", None)
            message = "已清除待安装包并关闭自动续签。上次安装结果不明，请核实设备后再开启。"
        else:
            message = "已清除本机待安装包。"
        record.pop("acknowledged", None)
        self.event(record, "discarded", message, RECHECK)

    def operate(self, action, device, record, root, close_tv=False):
        if action == "status":
            return
        if action == "enable":
            self.enable(device, record, root)
        elif action == "tick":
            self.tick(device, record)
        elif action == "prepare":
            self.prepare(device, record, root, True)
        elif action == "install":
            self.install(device, record)
        elif action == "update":
            require(not record.get("submitted"), "上次安装结果不明，请先重新检查。")
            if self.prepare(device, record, root, False):
                self.install(device, record, close_tv=close_tv)
        elif action in ("build", "check"):
            team = record["status"].get("team") or configured_team(root, device["platform"])
            require(team, "请在 Xcode 为目标设备设置自动签名和开发团队。")
            if action == "check":
                self.message = "设备已配对，已识别开发团队。"
            else:
                project = project_copy(self.home, snapshot(self.home, root))
                _, new = build_app(self.home, project, device, team, record["status"], False)
                self.message = "构建验证成功，签名到期 " + local_time(effective_expiry(new)) + "。未安装。"

    def run(self, action, target=None, root=None, television=False, close_tv=False):
        require(not close_tv or (action == "update" and television), "只能在手动更新 Apple TV 时关闭应用。")
        if action in ("disable", "discard"):
            # Both operations are local. They must work when a target has
            # disappeared from CoreDevice or its profile list is ambiguous.
            require(target in self.records, "找不到已管理的设备。")
            record = self.records[target]
            if action == "discard":
                require("candidate" in record and record.get("id") == target, "未找到本机待安装包。")
                self.discard(record)
                return
            record["enabled"] = False
            self.event(record, "disabled", "已关闭自动续签。")
            return
        if action == "tick" and not any(r.get("enabled") and r.get("next", 0) <= self.now()
                                        for r in self.records.values()):
            return
        devices = paired_devices()
        if television:
            tvs = [d for d in devices.values() if d["platform"] == "tvOS"
                   and (not target or d["udid"] == target)]
            require(len(tvs) == 1, "请在 Xcode 配对一台电视，多台设备请用 MERIDIAN_TV_ID 指定。")
            target = tvs[0]["id"]
        if target:
            require(target in devices and devices[target]["online"], "目标设备离线，请检查配对和网络。")
        keys = [target] if target else sorted(set(devices) | set(self.records))
        for key in keys:
            device = devices.get(key)
            record = self.records.get(key, {})
            if action == "tick" and (not record.get("enabled") or record.get("next", 0) > self.now()):
                continue
            self.records[key] = record
            if device:
                record.update({k: device[k] for k in ("id", "name", "kind", "osVersion", "platform", "model")})
            record["online"] = bool(device and device["online"])
            record["activity"] = "unknown"
            if not record["online"]:
                record["issue"] = "设备离线，保留上次检查结果。"
                record["next"] = self.now() + RETRY
                continue
            try:
                self.probe(device, record)
                if action == "status" and record.get("submitted"):
                    self.verify_install(device, record)
                else:
                    self.operate(action, device, record, root, close_tv=close_tv)
            except (Problem, OSError, KeyError, ValueError, TypeError) as exc:
                reason = str(exc) if isinstance(exc, Problem) else "设备或签名数据不完整，暂停操作。"
                record["issue"] = reason
                if action != "status":
                    delay = RECHECK if action == "tick" and not isinstance(exc, NotStarted) else RETRY
                    self.event(record, "error", reason, delay)
                    if target:
                        raise Problem(reason) from None
        self.save()

    def report(self):
        public = []
        fields = ("id", "name", "kind", "model", "osVersion", "platform", "online", "activity",
                  "enabled", "checked", "verified", "next", "message", "lastAction", "outcome", "issue")
        for record in self.records.values():
            if not record.get("id"):
                continue
            data = {k: record[k] for k in fields if k in record}
            status = record.get("status", {})
            for key in ("installed", "version", "historical"):
                if key in status:
                    data[key] = status[key]
            if "expiry" in status:
                data["expiry"] = effective_expiry(status)
            candidate = record.get("candidate")
            if candidate:
                data["candidate"] = effective_expiry(candidate["metadata"])
                data["submitted"] = bool(record.get("submitted"))
                if data["submitted"]:
                    data["historical"] = True
            public.append(data)
        public.sort(key=lambda r: (not r.get("enabled", False), not r.get("online", False), r["name"]))
        return {"devices": public, "message": self.message}


def local_time(seconds):
    return dt.datetime.fromtimestamp(seconds).strftime("%Y-%m-%d %H:%M")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["status", "tick", "enable", "disable", "prepare", "install", "discard",
                                           "check", "build", "update"])
    parser.add_argument("--target")
    parser.add_argument("--project", type=Path)
    parser.add_argument("--television", action="store_true")
    parser.add_argument("--close-tv-app", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    error = None
    manager = None
    report = {"devices": [], "message": ""}
    try:
        HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (HOME / "signing.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Problem("已有签名操作进行中，请稍后重试。") from None
            restore_profiles(HOME)
            manager = Manager()
            require(args.action in ("status", "tick") or args.target or args.television, "请指定目标设备。")
            manager.run(args.action, args.target, args.project, args.television, args.close_tv_app)
    except Problem as exc:
        error = str(exc)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, plistlib.InvalidFileException):
        error = "无法核实本地文件或设备信息。请检查 Xcode 和工程路径。"
    if manager:
        report = manager.report()
    if error:
        report["error"] = error
    if args.television:
        print(error or report["message"])
        if args.action == "update" and any(d.get("outcome") in ("waiting", "uncertain") for d in report["devices"]):
            return 2
    else:
        print(json.dumps(report, ensure_ascii=False))
    return 1 if error else 0


if __name__ == "__main__":
    sys.exit(main())
