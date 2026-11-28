import asyncio
import base64
import binascii
import json
import os
import re
import shutil
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import urljoin, urlparse

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from .config import settings, validate_safe_public_https_url
from .services.cache import cache
from .services.external_clone import run_external_clone
from .services.gpu_models import gpu_registry
from .services.job_queue import job_manager
from .services.storage import storage
from .services.video_renderer import render_full_mp4_job
from .services.vllm_client import llm_router
from .services.voice_dsp import analyze_audio_file, transfer_throat_tone
from training.train_speaker import run_speaker_training

app = FastAPI(
    title=settings.app_name,
    version="2.0.0",
    docs_url="/docs",
    redoc_url="/redoc",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Render-Duration", "X-Render-Engine", "X-Cache-Hit"],
)


def _ext_from_mime(mime: str) -> str:
    lower = (mime or "").lower()
    if "wav" in lower:
        return ".wav"
    if "mp3" in lower or "mpeg" in lower:
        return ".mp3"
    if "mp4" in lower or "m4a" in lower:
        return ".m4a"
    if "ogg" in lower:
        return ".ogg"
    if "png" in lower:
        return ".png"
    if "webp" in lower:
        return ".webp"
    return ".webm"


def _decode_b64(data: str, label: str = "payload") -> bytes:
    try:
        raw = data.split(",", 1)[1] if data.startswith("data:") and "," in data else data
        return base64.b64decode(raw, validate=False)
    except (ValueError, binascii.Error) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid base64 {label}: {exc}") from exc


class AnalyzeVoiceReq(BaseModel):
    audioBase64: str
    mimeType: str = "audio/webm"


class ThroatTransferReq(BaseModel):
    rawUsWavBase64: str
    fingerprint: Dict[str, Any]
    calibration: Dict[str, Any] = Field(default_factory=dict)


class PlanVideoReq(BaseModel):
    topic: str = ""
    script: str = ""
    targetDurationSec: int = 120
    aspectRatio: str = "16:9"
    visualMood: str = "Documentary Editorial"


class ExternalCloneReq(BaseModel):
    rawUsWavBase64: str
    referenceAudioBase64: str
    referenceMimeType: str = "audio/webm"
    endpointUrl: Optional[str] = None
    mode: str = "auto"


class TrainingSample(BaseModel):
    audioBase64: str
    mimeType: str = "audio/webm"


class StartTrainingReq(BaseModel):
    speakerName: str = "Custom Speaker"
    sourceLanguage: str = "auto"
    epochs: int = 24
    samples: List[TrainingSample]


@app.get("/healthz")
@app.get("/api/health")
async def health():
    cache_info = await cache.health()
    return {
        "ok": True,
        "service": "swarreel-python-backend",
        "llmBackend": llm_router.active_llm_backend(),
        "cudaAvailable": gpu_registry.is_cuda_available(),
        "cache": cache_info,
    }


@app.get("/readyz")
async def readiness():
    return {"ready": True, "ffmpeg": shutil.which("ffmpeg") is not None}


@app.post("/api/voice/analyze")
@app.post("/api/python/analyze-voice")
async def analyze_voice(req: AnalyzeVoiceReq):
    cache_key = cache.make_key("analyze", {"len": len(req.audioBase64), "head": req.audioBase64[:96], "tail": req.audioBase64[-96:]})
    cached = await cache.get_json(cache_key)
    if cached is not None:
        return {**cached, "_cacheHit": True}

    with tempfile.TemporaryDirectory(prefix="swarreel_fa_a_") as tmp:
        in_path = os.path.join(tmp, f"input{_ext_from_mime(req.mimeType)}")
        with open(in_path, "wb") as f:
            f.write(_decode_b64(req.audioBase64, "audioBase64"))
        async with job_manager.gpu_sem:
            fp = await asyncio.to_thread(analyze_audio_file, in_path)
        await cache.set_json(cache_key, fp)
        return fp


@app.post("/api/voice/throat-transfer")
@app.post("/api/python/throat-transfer")
async def throat_transfer(req: ThroatTransferReq):
    cache_key = cache.make_key(
        "transfer",
        {
            "wavHash": req.rawUsWavBase64[:64] + req.rawUsWavBase64[-64:],
            "f0": req.fingerprint.get("f0MedianHz"),
            "cal": req.calibration,
        },
    )
    cached = await cache.get_json(cache_key)
    if cached is not None:
        return {**cached, "_cacheHit": True}

    with tempfile.TemporaryDirectory(prefix="swarreel_fa_t_") as tmp:
        tts_path = os.path.join(tmp, "tts.wav")
        out_path = os.path.join(tmp, "matched.wav")
        with open(tts_path, "wb") as f:
            f.write(_decode_b64(req.rawUsWavBase64, "rawUsWavBase64"))

        async with job_manager.gpu_sem:
            meta = await asyncio.to_thread(
                transfer_throat_tone, tts_path, req.fingerprint, req.calibration, out_path
            )
        with open(out_path, "rb") as f:
            matched_b64 = base64.b64encode(f.read()).decode("ascii")
        res = {**meta, "matchedWavBase64": matched_b64}
        await cache.set_json(cache_key, res, ttl_seconds=3600)
        return res


@app.post("/api/voice/external-clone")
async def external_clone(req: ExternalCloneReq):
    target_url = (req.endpointUrl or settings.external_voice_clone_url or "").strip()
    if not target_url:
        raise HTTPException(status_code=400, detail="No external voice-clone URL provided.")
    try:
        safe_url = validate_safe_public_https_url(target_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    with tempfile.TemporaryDirectory(prefix="swarreel_fa_ext_") as tmp:
        src_path = os.path.join(tmp, "source.wav")
        ref_path = os.path.join(tmp, f"ref{_ext_from_mime(req.referenceMimeType)}")
        out_path = os.path.join(tmp, "cloned.wav")
        with open(src_path, "wb") as f:
            f.write(_decode_b64(req.rawUsWavBase64, "rawUsWavBase64"))
        with open(ref_path, "wb") as f:
            f.write(_decode_b64(req.referenceAudioBase64, "referenceAudioBase64"))

        async with job_manager.gpu_sem:
            meta = await asyncio.to_thread(
                run_external_clone,
                src_path,
                ref_path,
                safe_url,
                req.mode,
                out_path,
                lambda u: validate_safe_public_https_url(u),
            )
            matched_fp = await asyncio.to_thread(analyze_audio_file, out_path)
        with open(out_path, "rb") as f:
            matched_b64 = base64.b64encode(f.read()).decode("ascii")
        return {
            "matchedWavBase64": matched_b64,
            "matchedFingerprint": matched_fp,
            "engine": meta.get("engine", "external-neural-clone"),
        }


@app.post("/api/director/plan-video")
async def plan_video(req: PlanVideoReq):
    topic = req.topic.strip()
    script = req.script.strip()
    if not topic and not script:
        raise HTTPException(status_code=400, detail="Please provide a video topic or narration script.")

    clamped_dur = min(max(req.targetDurationSec, 15), 900)
    desired_scenes = min(max(round(clamped_dur / 12), 4), 32)
    script_section = (
        f"Narration Script:\n{script}"
        if script
        else f"Write engaging General American (US) narration lasting ~{clamped_dur}s across {desired_scenes} scenes."
    )
    prompt = f"""Plan a {clamped_dur}-second {req.aspectRatio} video in "{req.visualMood}" style.
Topic: {topic or 'Narrated Story'}
{script_section}
Return JSON object with keys:
- projectTitle (string)
- scenes: array of {desired_scenes} objects with title, durationSec (int 6-25), narrationText, captionText, lowerThirdLabel, visualPrompt, sceneType (cinematic-horizon|kinetic-typography|neural-particles|editorial-split|waveform-stage), cameraMotion (zoom-in|zoom-out|pan-left|pan-right|drift), palette (slate-amber|midnight-cyan|emerald-noir|warm-editorial|crimson-dusk), transition (crossfade|dissolve|wipe)."""

    data = await llm_router.generate_json(
        prompt=prompt,
        system_instruction="You are a cinematic long-form video director. Output strict valid JSON only.",
        cache_namespace="plan_video",
        cache_payload={
            "topic": topic,
            "script": script,
            "dur": clamped_dur,
            "aspect": req.aspectRatio,
            "mood": req.visualMood,
        },
    )
    return data


ALLOWED_STOCK_MEDIA_HOSTS = {
    "upload.wikimedia.org",
    "commons.wikimedia.org",
    "images.pexels.com",
    "videos.pexels.com",
    "api.openverse.org",
}


class TestExternalReq(BaseModel):
    endpointUrl: Optional[str] = None


@app.post("/api/voice/test-external")
async def test_external_endpoint(req: TestExternalReq):
    raw = (req.endpointUrl or settings.external_voice_clone_url or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Please paste an HTTPS Colab or Hugging Face Space URL first.")
    try:
        safe_url = validate_safe_public_https_url(raw)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})

    is_gradio = (".hf.space" in safe_url) or ("gradio_api" in safe_url) or ("/call/" in safe_url)
    p = urlparse(safe_url)
    probe_url = (
        f"{p.scheme}://{p.netloc}/gradio_api/info"
        if is_gradio
        else (f"{p.scheme}://{p.netloc}/docs" if p.path in ("", "/") else safe_url)
    )
    try:
        async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
            resp = await client.get(probe_url, headers={"ngrok-skip-browser-warning": "true", "User-Agent": "SwarReel-Probe/1.0"})
        return {
            "ok": resp.status_code < 500,
            "status": resp.status_code,
            "modeDetected": "gradio" if is_gradio else "rest",
            "message": f"Connected ({'Gradio Space' if is_gradio else 'FastAPI REST'} · HTTP {resp.status_code})" if resp.status_code < 400 else f"Server responded with HTTP {resp.status_code}.",
        }
    except Exception as exc:
        return JSONResponse(status_code=502, content={"ok": False, "error": f"Could not reach endpoint: {exc}"})


@app.post("/api/video/render-mp4-stream")
@app.post("/api/python/render-mp4-stream")
async def render_mp4_stream(request: Request):
    form = await request.form()
    raw_meta = form.get("metadata")
    if not raw_meta or not isinstance(raw_meta, str):
        raise HTTPException(status_code=400, detail="Missing metadata JSON field.")
    project = json.loads(raw_meta)
    scenes = project.get("scenes") or []
    if not scenes:
        raise HTTPException(status_code=400, detail="Project scenes are required.")

    tmp_dir = tempfile.mkdtemp(prefix="swarreel_fa_render_")
    try:
        voice_path = None
        voice_file = form.get("voiceWav")
        if voice_file is not None and hasattr(voice_file, "read"):
            voice_path = os.path.join(tmp_dir, "voice.wav")
            with open(voice_path, "wb") as f:
                f.write(await voice_file.read())

        amb_path = None
        amb_file = form.get("ambientAudio")
        if amb_file is not None and hasattr(amb_file, "read"):
            amb_path = os.path.join(tmp_dir, "ambient.bin")
            with open(amb_path, "wb") as f:
                f.write(await amb_file.read())

        prepared_scenes = []
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=False) as http_client:
            for idx, sc in enumerate(scenes):
                sc_copy = dict(sc)
                up_media = form.get(f"media_{idx}")
                if up_media is not None and hasattr(up_media, "read"):
                    raw_ext = Path(getattr(up_media, "filename", "") or "clip.bin").suffix or ".bin"
                    ext = re.sub(r"[^a-zA-Z0-9.]", "", raw_ext) or ".bin"
                    mpath = os.path.join(tmp_dir, f"upload_{idx}{ext}")
                    with open(mpath, "wb") as mf:
                        mf.write(await up_media.read())
                    sc_copy["mediaPath"] = mpath
                elif sc_copy.get("stockMediaUrl"):
                    safe_stock = validate_safe_public_https_url(
                        str(sc_copy["stockMediaUrl"]), ALLOWED_STOCK_MEDIA_HOSTS
                    )
                    dl = await http_client.get(safe_stock, headers={"User-Agent": "SwarReel-MediaFetcher/1.0"})
                    if dl.is_redirect and dl.headers.get("location"):
                        safe_redir = validate_safe_public_https_url(urljoin(safe_stock, dl.headers["location"]), ALLOWED_STOCK_MEDIA_HOSTS)
                        dl = await http_client.get(safe_redir, headers={"User-Agent": "SwarReel-MediaFetcher/1.0"})
                    if dl.is_success:
                        ct = dl.headers.get("content-type", "image/jpeg")
                        mpath = os.path.join(tmp_dir, f"stock_{idx}{_ext_from_mime(ct)}")
                        with open(mpath, "wb") as sf:
                            sf.write(dl.content)
                        sc_copy["mediaPath"] = mpath
                        sc_copy["mediaType"] = sc_copy.get("mediaType") or "image"
                elif (
                    not sc_copy.get("mediaPath")
                    and gpu_registry.is_cuda_available()
                    and settings.enable_gpu_video_gen
                    and sc_copy.get("visualPrompt")
                ):
                    ai_clip = os.path.join(tmp_dir, f"ai_broll_{idx}.mp4")
                    gen_path = await asyncio.to_thread(
                        gpu_registry.generate_ai_broll_clip,
                        sc_copy["visualPrompt"],
                        ai_clip,
                    )
                    if gen_path:
                        sc_copy["mediaPath"] = gen_path
                        sc_copy["mediaType"] = "video"
                prepared_scenes.append(sc_copy)

        out_mp4 = os.path.join(tmp_dir, "output.mp4")
        async with job_manager.render_sem:
            meta = await asyncio.to_thread(
                render_full_mp4_job,
                {
                    "aspectRatio": project.get("aspectRatio", "16:9"),
                    "showCaptions": project.get("showCaptions", True),
                    "showLowerThirds": project.get("showLowerThirds", True),
                    "ambientBedEnabled": project.get("ambientBedEnabled", True),
                    "ambientVolume": project.get("ambientVolume", 0.14),
                    "voiceWavPath": voice_path,
                    "ambientAudioPath": amb_path,
                    "scenes": prepared_scenes,
                },
                out_mp4,
            )

        storage_uri = await asyncio.to_thread(
            storage.save_file, out_mp4, f"renders/{Path(tmp_dir).name}.mp4"
        )
        return FileResponse(
            out_mp4,
            media_type="video/mp4",
            filename="swarreel-output.mp4",
            headers={
                "X-Render-Duration": str(meta.get("durationSec", 0)),
                "X-Render-Engine": str(meta.get("engine", "python3-ffmpeg")),
                "X-Artifact-URI": storage_uri,
            },
            background=BackgroundTask(shutil.rmtree, tmp_dir, ignore_errors=True),
        )
    except Exception as exc:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/training/jobs")
async def start_training_job(req: StartTrainingReq):
    if not req.samples:
        raise HTTPException(status_code=400, detail="Upload or record at least one sample.")

    # Copy sample bytes into job staging directory
    staging_dir = tempfile.mkdtemp(prefix="swarreel_train_stage_")
    sample_paths: List[str] = []
    try:
        for idx, sample in enumerate(req.samples[:12]):
            p = os.path.join(staging_dir, f"sample_{idx}{_ext_from_mime(sample.mimeType)}")
            with open(p, "wb") as f:
                f.write(_decode_b64(sample.audioBase64, f"samples[{idx}]"))
            sample_paths.append(p)
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    async def _runner(update_cb):
        try:
            await update_cb(30, "Normalizing audio & removing silence...")
            out_dir = os.path.join(staging_dir, "artifacts")
            manifest = await asyncio.to_thread(
                run_speaker_training,
                sample_paths,
                req.speakerName,
                req.sourceLanguage,
                req.epochs,
                out_dir,
            )
            await update_cb(85, "Saving speaker model checkpoint...")
            manifest_uri = await asyncio.to_thread(
                storage.save_bytes,
                json.dumps(manifest, indent=2).encode("utf-8"),
                f"training/{Path(staging_dir).name}/speaker_manifest.json",
            )
            manifest["artifactUri"] = manifest_uri
            if manifest.get("checkpointPath") and os.path.exists(manifest["checkpointPath"]):
                ckpt_uri = await asyncio.to_thread(
                    storage.save_file,
                    manifest["checkpointPath"],
                    f"training/{Path(staging_dir).name}/speaker_adapter.pt",
                )
                manifest["checkpointUri"] = ckpt_uri
            return manifest
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)

    job = await job_manager.submit("speaker-train", _runner, job_manager.train_sem)
    return JSONResponse(status_code=202, content=job)


@app.get("/api/jobs/{job_id}")
async def get_job_status(job_id: str):
    status = await job_manager.get_status(job_id)
    if status is None:
        raise HTTPException(status_code=404, detail="Job not found.")
    return status
