import os
import shutil
from pathlib import Path
from typing import Optional

from ..config import settings

try:
    from google.cloud import storage as gcs_storage
except ImportError:
    gcs_storage = None  # type: ignore


class ArtifactStorage:
    """
    Stores rendered MP4s, speaker LoRA checkpoints, and training datasets
    in Google Cloud Storage (GCS_BUCKET) or safely confined local workspace storage.
    """

    def __init__(self) -> None:
        self.base_dir = Path(settings.local_data_dir).resolve()
        self.base_dir.mkdir(parents=True, exist_ok=True)
        self._gcs_client = None

    def _get_bucket(self):
        if not settings.gcs_bucket or gcs_storage is None:
            return None
        if self._gcs_client is None:
            self._gcs_client = gcs_storage.Client()
        return self._gcs_client.bucket(settings.gcs_bucket)

    def _safe_local_path(self, key: str) -> Path:
        clean_key = key.lstrip("/").replace("..", "")
        target = (self.base_dir / clean_key).resolve()
        base_str = str(self.base_dir)
        target_str = str(target)
        if not (target_str == base_str or target_str.startswith(base_str + os.sep)):
            raise ValueError("Invalid artifact path outside storage root.")
        target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def save_file(self, local_path: str, object_key: str) -> str:
        bucket = self._get_bucket()
        if bucket is not None:
            blob = bucket.blob(object_key)
            blob.upload_from_filename(local_path)
            return f"gs://{settings.gcs_bucket}/{object_key}"

        dest = self._safe_local_path(object_key)
        shutil.copy2(local_path, dest)
        return str(dest)

    def save_bytes(self, data: bytes, object_key: str) -> str:
        bucket = self._get_bucket()
        if bucket is not None:
            blob = bucket.blob(object_key)
            blob.upload_from_string(data)
            return f"gs://{settings.gcs_bucket}/{object_key}"

        dest = self._safe_local_path(object_key)
        dest.write_bytes(data)
        return str(dest)

    def load_bytes(self, object_key: str) -> Optional[bytes]:
        bucket = self._get_bucket()
        if bucket is not None:
            blob = bucket.blob(object_key)
            if blob.exists():
                return blob.download_as_bytes()
            return None

        dest = self._safe_local_path(object_key)
        if dest.exists():
            return dest.read_bytes()
        return None


storage = ArtifactStorage()
