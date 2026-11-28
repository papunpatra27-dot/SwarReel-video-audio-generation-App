# SwarReel — Multilingual Throat-Tone US Voice & Long-Form AI Video Studio

SwarReel converts **Bengali, Hindi, and Indian-accented English** recordings into fluent **General American (US) English** matching your measured fundamental pitch ($F_0$) and 20-band vocal-tract throat resonance, trains custom multi-clip speaker profiles, and renders multi-minute **16:9 / 9:16 H.264 MP4** videos with burned-in ASS captions, documentary lower-thirds, stock/AI B-roll, and synchronized voice tracks.

---

## 1. Architecture Overview

| Layer | Technology | Entrypoint | Responsibility |
| :--- | :--- | :--- | :--- |
| **Frontend UI** | React 19, Vite, Tailwind CSS, WebAudio, Canvas | `src/` | Mic/clip recording, speaker training UI, live canvas preview, storyboard editor |
| **Web & AI Gateway** | Node 22, Express, `tsx`, `@google/genai` | `server.ts` | Serves SPA (`:3000` dev / `:8080` prod), Gemini STT & `v1beta` US TTS, Wikimedia/Pexels B-roll, Cloud Run OIDC proxy (`PYTHON_BACKEND_URL`) |
| **Python AI & Media Engine** | Python 3.11, FastAPI, Uvicorn, FFmpeg (`librubberband`, `libx264`, `libass`), PyTorch | `backend/` | Acoustic $F_0$/Goertzel DSP, throat-tone EQ transfer, speaker LoRA/adapter training, async job queue, streaming MP4 rendering, vLLM + Redis + GCS |
| **Inference & Infra** | Terraform, Cloud Run v2 (L4 GPUs), vLLM, Memorystore Redis, GCS, Optional GKE | `infra/` | Automated GCP provisioning, private VPC, keyless GitHub WIF CI/CD |

> **Why `.env` files are NOT committed:** `.env` files often hold API keys and environment-specific endpoints and are ignored via `.gitignore`. Instead, `.env.example` (local template), `infra/terraform/variables.tf` + `terraform.tfvars.example` (Terraform wiring), `infra/k8s/configmap.yaml` + `secrets.example.yaml` (Kubernetes), and **GCP Secret Manager** define every variable you need.

---

## 2. Complete Environment & Secrets Reference

Copy `.env.example` to `.env` for local runs. In Google Cloud Run, **you do not create a `.env` file manually**—Terraform automatically wires infrastructure URLs (`REDIS_URL`, `GCS_BUCKET`, `VLLM_BASE_URL`, `PYTHON_BACKEND_URL`) and mounts secrets from GCP Secret Manager.

### A. Application Runtime Variables (`.env` locally / Cloud Run env)

| Variable | Required? | Default | Where Used | Description |
| :--- | :--- | :--- | :--- | :--- |
| `GEMINI_API_KEY` | **Yes** | — | `server.ts`, `backend/` | Google Gemini API key (STT, dialect adaptation, US TTS, planning fallback). Set in local `.env`, GCP Secret Manager, or K8s Secret. |
| `PORT` | No | `3000` (Node) / `8000` (API) / `8080` (GPU/Web container) | `server.ts`, `backend/` | Listening port. Local Vite+Express gateway expects `3000`. |
| `PYTHON_BACKEND_URL` | No (Local) / Auto (Cloud) | Empty | `server.ts` | URL of FastAPI backend (e.g. `http://127.0.0.1:8000` locally, or Cloud Run GPU Worker / GKE service). **If empty**, `server.ts` invokes `python3 backend/cli_engine.py` directly. |
| `PYTHON_BIN` | No | `python3` | `server.ts` | Python binary path when running `cli_engine.py` locally. |
| `PEXELS_API_KEY` | No | Empty | `server.ts`, `backend/` | Optional Pexels stock media key. Wikimedia Commons works without any key. |
| `EXTERNAL_VOICE_CLONE_URL` | No | Empty | `server.ts`, `backend/` | Optional default HTTPS URL for external Seed-VC / OpenVoice v2 / Hugging Face Gradio neural voice cloning. |
| `HF_TOKEN` | No | Empty | `backend/`, `vLLM` | Hugging Face token (needed only if pulling gated Hugging Face weights for vLLM or LTX-Video). |
| `LLM_PROVIDER` | No | `auto` | `backend/` | Storyboard planning backend: `auto` (prefers vLLM if reachable, falls back to Gemini), `vllm`, or `gemini`. |
| `VLLM_BASE_URL` | No | Empty | `backend/` | Internal URL of vLLM OpenAI-compatible server (auto-wired by Terraform on Cloud Run, or `http://swarreel-vllm.swarreel.svc.cluster.local:8000` on GKE). |
| `VLLM_MODEL` | No | `Qwen/Qwen2.5-14B-Instruct-AWQ` | `backend/`, `vLLM` | Model served by vLLM on NVIDIA L4 GPU. |
| `VLLM_API_KEY` | No | Empty | `backend/` | Optional Bearer token if your vLLM endpoint requires a static key instead of Cloud Run OIDC. |
| `REDIS_URL` | No | Empty | `backend/` | Redis connection string (`redis://<host>:6379/0`). Auto-wired to Memorystore Redis in Terraform. Falls back to bounded in-memory LRU if empty. |
| `CACHE_TTL_SECONDS` | No | `86400` | `backend/` | Redis/cache TTL in seconds (default 24h). |
| `GCS_BUCKET` | No | Empty | `backend/` | GCS artifacts bucket for MP4 renders and trained speaker checkpoints. Falls back to `LOCAL_DATA_DIR` if empty. |
| `LOCAL_DATA_DIR` | No | `/tmp/swarreel-data` | `backend/` | Local staging/artifact directory when `GCS_BUCKET` is unset. |
| `ENABLE_GPU_MODELS` | No | `false` | `backend/` | Set `true` on NVIDIA CUDA containers (`Dockerfile.gpu`). |
| `ENABLE_GPU_VIDEO_GEN` | No | `false` | `backend/` | Enables optional Diffusers `LTX-Video` AI B-roll clip generation when CUDA is available. |
| `GPU_VOICE_MODEL_ID` | No | `Plachta/Seed-VC` | `backend/` | Default Hugging Face voice-model identifier. |
| `GPU_VIDEO_MODEL_ID` | No | `Lightricks/LTX-Video` | `backend/` | Diffusers B-roll video generation model ID. |
| `MODEL_CACHE_DIR` | No | `/models` | `backend/` | Model weight cache path (mounted to GCS FUSE bucket in Terraform). |
| `MAX_CONCURRENT_GPU_JOBS` | No | `4` | `backend/` | Per-worker semaphore for concurrent GPU/DSP audio jobs. |
| `MAX_CONCURRENT_RENDER_JOBS` | No | `6` | `backend/` | Per-worker semaphore for concurrent FFmpeg MP4 renders. |
| `MAX_CONCURRENT_TRAINING_JOBS` | No | `2` | `backend/` | Per-worker semaphore for concurrent speaker training jobs. |
| `VITE_API_BASE_URL` | No | Empty | `src/utils/api.ts` | Build-time frontend override (only needed for standalone Capacitor Android builds pointing at your deployed URL). |

---

## 3. Local Setup (From GitHub Clone)

### Prerequisites
- **Node.js 22+** and **npm**
- **Python 3.11+**
- **FFmpeg** compiled with `libx264`, `libass`, and `librubberband` (plus DejaVu fonts for captions)
  - Ubuntu / Debian: `sudo apt-get update && sudo apt-get install -y ffmpeg fonts-dejavu-core python3.11`
  - macOS (Homebrew): `brew install ffmpeg python@3.11 node`
- *(Optional for 2-service local mode)* **Redis** (`docker run -p 6379:6379 redis:7.2-alpine`)

### Option A: Single-Command Local Mode (Fastest)
In this mode, `server.ts` serves the UI + APIs on port `3000` and runs `python3 backend/cli_engine.py` using Python's standard library + `ffmpeg` (no `pip install` needed).

```bash
git clone <your-github-repo-url>
cd <repo-folder>

# 1. Create your local .env from the template and add your Gemini API key
cp .env.example .env
# Edit .env and set: GEMINI_API_KEY="AIza..."

# 2. Install Node dependencies & start Vite + Express + Python CLI bridge
npm install --legacy-peer-deps
npm run dev
```
Open **http://localhost:3000** in your browser.

### Option B: Full Two-Service Local Mode (Production Parity with FastAPI)
Run this when you want to test the full FastAPI backend (`backend/app/main.py`), Redis caching, async job queue, and `pytest`/`ruff`:

```bash
# Terminal 1 — Python FastAPI Server (port 8000)
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
# Optional: export REDIS_URL="redis://127.0.0.1:6379/0"
# Optional: export GEMINI_API_KEY="AIza..."
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload

# Terminal 2 — Frontend & Gateway (port 3000)
cd ..
cp .env.example .env   # Ensure GEMINI_API_KEY is set
PYTHON_BACKEND_URL=http://127.0.0.1:8000 npm run dev
```

Verify everything locally (including FastAPI tests and optional local Docker builds):
```bash
# 1. Health checks (while servers are running)
curl -sS http://localhost:3000/api/health
curl -sS http://127.0.0.1:8000/readyz   # Only in Option B (two-service mode)

# 2. Typecheck, Vite production build, Python lint & FastAPI tests
npm run lint && npm run build
cd backend && ruff check app training cli_engine.py tests && pytest -q

# 3. Optional: Verify production Docker images build cleanly locally
docker build -f Dockerfile.frontend -t swarreel-frontend:local .
docker build -f backend/Dockerfile.api -t swarreel-backend-api:local backend
```

---

## 4. Google Cloud Production Setup (Terraform + Cloud Run GPU + CI/CD)

### Prerequisites
1. A **Google Cloud Project** with Billing enabled.
2. **NVIDIA L4 GPU quota** in your target region (for example `us-central1`, `us-east4`, `europe-west4`, or `asia-southeast1`) if deploying Cloud Run GPUs (`enable_gpu_cloud_run = true`) or GKE GPU node pools (`enable_gke = true`).
3. Tools installed for initial bootstrap: `gcloud` CLI, `terraform >= 1.7.0`, and GitHub repo Admin access (to configure Actions Variables/Secrets).

### Step 1 — Authenticate & Create Terraform State Bucket (Recommended)
If you want CI/CD (`terraform.yml`) to share remote Terraform state:
```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export TF_STATE_BUCKET="${PROJECT_ID}-swarreel-tfstate"

gcloud auth login
gcloud auth application-default login
gcloud config set project "$PROJECT_ID"

gcloud storage buckets create "gs://${TF_STATE_BUCKET}" --location="$REGION" --uniform-bucket-level-access
```
Then uncomment the `backend "gcs"` block inside `infra/terraform/providers.tf` (matching your bucket name) and commit that change.

### Step 2 — Day-0 Terraform Bootstrap (`deploy_services=false`)
Run Terraform **once with `deploy_services=false`** so Artifact Registry, VPC, Memorystore Redis, GCS buckets, Secret Manager shells, and Workload Identity Federation (WIF) are provisioned *before* your Docker images are pushed:

```bash
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars: set project_id, region, github_repo ("owner/repo"), etc.

terraform init -backend-config="bucket=${TF_STATE_BUCKET}"
terraform apply -var="deploy_services=false"
```

### Step 3 — Populate Real Secrets in GCP Secret Manager
Terraform creates secret shells without exposing your API keys in state/Git. Upload your real keys now:
```bash
echo -n "YOUR_REAL_GEMINI_API_KEY" | gcloud secrets versions add swarreel-prod-gemini-api-key --data-file=-

# Optional (only needed for gated Hugging Face models):
echo -n "YOUR_HUGGINGFACE_TOKEN" | gcloud secrets versions add swarreel-prod-hf-token --data-file=-
```

### Step 4 — Configure GitHub Actions Secrets & Variables
Grab the WIF outputs from Terraform (`terraform output`):
- `workload_identity_provider`
- `github_deployer_service_account`

In your GitHub repository (**Settings → Secrets and variables → Actions**):

**Actions Secrets:**
| Secret Name | Value |
| :--- | :--- |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Output `workload_identity_provider` from Terraform |
| `GCP_SERVICE_ACCOUNT` | Output `github_deployer_service_account` from Terraform |

**Actions Variables:**
| Variable Name | Example Value | Notes |
| :--- | :--- | :--- |
| `GCP_PROJECT_ID` | `my-gcp-project` | Required to enable cloud deploy jobs |
| `GCP_REGION` | `us-central1` | Must match `region` in Terraform |
| `GCP_TF_STATE_BUCKET` | `my-gcp-project-swarreel-tfstate` | Remote Terraform state bucket |
| `TF_DEPLOY_SERVICES` | `false` on day-0, then `true` | Controls Cloud Run creation in `terraform.yml` |
| `ENABLE_GKE` | `false` (or `true`) | Enables optional GKE GPU cluster |
| `GCP_GKE_CLUSTER` | `swarreel-prod-gke` | Set only if `ENABLE_GKE=true` |

### Step 5 — Push Images & Enable Cloud Run Services (`deploy_services=true`)
1. **Via GitHub Actions (Recommended):** Push to `main` (or trigger **Python Backend & GPU Worker CI/CD** and **Frontend Web & Gateway CI/CD** via Actions → **Run workflow**).
   - *Or push manually from your terminal:*
     ```bash
     REGION="us-central1"
     REGISTRY=$(terraform -chdir=infra/terraform output -raw artifact_registry_repo)
     gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

     docker build -f backend/Dockerfile.api -t "$REGISTRY/swarreel-backend-api:latest" backend
     docker push "$REGISTRY/swarreel-backend-api:latest"

     docker build -f backend/Dockerfile.gpu -t "$REGISTRY/swarreel-backend-gpu:latest" backend
     docker push "$REGISTRY/swarreel-backend-gpu:latest"

     docker build -f Dockerfile.frontend -t "$REGISTRY/swarreel-frontend:latest" .
     docker push "$REGISTRY/swarreel-frontend:latest"
     ```
2. Set GitHub Actions variable `TF_DEPLOY_SERVICES=true` (or trigger **Terraform GCP Infrastructure** with `deploy_services = true`) or apply locally:
   ```bash
   cd infra/terraform
   terraform apply -var="deploy_services=true"
   ```
3. Verify your live Cloud Run deployment:
   ```bash
   FRONTEND_URL=$(terraform output -raw frontend_url)
   echo "Live URL: $FRONTEND_URL"
   curl -sS "$FRONTEND_URL/api/health"
   # Expected: {"ok":true,"pythonEngine":"remote-fastapi-gpu"}
   ```
   All internal service URLs (`PYTHON_BACKEND_URL`, `VLLM_BASE_URL`, `REDIS_URL`, `GCS_BUCKET`) and Secret Manager keys are wired automatically by Terraform, and `server.ts` + `vllm_client.py` automatically attach GCP Metadata Server OIDC tokens when calling private `*.run.app` services.

---

## 5. Optional: Deploying to GKE GPU Cluster (`enable_gke = true`)

If you want persistent Kubernetes pods instead of (or alongside) Cloud Run GPUs:
1. Provision GKE via Terraform with `enable_gke = true`.
2. Fetch credentials and create the namespace + secrets:
   ```bash
   gcloud container clusters get-credentials swarreel-prod-gke --region us-central1
   kubectl create namespace swarreel
   kubectl -n swarreel create secret generic swarreel-secrets \
     --from-literal=GEMINI_API_KEY="YOUR_REAL_GEMINI_API_KEY" \
     --from-literal=HF_TOKEN="YOUR_HUGGINGFACE_TOKEN"
   ```
3. Update `GCS_BUCKET` in `infra/k8s/configmap.yaml` and replace `REGION`/`PROJECT_ID` in `infra/k8s/*-deployment.yaml` with your Artifact Registry path (`terraform output -raw artifact_registry_repo`).
4. Apply manifests:
   ```bash
   kubectl apply -k infra/k8s/
   ```
5. Set `GCP_GKE_CLUSTER=swarreel-prod-gke` in GitHub Actions Variables so `backend-cd.yml` and `frontend-cd.yml` roll out updates to GKE automatically.

---

## 6. Quick Troubleshooting

- **Terraform fails on first apply with "Container image not found":** You ran `deploy_services=true` before pushing Docker images. Run Step 2 (`deploy_services=false`), push images via CI/CD or `docker push`, then apply with `deploy_services=true`.
- **Cloud Run GPU fails quota check:** Request `NVIDIA_L4_GPUS` / Cloud Run GPU quota in your selected GCP region, or temporarily set `enable_gpu_cloud_run = false` in `terraform.tfvars` to run on CPU Cloud Run API + Gemini.
- **Local FFmpeg errors on audio transfer or captions:** Ensure FFmpeg includes `librubberband` and `libass` (`ffmpeg -filters | grep -E "rubberband|ass"`).
- **Note on `npm start` locally:** Use `npm run dev` locally (`tsx server.ts`). Production Docker images launch `npx tsx server.ts`.
