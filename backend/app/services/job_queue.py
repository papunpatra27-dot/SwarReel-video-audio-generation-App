import asyncio
import time
import uuid
from typing import Any, Awaitable, Callable, Dict

from ..config import settings
from .cache import cache


class AsyncJobManager:
    """
    Concurrency-controlled async task scheduler for parallel multi-user execution.
    Uses asyncio.Semaphore pools for GPU inference, FFmpeg video rendering, and speaker
    fine-tuning jobs, persisting job progress in Redis/LRU cache.
    """

    def __init__(self) -> None:
        self.gpu_sem = asyncio.Semaphore(settings.max_concurrent_gpu_jobs)
        self.render_sem = asyncio.Semaphore(settings.max_concurrent_render_jobs)
        self.train_sem = asyncio.Semaphore(settings.max_concurrent_training_jobs)
        self._tasks: Dict[str, asyncio.Task[Any]] = {}

    async def submit(
        self,
        job_type: str,
        runner: Callable[[Callable[[int, str], Awaitable[None]]], Awaitable[Dict[str, Any]]],
        semaphore: asyncio.Semaphore,
    ) -> Dict[str, Any]:
        job_id = f"{job_type}-{uuid.uuid4().hex[:12]}"
        initial = {
            "jobId": job_id,
            "jobType": job_type,
            "status": "queued",
            "progress": 5,
            "message": "Queued for worker slot...",
            "createdAt": time.time(),
            "updatedAt": time.time(),
            "result": None,
            "error": None,
        }
        await cache.set_json(f"swarreel:job:{job_id}", initial, ttl_seconds=86400)

        async def _update(progress: int, message: str, status: str = "running", result: Any = None, error: str | None = None):
            state = await cache.get_json(f"swarreel:job:{job_id}") or initial
            state["status"] = status
            state["progress"] = progress
            state["message"] = message
            state["updatedAt"] = time.time()
            if result is not None:
                state["result"] = result
            if error is not None:
                state["error"] = error
            await cache.set_json(f"swarreel:job:{job_id}", state, ttl_seconds=86400)

        async def _exec():
            async with semaphore:
                await _update(15, f"Started {job_type} on worker...")
                try:
                    res = await runner(lambda p, m: _update(p, m))
                    await _update(100, "Completed", status="completed", result=res)
                except Exception as exc:
                    await _update(100, "Failed", status="failed", error=str(exc))

        task = asyncio.create_task(_exec())
        self._tasks[job_id] = task
        task.add_done_callback(lambda _t: self._tasks.pop(job_id, None))
        return initial

    async def get_status(self, job_id: str) -> Dict[str, Any] | None:
        return await cache.get_json(f"swarreel:job:{job_id}")


job_manager = AsyncJobManager()
