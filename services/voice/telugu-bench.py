"""Telugu/Tenglish STT benchmark: transcribe the Tenglish samples with a
given whisper size and print the output for manual comparison.

Usage: python telugu-bench.py [small|medium|large-v3]
"""
import os
import sys
import time

from faster_whisper import WhisperModel

SIZE = sys.argv[1] if len(sys.argv) > 1 else "small"
SAMPLES = [
    ("scratch/tenglish-sample.mp3", "naa peru Jastin. I am studying computer networks. Subnetting konchem kashtam ga undi, but I am practising every day."),
    ("scratch/tenglish-question.mp3", "nee per emiti? ee week end ki networking exam unda?"),
]

print(f"[bench] loading whisper {SIZE} (cpu, int8)…", flush=True)
t0 = time.time()
model = WhisperModel(SIZE, device="cpu", compute_type="int8")
print(f"[bench] loaded in {time.time() - t0:.1f}s", flush=True)

root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
for path, reference in SAMPLES:
    full = os.path.join(root, path)
    t0 = time.time()
    segments, info = model.transcribe(full, vad_filter=True)
    text = " ".join(s.text.strip() for s in segments).strip()
    ms = int((time.time() - t0) * 1000)
    print(f"\n--- {os.path.basename(path)} ({info.language}, {ms} ms) ---")
    print(f"heard : {text}")
    print(f"truth : {reference}")
