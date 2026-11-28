import ipaddress
import os
import socket
from urllib.parse import urlparse
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    app_name: str = "SwarReel Python AI Backend"
    environment: str = os.getenv("ENVIRONMENT", "production")
    port: int = int(os.getenv("PORT", "8000"))

    # LLM & AI Keys (Server-only secrets)
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "")
    pexels_api_key: str = os.getenv("PEXELS_API_KEY", "")
    hf_token: str = os.getenv("HF_TOKEN", "")

    # vLLM High-Throughput GPU Inference
    llm_provider: str = os.getenv("LLM_PROVIDER", "auto")  # auto | vllm | gemini
    vllm_base_url: str = os.getenv("VLLM_BASE_URL", "")
    vllm_model: str = os.getenv("VLLM_MODEL", "Qwen/Qwen2.5-14B-Instruct-AWQ")
    vllm_api_key: str = os.getenv("VLLM_API_KEY", "")

    # GPU Local AI Models (enabled on GKE / Cloud Run L4 GPU workers)
    enable_gpu_models: bool = os.getenv("ENABLE_GPU_MODELS", "false").lower() == "true"
    enable_gpu_video_gen: bool = os.getenv("ENABLE_GPU_VIDEO_GEN", "false").lower() == "true"
    gpu_voice_model_id: str = os.getenv("GPU_VOICE_MODEL_ID", "Plachta/Seed-VC")
    gpu_video_model_id: str = os.getenv("GPU_VIDEO_MODEL_ID", "Lightricks/LTX-Video")
    model_cache_dir: str = os.getenv("MODEL_CACHE_DIR", "/models")

    # Concurrency & Multi-User Performance
    max_concurrent_gpu_jobs: int = int(os.getenv("MAX_CONCURRENT_GPU_JOBS", "4"))
    max_concurrent_render_jobs: int = int(os.getenv("MAX_CONCURRENT_RENDER_JOBS", "6"))
    max_concurrent_training_jobs: int = int(os.getenv("MAX_CONCURRENT_TRAINING_JOBS", "2"))

    # Caching & Object Storage
    redis_url: str = os.getenv("REDIS_URL", "")
    cache_ttl_seconds: int = int(os.getenv("CACHE_TTL_SECONDS", "86400"))
    gcs_bucket: str = os.getenv("GCS_BUCKET", "")
    local_data_dir: str = os.getenv("LOCAL_DATA_DIR", "/tmp/swarreel-data")

    # External Clone Fallback
    external_voice_clone_url: str = os.getenv("EXTERNAL_VOICE_CLONE_URL", "")


settings = Settings()


def _is_blocked_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return True
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_safe_public_https_url(
    raw_url: str,
    allowed_hosts: set[str] | None = None,
) -> str:
    parsed = urlparse((raw_url or "").strip())
    if parsed.scheme != "https":
        raise ValueError("Only HTTPS URLs are permitted for external endpoints.")
    host = (parsed.hostname or "").lower()
    if (
        not host
        or host == "localhost"
        or host.endswith(".local")
        or host.endswith(".internal")
        or host.endswith(".localhost")
    ):
        raise ValueError("Local or internal hostnames are not permitted.")
    if allowed_hosts is not None and host not in allowed_hosts:
        raise ValueError(f"Host '{host}' is not in the permitted media allowlist.")

    try:
        ipaddress.ip_address(host)
        if _is_blocked_ip(host):
            raise ValueError("Private or loopback IP addresses are not permitted.")
    except ValueError as exc:
        if "not permitted" in str(exc):
            raise
        try:
            infos = socket.getaddrinfo(host, None)
        except socket.gaierror as gai_err:
            raise ValueError("Could not resolve endpoint hostname.") from gai_err
        if not infos:
            raise ValueError("Could not resolve endpoint hostname.")
        for info in infos:
            addr = info[4][0]
            if _is_blocked_ip(addr):
                raise ValueError("Endpoint resolves to a blocked internal IP address.")
    return parsed.geturl()
