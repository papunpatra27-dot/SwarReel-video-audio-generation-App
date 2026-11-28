import asyncio
import base64
import math
import struct
import sys
import wave
from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import validate_safe_public_https_url  # noqa: E402
from app.main import app  # noqa: E402
from app.services.cache import HybridCache  # noqa: E402


def _make_test_wav_b64(freq_hz: float = 140.0, duration_sec: float = 1.0) -> str:
    sr = 24000
    n = int(sr * duration_sec)
    buf = BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            sample = int(12000 * math.sin(2.0 * math.pi * freq_hz * (i / sr)))
            frames.extend(struct.pack("<h", sample))
        wf.writeframes(bytes(frames))
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_ssrf_blocks_private_addresses():
    with pytest.raises(ValueError):
        validate_safe_public_https_url("http://127.0.0.1:8000")
    with pytest.raises(ValueError):
        validate_safe_public_https_url("https://localhost:8080")
    with pytest.raises(ValueError):
        validate_safe_public_https_url("https://169.254.169.254/latest/meta-data")


def test_hybrid_cache_lru_roundtrip():
    async def _run():
        c = HybridCache(max_local_items=4)
        key = c.make_key("test", {"a": 1})
        await c.set_json(key, {"ok": True})
        assert await c.get_json(key) == {"ok": True}

    asyncio.run(_run())


def test_health_and_readiness_endpoints():
    client = TestClient(app)
    h = client.get("/healthz")
    assert h.status_code == 200
    assert h.json()["ok"] is True

    r = client.get("/readyz")
    assert r.status_code == 200
    assert r.json()["ready"] is True


def test_voice_analyze_and_throat_transfer_endpoints():
    client = TestClient(app)
    wav_b64 = _make_test_wav_b64(142.0, 1.0)

    a_resp = client.post(
        "/api/voice/analyze",
        json={"audioBase64": wav_b64, "mimeType": "audio/wav"},
    )
    assert a_resp.status_code == 200
    fp = a_resp.json()
    assert 135 <= fp["f0MedianHz"] <= 150
    assert len(fp["bandEnergies20"]) == 20

    t_resp = client.post(
        "/api/voice/throat-transfer",
        json={
            "rawUsWavBase64": wav_b64,
            "fingerprint": fp,
            "calibration": {"pitchLockStrength": 90, "throatFormantMatch": 85},
        },
    )
    assert t_resp.status_code == 200
    tr = t_resp.json()
    assert tr["engine"] == "python3-ffmpeg-rubberband-firequalizer"
    assert len(tr["matchedWavBase64"]) > 1000
