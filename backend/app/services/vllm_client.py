import json
import time
from typing import Any, Dict, Optional

import httpx

from ..config import settings
from .cache import cache

try:
    from google import genai
    from google.genai import types as genai_types
except ImportError:
    genai = None  # type: ignore
    genai_types = None  # type: ignore


class VLLMAndGeminiClient:
    """
    Production dual-engine LLM router:
      1. High-throughput GPU vLLM (OpenAI-compatible /v1/chat/completions with prefix caching)
         when VLLM_BASE_URL is deployed on Cloud Run GPU or GKE GPU nodes.
      2. Gemini API (`gemini-4-hydrogen`) fallback when running without self-hosted vLLM.
    All responses are cached in Redis/LRU to serve concurrent users at sub-20ms cache hits.
    """

    def __init__(self) -> None:
        self._http: Optional[httpx.AsyncClient] = None
        self._gemini = None
        self._id_tokens: Dict[str, tuple[float, str]] = {}

    def _get_http(self) -> httpx.AsyncClient:
        if self._http is None:
            self._http = httpx.AsyncClient(timeout=60.0)
        return self._http

    async def _get_cloud_run_id_token(self, audience: str) -> Optional[str]:
        if not audience.startswith("https://") or ".run.app" not in audience:
            return None
        cached = self._id_tokens.get(audience)
        if cached and cached[0] > time.time():
            return cached[1]
        try:
            meta_url = (
                "http://metadata.google.internal/computeMetadata/v1/"
                f"instance/service-accounts/default/identity?audience={audience}"
            )
            resp = await self._get_http().get(
                meta_url,
                headers={"Metadata-Flavor": "Google"},
                timeout=3.0,
            )
            if resp.status_code == 200 and resp.text:
                token = resp.text.strip()
                self._id_tokens[audience] = (time.time() + 2700, token)
                return token
        except Exception:
            return None
        return None

    def _get_gemini(self, api_version: Optional[str] = None):
        if genai is None:
            raise RuntimeError("google-genai package is not installed.")
        if not settings.gemini_api_key or settings.gemini_api_key == "MY_GEMINI_API_KEY":
            raise RuntimeError("GEMINI_API_KEY is not configured.")
        http_opts = {"headers": {"User-Agent": "aistudio-build"}}
        if api_version:
            http_opts["api_version"] = api_version
        return genai.Client(api_key=settings.gemini_api_key, http_options=http_opts)

    def active_llm_backend(self) -> str:
        if settings.llm_provider == "vllm" or (
            settings.llm_provider == "auto" and bool(settings.vllm_base_url.strip())
        ):
            return "vllm"
        return "gemini"

    async def generate_json(
        self,
        prompt: str,
        system_instruction: str,
        cache_namespace: str,
        cache_payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        key = cache.make_key(cache_namespace, cache_payload)
        cached = await cache.get_json(key)
        if isinstance(cached, dict):
            return {**cached, "_cacheHit": True}

        backend = self.active_llm_backend()
        result: Dict[str, Any]

        if backend == "vllm":
            try:
                result = await self._call_vllm_json(prompt, system_instruction)
            except Exception:
                if settings.gemini_api_key:
                    result = await self._call_gemini_json(prompt, system_instruction)
                else:
                    raise
        else:
            result = await self._call_gemini_json(prompt, system_instruction)

        await cache.set_json(key, result)
        return {**result, "_cacheHit": False}

    async def _call_vllm_json(
        self, prompt: str, system_instruction: str
    ) -> Dict[str, Any]:
        base = settings.vllm_base_url.rstrip("/")
        headers = {"Content-Type": "application/json"}
        if settings.vllm_api_key:
            headers["Authorization"] = f"Bearer {settings.vllm_api_key}"
        else:
            id_token = await self._get_cloud_run_id_token(base)
            if id_token:
                headers["Authorization"] = f"Bearer {id_token}"

        body = {
            "model": settings.vllm_model,
            "temperature": 0.35,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": system_instruction},
                {"role": "user", "content": prompt},
            ],
        }
        resp = await self._get_http().post(
            f"{base}/v1/chat/completions", headers=headers, json=body
        )
        resp.raise_for_status()
        data = resp.json()
        content = data["choices"][0]["message"]["content"]
        return json.loads(content)

    async def _call_gemini_json(
        self, prompt: str, system_instruction: str
    ) -> Dict[str, Any]:
        client = self._get_gemini()
        resp = client.models.generate_content(
            model="gemini-4-hydrogen",
            contents=prompt,
            config=genai_types.GenerateContentConfig(
                system_instruction=system_instruction,
                response_mime_type="application/json",
            ),
        )
        return json.loads((resp.text or "{}").strip())


llm_router = VLLMAndGeminiClient()
