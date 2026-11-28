import hashlib
import json
import time
from collections import OrderedDict
from typing import Any, Optional

from ..config import settings

try:
    import redis.asyncio as aioredis
except ImportError:
    aioredis = None  # type: ignore


class HybridCache:
    """
    Production Redis cache (Memorystore for Redis on GCP) with transparent
    in-memory bounded LRU TTL fallback for standalone/dev environments.
    Caches LLM script adaptations, storyboard plans, acoustic profiles, and job states.
    """

    def __init__(self, max_local_items: int = 512) -> None:
        self._max_local = max_local_items
        self._local: OrderedDict[str, tuple[float, str]] = OrderedDict()
        self._redis: Any = None
        self._redis_failed = False

    async def _get_redis(self) -> Any:
        if self._redis_failed or not settings.redis_url or aioredis is None:
            return None
        if self._redis is None:
            try:
                self._redis = aioredis.from_url(
                    settings.redis_url,
                    encoding="utf-8",
                    decode_responses=True,
                    socket_connect_timeout=2.0,
                    socket_timeout=2.0,
                )
                await self._redis.ping()
            except Exception:
                self._redis_failed = True
                self._redis = None
                return None
        return self._redis

    @staticmethod
    def make_key(namespace: str, payload: Any) -> str:
        raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]
        return f"swarreel:{namespace}:{digest}"

    async def get_json(self, key: str) -> Optional[Any]:
        r = await self._get_redis()
        if r is not None:
            try:
                val = await r.get(key)
                if val is not None:
                    return json.loads(val)
            except Exception:
                pass

        item = self._local.get(key)
        if item is not None:
            exp, raw = item
            if exp > time.time():
                self._local.move_to_end(key)
                return json.loads(raw)
            self._local.pop(key, None)
        return None

    async def set_json(
        self, key: str, value: Any, ttl_seconds: Optional[int] = None
    ) -> None:
        ttl = ttl_seconds or settings.cache_ttl_seconds
        serialized = json.dumps(value, ensure_ascii=False)
        r = await self._get_redis()
        if r is not None:
            try:
                await r.set(key, serialized, ex=ttl)
                return
            except Exception:
                pass

        self._local[key] = (time.time() + ttl, serialized)
        self._local.move_to_end(key)
        while len(self._local) > self._max_local:
            self._local.popitem(last=False)

    async def health(self) -> dict[str, Any]:
        r = await self._get_redis()
        if r is not None:
            try:
                await r.ping()
                return {"backend": "redis", "connected": True}
            except Exception:
                pass
        return {"backend": "memory-lru", "connected": True}


cache = HybridCache()
