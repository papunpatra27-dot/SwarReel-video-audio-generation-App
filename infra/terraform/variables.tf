variable "project_id" {
  description = "Google Cloud Project ID"
  type        = string
}

variable "region" {
  description = "GCP region with NVIDIA L4 GPU availability (e.g. us-central1, us-east4, europe-west4, asia-southeast1)"
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "Primary GCP compute zone"
  type        = string
  default     = "us-central1-a"
}

variable "environment" {
  description = "Deployment environment label (prod, staging, dev)"
  type        = string
  default     = "prod"
}

variable "github_repo" {
  description = "GitHub repository in owner/repo format for keyless Workload Identity Federation CI/CD"
  type        = string
  default     = "your-org/swarreel"
}

variable "enable_gpu_cloud_run" {
  description = "Deploy Cloud Run v2 services with NVIDIA L4 GPUs (vLLM + Python GPU Worker)"
  type        = bool
  default     = true
}

variable "enable_vllm" {
  description = "Deploy dedicated vLLM OpenAI-compatible GPU inference server"
  type        = bool
  default     = true
}

variable "vllm_model" {
  description = "Hugging Face model served by vLLM on L4 GPU"
  type        = string
  default     = "Qwen/Qwen2.5-14B-Instruct-AWQ"
}

variable "enable_gke" {
  description = "Provision a Google Kubernetes Engine (GKE) cluster with autoscaling NVIDIA L4 GPU node pool"
  type        = bool
  default     = false
}

variable "gpu_type" {
  description = "NVIDIA GPU accelerator type for Cloud Run / GKE GPU nodes"
  type        = string
  default     = "nvidia-l4"
}

variable "redis_memory_size_gb" {
  description = "Memorystore Redis capacity in GB"
  type        = number
  default     = 2
}

variable "image_tag" {
  description = "Docker image tag pushed to Artifact Registry by CI/CD"
  type        = string
  default     = "latest"
}

variable "min_instances" {
  description = "Minimum warm instances (0 for scale-to-zero cost savings, >=1 for zero cold start)"
  type        = number
  default     = 0
}

variable "max_instances" {
  description = "Maximum autoscaling instances per service for concurrent users"
  type        = number
  default     = 10
}

variable "deploy_services" {
  description = "Set false on initial day-0 bootstrap before pushing Docker images to Artifact Registry, then true."
  type        = bool
  default     = true
}
