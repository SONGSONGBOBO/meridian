from __future__ import annotations

import atexit
import os
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

_CONFIG_DIR: Path | None = None


def _choose_config_dir(preferred: Path | None) -> Path:
    candidates = (
        [preferred]
        if preferred is not None
        else [Path(__file__).resolve().parent / ".yolo-config"]
    )
    for candidate in candidates:
        try:
            if candidate.is_symlink():
                continue
            candidate.mkdir(parents=True, exist_ok=True)
            resolved = candidate.resolve(strict=True)
            if resolved.is_dir() and os.access(resolved, os.W_OK):
                return resolved
        except OSError:
            continue
    created = Path(tempfile.mkdtemp(prefix="meridian-vision-yolo-"))
    atexit.register(shutil.rmtree, created, True)
    return created


def configure_offline_environment(preferred_config_dir: Path | None = None) -> Path:
    global _CONFIG_DIR
    if _CONFIG_DIR is not None:
        return _CONFIG_DIR
    config_dir = _choose_config_dir(preferred_config_dir)
    _CONFIG_DIR = config_dir
    os.environ["YOLO_OFFLINE"] = "1"
    os.environ["YOLO_AUTOINSTALL"] = "false"
    os.environ["YOLO_VERBOSE"] = "false"
    os.environ["YOLO_CONFIG_DIR"] = str(config_dir)
    os.environ["MPLBACKEND"] = "Agg"
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["WANDB_MODE"] = "disabled"
    os.environ.pop("ULTRALYTICS_API_KEY", None)
    return config_dir


def _deny_download(*args: Any, **kwargs: Any) -> None:
    raise RuntimeError("离线模式禁止下载")


def disable_ultralytics_autoinstall() -> None:
    configure_offline_environment()
    try:
        import ultralytics.utils.checks as checks
    except Exception:
        return

    original = getattr(
        checks,
        "_meridian_original_check_requirements",
        None,
    )
    if original is None:
        original = checks.check_requirements
        checks._meridian_original_check_requirements = original

    def offline_check_requirements(*args: Any, **kwargs: Any):
        if len(args) >= 3:
            args = (*args[:2], False, *args[3:])
            kwargs.pop("install", None)
        else:
            kwargs["install"] = False
        return original(*args, **kwargs)

    checks.check_requirements = offline_check_requirements
    for module_name, module in list(sys.modules.items()):
        if not module_name.startswith("ultralytics.") or module is None:
            continue
        if getattr(module, "check_requirements", None) is original:
            try:
                setattr(module, "check_requirements", offline_check_requirements)
            except Exception:
                pass


def lock_ultralytics_offline():
    configure_offline_environment()
    import ultralytics
    import ultralytics.utils as ultralytics_utils

    disabled_settings = {
        "sync": False,
        "api_key": "",
        "clearml": False,
        "comet": False,
        "dvc": False,
        "mlflow": False,
        "raytune": False,
        "tensorboard": False,
        "wandb": False,
        "vscode_msg": False,
        "openvino_msg": False,
    }
    try:
        ultralytics_utils.SETTINGS.update(disabled_settings)
    except Exception:
        for key, value in disabled_settings.items():
            try:
                ultralytics_utils.SETTINGS[key] = value
            except Exception:
                pass
    ultralytics_utils.ONLINE = False
    ultralytics_utils.is_online = lambda: False
    try:
        import ultralytics.utils.checks as checks

        checks.is_online = lambda: False
    except Exception:
        pass
    try:
        from ultralytics.utils import events as events_module

        events_module.events.enabled = False
    except Exception:
        pass
    try:
        from ultralytics.utils import downloads

        downloads.safe_download = _deny_download
        downloads.download = _deny_download
    except Exception:
        pass
    disable_ultralytics_autoinstall()
    return ultralytics
