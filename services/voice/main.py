"""Priya voice service — STT (faster-whisper) + TTS (Pocket TTS, locked voice).

Endpoints (all 127.0.0.1):
  GET  /health          → { status, stt, tts }
  POST /stt             → raw audio bytes (webm/opus or wav) → { text, ms }
  POST /tts {text}      → audio/wav (PCM 16-bit, 24 kHz) — Priya's locked voice
"""
import io
import os
import sys
import time

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
VOICE_FILE = os.path.join(ROOT, "models", "voices", "priya.safetensors")
STT_MODEL_SIZE = os.environ.get("STT_MODEL_SIZE", "small")
STT_LANGUAGE = os.environ.get("STT_LANGUAGE") or None  # auto-detect (Telugu/Tenglish support)

app = FastAPI()
stt_model = None
tts_model = None
voice_state = None


@app.on_event("startup")
def load_models():
    global stt_model, tts_model, voice_state
    from faster_whisper import WhisperModel

    t0 = time.time()
    stt_model = WhisperModel(STT_MODEL_SIZE, device="cpu", compute_type="int8")
    print(f"[voice] STT ready: whisper {STT_MODEL_SIZE} (int8, cpu) in {time.time() - t0:.1f}s", flush=True)

    t0 = time.time()
    from pocket_tts import TTSModel

    tts_model = TTSModel.load_model()
    voice_state = tts_model.get_state_for_audio_prompt(VOICE_FILE)
    print(
        f"[voice] TTS ready: pocket-tts with locked voice {os.path.basename(VOICE_FILE)} in {time.time() - t0:.1f}s",
        flush=True,
    )


@app.get("/health")
def health():
    return {
        "status": "up",
        "stt": f"whisper {STT_MODEL_SIZE}",
        "tts": "pocket-tts (priya.safetensors)",
        "language": STT_LANGUAGE or "auto",
    }


@app.post("/stt")
async def stt(request: Request):
    body = await request.body()
    if not body:
        return JSONResponse({"error": "empty audio body"}, status_code=400)
    import io as _io

    t0 = time.time()
    segments, _info = stt_model.transcribe(_io.BytesIO(body), language=STT_LANGUAGE, vad_filter=True)
    text = " ".join(s.text.strip() for s in segments).strip()
    ms = int((time.time() - t0) * 1000)
    print(f"[voice] stt: {ms} ms → {text[:80]!r}", flush=True)
    return {"text": text, "ms": ms}


@app.post("/tts")
async def tts(request: Request):
    import numpy as np
    import soundfile as sf

    payload = await request.json()
    text = str(payload.get("text", "")).strip()
    if not text:
        return JSONResponse({"error": "text is empty"}, status_code=400)
    text = text[:800]  # keep latency sane for long replies
    t0 = time.time()
    audio = tts_model.generate_audio(voice_state, text, copy_state=True)
    data = audio.squeeze(0).detach().cpu().numpy().astype(np.float32)
    buf = io.BytesIO()
    sf.write(buf, data, tts_model.sample_rate, subtype="PCM_16", format="WAV")
    wav = buf.getvalue()
    ms = int((time.time() - t0) * 1000)
    print(f"[voice] tts: {ms} ms, {len(data) / tts_model.sample_rate:.1f}s audio", flush=True)
    return Response(content=wav, media_type="audio/wav")


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("VOICE_PORT", "8100"))
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
