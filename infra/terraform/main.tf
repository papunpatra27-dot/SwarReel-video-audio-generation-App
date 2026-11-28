locals {
  name_prefix = "swarreel-${var.environment}"
  registry_url = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.docker.repository_id}"

  required_apis = [
    "run.googleapis.com",
    "artifactregistry.googleapis.com",
    "compute.googleapis.com",
    "vpcaccess.googleapis.com",
    "servicenetworking.googleapis.com",
    "redis.googleapis.com",
    "secretmanager.googleapis.com",
    "storage.googleapis.com",
    "container.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "cloudresourcemanager.googleapis.com",
  ]
}

resource "google_project_service" "apis" {
  for_each           = toset(local.required_apis)
  service            = each.value
  disable_on_destroy = false
}

# -----------------------------------------------------------------------------
# Networking (VPC, Private Subnet, Cloud NAT, Private Service Access, VPC Connector)
# -----------------------------------------------------------------------------
resource "google_compute_network" "vpc" {
  name                    = "${local.name_prefix}-vpc"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}

resource "google_compute_subnetwork" "primary" {
  name                     = "${local.name_prefix}-subnet"
  ip_cidr_range            = "10.10.0.0/20"
  region                   = var.region
  network                  = google_compute_network.vpc.id
  private_ip_google_access = true

  secondary_ip_range {
    range_name    = "gke-pods"
    ip_cidr_range = "10.20.0.0/14"
  }

  secondary_ip_range {
    range_name    = "gke-services"
    ip_cidr_range = "10.24.0.0/20"
  }
}

resource "google_compute_router" "router" {
  name    = "${local.name_prefix}-router"
  region  = var.region
  network = google_compute_network.vpc.id
}

resource "google_compute_router_nat" "nat" {
  name                               = "${local.name_prefix}-nat"
  router                             = google_compute_router.router.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"
}

resource "google_compute_global_address" "private_ip_alloc" {
  name          = "${local.name_prefix}-psa-range"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "private_vpc_connection" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_ip_alloc.name]
}

resource "google_vpc_access_connector" "serverless" {
  name          = "${local.name_prefix}-conn"
  region        = var.region
  network       = google_compute_network.vpc.name
  ip_cidr_range = "10.8.0.0/28"
  min_instances = 2
  max_instances = 6
  depends_on    = [google_project_service.apis]
}

# -----------------------------------------------------------------------------
# Artifact Registry & GCS Buckets (Models + Renders/Checkpoints)
# -----------------------------------------------------------------------------
resource "google_artifact_registry_repository" "docker" {
  location      = var.region
  repository_id = "${local.name_prefix}-docker"
  description   = "SwarReel Python API, GPU Worker, vLLM, and Frontend containers"
  format        = "DOCKER"
  depends_on    = [google_project_service.apis]
}

resource "google_storage_bucket" "models" {
  name                        = "${var.project_id}-${local.name_prefix}-models"
  location                    = var.region
  uniform_bucket_level_access = true
  force_destroy               = false
  depends_on                  = [google_project_service.apis]
}

resource "google_storage_bucket" "artifacts" {
  name                        = "${var.project_id}-${local.name_prefix}-artifacts"
  location                    = var.region
  uniform_bucket_level_access = true
  force_destroy               = false

  lifecycle_rule {
    condition {
      age            = 14
      matches_prefix = ["renders/"]
    }
    action {
      type = "Delete"
    }
  }
  depends_on = [google_project_service.apis]
}

# -----------------------------------------------------------------------------
# Memorystore Redis (Shared Distributed Response & Job State Cache)
# -----------------------------------------------------------------------------
resource "google_redis_instance" "cache" {
  name               = "${local.name_prefix}-redis"
  tier               = "BASIC"
  memory_size_gb     = var.redis_memory_size_gb
  region             = var.region
  authorized_network = google_compute_network.vpc.id
  connect_mode       = "PRIVATE_SERVICE_ACCESS"
  redis_version      = "REDIS_7_0"

  depends_on = [google_service_networking_connection.private_vpc_connection]
}

# -----------------------------------------------------------------------------
# Secret Manager Shells (Values populated securely out-of-band / gcloud secrets)
# -----------------------------------------------------------------------------
resource "google_secret_manager_secret" "gemini_api_key" {
  secret_id = "${local.name_prefix}-gemini-api-key"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret" "hf_token" {
  secret_id = "${local.name_prefix}-hf-token"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "gemini_api_key_init" {
  secret      = google_secret_manager_secret.gemini_api_key.id
  secret_data = "REPLACE_IN_SECRET_MANAGER"
  lifecycle {
    ignore_changes = [secret_data]
  }
}

resource "google_secret_manager_secret_version" "hf_token_init" {
  secret      = google_secret_manager_secret.hf_token.id
  secret_data = "REPLACE_IN_SECRET_MANAGER"
  lifecycle {
    ignore_changes = [secret_data]
  }
}

# -----------------------------------------------------------------------------
# Service Accounts & Keyless GitHub Actions Workload Identity Federation (WIF)
# -----------------------------------------------------------------------------
resource "google_service_account" "runtime" {
  account_id   = "${local.name_prefix}-runtime"
  display_name = "SwarReel Runtime Service Account"
}

resource "google_project_iam_member" "runtime_roles" {
  for_each = toset([
    "roles/storage.objectAdmin",
    "roles/secretmanager.secretAccessor",
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
    "roles/artifactregistry.reader",
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_service_account" "github_cd" {
  account_id   = "${local.name_prefix}-github-cd"
  display_name = "GitHub Actions Deployer (WIF)"
}

resource "google_project_iam_member" "github_cd_roles" {
  for_each = toset([
    "roles/run.admin",
    "roles/artifactregistry.writer",
    "roles/container.developer",
    "roles/iam.serviceAccountUser",
    "roles/storage.admin",
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.github_cd.email}"
}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "${local.name_prefix}-github-pool"
  display_name              = "GitHub Actions Pool"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github_oidc" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.actor"      = "assertion.actor"
    "attribute.repository" = "assertion.repository"
  }

  attribute_condition = "assertion.repository == \"${var.github_repo}\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "wif_impersonate" {
  service_account_id = google_service_account.github_cd.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_repo}"
}

# -----------------------------------------------------------------------------
# Cloud Run v2 Services (vLLM L4 GPU, Python GPU Worker, Python API, Frontend)
# -----------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "vllm" {
  count    = var.deploy_services && var.enable_gpu_cloud_run && var.enable_vllm ? 1 : 0
  provider = google-beta
  name     = "${local.name_prefix}-vllm"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    service_account       = google_service_account.runtime.email
    execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    vpc_access {
      connector = google_vpc_access_connector.serverless.id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    node_selector {
      accelerator = var.gpu_type
    }

    containers {
      image = "vllm/vllm-openai:latest"
      args = [
        "--model", var.vllm_model,
        "--enable-prefix-caching",
        "--max-model-len", "8192",
        "--gpu-memory-utilization", "0.90",
        "--port", "8000",
      ]

      ports {
        container_port = 8000
      }

      env {
        name = "HUGGING_FACE_HUB_TOKEN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.hf_token.secret_id
            version = "latest"
          }
        }
      }

      resources {
        limits = {
          cpu              = "8"
          memory           = "32Gi"
          "nvidia.com/gpu" = "1"
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.hf_token_init,
    google_project_iam_member.runtime_roles,
  ]
}

resource "google_cloud_run_v2_service" "gpu_worker" {
  count    = var.deploy_services && var.enable_gpu_cloud_run ? 1 : 0
  provider = google-beta
  name     = "${local.name_prefix}-gpu-worker"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    service_account                  = google_service_account.runtime.email
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    max_instance_request_concurrency = 4
    timeout                          = "900s"

    scaling {
      min_instance_count = var.min_instances
      max_instance_count = max(1, var.max_instances / 2)
    }

    vpc_access {
      connector = google_vpc_access_connector.serverless.id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    node_selector {
      accelerator = var.gpu_type
    }

    volumes {
      name = "models-cache"
      gcs {
        bucket    = google_storage_bucket.models.name
        read_only = false
      }
    }

    containers {
      image = "${local.registry_url}/swarreel-backend-gpu:${var.image_tag}"

      ports {
        container_port = 8080
      }

      volume_mounts {
        name       = "models-cache"
        mount_path = "/models"
      }

      env {
        name  = "REDIS_URL"
        value = "redis://${google_redis_instance.cache.host}:${google_redis_instance.cache.port}/0"
      }
      env {
        name  = "GCS_BUCKET"
        value = google_storage_bucket.artifacts.name
      }
      env {
        name  = "ENABLE_GPU_MODELS"
        value = "true"
      }
      env {
        name  = "ENABLE_GPU_VIDEO_GEN"
        value = "true"
      }
      env {
        name  = "VLLM_BASE_URL"
        value = var.enable_vllm && length(google_cloud_run_v2_service.vllm) > 0 ? google_cloud_run_v2_service.vllm[0].uri : ""
      }
      env {
        name  = "VLLM_MODEL"
        value = var.vllm_model
      }
      env {
        name = "GEMINI_API_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.gemini_api_key.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "HF_TOKEN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.hf_token.secret_id
            version = "latest"
          }
        }
      }

      resources {
        limits = {
          cpu              = "8"
          memory           = "32Gi"
          "nvidia.com/gpu" = "1"
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.gemini_api_key_init,
    google_secret_manager_secret_version.hf_token_init,
    google_project_iam_member.runtime_roles,
  ]
}

resource "google_cloud_run_v2_service" "backend_api" {
  count    = var.deploy_services ? 1 : 0
  name     = "${local.name_prefix}-api"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_AND_CLOUD_LOAD_BALANCING"

  template {
    service_account                  = google_service_account.runtime.email
    max_instance_request_concurrency = 40
    timeout                          = "600s"

    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }

    vpc_access {
      connector = google_vpc_access_connector.serverless.id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = "${local.registry_url}/swarreel-backend-api:${var.image_tag}"

      ports {
        container_port = 8000
      }

      env {
        name  = "REDIS_URL"
        value = "redis://${google_redis_instance.cache.host}:${google_redis_instance.cache.port}/0"
      }
      env {
        name  = "GCS_BUCKET"
        value = google_storage_bucket.artifacts.name
      }
      env {
        name  = "VLLM_BASE_URL"
        value = var.enable_gpu_cloud_run && var.enable_vllm && length(google_cloud_run_v2_service.vllm) > 0 ? google_cloud_run_v2_service.vllm[0].uri : ""
      }
      env {
        name  = "VLLM_MODEL"
        value = var.vllm_model
      }
      env {
        name  = "LLM_PROVIDER"
        value = "auto"
      }
      env {
        name = "GEMINI_API_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.gemini_api_key.secret_id
            version = "latest"
          }
        }
      }

      resources {
        limits = {
          cpu    = "4"
          memory = "4Gi"
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.gemini_api_key_init,
    google_project_iam_member.runtime_roles,
  ]
}

resource "google_cloud_run_v2_service" "frontend" {
  count    = var.deploy_services ? 1 : 0
  name     = "${local.name_prefix}-web"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  template {
    service_account                  = google_service_account.runtime.email
    max_instance_request_concurrency = 80
    timeout                          = "600s"

    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }

    vpc_access {
      connector = google_vpc_access_connector.serverless.id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = "${local.registry_url}/swarreel-frontend:${var.image_tag}"

      ports {
        container_port = 8080
      }

      env {
        name  = "PYTHON_BACKEND_URL"
        value = length(google_cloud_run_v2_service.gpu_worker) > 0 ? google_cloud_run_v2_service.gpu_worker[0].uri : google_cloud_run_v2_service.backend_api[0].uri
      }
      env {
        name  = "REDIS_URL"
        value = "redis://${google_redis_instance.cache.host}:${google_redis_instance.cache.port}/0"
      }
      env {
        name = "GEMINI_API_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.gemini_api_key.secret_id
            version = "latest"
          }
        }
      }

      resources {
        limits = {
          cpu    = "2"
          memory = "2Gi"
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.gemini_api_key_init,
    google_project_iam_member.runtime_roles,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "frontend_public" {
  count    = length(google_cloud_run_v2_service.frontend)
  location = google_cloud_run_v2_service.frontend[0].location
  name     = google_cloud_run_v2_service.frontend[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_service_iam_member" "runtime_invoke_api" {
  count    = length(google_cloud_run_v2_service.backend_api)
  location = google_cloud_run_v2_service.backend_api[0].location
  name     = google_cloud_run_v2_service.backend_api[0].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_cloud_run_v2_service_iam_member" "runtime_invoke_gpu" {
  count    = length(google_cloud_run_v2_service.gpu_worker)
  location = google_cloud_run_v2_service.gpu_worker[0].location
  name     = google_cloud_run_v2_service.gpu_worker[0].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_cloud_run_v2_service_iam_member" "runtime_invoke_vllm" {
  count    = length(google_cloud_run_v2_service.vllm)
  location = google_cloud_run_v2_service.vllm[0].location
  name     = google_cloud_run_v2_service.vllm[0].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.runtime.email}"
}

# -----------------------------------------------------------------------------
# Optional Google Kubernetes Engine (GKE) GPU Cluster (when enable_gke = true)
# -----------------------------------------------------------------------------
resource "google_container_cluster" "gke" {
  count                    = var.enable_gke ? 1 : 0
  name                     = "${local.name_prefix}-gke"
  location                 = var.region
  network                  = google_compute_network.vpc.id
  subnetwork               = google_compute_subnetwork.primary.id
  remove_default_node_pool = true
  initial_node_count       = 1

  ip_allocation_policy {
    cluster_secondary_range_name  = "gke-pods"
    services_secondary_range_name = "gke-services"
  }

  workload_identity_config {
    workload_pool = "${var.project_id}.svc.id.goog"
  }

  addons_config {
    gcs_fuse_csi_driver_config {
      enabled = true
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_container_node_pool" "cpu_pool" {
  count      = var.enable_gke ? 1 : 0
  name       = "cpu-pool"
  cluster    = google_container_cluster.gke[0].id
  node_count = 1

  autoscaling {
    min_node_count = 1
    max_node_count = 6
  }

  node_config {
    machine_type    = "e2-standard-4"
    service_account = google_service_account.runtime.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
  }
}

resource "google_container_node_pool" "l4_gpu_pool" {
  count      = var.enable_gke ? 1 : 0
  name       = "l4-gpu-pool"
  cluster    = google_container_cluster.gke[0].id
  node_count = 0

  autoscaling {
    min_node_count = 0
    max_node_count = 6
  }

  node_config {
    machine_type    = "g2-standard-8"
    disk_size_gb    = 150
    service_account = google_service_account.runtime.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]

    guest_accelerator {
      type  = var.gpu_type
      count = 1
      gpu_driver_installation_config {
        gpu_driver_version = "LATEST"
      }
    }

    taint {
      key    = "nvidia.com/gpu"
      value  = "present"
      effect = "NO_SCHEDULE"
    }
  }
}
