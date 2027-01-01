from __future__ import annotations

import base64
import sys
import tempfile
import unittest
from pathlib import Path

WORKER_DIR = Path(__file__).resolve().parents[1] / "worker"
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from contracts import (
    Roi,
    WorkerError,
    compute_roi_pixels,
    extract_detections,
    is_verification_class,
    is_verification_text,
    normalize_metrics,
    parse_ocr_results,
    validate_infer_request,
    validate_roi,
    validate_training_input,
)


def _training_body(
    run_dir: Path,
    *,
    groups: tuple[str, ...] = ("a", "b"),
    val_groups: tuple[str, ...] = ("b",),
    boxes_by_id: dict[str, list[dict[str, float | int]]] | None = None,
    reviewed: bool = True,
    imgsz: int = 640,
    base: str = "scratch",
    previous: str | None = None,
) -> dict:
    images_dir = run_dir / "images"
    images_dir.mkdir(exist_ok=True)
    boxes_by_id = boxes_by_id or {}
    images = []
    for index, group in enumerate(groups):
        sample_id = f"sample{index}"
        (images_dir / f"{sample_id}.jpg").write_bytes(b"\xff\xd8\xff\xd9")
        images.append(
            {
                "id": sample_id,
                "name": f"{sample_id}.jpg",
                "group": group,
                "width": 64,
                "height": 64,
                "reviewed": reviewed,
                "boxes": boxes_by_id.get(
                    sample_id,
                    [{"classId": 0, "x": 0.5, "y": 0.5, "w": 0.25, "h": 0.25}],
                ),
            }
        )
    body = {
        "project": {
            "id": "project1",
            "name": "Project",
            "revision": 1,
            "classes": ["player", "enemy", "verification_required"],
            "images": images,
        },
        "valGroups": list(val_groups),
        "options": {
            "epochs": 3,
            "imgsz": imgsz,
            "batch": 2,
            "device": "cpu",
            "base": base,
        },
    }
    if previous is not None:
        body["previous"] = previous
    return body


class ChallengeDetectionTests(unittest.TestCase):
    def test_verification_keywords_are_detected(self) -> None:
        positives = [
            "请输入验证码",
            "请完成安全验证后继续",
            "人机验证",
            "Verify you are human",
            "I'm not a robot",
            "CAPTCHA required",
            "v e r i f y",
            "Complete the security check",
            "滑动验证",
        ]
        for text in positives:
            with self.subTest(text=text):
                self.assertTrue(is_verification_text(text))

    def test_normal_text_is_not_blocked(self) -> None:
        negatives = [
            "Player 1 connected",
            "Enemy approaching",
            "技能冷却中",
            "Scene loading complete",
        ]
        for text in negatives:
            with self.subTest(text=text):
                self.assertFalse(is_verification_text(text))

    def test_verification_class_names_are_detected(self) -> None:
        positives = [
            "verification_required",
            "verification-required",
            "Verification Required",
            "captcha",
            "验证码",
            "安全验证",
        ]
        for name in positives:
            with self.subTest(name=name):
                self.assertTrue(is_verification_class(name))
        self.assertFalse(is_verification_class("player"))
        self.assertFalse(is_verification_class("text"))


class RoiTests(unittest.TestCase):
    def test_roi_validation_and_pixels(self) -> None:
        roi = validate_roi({"x": 0.5, "y": 0.5, "w": 0.5, "h": 0.5})
        self.assertEqual(roi, Roi(0.5, 0.5, 0.5, 0.5))
        self.assertEqual(compute_roi_pixels((200, 100), roi), (50, 25, 150, 75))
        self.assertEqual(compute_roi_pixels((200, 100), None), (0, 0, 200, 100))

    def test_roi_rejects_invalid_shapes(self) -> None:
        invalid_values = [
            {"x": 0.5, "y": 0.5, "w": 0, "h": 0.2},
            {"x": 0.9, "y": 0.5, "w": 0.5, "h": 0.2},
            {"x": "0.5", "y": 0.5, "w": 0.2, "h": 0.2},
            {"x": 0.5, "y": 0.5, "w": float("nan"), "h": 0.2},
        ]
        for value in invalid_values:
            with self.subTest(value=value):
                with self.assertRaises(WorkerError):
                    validate_roi(value)

    def test_roi_edge_tolerance_matches_server(self) -> None:
        roi = validate_roi({"x": 0.95005, "y": 0.5, "w": 0.1, "h": 0.2})
        self.assertIsNotNone(roi)
        self.assertAlmostEqual(roi.x + roi.w / 2, 1.0)


class DetectionParsingTests(unittest.TestCase):
    def test_extract_detections_filters_and_normalizes(self) -> None:
        candidates = [
            [0.0, 0.5, 0.25, 0.5, 0.5, 0.9],
            [0.0, 0.5, 0.5, 0.2, 0.2, 0.2],
        ]
        detections, challenge = extract_detections(
            candidates,
            ("player", "verification_required"),
            confidence=0.5,
        )
        self.assertFalse(challenge)
        self.assertEqual(len(detections), 1)
        self.assertEqual(detections[0]["classId"], 0)
        self.assertAlmostEqual(detections[0]["x"], 0.5)
        self.assertAlmostEqual(detections[0]["y"], 0.25)
        self.assertAlmostEqual(detections[0]["w"], 0.5)
        self.assertAlmostEqual(detections[0]["h"], 0.5)
        self.assertAlmostEqual(detections[0]["confidence"], 0.9)

    def test_verification_class_blocks_even_above_requested_confidence(self) -> None:
        candidates = [
            [0.0, 0.5, 0.5, 0.2, 0.2, 0.95],
            [1.0, 0.5, 0.5, 0.2, 0.2, 0.12],
        ]
        detections, challenge = extract_detections(
            candidates,
            ("player", "verification_required"),
            confidence=0.9,
        )
        self.assertTrue(challenge)
        self.assertEqual(detections, [])

    def test_ocr_results_map_roi_to_full_image(self) -> None:
        items = [
            [
                [[10, 10], [40, 10], [40, 30], [10, 30]],
                "Hello",
                0.9,
            ],
            [
                [[0, 0], [5, 0], [5, 5], [0, 5]],
                "low",
                0.2,
            ],
        ]
        texts, challenge = parse_ocr_results(
            items,
            image_size=(200, 100),
            roi_pixels=(50, 25, 150, 75),
            confidence=0.5,
        )
        self.assertFalse(challenge)
        self.assertEqual(len(texts), 1)
        self.assertEqual(texts[0]["text"], "Hello")
        self.assertAlmostEqual(texts[0]["x"], 0.375)
        self.assertAlmostEqual(texts[0]["y"], 0.45)
        self.assertAlmostEqual(texts[0]["w"], 0.15)
        self.assertAlmostEqual(texts[0]["h"], 0.2)
        self.assertAlmostEqual(texts[0]["confidence"], 0.9)

    def test_ocr_challenge_clears_all_text(self) -> None:
        items = [
            [[[0, 0], [50, 0], [50, 20], [0, 20]], "Hello", 0.9],
            [[[0, 30], [80, 30], [80, 50], [0, 50]], "请完成安全验证", 0.4],
        ]
        texts, challenge = parse_ocr_results(
            items,
            image_size=(100, 100),
            roi_pixels=(0, 0, 100, 100),
            confidence=0.95,
        )
        self.assertTrue(challenge)
        self.assertEqual(texts, [])

    def test_ocr_control_characters_are_normalized(self) -> None:
        items = [
            [
                [[0, 0], [50, 0], [50, 20], [0, 20]],
                "Hello\nWorld\x00",
                0.9,
            ]
        ]
        texts, challenge = parse_ocr_results(
            items,
            image_size=(100, 100),
            roi_pixels=(0, 0, 100, 100),
            confidence=0.5,
        )
        self.assertFalse(challenge)
        self.assertEqual(texts[0]["text"], "Hello World")
        self.assertFalse(any(ord(char) < 32 for char in texts[0]["text"]))

    def test_metrics_mapping(self) -> None:
        metrics = normalize_metrics(
            {
                "metrics/precision(B)": 0.61,
                "metrics/recall(B)": 0.72,
                "metrics/mAP50(B)": 0.81,
                "metrics/mAP50-95(B)": 0.51,
                "fitness": 0.52,
            }
        )
        self.assertEqual(
            metrics,
            {
                "map50": 0.81,
                "map5095": 0.51,
                "precision": 0.61,
                "recall": 0.72,
            },
        )


class InferRequestValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.jpeg_path = self.root / "frame.jpg"
        self.jpeg_bytes = b"\xff\xd8\xff\xd9"
        self.jpeg_path.write_bytes(self.jpeg_bytes)
        self.model_path = self.root / "model.pt"
        self.model_path.write_bytes(b"model")

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_accepts_image_and_frame_requests(self) -> None:
        request = validate_infer_request(
            {
                "model": str(self.model_path),
                "classes": ["player", "enemy"],
                "image": str(self.jpeg_path),
                "ocr": False,
                "confidence": 0.3,
            }
        )
        self.assertEqual(request.model, self.model_path.resolve())
        self.assertEqual(request.image, self.jpeg_path.resolve())
        self.assertFalse(request.ocr)

        frame = base64.b64encode(self.jpeg_bytes).decode("ascii")
        request = validate_infer_request(
            {
                "classes": [],
                "frame": frame,
                "ocr": True,
                "confidence": 0.5,
                "roi": {"x": 0.5, "y": 0.5, "w": 0.5, "h": 0.5},
            }
        )
        self.assertEqual(request.frame_bytes, self.jpeg_bytes)
        self.assertIsNone(request.model)
        self.assertTrue(request.ocr)

    def test_rejects_invalid_inputs(self) -> None:
        frame = base64.b64encode(self.jpeg_bytes).decode("ascii")
        base_request = {
            "classes": [],
            "frame": frame,
            "ocr": True,
            "confidence": 0.5,
        }
        invalid_cases = [
            {**base_request, "frame": "data:image/jpeg;base64," + frame},
            {**base_request, "frame": "not-base64!"},
            {
                **base_request,
                "frame": base64.b64encode(b"\x89PNG\r\n\x1a\n").decode("ascii"),
            },
            {**base_request, "image": str(self.jpeg_path)},
            {**base_request, "classes": ["player"], "model": None, "ocr": False},
            {**base_request, "confidence": 1.5},
            {**base_request, "ocr": "yes"},
            {**base_request, "model": "relative.pt"},
        ]
        for payload in invalid_cases:
            with self.subTest(payload=str(payload)[:120]):
                with self.assertRaises(WorkerError):
                    validate_infer_request(payload)


class TrainingValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.run_dir = Path(self.temp_dir.name).resolve()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_valid_training_input(self) -> None:
        body = _training_body(self.run_dir)
        config = validate_training_input(body, self.run_dir)
        self.assertEqual(config.classes, ("player", "enemy", "verification_required"))
        self.assertEqual(len(config.train_samples), 1)
        self.assertEqual(len(config.val_samples), 1)
        self.assertIsNone(config.weights_path)

    def test_rejects_unreviewed_and_mismatched_split(self) -> None:
        body = _training_body(self.run_dir, reviewed=False)
        with self.assertRaisesRegex(WorkerError, "未审核"):
            validate_training_input(body, self.run_dir)

        body = _training_body(self.run_dir, val_groups=("a",))
        with self.assertRaisesRegex(WorkerError, "valGroups"):
            validate_training_input(body, self.run_dir)

    def test_rejects_missing_train_target_and_invalid_options(self) -> None:
        body = _training_body(
            self.run_dir,
            boxes_by_id={"sample0": [], "sample1": []},
        )
        with self.assertRaisesRegex(WorkerError, "目标框"):
            validate_training_input(body, self.run_dir)

        body = _training_body(self.run_dir, imgsz=129)
        with self.assertRaisesRegex(WorkerError, "32"):
            validate_training_input(body, self.run_dir)

    def test_rejects_path_traversal_and_both_image_suffixes(self) -> None:
        body = _training_body(self.run_dir)
        body["project"]["images"][0]["id"] = "../outside"
        with self.assertRaises(WorkerError):
            validate_training_input(body, self.run_dir)

        body = _training_body(self.run_dir)
        png_path = self.run_dir / "images" / "sample0.png"
        png_path.write_bytes(b"\x89PNG\r\n\x1a\n")
        with self.assertRaisesRegex(WorkerError, "同时存在"):
            validate_training_input(body, self.run_dir)

    def test_box_edge_tolerance_matches_server(self) -> None:
        body = _training_body(
            self.run_dir,
            boxes_by_id={
                "sample0": [
                    {"classId": 0, "x": 0.95005, "y": 0.5, "w": 0.1, "h": 0.2}
                ]
            },
        )
        config = validate_training_input(body, self.run_dir)
        box = config.train_samples[0].boxes[0]
        self.assertLessEqual(box.x + box.w / 2, 1.0)

    def test_pretrained_and_previous_weight_resolution(self) -> None:
        weights = self.run_dir / "trusted.pt"
        weights.write_bytes(b"weights")
        body = _training_body(self.run_dir, base="pretrained")
        with self.assertRaisesRegex(WorkerError, "MERIDIAN_VISION_WEIGHTS"):
            validate_training_input(body, self.run_dir, weights_env="")
        config = validate_training_input(
            body,
            self.run_dir,
            weights_env=str(weights),
        )
        self.assertEqual(config.weights_path, weights.resolve())

        body = _training_body(self.run_dir, base="previous", previous=str(weights))
        config = validate_training_input(body, self.run_dir)
        self.assertEqual(config.weights_path, weights.resolve())


if __name__ == "__main__":
    unittest.main()
