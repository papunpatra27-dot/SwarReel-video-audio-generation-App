import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Film,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Lock,
  Mic,
  Music,
  Pause,
  Play,
  Plus,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  AspectRatio,
  CameraMotion,
  ExportedVideoRecord,
  SavedVoiceProfile,
  ScenePalette,
  SceneVisualType,
  SourceLanguage,
  VideoProject,
  VideoScene,
} from '../types';
import {
  concatAudioBuffers,
  createAudioContext,
  decodeBase64WavToAudioBuffer,
  decodeBlobToAudioBuffer,
  DEFAULT_THROAT_CALIBRATION,
  encodeAudioBufferToWav,
} from '../audio/throatToneEngine';
import {
  planLongFormVideo,
  renderMp4StreamOnServer,
  searchFreeStockBroll,
  synthesizeScenesLocked,
} from '../utils/api';
import {
  computeSceneTimeline,
  exportProjectToVideo,
  getCanvasDimensions,
  preloadSceneMedia,
  renderVideoFrameAtTime,
  SceneMediaCache,
  VideoExportProgress,
} from '../video/videoRenderer';

interface VideoDirectorProps {
  activeProfile: SavedVoiceProfile | null;
  incomingVoice: {
    script: string;
    audioBuffer: AudioBuffer;
    wavBlob: Blob;
    profile: SavedVoiceProfile | null;
  } | null;
  project: VideoProject;
  onChangeProject: (project: VideoProject) => void;
  onExportSaved: (record: ExportedVideoRecord) => Promise<void>;
  onGoToExports: () => void;
}

const DURATION_PRESETS = [
  { label: '30s', sec: 30 },
  { label: '1 min', sec: 60 },
  { label: '3 min', sec: 180 },
  { label: '5 min', sec: 300 },
  { label: '10 min', sec: 600 },
];

const VISUAL_MOODS = [
  'Documentary Editorial',
  'Cinematic Horizon',
  'Studio Acoustic Stage',
  'Modern Tech & Future',
  'Warm Storytelling',
];

const SCENE_TYPES: Array<{ id: SceneVisualType; label: string }> = [
  { id: 'cinematic-horizon', label: 'Cinematic Horizon' },
  { id: 'neural-particles', label: 'Particle Waves' },
  { id: 'waveform-stage', label: 'Voice Waveform Stage' },
  { id: 'editorial-split', label: 'Editorial Frame' },
  { id: 'kinetic-typography', label: 'Kinetic Typography' },
  { id: 'media-backdrop', label: 'Uploaded Photo / Clip' },
];

const PALETTES: Array<{ id: ScenePalette; label: string }> = [
  { id: 'slate-amber', label: 'Slate & Amber' },
  { id: 'midnight-cyan', label: 'Midnight Cyan' },
  { id: 'emerald-noir', label: 'Emerald Noir' },
  { id: 'warm-editorial', label: 'Warm Editorial' },
  { id: 'crimson-dusk', label: 'Crimson Dusk' },
];

const MOTIONS: Array<{ id: CameraMotion; label: string }> = [
  { id: 'zoom-in', label: 'Slow Zoom In' },
  { id: 'zoom-out', label: 'Slow Zoom Out' },
  { id: 'pan-left', label: 'Pan Left' },
  { id: 'pan-right', label: 'Pan Right' },
  { id: 'drift', label: 'Gentle Drift' },
];

export const VideoDirector: React.FC<VideoDirectorProps> = ({
  activeProfile,
  incomingVoice,
  project,
  onChangeProject,
  onExportSaved,
  onGoToExports,
}) => {
  const [visualMood, setVisualMood] = useState(VISUAL_MOODS[0]);
  const [customMinutes, setCustomMinutes] = useState<string>('');
  const [voiceLanguage, setVoiceLanguage] = useState<SourceLanguage>('auto');

  const [isPlanning, setIsPlanning] = useState(false);
  const [isSynthesizingVoice, setIsSynthesizingVoice] = useState(false);
  const [synthProgress, setSynthProgress] = useState<{
    doneScenes: number;
    totalScenes: number;
    currentTitle: string;
    percent: number;
  } | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] =
    useState<VideoExportProgress | null>(null);
  const [lastExportUrl, setLastExportUrl] = useState<string | null>(null);
  const [lastExportMime, setLastExportMime] = useState<string>('video/webm');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Audio Buffers attached to this video project
  const [voiceBuffer, setVoiceBuffer] = useState<AudioBuffer | null>(
    incomingVoice?.audioBuffer || null
  );
  const [voiceWavBlob, setVoiceWavBlob] = useState<Blob | null>(
    incomingVoice?.wavBlob || null
  );
  const [ambientBuffer, setAmbientBuffer] = useState<AudioBuffer | null>(null);
  const [ambientBlob, setAmbientBlob] = useState<Blob | null>(null);
  const [ambientFileName, setAmbientFileName] = useState<string | null>(null);
  const [isServerMp4Rendering, setIsServerMp4Rendering] = useState(false);
  const [isFetchingBroll, setIsFetchingBroll] = useState(false);
  const [fetchingSceneId, setFetchingSceneId] = useState<string | null>(null);

  // Interactive Canvas Preview state
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mediaCacheRef = useRef<SceneMediaCache | undefined>(undefined);
  const [isPlayingPreview, setIsPlayingPreview] = useState(false);
  const [previewTimeSec, setPreviewTimeSec] = useState(0);

  const previewAudioCtxRef = useRef<AudioContext | null>(null);
  const previewVoiceSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const previewRafRef = useRef<number>(0);
  const exportAbortRef = useRef<AbortController | null>(null);

  // Sync incoming voice from VoiceStudio
  useEffect(() => {
    if (incomingVoice?.audioBuffer) {
      setVoiceBuffer(incomingVoice.audioBuffer);
      setVoiceWavBlob(incomingVoice.wavBlob);
    }
  }, [incomingVoice]);

  const timeline = useMemo(
    () => computeSceneTimeline(project.scenes),
    [project.scenes]
  );

  const totalSceneDurationSec = useMemo(
    () =>
      timeline.length > 0
        ? timeline[timeline.length - 1].endSec
        : project.targetDurationSec,
    [timeline, project.targetDurationSec]
  );

  const effectiveTotalDurationSec = Math.max(
    totalSceneDurationSec,
    voiceBuffer ? voiceBuffer.duration : 0
  );

  // Preload attached images/videos whenever scenes change
  useEffect(() => {
    let cancelled = false;
    preloadSceneMedia(project.scenes).then((cache) => {
      if (!cancelled) {
        mediaCacheRef.current = cache;
        drawSinglePreviewFrame(previewTimeSec, 0.22);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [project.scenes, project.aspectRatio, project.showCaptions, project.showLowerThirds]);

  const drawSinglePreviewFrame = (tSec: number, level = 0.25) => {
    const canvas = previewCanvasRef.current;
    if (!canvas) return;
    const { width, height } = getCanvasDimensions(project.aspectRatio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    renderVideoFrameAtTime(ctx, project, tSec, level, mediaCacheRef.current);
  };

  useEffect(() => {
    if (!isPlayingPreview) {
      drawSinglePreviewFrame(previewTimeSec, 0.2);
    }
  }, [
    previewTimeSec,
    project.aspectRatio,
    project.showCaptions,
    project.showLowerThirds,
    project.scenes,
  ]);

  useEffect(() => {
    return () => {
      stopPreviewPlayback();
      exportAbortRef.current?.abort();
    };
  }, []);

  const stopPreviewPlayback = () => {
    if (previewRafRef.current) cancelAnimationFrame(previewRafRef.current);
    try {
      previewVoiceSrcRef.current?.stop();
    } catch {
      // ignore
    }
    previewVoiceSrcRef.current = null;
    previewAudioCtxRef.current?.close().catch(() => {});
    previewAudioCtxRef.current = null;
    mediaCacheRef.current?.videos.forEach((v) => v.pause());
    setIsPlayingPreview(false);
  };

  const handleTogglePreview = async () => {
    if (isPlayingPreview) {
      stopPreviewPlayback();
      return;
    }
    setErrorMsg(null);
    const startOffset =
      previewTimeSec >= effectiveTotalDurationSec - 0.2 ? 0 : previewTimeSec;

    let analyser: AnalyserNode | null = null;
    let freqData: Uint8Array<ArrayBuffer> | null = null;

    if (voiceBuffer && startOffset < voiceBuffer.duration) {
      const ctx = createAudioContext();
      previewAudioCtxRef.current = ctx;
      const src = ctx.createBufferSource();
      src.buffer = voiceBuffer;
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      freqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      src.connect(analyser);
      analyser.connect(ctx.destination);
      src.start(0, startOffset);
      previewVoiceSrcRef.current = src;
    }

    mediaCacheRef.current?.videos.forEach((v) => {
      v.play().catch(() => {});
    });

    setIsPlayingPreview(true);
    const startWall = performance.now();

    const loop = () => {
      const elapsed = startOffset + (performance.now() - startWall) / 1000;
      let audioLevel = 0.15;
      if (analyser && freqData) {
        analyser.getByteFrequencyData(freqData);
        let sum = 0;
        for (let i = 0; i < freqData.length; i++) sum += freqData[i];
        audioLevel = Math.min(1, (sum / freqData.length / 255) * 2.4);
      }

      drawSinglePreviewFrame(elapsed, audioLevel);
      setPreviewTimeSec(Math.min(effectiveTotalDurationSec, elapsed));

      if (elapsed >= effectiveTotalDurationSec) {
        stopPreviewPlayback();
        setPreviewTimeSec(0);
        return;
      }
      previewRafRef.current = requestAnimationFrame(loop);
    };

    previewRafRef.current = requestAnimationFrame(loop);
  };

  const handlePlanStoryboard = async () => {
    setErrorMsg(null);
    stopPreviewPlayback();
    setIsPlanning(true);
    try {
      const customMin = Number(customMinutes);
      const targetSec =
        customMinutes && !Number.isNaN(customMin) && customMin > 0
          ? Math.min(900, Math.round(customMin * 60))
          : project.targetDurationSec;

      const scriptFromScenes = incomingVoice?.script?.trim() || undefined;
      const res = await planLongFormVideo({
        topic: project.topic || project.title,
        script: scriptFromScenes,
        targetDurationSec: targetSec,
        aspectRatio: project.aspectRatio,
        visualMood,
      });

      onChangeProject({
        ...project,
        title: res.projectTitle,
        targetDurationSec: targetSec,
        scenes: res.scenes,
      });
      setPreviewTimeSec(0);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to plan storyboard.'
      );
    } finally {
      setIsPlanning(false);
    }
  };

  const handleSynthesizeAllScenesVoice = async () => {
    const hasNarration = project.scenes.some((s) => s.narrationText.trim().length > 0);
    if (!hasNarration) {
      setErrorMsg('Add narration text to your scenes or plan a storyboard first.');
      return;
    }

    setErrorMsg(null);
    stopPreviewPlayback();
    setIsSynthesizingVoice(true);
    const totalScenes = project.scenes.length;
    setSynthProgress({
      doneScenes: 0,
      totalScenes,
      currentTitle: project.scenes[0]?.title || 'Starting batch 1',
      percent: 5,
    });

    try {
      const baseVoice = activeProfile?.baseVoice || 'Fenrir';
      const speechStyle =
        activeProfile?.speechStyle ||
        'General American (en-US) accent with warm chest and throat resonance, natural documentary pacing.';

      let externalCloneUrl = '';
      let externalCloneMode: 'auto' | 'rest' | 'gradio' = 'auto';
      try {
        externalCloneUrl = localStorage.getItem('swarreel_ext_clone_url') || '';
        const mode = localStorage.getItem('swarreel_ext_clone_mode');
        if (mode === 'rest' || mode === 'gradio') externalCloneMode = mode;
      } catch {
        // ignore
      }

      // Process scenes in small batches (2 per request) so 10-15+ minute videos never hit proxy timeouts
      const BATCH_SIZE = 2;
      const batchBuffers: AudioBuffer[] = [];
      const allTimings = new Map<
        string,
        {
          exactDurationSec: number;
          usEnglishText: string;
          segments: VideoScene['audioSegments'];
        }
      >();
      let accumulatedDurSec = 0;

      for (let startIdx = 0; startIdx < totalScenes; startIdx += BATCH_SIZE) {
        const batch = project.scenes.slice(startIdx, startIdx + BATCH_SIZE);
        setSynthProgress({
          doneScenes: startIdx,
          totalScenes,
          currentTitle: batch.map((b) => b.title).join(' · '),
          percent: Math.max(8, Math.round((startIdx / totalScenes) * 95)),
        });

        const res = await synthesizeScenesLocked({
          scenes: batch.map((s) => ({
            id: s.id,
            narrationText: s.narrationText,
          })),
          sourceLanguage: voiceLanguage,
          baseVoice,
          speechStyle,
          adaptToUsEnglish: true,
          fingerprint: activeProfile?.fingerprint,
          calibration: activeProfile?.calibration || DEFAULT_THROAT_CALIBRATION,
          externalCloneUrl: externalCloneUrl.trim() || undefined,
          externalCloneMode,
          referenceAudioBase64: activeProfile?.referenceAudioBase64,
          referenceMimeType: activeProfile?.referenceMimeType,
        });

        const batchBuf = await decodeBase64WavToAudioBuffer(res.masterWavBase64);
        batchBuffers.push(batchBuf);
        accumulatedDurSec += batchBuf.duration;

        for (const t of res.sceneTimings) {
          allTimings.set(t.sceneId, {
            exactDurationSec: t.exactDurationSec,
            usEnglishText: t.usEnglishText,
            segments: t.segments,
          });
        }
      }

      setSynthProgress({
        doneScenes: totalScenes,
        totalScenes,
        currentTitle: 'Stitching master voice track...',
        percent: 98,
      });

      const finalBuf = await concatAudioBuffers(batchBuffers);
      const finalBlob = encodeAudioBufferToWav(finalBuf);

      setVoiceBuffer(finalBuf);
      setVoiceWavBlob(finalBlob);

      const lockedScenes = project.scenes.map((s) => {
        const lock = allTimings.get(s.id);
        if (!lock) return s;
        return {
          ...s,
          durationSec: Math.max(2, Math.round(lock.exactDurationSec)),
          lockedDurationSec: lock.exactDurationSec,
          narrationText: lock.usEnglishText || s.narrationText,
          captionText: lock.usEnglishText || s.captionText,
          audioSegments: lock.segments,
        };
      });
      onChangeProject({
        ...project,
        targetDurationSec: Math.round(finalBuf.duration || accumulatedDurSec),
        scenes: lockedScenes,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to synthesize voiceover.'
      );
    } finally {
      setIsSynthesizingVoice(false);
      setSynthProgress(null);
    }
  };

  const handleFetchSceneStock = async (scene: VideoScene) => {
    setErrorMsg(null);
    setFetchingSceneId(scene.id);
    try {
      const q = (scene.visualPrompt || scene.title || project.topic || 'cinematic landscape').trim();
      const hits = await searchFreeStockBroll(q, 5);
      if (hits.length === 0) {
        setErrorMsg(`No free stock photography found for "${scene.title}". Try editing the visual prompt or uploading a photo.`);
        return;
      }
      const currentUrl = scene.mediaDataUrl;
      const pick = hits.find((h) => h.imageUrl !== currentUrl) || hits[0];
      updateScene(scene.id, {
        mediaDataUrl: pick.imageUrl,
        mediaType: 'image',
        mediaSource: 'stock',
        stockMediaCredit: pick.credit,
        sceneType: 'media-backdrop',
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Stock B-roll search failed.');
    } finally {
      setFetchingSceneId(null);
    }
  };

  const handleAutoFetchStockBroll = async () => {
    if (project.scenes.length === 0) return;
    setErrorMsg(null);
    setIsFetchingBroll(true);
    try {
      const usedUrls = new Set<string>();
      const updatedScenes = [...project.scenes];
      for (let i = 0; i < updatedScenes.length; i++) {
        const sc = updatedScenes[i];
        // Keep user-uploaded personal media intact
        if (sc.mediaDataUrl && sc.mediaSource === 'upload') continue;
        const query = (sc.visualPrompt || sc.title || project.topic || 'modern architecture').slice(0, 80);
        try {
          const hits = await searchFreeStockBroll(query, 6);
          const pick = hits.find((h) => !usedUrls.has(h.imageUrl)) || hits[0];
          if (pick) {
            usedUrls.add(pick.imageUrl);
            updatedScenes[i] = {
              ...sc,
              mediaDataUrl: pick.imageUrl,
              mediaType: 'image',
              mediaSource: 'stock',
              stockMediaCredit: pick.credit,
              sceneType: 'media-backdrop',
            };
          }
        } catch {
          // Skip individual scene search failure cleanly
        }
      }
      onChangeProject({ ...project, scenes: updatedScenes });
    } finally {
      setIsFetchingBroll(false);
    }
  };

  const handleUploadSceneMedia = async (
    sceneId: string,
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const isVideo = file.type.startsWith('video/');
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) return;
      onChangeProject({
        ...project,
        scenes: project.scenes.map((s) =>
          s.id === sceneId
            ? {
                ...s,
                mediaDataUrl: dataUrl,
                mediaType: isVideo ? 'video' : 'image',
                mediaSource: 'upload',
                stockMediaCredit: undefined,
                sceneType: 'media-backdrop',
              }
            : s
        ),
      });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleUploadAmbientAudio = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const buf = await decodeBlobToAudioBuffer(file);
      setAmbientBuffer(buf);
      setAmbientBlob(file);
      setAmbientFileName(file.name);
      onChangeProject({ ...project, ambientBedEnabled: true });
    } catch {
      setErrorMsg('Could not decode uploaded background music.');
    }
    e.target.value = '';
  };

  const handleServerMp4Render = async () => {
    if (project.scenes.length === 0) {
      setErrorMsg('Add at least one scene before exporting.');
      return;
    }
    setErrorMsg(null);
    stopPreviewPlayback();
    setIsServerMp4Rendering(true);

    try {
      const wavBlob =
        voiceWavBlob ||
        (voiceBuffer ? encodeAudioBufferToWav(voiceBuffer) : null);

      const res = await renderMp4StreamOnServer({
        project,
        voiceWavBlob: wavBlob,
        ambientAudioBlob: ambientBlob,
      });

      if (lastExportUrl) URL.revokeObjectURL(lastExportUrl);
      const url = URL.createObjectURL(res.blob);
      setLastExportUrl(url);
      setLastExportMime('video/mp4');

      // Capture preview canvas thumbnail safely
      let thumb: string | undefined;
      try {
        drawSinglePreviewFrame(0.5, 0.25);
        thumb = previewCanvasRef.current?.toDataURL('image/jpeg', 0.8);
      } catch {
        thumb = undefined;
      }

      await onExportSaved({
        id: `vid-${Date.now()}`,
        title: project.title || 'SwarReel MP4',
        aspectRatio: project.aspectRatio,
        durationSec: res.durationSec || effectiveTotalDurationSec,
        sizeBytes: res.blob.size,
        mimeType: 'video/mp4',
        createdAt: Date.now(),
        blob: res.blob,
        thumbnailDataUrl: thumb,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'MP4 rendering failed. Try Offline WebM instead.'
      );
    } finally {
      setIsServerMp4Rendering(false);
    }
  };

  const handleExportVideo = async () => {
    if (project.scenes.length === 0) {
      setErrorMsg('Add at least one scene before exporting.');
      return;
    }
    setErrorMsg(null);
    stopPreviewPlayback();

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setIsExporting(true);
    setExportProgress({
      percent: 0,
      elapsedSec: 0,
      totalSec: effectiveTotalDurationSec,
      currentSceneTitle: project.scenes[0]?.title || 'Starting render',
    });

    try {
      const result = await exportProjectToVideo({
        project,
        voiceAudioBuffer: voiceBuffer,
        ambientAudioBuffer: ambientBuffer,
        onProgress: setExportProgress,
        signal: controller.signal,
      });

      if (lastExportUrl) URL.revokeObjectURL(lastExportUrl);
      const url = URL.createObjectURL(result.blob);
      setLastExportUrl(url);
      setLastExportMime(result.mimeType);

      await onExportSaved({
        id: `vid-${Date.now()}`,
        title: project.title || 'SwarReel Video',
        aspectRatio: project.aspectRatio,
        durationSec: result.durationSec,
        sizeBytes: result.blob.size,
        mimeType: result.mimeType,
        createdAt: Date.now(),
        blob: result.blob,
        thumbnailDataUrl: result.thumbnailDataUrl,
      });
    } catch (err) {
      if ((err as Error).message !== 'Video export cancelled.') {
        setErrorMsg(
          err instanceof Error ? err.message : 'Video rendering failed.'
        );
      }
    } finally {
      setIsExporting(false);
      exportAbortRef.current = null;
    }
  };

  const updateScene = (sceneId: string, patch: Partial<VideoScene>) => {
    onChangeProject({
      ...project,
      scenes: project.scenes.map((s) =>
        s.id === sceneId ? { ...s, ...patch } : s
      ),
    });
  };

  const addScene = () => {
    const idx = project.scenes.length;
    const newScene: VideoScene = {
      id: `scene-${Date.now()}`,
      index: idx,
      title: `Chapter ${idx + 1}`,
      durationSec: 12,
      narrationText: '',
      captionText: 'Continue the story...',
      lowerThirdLabel: `Part ${idx + 1}`,
      visualPrompt: 'Atmospheric cinematic scene transition',
      sceneType: 'cinematic-horizon',
      cameraMotion: 'zoom-in',
      palette: 'slate-amber',
      transition: 'crossfade',
    };
    onChangeProject({
      ...project,
      scenes: [...project.scenes, newScene],
    });
  };

  const removeScene = (sceneId: string) => {
    if (project.scenes.length <= 1) return;
    onChangeProject({
      ...project,
      scenes: project.scenes
        .filter((s) => s.id !== sceneId)
        .map((s, idx) => ({ ...s, index: idx })),
    });
  };

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left 5 Columns: Long-Form Video Configuration & Scene Stack */}
      <div className="lg:col-span-5 space-y-6">
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
              Long-Form Video Director
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Plan unlimited multi-minute videos in 16:9 or 9:16 with your throat-matched US accent voice.
            </p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="video-topic"
              className="text-xs font-medium text-slate-600 dark:text-slate-400"
            >
              Video Topic or Story Brief
            </label>
            <textarea
              id="video-topic"
              rows={2}
              value={project.topic}
              onChange={(e) =>
                onChangeProject({ ...project, topic: e.target.value })
              }
              placeholder="e.g., How Indian founders are building global AI products from Kolkata and Bengaluru..."
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 p-3 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
            />
          </div>

          {/* Aspect Ratio + Duration */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
                Format
              </span>
              <div className="flex gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-800">
                {(['16:9', '9:16'] as AspectRatio[]).map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    onClick={() =>
                      onChangeProject({ ...project, aspectRatio: ratio })
                    }
                    className={`flex-1 min-h-[38px] rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      project.aspectRatio === ratio
                        ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {ratio === '16:9' ? '16:9 Wide' : '9:16 Reels'}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="visual-mood"
                className="text-xs font-medium text-slate-600 dark:text-slate-400"
              >
                Visual Mood
              </label>
              <select
                id="visual-mood"
                value={visualMood}
                onChange={(e) => setVisualMood(e.target.value)}
                className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-900 dark:text-slate-100"
              >
                {VISUAL_MOODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Target Duration Presets + Custom Minutes */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-600 dark:text-slate-400">
                Target Length (Free Unlimited)
              </span>
              <span className="font-mono-tabular text-slate-500">
                {formatTime(effectiveTotalDurationSec)}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {DURATION_PRESETS.map((preset) => (
                <button
                  key={preset.sec}
                  type="button"
                  onClick={() => {
                    setCustomMinutes('');
                    onChangeProject({
                      ...project,
                      targetDurationSec: preset.sec,
                    });
                  }}
                  className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                    !customMinutes && project.targetDurationSec === preset.sec
                      ? 'border-orange-500 bg-orange-50 dark:bg-orange-950/30 text-orange-700 dark:text-orange-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
              <input
                type="number"
                min={1}
                max={30}
                value={customMinutes}
                onChange={(e) => setCustomMinutes(e.target.value)}
                placeholder="Min"
                aria-label="Custom duration in minutes"
                className="w-16 min-h-[36px] px-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-mono-tabular text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={handlePlanStoryboard}
              disabled={isPlanning}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold hover:opacity-90 disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              {isPlanning ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Sparkles className="w-4 h-4" />
              )}
              <span>{isPlanning ? 'Planning...' : 'AI Plan Storyboard'}</span>
            </button>

            <button
              type="button"
              onClick={handleSynthesizeAllScenesVoice}
              disabled={isSynthesizingVoice || project.scenes.length === 0}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl border border-orange-500/60 bg-orange-50 dark:bg-orange-950/30 text-orange-800 dark:text-orange-200 text-xs font-semibold hover:bg-orange-100 dark:hover:bg-orange-950/50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              {isSynthesizingVoice ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Mic className="w-4 h-4" />
              )}
              <span>
                {isSynthesizingVoice
                  ? 'Locking Scene Audio...'
                  : activeProfile
                    ? 'Sync Throat Voice'
                    : 'Sync US Voice'}
              </span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleAutoFetchStockBroll}
            disabled={isFetchingBroll || project.scenes.length === 0}
            className="w-full inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 text-xs font-semibold disabled:opacity-50 transition-colors cursor-pointer"
          >
            {isFetchingBroll ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-orange-600" />
            ) : (
              <ImageIcon className="w-3.5 h-3.5 text-orange-600" />
            )}
            <span>
              {isFetchingBroll
                ? 'Fetching Free Stock Photography...'
                : 'Auto-Fetch Free Stock B-Roll for All Scenes'}
            </span>
          </button>

          {isSynthesizingVoice && synthProgress && (
            <div className="rounded-xl border border-orange-300 dark:border-orange-900 bg-orange-50 dark:bg-orange-950/35 p-3 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-semibold text-orange-900 dark:text-orange-200">
                <span className="truncate pr-2">
                  Batch {synthProgress.doneScenes}/{synthProgress.totalScenes} · {synthProgress.currentTitle}
                </span>
                <span className="font-mono-tabular shrink-0">{synthProgress.percent}%</span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-orange-200 dark:bg-orange-950 overflow-hidden">
                <div
                  className="h-full bg-orange-600 transition-all duration-300"
                  style={{ width: `${synthProgress.percent}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>
              Voice track:{' '}
              <strong className="text-slate-800 dark:text-slate-200">
                {voiceBuffer
                  ? `Ready (${voiceBuffer.duration.toFixed(1)}s)`
                  : 'Silent / Add via Voice Studio'}
              </strong>
            </span>
            <select
              value={voiceLanguage}
              onChange={(e) =>
                setVoiceLanguage(e.target.value as SourceLanguage)
              }
              aria-label="Scene script source language"
              className="text-xs bg-transparent border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1 text-slate-700 dark:text-slate-300"
            >
              <option value="auto">Script: Auto</option>
              <option value="bn">Script: Bengali</option>
              <option value="hi">Script: Hindi</option>
              <option value="en-IN">Script: Indian Eng</option>
            </select>
          </div>
        </section>

        {/* Editable Scene Timeline */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Scenes ({project.scenes.length})
            </h3>
            <button
              type="button"
              onClick={addScene}
              className="inline-flex items-center gap-1 min-h-[36px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Scene</span>
            </button>
          </div>

          <div className="space-y-3 max-h-[540px] overflow-y-auto pr-1">
            {project.scenes.map((scene, idx) => (
              <div
                key={scene.id}
                className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3.5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="text-xs font-mono-tabular font-semibold text-orange-600 dark:text-orange-400">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <input
                      type="text"
                      value={scene.title}
                      onChange={(e) =>
                        updateScene(scene.id, { title: e.target.value })
                      }
                      className="flex-1 min-w-0 bg-transparent text-sm font-semibold text-slate-900 dark:text-slate-100 focus:outline-none border-b border-transparent focus:border-orange-500"
                    />
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {scene.lockedDurationSec ? (
                      <Lock
                        className="w-3 h-3 text-emerald-600 dark:text-emerald-400"
                        aria-label="Duration locked to spoken audio"
                      />
                    ) : null}
                    <input
                      type="number"
                      min={2}
                      max={90}
                      value={scene.durationSec}
                      onChange={(e) =>
                        updateScene(scene.id, {
                          durationSec: Math.max(2, Number(e.target.value) || 6),
                          lockedDurationSec: undefined,
                        })
                      }
                      aria-label={`Scene ${idx + 1} duration seconds`}
                      className="w-14 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono-tabular text-right"
                    />
                    <span className="text-[11px] text-slate-500">s</span>
                    {project.scenes.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Delete scene ${idx + 1}`}
                        onClick={() => removeScene(scene.id)}
                        className="min-h-[32px] min-w-[32px] flex items-center justify-center rounded-lg text-slate-400 hover:text-red-600 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <textarea
                  rows={2}
                  value={scene.narrationText}
                  onChange={(e) =>
                    updateScene(scene.id, {
                      narrationText: e.target.value,
                      captionText: e.target.value,
                    })
                  }
                  placeholder="Spoken narration & subtitle text (Bengali, Hindi, or English)..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2 text-xs text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-orange-500"
                />

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={scene.sceneType}
                    onChange={(e) =>
                      updateScene(scene.id, {
                        sceneType: e.target.value as SceneVisualType,
                      })
                    }
                    className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-700 dark:text-slate-300"
                  >
                    {SCENE_TYPES.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.label}
                      </option>
                    ))}
                  </select>

                  <select
                    value={scene.palette}
                    onChange={(e) =>
                      updateScene(scene.id, {
                        palette: e.target.value as ScenePalette,
                      })
                    }
                    className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-700 dark:text-slate-300"
                  >
                    {PALETTES.map((pal) => (
                      <option key={pal.id} value={pal.id}>
                        {pal.label}
                      </option>
                    ))}
                  </select>

                  <select
                    value={scene.cameraMotion}
                    onChange={(e) =>
                      updateScene(scene.id, {
                        cameraMotion: e.target.value as CameraMotion,
                      })
                    }
                    className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-700 dark:text-slate-300"
                  >
                    {MOTIONS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>

                  <label className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
                    <ImagePlus className="w-3.5 h-3.5 text-orange-600" />
                    <span>{scene.mediaDataUrl ? 'Replace' : 'Photo/Clip'}</span>
                    <input
                      type="file"
                      accept="image/*,video/*"
                      onChange={(e) => handleUploadSceneMedia(scene.id, e)}
                      className="sr-only"
                    />
                  </label>

                  <button
                    type="button"
                    disabled={fetchingSceneId === scene.id}
                    onClick={() => handleFetchSceneStock(scene)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                  >
                    {fetchingSceneId === scene.id ? (
                      <Loader2 className="w-3 h-3 animate-spin text-orange-600" />
                    ) : (
                      <ImageIcon className="w-3.5 h-3.5 text-orange-600" />
                    )}
                    <span>Stock B-Roll</span>
                  </button>
                </div>

                {scene.stockMediaCredit && (
                  <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="truncate">{scene.stockMediaCredit}</span>
                    <button
                      type="button"
                      onClick={() =>
                        updateScene(scene.id, {
                          mediaDataUrl: undefined,
                          mediaType: undefined,
                          mediaSource: undefined,
                          stockMediaCredit: undefined,
                          sceneType: 'cinematic-horizon',
                        })
                      }
                      className="text-red-500 hover:underline ml-2 shrink-0 cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Right 7 Columns: Live Preview Stage & Real Video Renderer */}
      <div className="lg:col-span-7 space-y-6">
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100 truncate">
                {project.title || 'Preview Stage'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono-tabular">
                {project.aspectRatio} · {formatTime(effectiveTotalDurationSec)} ·{' '}
                {project.scenes.length} scenes
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleTogglePreview}
                className="inline-flex items-center gap-2 min-h-[42px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white text-xs font-semibold transition-colors cursor-pointer"
              >
                {isPlayingPreview ? (
                  <>
                    <Pause className="w-4 h-4 text-orange-400" />
                    <span>Pause</span>
                  </>
                ) : (
                  <>
                    <Play className="w-4 h-4 text-orange-400" />
                    <span>Preview</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Preview Canvas Container */}
          <div className="w-full rounded-xl overflow-hidden bg-slate-950 border border-slate-800 flex items-center justify-center">
            <canvas
              ref={previewCanvasRef}
              className={`block ${
                project.aspectRatio === '9:16'
                  ? 'h-[480px] w-auto max-w-full'
                  : 'w-full h-auto aspect-video'
              }`}
            />
          </div>

          {/* Timeline Scrubber */}
          <div className="space-y-1.5">
            <input
              type="range"
              min={0}
              max={Math.max(1, effectiveTotalDurationSec)}
              step={0.1}
              value={previewTimeSec}
              onChange={(e) => {
                if (isPlayingPreview) stopPreviewPlayback();
                setPreviewTimeSec(Number(e.target.value));
              }}
              aria-label="Video timeline scrubber"
              className="w-full accent-orange-600 cursor-pointer"
            />
            <div className="flex items-center justify-between text-xs font-mono-tabular text-slate-500">
              <span>{formatTime(previewTimeSec)}</span>
              <span>{formatTime(effectiveTotalDurationSec)}</span>
            </div>
          </div>

          {/* Overlay & Audio Mix Controls */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1 border-t border-slate-100 dark:border-slate-800">
            <label className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
              <span>US Captions</span>
              <input
                type="checkbox"
                checked={project.showCaptions}
                onChange={(e) =>
                  onChangeProject({ ...project, showCaptions: e.target.checked })
                }
                className="accent-orange-600 w-4 h-4"
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
              <span>Lower Thirds</span>
              <input
                type="checkbox"
                checked={project.showLowerThirds}
                onChange={(e) =>
                  onChangeProject({
                    ...project,
                    showLowerThirds: e.target.checked,
                  })
                }
                className="accent-orange-600 w-4 h-4"
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
              <span>Ambient Bed</span>
              <input
                type="checkbox"
                checked={project.ambientBedEnabled}
                onChange={(e) =>
                  onChangeProject({
                    ...project,
                    ambientBedEnabled: e.target.checked,
                  })
                }
                className="accent-orange-600 w-4 h-4"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer">
              <Music className="w-3.5 h-3.5 text-orange-600" />
              <span>
                {ambientFileName
                  ? `Music: ${ambientFileName}`
                  : 'Upload Custom Background Music (optional)'}
              </span>
              <input
                type="file"
                accept="audio/*"
                onChange={handleUploadAmbientAudio}
                className="sr-only"
              />
            </label>

            {project.ambientBedEnabled && (
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <span>Bed Vol</span>
                <input
                  type="range"
                  min={0.05}
                  max={0.35}
                  step={0.02}
                  value={project.ambientVolume}
                  onChange={(e) =>
                    onChangeProject({
                      ...project,
                      ambientVolume: Number(e.target.value),
                    })
                  }
                  className="w-24 accent-orange-600"
                />
              </div>
            )}
          </div>

          {errorMsg && (
            <div className="rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-800 dark:text-red-200">
              {errorMsg}
            </div>
          )}

          {/* Render & Export Bar */}
          {isExporting && exportProgress ? (
            <div className="rounded-xl border border-orange-300 dark:border-orange-900 bg-orange-50 dark:bg-orange-950/40 p-4 space-y-2.5">
              <div className="flex items-center justify-between text-xs font-semibold text-orange-950 dark:text-orange-100">
                <span>
                  Rendering: {exportProgress.currentSceneTitle} (
                  {exportProgress.percent}%)
                </span>
                <span className="font-mono-tabular">
                  {formatTime(exportProgress.elapsedSec)} /{' '}
                  {formatTime(exportProgress.totalSec)}
                </span>
              </div>
              <div className="w-full h-2 rounded-full bg-orange-200 dark:bg-orange-950 overflow-hidden">
                <div
                  className="h-full bg-orange-600 transition-all duration-200"
                  style={{ width: `${exportProgress.percent}%` }}
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => exportAbortRef.current?.abort()}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700 dark:text-red-400 hover:underline cursor-pointer"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>Cancel Render</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Python + FFmpeg H.264 MP4 export (NVENC GPU when deployed), or offline browser WebM render.
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleExportVideo}
                  disabled={isServerMp4Rendering}
                  className="inline-flex items-center justify-center gap-2 min-h-[46px] px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  <Film className="w-4 h-4" />
                  <span>Offline WebM</span>
                </button>

                <button
                  type="button"
                  onClick={handleServerMp4Render}
                  disabled={isServerMp4Rendering}
                  className="inline-flex items-center justify-center gap-2 min-h-[46px] px-6 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer"
                >
                  {isServerMp4Rendering ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Rendering Fast MP4...</span>
                    </>
                  ) : (
                    <>
                      <Film className="w-4 h-4" />
                      <span>Render Fast MP4</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {lastExportUrl && !isExporting && (
            <div className="rounded-xl border border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm font-medium text-emerald-900 dark:text-emerald-100">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>Video rendered and saved to My Exports.</span>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={lastExportUrl}
                  download={`${(project.title || 'swarreel-video')
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, '-')}.${
                    lastExportMime.includes('mp4') ? 'mp4' : 'webm'
                  }`}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download Video</span>
                </a>
                <button
                  type="button"
                  onClick={onGoToExports}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 rounded-lg border border-emerald-600 text-emerald-800 dark:text-emerald-200 text-xs font-semibold hover:bg-emerald-100 dark:hover:bg-emerald-900/40 whitespace-nowrap cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Open Library</span>
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
