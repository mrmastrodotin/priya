"""Fixture-only OCR comparison through Priya's actual MarkItDown bridge."""
import argparse
import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

parser = argparse.ArgumentParser()
parser.add_argument("--model", choices=["moondream", "minicpm-v4.6:1b"], required=True)
parser.add_argument("--output", required=True)
args = parser.parse_args()
bridge = Path(__file__).resolve().with_name("convert_document.py")
fixtures = [
    ("simple", ["HELLO PRIYA 42"], ["HELLO", "PRIYA", "42"]),
    ("business", ["Invoice: INV-2026-104", "Revenue: 1450.75 INR", "Refund deadline: 30 days"], ["INV-2026-104", "1450.75", "30"]),
    ("technical", ["IPv4 subnet: 192.168.1.0/26", "Usable hosts: 62", "Dose: 0.5 mg (test data only)"], ["192.168.1.0/26", "62", "0.5", "mg"]),
]

def normalize(text):
    return " ".join(re.findall(r"[a-z0-9]+", text.casefold()))

results = []
with tempfile.TemporaryDirectory(prefix="priya-ocr-compare-") as temporary:
    directory = Path(temporary).resolve()
    font = ImageFont.truetype("C:/Windows/Fonts/arial.ttf", 36)
    for name, lines, values in fixtures:
        image = Image.new("RGB", (1100, 260), "white")
        drawing = ImageDraw.Draw(image)
        for index, line in enumerate(lines):
            drawing.text((35, 25 + index * 65), line, fill="black", font=font)
        file = directory / (name + ".pdf")
        image.save(file, "PDF", resolution=120)
        started = time.monotonic()
        completed = subprocess.run(
            [sys.executable, "-I", str(bridge), str(file), "--ollama-host", "http://127.0.0.1:11434", "--model", args.model],
            shell=False, cwd=str(bridge.parent), capture_output=True, text=True, encoding="utf-8", timeout=180,
        )
        output = completed.stdout
        content = re.sub(r"^\s*(?:#+\s*(?:Page\s+\d+|Description):?|\*?\[(?:Image OCR|End OCR)\]\*?)\s*$", "", output, flags=re.M).strip()
        expected = "\n".join(lines)
        expected_tokens = normalize(expected).split()
        actual_tokens = normalize(content).split()
        # Edit distance penalizes missing text and invented commentary equally.
        row = list(range(len(actual_tokens) + 1))
        for i, token in enumerate(expected_tokens, 1):
            current = [i]
            for j, actual in enumerate(actual_tokens, 1):
                current.append(min(current[-1] + 1, row[j] + 1, row[j - 1] + (token != actual)))
            row = current
        distance = row[-1]
        matched = [value for value in values if normalize(value) in normalize(content)]
        results.append({
            "fixture": name, "model": args.model, "exitCode": completed.returncode,
            "seconds": round(time.monotonic() - started, 2), "expected": expected, "output": output,
            "diagnostics": completed.stderr, "exactNormalized": normalize(content) == normalize(expected),
            "importantValuesMatched": matched, "importantValuesTotal": len(values),
            "wordErrorRate": round(distance / max(1, len(expected_tokens)), 3),
        })
report = {"model": args.model, "fixtures": results,
          "exactPasses": sum(result["exactNormalized"] for result in results),
          "valueMatches": sum(len(result["importantValuesMatched"]) for result in results),
          "valueTotal": sum(result["importantValuesTotal"] for result in results),
          "meanWordErrorRate": round(sum(result["wordErrorRate"] for result in results) / len(results), 3)}
Path(args.output).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps({key: value for key, value in report.items() if key != "fixtures"}, indent=2))
