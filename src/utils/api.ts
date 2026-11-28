import {
  AcousticFingerprint,
  AspectRatio,
  GeminiVoiceName,
  SceneTimingLock,
  SourceLanguage,
  StockMediaResult,
  ThroatCalibrationSettings,
  VideoProject,
  VideoScene,
  VoiceConversionResult,
} from '../types';

export function getApiBaseUrl(): string {
  const envBase = (
    (import.meta as unknown as { env?: Record<string, string> }).env
      ?.VITE_API_BASE_URL || ''
  ).trim();
  if (envBase && /^https?:\/\//i.test(envBase)) {
    return envBase.replace(/\/+$/, '');
  }
  try {
    const saved = (localStorage.getItem('swarreel_backend_url') || '').trim();
    if (saved && /^https?:\/\//i.test(saved)) {
      return saved.replace(/\/+$/, '');
    }
  } catch {
    // ignore storage errors
  }
  return '';
}

export function resolveApiUrl(path: string): string {
  const base = getApiBaseUrl();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

async function postJson<T>(url: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(resolveApiUrl(url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(data.error || `Request failed with status ${response.status}`);
  }
  return data;
}

export async function convertVoiceToUsAccent(params: {
  audioBase64?: string;
  mimeType?: string;
  sourceLanguage: SourceLanguage;
  acousticProfile: AcousticFingerprint;
  deliveryTone: string;
  customScript?: string;
}): Promise<VoiceConversionResult> {
  return postJson<VoiceConversionResult>('/api/voice/convert-and-profile', params);
}

export async function synthesizeScriptWithVoiceProfile(params: {
  script: string;
  sourceLanguage: SourceLanguage;
  baseVoice: GeminiVoiceName;
  speechStyle: string;
  adaptToUsEnglish: boolean;
}): Promise<{
  usEnglishScript: string;
  selectedBaseVoice: GeminiVoiceName;
  speechStyle: string;
  rawUsWavBase64: string;
  durationSec: number;
  segments: VoiceConversionResult['segments'];
}> {
  return postJson('/api/voice/synthesize-script', params);
}

export async function synthesizeScenesLocked(params: {
  scenes: Array<{ id: string; narrationText: string }>;
  sourceLanguage: SourceLanguage;
  baseVoice: GeminiVoiceName;
  speechStyle: string;
  adaptToUsEnglish: boolean;
  fingerprint?: AcousticFingerprint;
  calibration?: ThroatCalibrationSettings;
  externalCloneUrl?: string;
  externalCloneMode?: 'auto' | 'rest' | 'gradio';
  referenceAudioBase64?: string;
  referenceMimeType?: string;
}): Promise<{
  masterWavBase64: string;
  totalDurationSec: number;
  sceneTimings: SceneTimingLock[];
  engine: string;
}> {
  return postJson('/api/voice/synthesize-scenes', params);
}

export async function cloneVoiceExternalOnServer(params: {
  rawUsWavBase64: string;
  referenceAudioBase64: string;
  referenceMimeType: string;
  endpointUrl?: string;
  mode?: 'auto' | 'rest' | 'gradio';
}): Promise<{
  matchedWavBase64: string;
  matchedFingerprint: AcousticFingerprint;
  engine: string;
}> {
  return postJson('/api/voice/external-clone', params);
}

export async function testExternalCloneEndpoint(endpointUrl: string): Promise<{
  ok: boolean;
  status?: number;
  modeDetected?: 'rest' | 'gradio';
  message?: string;
  error?: string;
}> {
  return postJson('/api/voice/test-external', { endpointUrl });
}

export async function planLongFormVideo(params: {
  topic: string;
  script?: string;
  targetDurationSec: number;
  aspectRatio: AspectRatio;
  visualMood: string;
}): Promise<{
  projectTitle: string;
  scenes: VideoScene[];
}> {
  return postJson('/api/director/plan-video', params);
}

export async function searchFreeStockBroll(
  query: string,
  perPage = 6
): Promise<StockMediaResult[]> {
  const res = await fetch(
    resolveApiUrl(
      `/api/media/stock-broll?query=${encodeURIComponent(query)}&perPage=${perPage}`
    )
  );
  const data = (await res.json().catch(() => ({}))) as {
    results?: StockMediaResult[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `Stock B-roll search failed (${res.status})`);
  }
  return data.results || [];
}

export async function analyzeVoiceOnServer(params: {
  audioBase64: string;
  mimeType: string;
}): Promise<AcousticFingerprint> {
  return postJson<AcousticFingerprint>('/api/voice/analyze', params);
}

export async function transferThroatToneOnServer(params: {
  rawUsWavBase64: string;
  fingerprint: AcousticFingerprint;
  calibration: ThroatCalibrationSettings;
}): Promise<{
  matchedWavBase64: string;
  matchedFingerprint: AcousticFingerprint;
  appliedPitchRatio: number;
  engine: string;
}> {
  return postJson('/api/voice/throat-transfer', params);
}

export async function renderMp4StreamOnServer(params: {
  project: VideoProject;
  voiceWavBlob?: Blob | null;
  ambientAudioBlob?: Blob | null;
}): Promise<{
  blob: Blob;
  durationSec: number;
  engine: string;
}> {
  const form = new FormData();

  if (params.voiceWavBlob) {
    form.append('voiceWav', params.voiceWavBlob, 'voice.wav');
  }
  if (params.ambientAudioBlob) {
    form.append('ambientAudio', params.ambientAudioBlob, 'ambient.bin');
  }

  const sanitizedScenes = await Promise.all(
    params.project.scenes.map(async (sc, idx) => {
      let stockMediaUrl: string | undefined;
      if (sc.mediaDataUrl) {
        if (sc.mediaDataUrl.startsWith('data:')) {
          const mediaBlob = await (await fetch(sc.mediaDataUrl)).blob();
          const ext = mediaBlob.type.includes('video')
            ? 'mp4'
            : mediaBlob.type.includes('png')
              ? 'png'
              : 'jpg';
          form.append(`media_${idx}`, mediaBlob, `scene_${idx}.${ext}`);
        } else if (sc.mediaDataUrl.startsWith('https://')) {
          stockMediaUrl = sc.mediaDataUrl;
        }
      }

      return {
        id: sc.id,
        title: sc.title,
        durationSec: sc.durationSec,
        lockedDurationSec: sc.lockedDurationSec,
        captionText: sc.captionText,
        narrationText: sc.narrationText,
        lowerThirdLabel: sc.lowerThirdLabel,
        palette: sc.palette,
        sceneType: sc.sceneType,
        cameraMotion: sc.cameraMotion,
        mediaType: sc.mediaType,
        stockMediaUrl,
        audioSegments: sc.audioSegments,
      };
    })
  );

  form.append(
    'metadata',
    JSON.stringify({
      aspectRatio: params.project.aspectRatio,
      showCaptions: params.project.showCaptions,
      showLowerThirds: params.project.showLowerThirds,
      ambientBedEnabled: params.project.ambientBedEnabled,
      ambientVolume: params.project.ambientVolume,
      scenes: sanitizedScenes,
    })
  );

  const response = await fetch(resolveApiUrl('/api/video/render-mp4-stream'), {
    method: 'POST',
    body: form,
  });

  if (!response.ok) {
    const errJson = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    throw new Error(
      errJson.error || `Server streaming MP4 render failed (${response.status})`
    );
  }

  const durationSec = Number(response.headers.get('X-Render-Duration') || 0);
  const engine = response.headers.get('X-Render-Engine') || 'python3-ffmpeg-libx264';
  const blob = await response.blob();
  return { blob, durationSec, engine };
}

export interface TrainingJobStatus {
  jobId: string;
  jobType: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  message: string;
  result?: {
    speakerName: string;
    sourceLanguage: string;
    sampleCount: number;
    totalVoicedDurationSec: number;
    trainingMode: string;
    epochs: number;
    finalLoss: number;
    ensembleFingerprint: AcousticFingerprint;
    artifactUri?: string;
    checkpointUri?: string;
  } | null;
  error?: string | null;
}

export async function startSpeakerTrainingJob(params: {
  speakerName: string;
  sourceLanguage: SourceLanguage;
  epochs?: number;
  samples: Array<{ audioBase64: string; mimeType: string }>;
}): Promise<TrainingJobStatus> {
  return postJson<TrainingJobStatus>('/api/training/jobs', params);
}

export async function getJobStatus(jobId: string): Promise<TrainingJobStatus> {
  const res = await fetch(resolveApiUrl(`/api/jobs/${encodeURIComponent(jobId)}`));
  const data = (await res.json().catch(() => ({}))) as TrainingJobStatus & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Failed to fetch job status (${res.status})`);
  }
  return data;
}
