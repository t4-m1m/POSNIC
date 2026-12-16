#!/usr/bin/env python
"""Offline SamarinaPOS PaddleOCR sidecar.

PP-OCRv5 pipelines cover simplified/traditional Chinese, French, Turkish, Arabic and English product text.
"""
import base64
import contextlib
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
os.environ.setdefault("PADDLE_PDX_CACHE_HOME", str(ROOT / "models"))
os.environ.setdefault("FLAGS_use_mkldnn", "0")
os.environ.setdefault("OMP_NUM_THREADS", "2")

def build_engines():
    from paddleocr import PaddleOCR
    common = {
        "ocr_version": "PP-OCRv5",
        "use_doc_orientation_classify": False,
        "use_doc_unwarping": False,
        "use_textline_orientation": False,
        "device": "cpu",
    }
    # Each model family is bundled at build time; inference never downloads models.
    return [
        PaddleOCR(lang="ch", **common),          # Simplified Chinese + English
        PaddleOCR(lang="chinese_cht", **common), # Traditional Chinese
        PaddleOCR(lang="fr", **common),          # French + Latin product terms
        PaddleOCR(lang="tr", **common),          # Turkish supplier invoices
        PaddleOCR(lang="ar", **common),          # Arabic annotations
    ]

def extract_rows(result):
    payload = getattr(result, "json", None)
    if callable(payload):
        payload = payload()
    if not isinstance(payload, dict):
        return []
    data = payload.get("res", payload)
    texts = data.get("rec_texts") or []
    scores = data.get("rec_scores") or []
    boxes = data.get("rec_polys") or data.get("dt_polys") or []
    rows = []
    for index, value in enumerate(texts):
        value = str(value or "").strip()
        if not value:
            continue
        score = float(scores[index]) if index < len(scores) else 0.0
        box = boxes[index] if index < len(boxes) else []
        try:
            x = min(float(point[0]) for point in box)
            y = min(float(point[1]) for point in box)
        except Exception:
            x, y = 0.0, float(index)
        rows.append({
            "text": value,
            "confidence": round(max(0.0, min(1.0, score)) * 100, 1),
            "x": x,
            "y": y,
        })
    return rows

def predict(engine, image_path):
    rows = []
    for result in engine.predict(str(image_path)):
        rows.extend(extract_rows(result))
    return rows

def prepare():
    from PIL import Image
    with contextlib.redirect_stdout(sys.stderr):
        engines = build_engines()
        with tempfile.TemporaryDirectory() as temp:
            sample = Path(temp) / "warmup.png"
            Image.new("RGB", (640, 160), "white").save(sample)
            for engine in engines:
                predict(engine, sample)
    print("PaddleOCR PP-OCRv5 Chinese, traditional Chinese, French, Turkish and Arabic models prepared.")

def run():
    request = json.load(sys.stdin)
    images = request.get("images") or []
    if not isinstance(images, list) or not images or len(images) > 40:
        raise ValueError("Expected 1 to 40 page images.")
    pages = []
    with contextlib.redirect_stdout(sys.stderr):
        engines = build_engines()
        with tempfile.TemporaryDirectory() as temp:
            for page_index, encoded in enumerate(images):
                raw = base64.b64decode(encoded, validate=True)
                image_path = Path(temp) / ("page-%03d.png" % page_index)
                image_path.write_bytes(raw)
                collected = []
                for engine in engines:
                    collected.extend(predict(engine, image_path))
                unique = {}
                for row in collected:
                    key = " ".join(row["text"].casefold().split())
                    if key not in unique or row["confidence"] > unique[key]["confidence"]:
                        unique[key] = row
                ordered = sorted(unique.values(), key=lambda row: (round(row["y"] / 18), row["x"]))
                pages.append({
                    "text": "\n".join(row["text"] for row in ordered),
                    "lines": [{"text": row["text"], "confidence": row["confidence"], "x": row["x"], "y": row["y"], "page_index": page_index + 1} for row in ordered],
                })
    json.dump({"provider": "PaddleOCR PP-OCRv5 multilingual (Chinese, traditional Chinese, French, Turkish, Arabic)", "pages": pages}, sys.stdout, ensure_ascii=False)

if __name__ == "__main__":
    prepare() if "--prepare" in sys.argv else run()
