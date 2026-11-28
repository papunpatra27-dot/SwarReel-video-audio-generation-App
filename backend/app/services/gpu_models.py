"""
Optional NVIDIA GPU AI Inference Loaders (for Cloud Run L4 / GKE GPU nodes).
Loads Hugging Face Diffusion/Audio models into `settings.model_cache_dir`
(backed by GCS FUSE or persistent SSD volume on GKE) only when
`ENABLE_GPU_MODELS=true` or `ENABLE_GPU_VIDEO_GEN=true` and CUDA is active.
"""

import os
from typing import Any, Optional

from ..config import settings


class GPUModelRegistry:
    def __init__(self) -> None:
        self._video_pipe: Any = None
        self._torch_checked = False
        self._cuda_available = False

    def is_cuda_available(self) -> bool:
        if not self._torch_checked:
            self._torch_checked = True
            try:
                import torch  # type: ignore

                self._cuda_available = bool(torch.cuda.is_available())
            except ImportError:
                self._cuda_available = False
        return self._cuda_available

    def generate_ai_broll_clip(
        self,
        prompt: str,
        out_mp4_path: str,
        num_frames: int = 49,
        width: int = 768,
        height: int = 512,
    ) -> Optional[str]:
        if not settings.enable_gpu_video_gen or not self.is_cuda_available():
            return None

        try:
            import torch  # type: ignore
            from diffusers import LTXPipeline  # type: ignore
            from diffusers.utils import export_to_video  # type: ignore
        except ImportError:
            return None

        if self._video_pipe is None:
            os.makedirs(settings.model_cache_dir, exist_ok=True)
            self._video_pipe = LTXPipeline.from_pretrained(
                settings.gpu_video_model_id,
                torch_dtype=torch.bfloat16,
                cache_dir=settings.model_cache_dir,
                token=settings.hf_token or None,
            ).to("cuda")
            self._video_pipe.enable_vae_tiling()

        video = self._video_pipe(
            prompt=prompt,
            negative_prompt="worst quality, inconsistent motion, blurry, jittery, distorted",
            width=width,
            height=height,
            num_frames=num_frames,
            num_inference_steps=28,
        ).frames[0]
        export_to_video(video, out_mp4_path, fps=24)
        return out_mp4_path


gpu_registry = GPUModelRegistry()
