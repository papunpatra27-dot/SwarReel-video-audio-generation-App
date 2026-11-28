import base64
import json
import os
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid
import wave
from typing import Any, Callable, Dict, List, Optional, Tuple

from .voice_dsp import decode_to_wav_24k


def wav_duration_sec(wav_path: str) -> float:
    with wave.open(wav_path, "rb") as wf:
        frames = wf.getnframes()
        rate = wf.getframerate() or 24000
    return round(frames / rate, 3)


def encode_multipart(
    files: Dict[str, Tuple[str, bytes, str]],
    fields: Optional[Dict[str, str]] = None,
) -> Tuple[bytes, str]:
    boundary = f"----SwarReelBoundary{uuid.uuid4().hex}"
    chunks: List[bytes] = []

    if fields:
        for k, v in fields.items():
            chunks.append(f"--{boundary}\r\n".encode("utf-8"))
            chunks.append(
                f'Content-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode("utf-8")
            )

    for field_name, (filename, data, content_type) in files.items():
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n".encode("utf-8")
        )
        chunks.append(data)
        chunks.append(b"\r\n")

    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def post_rest_clone(
    endpoint_url: str,
    source_wav_path: str,
    reference_wav_path: str,
    tmp_dir: str,
) -> str:
    with open(source_wav_path, "rb") as sf:
        source_bytes = sf.read()
    with open(reference_wav_path, "rb") as rf:
        ref_bytes = rf.read()

    parsed = urllib.parse.urlparse(endpoint_url)
    target_url = (
        endpoint_url.rstrip("/") + "/clone"
        if parsed.path in ("", "/")
        else endpoint_url
    )

    body, content_type = encode_multipart(
        files={
            "source_wav": ("source_us.wav", source_bytes, "audio/wav"),
            "reference_wav": ("reference_throat.wav", ref_bytes, "audio/wav"),
        },
        fields={"diffusion_steps": "25", "auto_f0_adjust": "true", "semi_tone_shift": "0"},
    )
    req = urllib.request.Request(
        target_url,
        data=body,
        method="POST",
        headers={
            "Content-Type": content_type,
            "Accept": "audio/wav, application/json, */*",
            "ngrok-skip-browser-warning": "true",
            "User-Agent": "SwarReel-Bridge/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=150) as resp:
        resp_ct = (resp.headers.get("Content-Type") or "").lower()
        raw = resp.read()

    raw_out = os.path.join(tmp_dir, "rest_out.bin")
    if "application/json" in resp_ct or raw.lstrip().startswith(b"{"):
        payload = json.loads(raw.decode("utf-8"))
        b64 = payload.get("audioBase64") or payload.get("audio_base64") or payload.get("wav_base64") or ""
        if not b64:
            raise RuntimeError(payload.get("error") or "External REST endpoint returned JSON without audioBase64.")
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        with open(raw_out, "wb") as f:
            f.write(base64.b64decode(b64))
    else:
        if len(raw) < 256:
            raise RuntimeError("External REST endpoint returned empty audio.")
        with open(raw_out, "wb") as f:
            f.write(raw)
    return raw_out


def gradio_upload_file(base_url: str, file_path: str, filename: str) -> str:
    with open(file_path, "rb") as f:
        data = f.read()
    body, content_type = encode_multipart(files={"files": (filename, data, "audio/wav")})

    for suffix in ("/gradio_api/upload", "/upload"):
        req = urllib.request.Request(
            base_url.rstrip("/") + suffix,
            data=body,
            method="POST",
            headers={"Content-Type": content_type, "User-Agent": "SwarReel-Bridge/1.0"},
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                uploaded = json.loads(resp.read().decode("utf-8"))
                if isinstance(uploaded, list) and uploaded:
                    return str(uploaded[0])
        except urllib.error.HTTPError as e:
            if e.code == 404:
                continue
            raise
    raise RuntimeError("Could not upload audio files to Gradio Space.")


def post_gradio_clone(
    endpoint_url: str,
    source_wav_path: str,
    reference_wav_path: str,
    tmp_dir: str,
    validate_url: Optional[Callable[[str], str]] = None,
) -> str:
    parsed = urllib.parse.urlparse(endpoint_url)
    base_url = f"{parsed.scheme}://{parsed.netloc}"

    src_remote = gradio_upload_file(base_url, source_wav_path, "source_us.wav")
    ref_remote = gradio_upload_file(base_url, reference_wav_path, "reference_throat.wav")

    call_urls = (
        [endpoint_url.rstrip("/")]
        if "/call/" in parsed.path
        else [f"{base_url}/gradio_api/call/predict", f"{base_url}/call/predict"]
    )
    payload_variants = [
        {
            "data": [
                {"path": src_remote, "meta": {"_type": "gradio.FileData"}},
                {"path": ref_remote, "meta": {"_type": "gradio.FileData"}},
                25, 1.0, 0, True,
            ]
        },
        {
            "data": [
                {"path": src_remote, "meta": {"_type": "gradio.FileData"}},
                {"path": ref_remote, "meta": {"_type": "gradio.FileData"}},
            ]
        },
    ]

    event_id: Optional[str] = None
    active_call_url: Optional[str] = None
    last_err = ""
    for cu in call_urls:
        for body_obj in payload_variants:
            req = urllib.request.Request(
                cu,
                data=json.dumps(body_obj).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json", "User-Agent": "SwarReel-Bridge/1.0"},
            )
            try:
                with urllib.request.urlopen(req, timeout=45) as resp:
                    res_json = json.loads(resp.read().decode("utf-8"))
                    if res_json.get("event_id"):
                        event_id = str(res_json["event_id"])
                        active_call_url = cu
                        break
            except Exception as exc:
                last_err = str(exc)
        if event_id:
            break

    if not event_id or not active_call_url:
        raise RuntimeError(f"Gradio Space call failed ({last_err or 'no event_id returned'}).")

    sse_req = urllib.request.Request(
        f"{active_call_url}/{event_id}",
        headers={"Accept": "text/event-stream", "User-Agent": "SwarReel-Bridge/1.0"},
    )
    output_ref: Optional[Any] = None
    current_event = ""
    with urllib.request.urlopen(sse_req, timeout=180) as sse_resp:
        for raw_line in sse_resp:
            line = raw_line.decode("utf-8", errors="ignore").strip()
            if line.startswith("event:"):
                current_event = line[6:].strip()
            elif line.startswith("data:"):
                data_str = line[5:].strip()
                if current_event == "error":
                    raise RuntimeError(f"Gradio inference error: {data_str}")
                if current_event == "complete":
                    data_arr = json.loads(data_str)
                    if isinstance(data_arr, list) and data_arr:
                        output_ref = data_arr[-1] if len(data_arr) > 1 and isinstance(data_arr[-1], dict) else data_arr[0]
                    break

    if not output_ref:
        raise RuntimeError("Gradio Space completed without returning an audio file.")

    file_url: Optional[str] = None
    if isinstance(output_ref, dict):
        if output_ref.get("url"):
            file_url = str(output_ref["url"])
        elif output_ref.get("path"):
            file_url = f"{base_url}/gradio_api/file={output_ref['path']}"
    elif isinstance(output_ref, str) and output_ref.startswith("http"):
        file_url = output_ref

    if not file_url:
        raise RuntimeError("Could not resolve audio URL from Gradio response.")

    if validate_url is not None:
        file_url = validate_url(file_url)

    raw_out = os.path.join(tmp_dir, "gradio_out.bin")
    dl_req = urllib.request.Request(file_url, headers={"User-Agent": "SwarReel-Bridge/1.0"})
    with urllib.request.urlopen(dl_req, timeout=90) as dl_resp:
        with open(raw_out, "wb") as f:
            f.write(dl_resp.read())
    return raw_out


def run_external_clone(
    source_wav_path: str,
    reference_wav_path: str,
    endpoint_url: str,
    mode: str,
    out_wav_path: str,
    validate_url: Optional[Callable[[str], str]] = None,
) -> Dict[str, Any]:
    resolved_mode = mode
    if resolved_mode == "auto":
        lower_url = endpoint_url.lower()
        resolved_mode = (
            "gradio"
            if any(k in lower_url for k in (".hf.space", "huggingface.co/spaces", "/gradio_api", "/call/"))
            else "rest"
        )

    with tempfile.TemporaryDirectory(prefix="swarreel_py_ext_") as tmp:
        ref_wav_24k = os.path.join(tmp, "ref_24k.wav")
        decode_to_wav_24k(reference_wav_path, ref_wav_24k)
        downloaded = (
            post_gradio_clone(endpoint_url, source_wav_path, ref_wav_24k, tmp, validate_url)
            if resolved_mode == "gradio"
            else post_rest_clone(endpoint_url, source_wav_path, ref_wav_24k, tmp)
        )
        decode_to_wav_24k(downloaded, out_wav_path)
        return {
            "engine": f"external-neural-clone-{resolved_mode}",
            "mode": resolved_mode,
            "durationSec": wav_duration_sec(out_wav_path),
        }
