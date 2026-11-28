export type SourceLanguage = 'bn' | 'hi' | 'en-IN' | 'auto';

export type GeminiVoiceName = 'Charon' | 'Fenrir' | 'Puck' | 'Kore' | 'Zephyr';

export type AspectRatio = '16:9' | '9:16';

export type SceneVisualType =
  | 'cinematic-horizon'
  | 'kinetic-typography'
  | 'neural-particles'
  | 'editorial-split'
  | 'waveform-stage'
  | 'media-backdrop';

export type CameraMotion =
  | 'zoom-in'
  | 'zoom-out'
  | 'pan-left'
  | 'pan-right'
  | 'drift';

export type ScenePalette =
  | 'slate-amber'
  | 'midnight-cyan'
  | 'emerald-noir'
  | 'warm-editorial'
  | 'crimson-dusk';

export type SceneTransition = 'crossfade' | 'dissolve' | 'wipe';

export interface AcousticFingerprint {
  f0MedianHz: number;
  f0MinHz: number;
  f0MaxHz: number;
  spectralCentroidHz: number;
  /** Normalized 10-band energy in dB-like log scale for [80, 140, 250, 400, 650, 1000, 1600, 2600, 4200, 6800] Hz */
  bandEnergies: number[];
  bandEnergies20?: number[];
  chestResonance: number; // 0..1
  throatWarmth: number; // 0..1
  maskBrightness: number; // 0..1
  dynamicRangeDb: number;
  durationSec: number;
  engine?: string;
}

export interface ThroatCalibrationSettings {
  pitchLockStrength: number; // 0..100
  throatFormantMatch: number; // 0..100
  chestWarmthBoost: number; // -6..+8 dB
  glottalPresence: number; // 0..100
  usArticulationClarity: number; // 0..100
}

export interface SavedVoiceProfile {
  id: string;
  name: string;
  sourceLanguage: SourceLanguage;
  baseVoice: GeminiVoiceName;
  speechStyle: string;
  throatNotes: string;
  fingerprint: AcousticFingerprint;
  calibration: ThroatCalibrationSettings;
  /** Optional trimmed reference audio clip (base64) used for external neural voice cloning (Seed-VC / OpenVoice) */
  referenceAudioBase64?: string;
  referenceMimeType?: string;
  createdAt: number;
}

export interface SynthesizedSegment {
  index: number;
  text: string;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface SceneTimingLock {
  sceneId: string;
  startSec: number;
  endSec: number;
  exactDurationSec: number;
  usEnglishText: string;
  segments: SynthesizedSegment[];
}

export interface VoiceConversionResult {
  originalTranscript: string;
  detectedLanguage: string;
  usEnglishScript: string;
  selectedBaseVoice: GeminiVoiceName;
  speechStyle: string;
  throatProfileSummary: string;
  rawUsWavBase64: string;
  durationSec: number;
  segments: SynthesizedSegment[];
}

export interface StockMediaResult {
  id: string;
  title: string;
  imageUrl: string;
  thumbUrl: string;
  source: 'wikimedia' | 'openverse' | 'pexels';
  credit: string;
}

export interface VideoScene {
  id: string;
  index: number;
  title: string;
  durationSec: number;
  lockedDurationSec?: number;
  narrationText: string;
  captionText: string;
  lowerThirdLabel: string;
  visualPrompt: string;
  sceneType: SceneVisualType;
  cameraMotion: CameraMotion;
  palette: ScenePalette;
  transition: SceneTransition;
  mediaDataUrl?: string;
  mediaType?: 'image' | 'video';
  mediaSource?: 'upload' | 'stock';
  stockMediaCredit?: string;
  audioSegments?: SynthesizedSegment[];
}

export interface VideoProject {
  id: string;
  title: string;
  topic: string;
  aspectRatio: AspectRatio;
  targetDurationSec: number;
  showCaptions: boolean;
  showLowerThirds: boolean;
  ambientBedEnabled: boolean;
  ambientVolume: number; // 0..1
  scenes: VideoScene[];
  createdAt: number;
}

export interface ExportedVideoRecord {
  id: string;
  title: string;
  aspectRatio: AspectRatio;
  durationSec: number;
  sizeBytes: number;
  mimeType: string;
  createdAt: number;
  blob: Blob;
  thumbnailDataUrl?: string;
}
