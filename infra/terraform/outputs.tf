output "frontend_url" {
  description = "Public Cloud Run URL for SwarReel web UI & gateway"
  value       = length(google_cloud_run_v2_service.frontend) > 0 ? google_cloud_run_v2_service.frontend[0].uri : ""
}

output "backend_api_url" {
  description = "Internal Python FastAPI URL"
  value       = length(google_cloud_run_v2_service.backend_api) > 0 ? google_cloud_run_v2_service.backend_api[0].uri : ""
}

output "gpu_worker_url" {
  description = "Internal Cloud Run NVIDIA L4 GPU Worker URL"
  value       = length(google_cloud_run_v2_service.gpu_worker) > 0 ? google_cloud_run_v2_service.gpu_worker[0].uri : ""
}

output "vllm_url" {
  description = "Internal vLLM OpenAI-compatible GPU server URL"
  value       = length(google_cloud_run_v2_service.vllm) > 0 ? google_cloud_run_v2_service.vllm[0].uri : ""
}

output "artifact_registry_repo" {
  description = "Artifact Registry Docker repository URL"
  value       = local.registry_url
}

output "redis_endpoint" {
  description = "Private Memorystore Redis host:port"
  value       = "${google_redis_instance.cache.host}:${google_redis_instance.cache.port}"
}

output "artifacts_bucket" {
  description = "GCS bucket for rendered MP4s and speaker checkpoints"
  value       = google_storage_bucket.artifacts.name
}

output "models_bucket" {
  description = "GCS bucket for cached AI weights"
  value       = google_storage_bucket.models.name
}

output "workload_identity_provider" {
  description = "WIF provider ID to set as GCP_WORKLOAD_IDENTITY_PROVIDER GitHub Secret"
  value       = google_iam_workload_identity_pool_provider.github_oidc.name
}

output "github_deployer_service_account" {
  description = "Deployer SA email to set as GCP_SERVICE_ACCOUNT GitHub Secret"
  value       = google_service_account.github_cd.email
}

output "gke_cluster_name" {
  description = "Optional GKE GPU cluster name"
  value       = length(google_container_cluster.gke) > 0 ? google_container_cluster.gke[0].name : ""
}
