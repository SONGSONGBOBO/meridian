"""Exercise a standalone Vision server with local, reviewed JPEGs. Never connect to a live instance."""

from __future__ import annotations

import argparse
import base64
import ctypes as ct
import http.client
import io
import json
import math
import os
import queue
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlencode

import psutil
from PIL import Image


class DedicatedMemory:
    """Windows PDH per-process dedicated GPU bytes. Unsupported counters stay null."""

    class Sample(ct.Structure):
        _fields_ = [
            ("name", ct.c_wchar_p),
            ("status", ct.c_uint32),
            ("value", ct.c_int64),
        ]

    def __init__(self):
        self.query = ct.c_void_p()
        self.counter = ct.c_void_p()
        self.ready = False
        if os.name == "nt":
            self.pdh = ct.WinDLL("pdh.dll")
            if not self.pdh.PdhOpenQueryW(None, 0, ct.byref(self.query)):
                self.ready = not self.pdh.PdhAddEnglishCounterW(
                    self.query,
                    r"\GPU Process Memory(*)\Dedicated Usage",
                    0,
                    ct.byref(self.counter),
                )

    def read(self, pids):
        if not self.ready or self.pdh.PdhCollectQueryData(self.query):
            return None
        size, count = ct.c_uint32(), ct.c_uint32()
        self.pdh.PdhGetFormattedCounterArrayW(
            self.counter, 0x400, ct.byref(size), ct.byref(count), None
        )
        if not 0 < size.value < 16 * 1024**2:
            return None
        buf = ct.create_string_buffer(size.value)
        if self.pdh.PdhGetFormattedCounterArrayW(
            self.counter, 0x400, ct.byref(size), ct.byref(count), buf
        ):
            return None
        values = ct.cast(buf, ct.POINTER(self.Sample))
        prefixes = tuple(f"pid_{p}_" for p in pids)
        samples = [
            values[i].value
            for i in range(count.value)
            if values[i].status < 2 and values[i].name.startswith(prefixes)
        ]
        return sum(samples) if samples else None

    def close(self):
        if self.query.value:
            self.pdh.PdhCloseQuery(self.query)


def snapshot(proc, gpu):
    rss = private = handles = cpu = read = write = 0
    pids = []
    for process in [proc] + proc.children(recursive=True):
        try:
            with process.oneshot():
                mem = process.memory_info()
                pids.append(process.pid)
                rss += mem.rss
                private += getattr(mem, "private", mem.rss)
                handles += (
                    process.num_handles() if os.name == "nt" else process.num_fds()
                )
                usage = process.cpu_times()
                cpu += usage.user + usage.system
                counters = process.io_counters()
                read += counters.read_bytes
                write += counters.write_bytes
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    dedicated = gpu.read(pids)
    return {
        "rssMiB": round(rss / 1048576, 2),
        "privateMiB": round(private / 1048576, 2),
        "gpuMiB": None if dedicated is None else round(dedicated / 1048576, 2),
        "handles": handles,
        "cpuSeconds": round(cpu, 3),
        "readBytes": read,
        "writeBytes": write,
        "processes": len(pids),
    }


def prepare(source, dest, requested, width):
    job = json.loads((source / "job.json").read_bytes())
    project = source.parent.parent
    if source.parent.name != "runs" or project.parent.parent.name != "vision-v1":
        raise ValueError(
            "Expected the runs/<job id> directory of a standalone Vision project"
        )
    if (
        job["id"] != source.name
        or job["projectId"] != project.name
        or job["status"] != "succeeded"
    ):
        raise ValueError("Expected a successful model belonging to this project")
    info = json.loads((project / "project.json").read_bytes())
    for part in (project.name, project.parent.name, source.name):
        if not re.fullmatch("[a-f0-9]{32}", part):
            raise ValueError("Invalid project or job id")
    frames = []
    for sample in info["images"]:
        if not sample["reviewed"] or not re.fullmatch("[a-f0-9]{32}", sample["id"]):
            continue
        path = project / "images" / (sample["id"] + ".jpg")
        if not path.is_file() or path.is_symlink():
            continue
        with Image.open(path) as decoded:
            img = decoded.convert("RGB")
            img = img.resize((width, max(1, round(width * img.height / img.width))))
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=85)
        frames.append(buf.getvalue())
        if len(frames) == 24:
            break
    if not frames:
        raise ValueError("Benchmark requires reviewed JPEG samples")
    target = dest / "vision-v1" / project.parent.name / project.name
    run = target / "runs" / source.name
    run.mkdir(parents=True)
    (target / "images").mkdir()
    info["images"] = []
    (target / "project.json").write_text(json.dumps(info), encoding="utf-8")
    names = ["job.json"]
    if requested == "burn":
        names += ["best.bpk"]
    else:
        names += ["best.onnx", "best.onnx.json"]
    for name in names:
        if (source / name).is_symlink():
            raise ValueError("Model assets cannot be links")
        shutil.copyfile(source / name, run / name)
    return frames, project.name


def percentile(values, fraction):
    return (
        round(sorted(values)[max(0, math.ceil(len(values) * fraction) - 1)], 2)
        if values
        else None
    )


def paired_requests(request, endpoint, model, backend, frames):
    """Alternate order within each pair. Excludes capture and client encoding."""
    options = {"modelId": model, "backend": backend, "ocr": False, "confidence": 0.3}
    query = urlencode({"options": json.dumps(options, separators=(",", ":"))})
    batches = [
        (
            (
                endpoint,
                json.dumps(
                    {**options, "frame": base64.b64encode(frame).decode("ascii")},
                    separators=(",", ":"),
                ).encode(),
                "application/json",
            ),
            (endpoint + "/frame?" + query, frame, "image/jpeg"),
        )
        for frame in frames
    ]
    times = [[], []]
    count = len(frames) * 5
    for i in range(-8, count):
        result = []
        for method in [0, 1] if i % 2 == 0 else [1, 0]:
            args = batches[i % len(frames)][method]
            before = time.perf_counter()
            observation = request(*args)
            elapsed = (time.perf_counter() - before) * 1000
            if observation["backend"] != backend or observation["blocked"]:
                raise RuntimeError("Unexpected backend or manual takeover, stopping")
            observation.pop("latencyMs", None)
            result.append(observation)
            if i >= 0:
                times[method].append(elapsed)
        if result[0] != result[1]:
            raise RuntimeError(f"Results for paired frame {i} differ")
    for method, name in enumerate(("json", "jpeg")):
        print(
            json.dumps(
                {
                    "type": "paired",
                    "transport": name,
                    "count": count,
                    "meanBodyBytes": round(
                        sum(len(batch[method][1]) for batch in batches) / len(batches)
                    ),
                    "p50": percentile(times[method], 0.5),
                    "p95": percentile(times[method], 0.95),
                }
            ),
            flush=True,
        )


def frame_endpoint(route, options):
    return (
        route
        + "infer/frame?"
        + urlencode({"options": json.dumps(options, separators=(",", ":"))})
    )


def parse_phase(phase):
    kind, seconds, fps, *extra = phase.split(":")
    dual = kind == "split"
    if kind not in ("detect", "ocr", "roi", "static", "idle", "split") or len(
        extra
    ) != int(dual):
        raise ValueError(f"Invalid phase: {phase}")
    seconds, fps = float(seconds), float(fps)
    text_hz = float(extra[0]) if dual else None
    if not (0 < seconds <= 86400 and 0 < fps <= 30):
        raise ValueError(f"Invalid phase: {phase}")
    if dual and not (0.5 <= text_hz <= min(4, fps) and fps <= 12):
        raise ValueError(
            "split requires 0.5 <= OCR rate <= min(4, detection rate) and detection <= 12"
        )
    return kind, seconds, fps, text_hz


def exercise_phase(args, phase, route, request, frames, metrics, start):
    """Reproduce HTTP load with at most one detection and one text request.

    In split mode the next available checked frame at each OCR deadline is
    used. The browser additionally keeps the latest frame for a static window.
    """
    kind, seconds, fps, text_hz = phase
    options = {
        "modelId": args.run.name,
        "ocr": kind in ("ocr", "roi"),
        "confidence": 0.3,
        "backend": args.backend,
    }
    if kind == "roi":
        options["roi"] = {"x": 0.5, "y": 0.125, "w": 1, "h": 0.25}
    endpoint = frame_endpoint(route, options) if args.binary else route + "infer"
    tasks = [
        frame
        if args.binary
        else json.dumps(
            {**options, "frame": base64.b64encode(frame).decode("ascii")},
            separators=(",", ":"),
        ).encode()
        for frame in frames
    ]
    text_route = frame_endpoint(
        route, {"backend": "onnx", "ocr": True, "confidence": 0.3}
    )

    def recognize_text(jpeg):
        first = time.perf_counter()
        result = request(text_route, jpeg, text=True)
        elapsed = (time.perf_counter() - first) * 1000
        if result["blocked"] or result["backend"] != "onnx" or result["detections"]:
            raise RuntimeError("Unexpected OCR response or manual takeover, stopping")
        return elapsed, len(result["texts"])

    times, text_times = [], []
    count = hits = texts = text_count = 0
    pending = None
    clock = tick = text_due = previous = time.perf_counter()
    with ThreadPoolExecutor(max_workers=1) as worker:
        while True:
            now = time.perf_counter()
            done = now - clock >= seconds
            if pending is not None and (pending.done() or done):
                duration, found = pending.result()
                pending = None
                text_count += 1
                texts += found
                text_times.append(duration)
            if now - previous >= args.interval or done:
                extra = {}
                if text_hz is not None:
                    extra = {
                        "textCount": text_count,
                        "textFps": round(len(text_times) / (now - previous), 2),
                        "textP50": percentile(text_times, 0.5),
                        "textP95": percentile(text_times, 0.95),
                        "textMax": percentile(text_times, 1),
                    }
                print(
                    json.dumps(
                        {
                            "type": "interval",
                            "phase": kind,
                            "second": round(now - start, 1),
                            "count": count,
                            "fps": round(len(times) / (now - previous), 2),
                            "p50": percentile(times, 0.5),
                            "p95": percentile(times, 0.95),
                            "maximum": percentile(times, 1),
                            "hits": hits,
                            "texts": texts,
                            **extra,
                            **metrics(),
                        }
                    ),
                    flush=True,
                )
                times.clear()
                text_times.clear()
                previous = now
            if done:
                break
            if kind == "idle":
                time.sleep(min(1, seconds - (now - clock)))
                continue
            if now < tick:
                time.sleep(min(tick - now, seconds - (now - clock)))
                continue
            sent = time.perf_counter()
            tick = sent + 1 / fps
            task = tasks[0 if kind == "static" else count % len(tasks)]
            result = request(endpoint, task)
            received = time.perf_counter()
            duration = (received - sent) * 1000
            if result["blocked"] or result["backend"] != args.backend:
                raise RuntimeError("Unexpected backend or manual takeover, stopping")
            count += 1
            hits += len(result["detections"])
            texts += len(result["texts"])
            times.append(duration)
            if count == 1:
                print(
                    json.dumps(
                        {
                            "type": "first",
                            "phase": kind,
                            "provider": result.get("provider"),
                            "ms": round(duration, 2),
                            "serverMs": result["latencyMs"],
                        }
                    ),
                    flush=True,
                )
            if text_hz is not None and pending is None and received >= text_due:
                # The OCR deadline is independent of detection latency. Only a
                # frame already accepted by the detector can start text work.
                pending = worker.submit(recognize_text, task)
                text_due = sent + 1 / text_hz


def probe(args, work):
    data = work / "data"
    frames, project = prepare(args.run, data, args.backend, args.width)
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("MERIDIAN_")}
    token = secrets.token_hex(32)
    env.update(
        MERIDIAN_TOKEN=token, MERIDIAN_VISION_EP=args.ep, TEMP=str(work), TMP=str(work)
    )
    if args.ocr_ep:
        env["MERIDIAN_VISION_OCR_EP"] = args.ocr_ep
    if args.runtime:
        env.update(
            MERIDIAN_VISION_ORT_DLL=str(args.runtime / "onnxruntime.dll"),
            MERIDIAN_VISION_OCR_DIR=str(args.runtime / "ocr"),
            MERIDIAN_VISION_BURN=str(args.runtime / "meridian-vision-burn.exe"),
        )
    gpu = DedicatedMemory()
    server = subprocess.Popen(
        [
            str(args.server),
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--data-dir",
            str(data),
        ],
        cwd=work,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    proc = psutil.Process(server.pid)
    address = queue.Queue(maxsize=1)

    def drain():
        announced = False
        for line in server.stdout:
            if not announced and (
                match := re.search(rb"http://127\.0\.0\.1:(\d+)", line)
            ):
                address.put(int(match[1]))
                announced = True

    threading.Thread(target=drain, daemon=True).start()
    conn = text_conn = None
    try:
        port = address.get(timeout=20)
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=200)
        text_conn = http.client.HTTPConnection("127.0.0.1", port, timeout=200)
        headers = {
            "Content-Type": "image/jpeg" if args.binary else "application/json",
            "Authorization": "Bearer " + token,
        }

        def request(route, payload=None, content_type=None, *, text=False):
            client = text_conn if text else conn
            client.request(
                "GET" if payload is None else "POST",
                "/api/" + route,
                payload,
                headers
                if not content_type
                else {**headers, "Content-Type": content_type},
            )
            response = client.getresponse()
            raw = response.read()
            if response.status != 200:
                raise RuntimeError(
                    f"{route} returned HTTP {response.status}: {raw[:250]!r}"
                )
            return json.loads(raw)

        system = request("system")
        if not system.get("visionStandalone"):
            raise RuntimeError("Only standalone servers are supported")
        headers["X-Meridian-Workspace"] = system["workspaceId"]
        route = f"vision/projects/{project}/"
        if args.compare_transport:
            paired_requests(
                request, route + "infer", args.run.name, args.backend, frames
            )
            return
        if args.warmup:
            warmup = request(
                route + "warmup",
                json.dumps(
                    {
                        "modelId": args.run.name,
                        "ocr": any(p[0] in ("split", "ocr", "roi") for p in args.phase),
                    }
                ).encode(),
                "application/json",
            )
            print(json.dumps({"type": "warmup", **warmup}), flush=True)
        start = time.perf_counter()
        print(
            json.dumps(
                dict(
                    type="start",
                    samples=len(frames),
                    width=args.width,
                    pid=server.pid,
                    backend=args.backend,
                    ep=args.ep,
                    ocrEp=args.ocr_ep or args.ep,
                    transport="jpeg" if args.binary else "json",
                    **snapshot(proc, gpu),
                )
            ),
            flush=True,
        )
        for phase in args.phase:
            exercise_phase(
                args, phase, route, request, frames, lambda: snapshot(proc, gpu), start
            )
    finally:
        if text_conn:
            text_conn.close()
        if conn:
            conn.close()
        gpu.close()
        if server.poll() is None:
            server.terminate()
        server.wait(timeout=10)
        server.stdout.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--server", type=Path, required=True, help="Trusted standalone executable"
    )
    parser.add_argument(
        "--run", type=Path, required=True, help="Successful run directory"
    )
    parser.add_argument(
        "--runtime", type=Path, help="Override the adjacent vision-runtime directory"
    )
    parser.add_argument("--ep", default="directml", choices=["cpu", "directml", "cuda"])
    parser.add_argument(
        "--ocr-ep", choices=["cpu", "directml", "cuda"], help="Override only native OCR"
    )
    parser.add_argument("--backend", default="onnx", choices=["onnx", "burn"])
    parser.add_argument(
        "--binary", action="store_true", help="Use the JPEG endpoint for video frames"
    )
    parser.add_argument(
        "--compare-transport",
        action="store_true",
        help="Only compare warmed JSON and JPEG requests on identical frames",
    )
    parser.add_argument(
        "--phase",
        action="append",
        help="Repeatable KIND:SECONDS:FPS (detect/ocr/roi/static/idle) or split:SECONDS:DETECTION_FPS:OCR_FPS",
    )
    parser.add_argument(
        "--interval", type=int, default=10, help="Report interval in seconds (1-300)"
    )
    parser.add_argument(
        "--warmup", action="store_true", help="Preload the engines before sampling"
    )
    parser.add_argument("--width", type=int, choices=[640, 960, 1280], default=1280)
    args = parser.parse_args()
    if args.compare_transport and (args.binary or args.phase or args.warmup):
        parser.error(
            "--compare-transport cannot be combined with --binary, --warmup or --phase"
        )
    for key in ("server", "run", "runtime"):
        if val := getattr(args, key):
            setattr(args, key, val.resolve(strict=True))
    if not args.phase:
        args.phase = [
            "detect:90:12",
            "ocr:80:4",
            "roi:50:4",
            "detect:200:12",
            "idle:195:1",
            "detect:15:12",
        ]
    if not 1 <= args.interval <= 300:
        parser.error("--interval must be between 1 and 300 seconds")
    try:
        args.phase = [parse_phase(spec) for spec in args.phase]
    except ValueError as error:
        parser.error(str(error))
    if not args.binary and any(p[0] == "split" for p in args.phase):
        parser.error("split requires --binary")
    with tempfile.TemporaryDirectory(prefix="meridian-vision-benchmark-") as scratch:
        probe(args, Path(scratch))
