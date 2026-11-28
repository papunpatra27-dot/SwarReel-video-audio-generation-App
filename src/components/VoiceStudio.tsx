import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Bookmark,
  Check,
  Cpu,
  Download,
  Link2,
  Loader2,
  Mic,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
} from 'lucide-react';
import {
  AcousticFingerprint,
  SavedVoiceProfile,
  SourceLanguage,
  ThroatCalibrationSettings,
  VoiceConversionResult,
} from '../types';
import {
  analyzeVocalFingerprint,
  applyThroatToneToUsAudio,
  blobToBase64,
  createAudioContext,
  decodeBase64WavToAudioBuffer,
  decodeBlobToAudioBuffer,
  DEFAULT_THROAT_CALIBRATION,
} from '../audio/throatToneEngine';
import {
  analyzeVoiceOnServer,
  cloneVoiceExternalOnServer,
  convertVoiceToUsAccent,
  getJobStatus,
  startSpeakerTrainingJob,
  synthesizeScriptWithVoiceProfile,
  testExternalCloneEndpoint,
  transferThroatToneOnServer,
} from '../utils/api';

interface VoiceStudioProps {
  profiles: SavedVoiceProfile[];
  activeProfileId: string | null;
  onSelectProfile: (id: string) => void;
  onSaveProfile: (profile: SavedVoiceProfile) => void;
  onDeleteProfile: (id: string) => void;
  onSendToVideoDirector: (payload: {
    script: string;
    audioBuffer: AudioBuffer;
    wavBlob: Blob;
    profile: SavedVoiceProfile | null;
  }) => void;
}

const BAND_LABELS = [
  '80',
  '140',
  '250',
  '400',
  '650',
  '1k',
  '1.6k',
  '2.6k',
  '4.2k',
  '6.8k',
];

const LANGUAGES: Array<{ id: SourceLanguage; label: string }> = [
  { id: 'auto', label: 'Auto Detect' },
  { id: 'bn', label: 'Bengali (বাংলা)' },
  { id: 'hi', label: 'Hindi (हिन्दी)' },
  { id: 'en-IN', label: 'Indian English' },
];

const DELIVERY_TONES = [
  'Natural conversational storytelling',
  'Documentary narrator — calm & authoritative',
  'YouTube creator — warm & engaging',
  'Executive briefing — crisp & confident',
];

export const VoiceStudio: React.FC<VoiceStudioProps> = ({
  profiles,
  activeProfileId,
  onSelectProfile,
  onSaveProfile,
  onDeleteProfile,
  onSendToVideoDirector,
}) => {
  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) || null;

  const [sourceLanguage, setSourceLanguage] = useState<SourceLanguage>(
    activeProfile?.sourceLanguage || 'auto'
  );
  const [deliveryTone, setDeliveryTone] = useState<string>(DELIVERY_TONES[0]);
  const [profileName, setProfileName] = useState<string>('My Throat Profile');

  // Recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const [userFingerprint, setUserFingerprint] =
    useState<AcousticFingerprint | null>(activeProfile?.fingerprint || null);

  // Script & Conversion state
  const [manualScript, setManualScript] = useState('');
  const [isConverting, setIsConverting] = useState(false);
  const [isDspProcessing, setIsDspProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [conversionResult, setConversionResult] =
    useState<VoiceConversionResult | null>(null);
  const [editableUsScript, setEditableUsScript] = useState('');

  // Audio buffers for 3-way A/B playback
  const [rawUsBase64, setRawUsBase64] = useState<string | null>(null);
  const [rawUsBuffer, setRawUsBuffer] = useState<AudioBuffer | null>(null);
  const [rawUsUrl, setRawUsUrl] = useState<string | null>(null);
  const [matchedBuffer, setMatchedBuffer] = useState<AudioBuffer | null>(null);
  const [matchedWavBlob, setMatchedWavBlob] = useState<Blob | null>(null);
  const [matchedUrl, setMatchedUrl] = useState<string | null>(null);
  const [matchedFingerprint, setMatchedFingerprint] =
    useState<AcousticFingerprint | null>(null);
  const [activeEngineLabel, setActiveEngineLabel] = useState<string>(
    'Python 3.11 + FFmpeg Rubberband'
  );
  const [trainingSamples, setTrainingSamples] = useState<
    Array<{ id: string; label: string; audioBase64: string; mimeType: string }>
  >([]);
  const [isTrainingSpeaker, setIsTrainingSpeaker] = useState(false);
  const [trainingProgress, setTrainingProgress] = useState<{
    percent: number;
    message: string;
    resultSummary?: string;
  } | null>(null);
  const [recordedBase64, setRecordedBase64] = useState<string | null>(
    activeProfile?.referenceAudioBase64 || null
  );
  const [recordedMimeType, setRecordedMimeType] = useState<string>(
    activeProfile?.referenceMimeType || 'audio/webm'
  );
  const [externalCloneUrl, setExternalCloneUrl] = useState<string>(() => {
    try {
      return localStorage.getItem('swarreel_ext_clone_url') || '';
    } catch {
      return '';
    }
  });
  const [externalCloneMode, setExternalCloneMode] = useState<'auto' | 'rest' | 'gradio'>(() => {
    try {
      const m = localStorage.getItem('swarreel_ext_clone_mode');
      return m === 'rest' || m === 'gradio' ? m : 'auto';
    } catch {
      return 'auto';
    }
  });
  const [isTestingEndpoint, setIsTestingEndpoint] = useState(false);
  const [endpointTestStatus, setEndpointTestStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const [calibration, setCalibration] = useState<ThroatCalibrationSettings>(
    activeProfile?.calibration || DEFAULT_THROAT_CALIBRATION
  );

  // Active audio playback tracking
  const [playingTrack, setPlayingTrack] = useState<
    'original' | 'rawUs' | 'matched' | null
  >(null);

  const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number>(0);
  const timerRef = useRef<number>(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    if (activeProfile) {
      setUserFingerprint(activeProfile.fingerprint);
      setCalibration(activeProfile.calibration);
      setSourceLanguage(activeProfile.sourceLanguage);
      if (activeProfile.referenceAudioBase64) {
        setRecordedBase64(activeProfile.referenceAudioBase64);
        setRecordedMimeType(activeProfile.referenceMimeType || 'audio/webm');
      }
    }
  }, [activeProfile]);

  useEffect(() => {
    try {
      localStorage.setItem('swarreel_ext_clone_url', externalCloneUrl);
      localStorage.setItem('swarreel_ext_clone_mode', externalCloneMode);
    } catch {
      // ignore storage errors
    }
  }, [externalCloneUrl, externalCloneMode]);

  useEffect(() => {
    return () => {
      stopPlayback();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (timerRef.current) window.clearInterval(timerRef.current);
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);

  const stopPlayback = () => {
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current = null;
    }
    setPlayingTrack(null);
  };

  const togglePlayTrack = (
    track: 'original' | 'rawUs' | 'matched',
    url: string | null
  ) => {
    if (!url) return;
    if (playingTrack === track) {
      stopPlayback();
      return;
    }
    stopPlayback();
    const audio = new Audio(url);
    audioElRef.current = audio;
    setPlayingTrack(track);
    audio.onended = () => setPlayingTrack(null);
    audio.onerror = () => setPlayingTrack(null);
    audio.play().catch(() => setPlayingTrack(null));
  };

  const drawLiveWaveform = (analyser: AnalyserNode) => {
    const canvas = liveCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);

    const render = () => {
      analyser.getByteTimeDomainData(dataArray);
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, w, h);

      // Subtle centerline
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();

      ctx.strokeStyle = '#f97316';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      const sliceWidth = w / bufferLength;
      let x = 0;
      for (let i = 0; i < bufferLength; i++) {
        const v = dataArray[i] / 128.0;
        const y = (v * h) / 2;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        x += sliceWidth;
      }
      ctx.stroke();

      rafRef.current = requestAnimationFrame(render);
    };
    render();
  };

  const handleStartRecording = async () => {
    setErrorMsg(null);
    stopPlayback();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: true,
          autoGainControl: false,
        },
      });
      mediaStreamRef.current = stream;

      const ctx = createAudioContext();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      drawLiveWaveform(analyser);

      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime })
        : new MediaRecorder(stream);

      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };

      recorder.onstop = async () => {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        if (timerRef.current) window.clearInterval(timerRef.current);
        stream.getTracks().forEach((t) => t.stop());
        ctx.close().catch(() => {});

        const blob = new Blob(chunks, {
          type: recorder.mimeType || 'audio/webm',
        });
        await processIncomingVoiceSample(blob);
      };

      mediaRecorderRef.current = recorder;
      recorder.start(200);
      setIsRecording(true);
      setRecordingSec(0);
      timerRef.current = window.setInterval(() => {
        setRecordingSec((s) => s + 1);
      }, 1000);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? `Microphone access failed: ${err.message}`
          : 'Could not access microphone. Please allow mic permissions or upload an audio file.'
      );
    }
  };

  const handleStopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };

  const processIncomingVoiceSample = async (blob: Blob) => {
    try {
      if (recordedUrl) URL.revokeObjectURL(recordedUrl);
      const url = URL.createObjectURL(blob);
      setRecordedBlob(blob);
      setRecordedUrl(url);

      const audioBase64 = await blobToBase64(blob);
      const mime = blob.type || 'audio/webm';
      setRecordedBase64(audioBase64);
      setRecordedMimeType(mime);

      // Prefer server FFmpeg 20-band Goertzel analyzer when online; fallback to WebAudio
      try {
        const srvFp = await analyzeVoiceOnServer({
          audioBase64,
          mimeType: mime,
        });
        setUserFingerprint(srvFp);
        return;
      } catch {
        const decoded = await decodeBlobToAudioBuffer(blob);
        const fp = analyzeVocalFingerprint(decoded);
        setUserFingerprint(fp);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? `Could not decode audio: ${err.message}`
          : 'Unsupported audio format.'
      );
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    stopPlayback();
    await processIncomingVoiceSample(file);
    e.target.value = '';
  };

  const runThroatDspTransfer = async (
    rawBuffer: AudioBuffer,
    rawBase64: string | null,
    fp: AcousticFingerprint,
    cal: ThroatCalibrationSettings
  ) => {
    setIsDspProcessing(true);
    try {
      const refB64 = recordedBase64 || activeProfile?.referenceAudioBase64 || null;
      const trimmedExtUrl = externalCloneUrl.trim();
      if (rawBase64 && trimmedExtUrl && refB64) {
        try {
          const extRes = await cloneVoiceExternalOnServer({
            rawUsWavBase64: rawBase64,
            referenceAudioBase64: refB64,
            referenceMimeType: recordedMimeType || 'audio/webm',
            endpointUrl: trimmedExtUrl,
            mode: externalCloneMode,
          });
          const decodedBuf = await decodeBase64WavToAudioBuffer(
            extRes.matchedWavBase64
          );
          const wavBlob = await (
            await fetch(`data:audio/wav;base64,${extRes.matchedWavBase64}`)
          ).blob();
          if (matchedUrl) URL.revokeObjectURL(matchedUrl);
          setMatchedBuffer(decodedBuf);
          setMatchedWavBlob(wavBlob);
          setMatchedUrl(URL.createObjectURL(wavBlob));
          setMatchedFingerprint(extRes.matchedFingerprint);
          setActiveEngineLabel(`Neural Clone (${extRes.engine})`);
          return;
        } catch (extErr) {
          setErrorMsg(
            `External GPU clone fallback to local FFmpeg DSP: ${
              extErr instanceof Error ? extErr.message : 'Endpoint unreachable'
            }`
          );
        }
      }

      if (rawBase64) {
        try {
          const srvRes = await transferThroatToneOnServer({
            rawUsWavBase64: rawBase64,
            fingerprint: fp,
            calibration: cal,
          });
          const decodedBuf = await decodeBase64WavToAudioBuffer(
            srvRes.matchedWavBase64
          );
          const wavBlob = await (
            await fetch(`data:audio/wav;base64,${srvRes.matchedWavBase64}`)
          ).blob();
          if (matchedUrl) URL.revokeObjectURL(matchedUrl);
          setMatchedBuffer(decodedBuf);
          setMatchedWavBlob(wavBlob);
          setMatchedUrl(URL.createObjectURL(wavBlob));
          setMatchedFingerprint(srvRes.matchedFingerprint);
          setActiveEngineLabel('Python 3.11 + FFmpeg Rubberband');
          return;
        } catch {
          // Fallback seamlessly to local WebAudio DSP if offline
        }
      }

      const result = await applyThroatToneToUsAudio(rawBuffer, fp, cal);
      if (matchedUrl) URL.revokeObjectURL(matchedUrl);
      const newUrl = URL.createObjectURL(result.wavBlob);
      setMatchedBuffer(result.buffer);
      setMatchedWavBlob(result.wavBlob);
      setMatchedUrl(newUrl);
      setMatchedFingerprint(result.matchedFingerprint);
      setActiveEngineLabel('Offline WebAudio DSP');
    } finally {
      setIsDspProcessing(false);
    }
  };

  const handleConvertVoice = async () => {
    setErrorMsg(null);
    stopPlayback();

    if (!recordedBlob && !manualScript.trim()) {
      setErrorMsg(
        'Record your voice in Bengali, Hindi, or Indian English (or upload an audio sample / enter script text) first.'
      );
      return;
    }

    const effectiveFingerprint: AcousticFingerprint = userFingerprint || {
      f0MedianHz: 142,
      f0MinHz: 108,
      f0MaxHz: 185,
      spectralCentroidHz: 980,
      bandEnergies: [0.62, 0.72, 0.78, 0.75, 0.68, 0.56, 0.48, 0.42, 0.32, 0.22],
      chestResonance: 0.71,
      throatWarmth: 0.66,
      maskBrightness: 0.41,
      dynamicRangeDb: 16,
      durationSec: 6,
    };

    setIsConverting(true);
    try {
      let audioBase64: string | undefined;
      let mimeType: string | undefined;
      if (recordedBlob && !manualScript.trim()) {
        audioBase64 = await blobToBase64(recordedBlob);
        mimeType = recordedBlob.type || 'audio/webm';
      }

      const res = await convertVoiceToUsAccent({
        audioBase64,
        mimeType,
        sourceLanguage,
        acousticProfile: effectiveFingerprint,
        deliveryTone,
        customScript: manualScript.trim() || undefined,
      });

      setConversionResult(res);
      setEditableUsScript(res.usEnglishScript);

      // Decode raw US TTS WAV
      setRawUsBase64(res.rawUsWavBase64);
      const rawBuf = await decodeBase64WavToAudioBuffer(res.rawUsWavBase64);
      setRawUsBuffer(rawBuf);
      if (rawUsUrl) URL.revokeObjectURL(rawUsUrl);
      const rawBlob = await (
        await fetch(`data:audio/wav;base64,${res.rawUsWavBase64}`)
      ).blob();
      setRawUsUrl(URL.createObjectURL(rawBlob));

      // Apply Throat-Tone Transfer (FFmpeg rubberband/firequalizer, fallback WebAudio)
      await runThroatDspTransfer(
        rawBuf,
        res.rawUsWavBase64,
        effectiveFingerprint,
        calibration
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Voice conversion failed.');
    } finally {
      setIsConverting(false);
    }
  };

  const handleResynthesizeEditedScript = async () => {
    if (!editableUsScript.trim()) return;
    setErrorMsg(null);
    stopPlayback();
    setIsConverting(true);
    try {
      const baseVoice =
        conversionResult?.selectedBaseVoice ||
        activeProfile?.baseVoice ||
        'Fenrir';
      const speechStyle =
        conversionResult?.speechStyle ||
        activeProfile?.speechStyle ||
        'General American (en-US) accent with warm chest and throat resonance.';

      const res = await synthesizeScriptWithVoiceProfile({
        script: editableUsScript.trim(),
        sourceLanguage,
        baseVoice,
        speechStyle,
        adaptToUsEnglish: true,
      });

      setEditableUsScript(res.usEnglishScript);
      if (conversionResult) {
        setConversionResult({
          ...conversionResult,
          usEnglishScript: res.usEnglishScript,
          rawUsWavBase64: res.rawUsWavBase64,
          durationSec: res.durationSec,
          segments: res.segments,
        });
      }

      setRawUsBase64(res.rawUsWavBase64);
      const rawBuf = await decodeBase64WavToAudioBuffer(res.rawUsWavBase64);
      setRawUsBuffer(rawBuf);
      if (rawUsUrl) URL.revokeObjectURL(rawUsUrl);
      const rawBlob = await (
        await fetch(`data:audio/wav;base64,${res.rawUsWavBase64}`)
      ).blob();
      setRawUsUrl(URL.createObjectURL(rawBlob));

      if (userFingerprint) {
        await runThroatDspTransfer(
          rawBuf,
          res.rawUsWavBase64,
          userFingerprint,
          calibration
        );
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to re-synthesize script.'
      );
    } finally {
      setIsConverting(false);
    }
  };

  const handleSaveCurrentProfile = () => {
    if (!userFingerprint) return;
    const canStoreClip = recordedBase64 && recordedBase64.length < 1_400_000;
    const profile: SavedVoiceProfile = {
      id: `vp-${Date.now()}`,
      name: profileName.trim() || 'My Throat Profile',
      sourceLanguage,
      baseVoice:
        conversionResult?.selectedBaseVoice ||
        (userFingerprint.f0MedianHz < 135 ? 'Charon' : 'Fenrir'),
      speechStyle:
        conversionResult?.speechStyle ||
        `General American (en-US) accent matched to ${userFingerprint.f0MedianHz} Hz vocal register and ${Math.round(userFingerprint.throatWarmth * 100)}% throat warmth.`,
      throatNotes:
        conversionResult?.throatProfileSummary ||
        `F0 ${userFingerprint.f0MedianHz} Hz · Chest ${Math.round(userFingerprint.chestResonance * 100)}%`,
      fingerprint: userFingerprint,
      calibration,
      referenceAudioBase64: canStoreClip ? recordedBase64 : undefined,
      referenceMimeType: canStoreClip ? recordedMimeType : undefined,
      createdAt: Date.now(),
    };
    onSaveProfile(profile);
  };

  const handleAddCurrentClipToTraining = () => {
    if (!recordedBase64) return;
    setTrainingSamples((prev) => [
      ...prev.slice(-7),
      {
        id: `ts-${Date.now()}`,
        label: `Clip ${prev.length + 1} (${userFingerprint?.f0MedianHz || 145} Hz)`,
        audioBase64: recordedBase64,
        mimeType: recordedMimeType || 'audio/webm',
      },
    ]);
  };

  const handleUploadTrainingClips = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).slice(0, 8);
    if (files.length === 0) return;
    setErrorMsg(null);
    try {
      const added = await Promise.all(
        files.map(async (f, idx) => ({
          id: `tu-${Date.now()}-${idx}`,
          label: f.name.slice(0, 28),
          audioBase64: await blobToBase64(f),
          mimeType: f.type || 'audio/webm',
        }))
      );
      setTrainingSamples((prev) => [...prev, ...added].slice(0, 10));
    } catch {
      setErrorMsg('Failed to read selected training audio files.');
    }
    e.target.value = '';
  };

  const handleTrainSpeakerModel = async () => {
    const samplesToTrain =
      trainingSamples.length > 0
        ? trainingSamples
        : recordedBase64
          ? [
              {
                id: 'single',
                label: 'Current recording',
                audioBase64: recordedBase64,
                mimeType: recordedMimeType || 'audio/webm',
              },
            ]
          : [];

    if (samplesToTrain.length === 0) {
      setErrorMsg('Record or upload at least one voice clip before training your throat model.');
      return;
    }

    setErrorMsg(null);
    setIsTrainingSpeaker(true);
    setTrainingProgress({
      percent: 10,
      message: 'Starting Python speaker calibration job...',
    });

    try {
      const job = await startSpeakerTrainingJob({
        speakerName: profileName.trim() || 'Trained Speaker Profile',
        sourceLanguage,
        epochs: 28,
        samples: samplesToTrain.map((s) => ({
          audioBase64: s.audioBase64,
          mimeType: s.mimeType,
        })),
      });

      let current = job;
      for (let attempt = 0; attempt < 60; attempt++) {
        if (current.status === 'completed' || current.status === 'failed') break;
        setTrainingProgress({
          percent: current.progress || 25,
          message: current.message || 'Calibrating vocal-tract ensemble...',
        });
        await new Promise((r) => setTimeout(r, 700));
        current = await getJobStatus(job.jobId);
      }

      if (current.status === 'failed') {
        throw new Error(current.error || 'Speaker training job failed.');
      }
      if (current.status !== 'completed' || !current.result?.ensembleFingerprint) {
        throw new Error('Speaker training timed out before returning a calibrated profile.');
      }

      const trainedFp = current.result.ensembleFingerprint;
      setUserFingerprint(trainedFp);
      const saved: SavedVoiceProfile = {
        id: `vp-trained-${Date.now()}`,
        name: profileName.trim() || 'Trained Throat Model',
        sourceLanguage,
        baseVoice: trainedFp.f0MedianHz < 135 ? 'Charon' : trainedFp.f0MedianHz < 175 ? 'Fenrir' : 'Kore',
        speechStyle: `General American (en-US) accent calibrated from ${current.result.sampleCount} speaker clips (${trainedFp.f0MedianHz} Hz, ${Math.round(trainedFp.throatWarmth * 100)}% throat warmth).`,
        throatNotes: `${current.result.trainingMode} · ${current.result.sampleCount} clips (${current.result.totalVoicedDurationSec}s voiced)`,
        fingerprint: trainedFp,
        calibration,
        referenceAudioBase64:
          samplesToTrain[0].audioBase64.length < 1_400_000
            ? samplesToTrain[0].audioBase64
            : undefined,
        referenceMimeType: samplesToTrain[0].mimeType,
        createdAt: Date.now(),
      };
      onSaveProfile(saved);
      setTrainingProgress({
        percent: 100,
        message: 'Trained & saved throat profile',
        resultSummary: `${current.result.sampleCount} clips · ${current.result.totalVoicedDurationSec}s voiced · ${trainedFp.f0MedianHz} Hz`,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Speaker training failed.');
      setTrainingProgress(null);
    } finally {
      setIsTrainingSpeaker(false);
    }
  };

  const handleTestExternalEndpoint = async () => {
    if (!externalCloneUrl.trim()) {
      setEndpointTestStatus({
        ok: false,
        message: 'Paste an HTTPS Colab or Hugging Face Space URL first.',
      });
      return;
    }
    setIsTestingEndpoint(true);
    setEndpointTestStatus(null);
    try {
      const res = await testExternalCloneEndpoint(externalCloneUrl.trim());
      if (res.modeDetected && externalCloneMode === 'auto') {
        setExternalCloneMode(res.modeDetected);
      }
      setEndpointTestStatus({
        ok: Boolean(res.ok),
        message: res.message || res.error || 'Checked endpoint.',
      });
    } catch (err) {
      setEndpointTestStatus({
        ok: false,
        message: err instanceof Error ? err.message : 'Endpoint check failed.',
      });
    } finally {
      setIsTestingEndpoint(false);
    }
  };

  const formatTimer = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left 7 Columns: Voice Capture, Transcription & A/B Comparison */}
      <div className="lg:col-span-7 space-y-6">
        {/* Step 1: Capture Voice in Bengali / Hindi / Indian English */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
                01. Record or Upload Your Natural Voice
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
                Speak naturally in Bengali, Hindi, or Indian English. We measure your exact throat resonance and pitch to match it in a US accent.
              </p>
            </div>
          </div>

          {/* Language Selector */}
          <div className="space-y-2">
            <label className="text-xs font-medium text-slate-600 dark:text-slate-400">
              Spoken Language
            </label>
            <div className="flex flex-wrap gap-1.5 p-1 rounded-xl bg-slate-100 dark:bg-slate-800/80">
              {LANGUAGES.map((lang) => (
                <button
                  key={lang.id}
                  type="button"
                  onClick={() => setSourceLanguage(lang.id)}
                  className={`flex-1 min-w-[110px] min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                    sourceLanguage === lang.id
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {lang.label}
                </button>
              ))}
            </div>
          </div>

          {/* Live Waveform & Record Controls */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-950 p-4 space-y-4">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="inline-flex items-center gap-2 font-medium text-slate-200">
                {isRecording ? (
                  <>
                    <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />
                    Capturing microphone audio
                  </>
                ) : recordedBlob ? (
                  'Voice sample ready for throat-tone matching'
                ) : (
                  'Microphone idle — tap Record or upload audio'
                )}
              </span>
              <span className="font-mono-tabular text-slate-200">
                {formatTimer(recordingSec)}
              </span>
            </div>

            <canvas
              ref={liveCanvasRef}
              width={640}
              height={88}
              className="w-full h-[88px] rounded-lg bg-slate-900 block"
            />

            <div className="flex flex-wrap items-center gap-3">
              {!isRecording ? (
                <button
                  type="button"
                  onClick={handleStartRecording}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Mic className="w-4 h-4" />
                  <span>{recordedBlob ? 'Re-Record Voice' : 'Record Voice'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStopRecording}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Square className="w-4 h-4 fill-current" />
                  <span>Stop Recording</span>
                </button>
              )}

              <label className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-100 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer">
                <Upload className="w-4 h-4" />
                <span>Upload Audio</span>
                <input
                  type="file"
                  accept="audio/*"
                  onChange={handleFileUpload}
                  className="sr-only"
                />
              </label>

              {recordedUrl && (
                <button
                  type="button"
                  onClick={() => togglePlayTrack('original', recordedUrl)}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
                >
                  {playingTrack === 'original' ? (
                    <Pause className="w-4 h-4 text-orange-400" />
                  ) : (
                    <Play className="w-4 h-4 text-orange-400" />
                  )}
                  <span>Play Original</span>
                </button>
              )}
            </div>
          </div>

          {/* Delivery Tone & Optional Script */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="delivery-tone"
                className="text-xs font-medium text-slate-600 dark:text-slate-400"
              >
                US Delivery Cadence
              </label>
              <select
                id="delivery-tone"
                value={deliveryTone}
                onChange={(e) => setDeliveryTone(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-500"
              >
                {DELIVERY_TONES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="script-override"
                className="text-xs font-medium text-slate-600 dark:text-slate-400"
              >
                Optional Script Override (Bengali / Hindi / English)
              </label>
              <input
                id="script-override"
                type="text"
                value={manualScript}
                onChange={(e) => setManualScript(e.target.value)}
                placeholder="Leave blank to transcribe your recording..."
                className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400 pt-0.5">
                <span>Quick test:</span>
                <button
                  type="button"
                  onClick={() => {
                    setSourceLanguage('bn');
                    setManualScript(
                      'আজ আমি আপনাদের শোনাবো কীভাবে কলকাতা থেকে শুরু করে আমরা গ্লোবাল প্রোডাক্ট বানাচ্ছি।'
                    );
                  }}
                  className="text-orange-600 dark:text-orange-400 hover:underline cursor-pointer"
                >
                  Bengali
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSourceLanguage('hi');
                    setManualScript(
                      'आज मैं आपको बताऊँगा कि कैसे भारत के छोटे शहरों से बड़े ग्लोबल प्रोडक्ट बन रहे हैं।'
                    );
                  }}
                  className="text-orange-600 dark:text-orange-400 hover:underline cursor-pointer"
                >
                  Hindi
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSourceLanguage('en-IN');
                    setManualScript(
                      'Actually we are preponing the product launch tomorrow itself, kindly revert back once you check the build.'
                    );
                  }}
                  className="text-orange-600 dark:text-orange-400 hover:underline cursor-pointer"
                >
                  Indian English
                </button>
              </div>
            </div>
          </div>

          {errorMsg && (
            <div className="rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-800 dark:text-red-200">
              {errorMsg}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {userFingerprint
                ? `Throat profile ready · ${userFingerprint.f0MedianHz} Hz median pitch`
                : 'Record 4–10 seconds for best vocal-tract accuracy'}
            </span>
            <button
              type="button"
              onClick={handleConvertVoice}
              disabled={isConverting || isRecording}
              className="inline-flex items-center justify-center gap-2 min-h-[46px] px-6 py-2.5 rounded-xl bg-slate-900 dark:bg-orange-600 hover:bg-slate-800 dark:hover:bg-orange-700 disabled:opacity-50 text-white text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer"
            >
              {isConverting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Converting to Your US Accent...</span>
                </>
              ) : (
                <>
                  <Volume2 className="w-4 h-4" />
                  <span>Convert to Throat-Matched US Accent</span>
                </>
              )}
            </button>
          </div>
        </section>

        {/* Step 2: Output Comparison & Editable US Script */}
        {conversionResult && (
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
                  02. Throat-Matched US Accent Output
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {conversionResult.detectedLanguage} · Base Persona {conversionResult.selectedBaseVoice} · {conversionResult.durationSec.toFixed(1)}s · {activeEngineLabel}
                </p>
              </div>
              {matchedUrl && (
                <a
                  href={matchedUrl}
                  download={`swarreel-us-voice-${Date.now()}.wav`}
                  className="inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download WAV</span>
                </a>
              )}
            </div>

            {/* Original Transcript vs US English Script */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-4 space-y-1.5">
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Detected Original Speech ({conversionResult.detectedLanguage})
                </span>
                <p className="text-sm text-slate-800 dark:text-slate-200 leading-relaxed whitespace-pre-wrap">
                  {conversionResult.originalTranscript}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    US English Adaptation (Editable)
                  </span>
                  <button
                    type="button"
                    onClick={handleResynthesizeEditedScript}
                    disabled={isConverting}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-orange-600 dark:text-orange-400 hover:underline cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Re-Speak</span>
                  </button>
                </div>
                <textarea
                  rows={4}
                  value={editableUsScript}
                  onChange={(e) => setEditableUsScript(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            {/* 3-Way A/B Playback */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <button
                type="button"
                disabled={!recordedUrl}
                onClick={() => togglePlayTrack('original', recordedUrl)}
                className={`flex items-center justify-between gap-2 min-h-[48px] px-4 py-3 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-40 ${
                  playingTrack === 'original'
                    ? 'border-orange-500 bg-orange-50 dark:bg-orange-950/40'
                    : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                    1. Your Original
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Indian Accent / Native
                  </div>
                </div>
                {playingTrack === 'original' ? (
                  <Pause className="w-4 h-4 text-orange-600 shrink-0" />
                ) : (
                  <Play className="w-4 h-4 text-slate-500 shrink-0" />
                )}
              </button>

              <button
                type="button"
                disabled={!rawUsUrl}
                onClick={() => togglePlayTrack('rawUs', rawUsUrl)}
                className={`flex items-center justify-between gap-2 min-h-[48px] px-4 py-3 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-40 ${
                  playingTrack === 'rawUs'
                    ? 'border-orange-500 bg-orange-50 dark:bg-orange-950/40'
                    : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                    2. Base US Voice
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Before Throat DSP
                  </div>
                </div>
                {playingTrack === 'rawUs' ? (
                  <Pause className="w-4 h-4 text-orange-600 shrink-0" />
                ) : (
                  <Play className="w-4 h-4 text-slate-500 shrink-0" />
                )}
              </button>

              <button
                type="button"
                disabled={!matchedUrl || isDspProcessing}
                onClick={() => togglePlayTrack('matched', matchedUrl)}
                className={`flex items-center justify-between gap-2 min-h-[48px] px-4 py-3 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-40 ${
                  playingTrack === 'matched'
                    ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40'
                    : 'border-orange-500/60 bg-orange-50/50 dark:bg-orange-950/20 hover:bg-orange-50 dark:hover:bg-orange-950/35'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                    3. Throat-Matched US
                  </div>
                  <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                    Your Timbre + US Accent
                  </div>
                </div>
                {playingTrack === 'matched' ? (
                  <Pause className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <Play className="w-4 h-4 text-orange-600 shrink-0" />
                )}
              </button>
            </div>

            {/* Handoff CTA to Long Video Director */}
            {matchedBuffer && matchedWavBlob && (
              <div className="pt-2 flex justify-end">
                <button
                  type="button"
                  onClick={() =>
                    onSendToVideoDirector({
                      script: editableUsScript,
                      audioBuffer: matchedBuffer,
                      wavBlob: matchedWavBlob,
                      profile: activeProfile,
                    })
                  }
                  className="inline-flex items-center justify-center gap-2 min-h-[46px] px-6 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer"
                >
                  <span>Use This Voice in Long Video Director</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </section>
        )}
      </div>

      {/* Right 5 Columns: Throat-Tone Acoustic Fingerprint & DSP Calibration */}
      <div className="lg:col-span-5 space-y-6">
        {/* Vocal Tract & Throat-Tone Curve */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Throat-Tone Acoustic Fingerprint
            </h3>
            <span className="text-xs font-mono-tabular text-slate-500 dark:text-slate-400">
              {userFingerprint ? `${userFingerprint.f0MedianHz} Hz` : 'No sample'}
            </span>
          </div>

          {userFingerprint ? (
            <>
              {/* Key Tabular Metrics */}
              <div className="grid grid-cols-3 gap-3 border-y border-slate-100 dark:border-slate-800 py-3">
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Pitch Register
                  </div>
                  <div className="text-base font-semibold font-mono-tabular text-slate-900 dark:text-slate-100 mt-0.5">
                    {userFingerprint.f0MedianHz} Hz
                  </div>
                  <div className="text-[11px] font-mono-tabular text-slate-500">
                    {userFingerprint.f0MinHz}–{userFingerprint.f0MaxHz}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Chest Depth
                  </div>
                  <div className="text-base font-semibold font-mono-tabular text-slate-900 dark:text-slate-100 mt-0.5">
                    {Math.round(userFingerprint.chestResonance * 100)}%
                  </div>
                  <div className="text-[11px] text-slate-500">80–250 Hz</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Throat Warmth
                  </div>
                  <div className="text-base font-semibold font-mono-tabular text-slate-900 dark:text-slate-100 mt-0.5">
                    {Math.round(userFingerprint.throatWarmth * 100)}%
                  </div>
                  <div className="text-[11px] text-slate-500">400–1k Hz</div>
                </div>
              </div>

              {/* 10-Band Formant Spectral Envelope Chart */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span>10-Band Vocal Tract Envelope</span>
                  <span className="inline-flex items-center gap-3">
                    <span className="text-orange-600 dark:text-orange-400 font-medium">
                      Your Throat
                    </span>
                    {matchedFingerprint && (
                      <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                        Matched US
                      </span>
                    )}
                  </span>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-3">
                  <svg
                    viewBox="0 0 360 120"
                    className="w-full h-28 overflow-visible"
                    aria-label="10-band vocal formant profile"
                  >
                    {/* Grid lines */}
                    {[25, 55, 85].map((y) => (
                      <line
                        key={y}
                        x1="10"
                        y1={y}
                        x2="350"
                        y2={y}
                        stroke="currentColor"
                        className="text-slate-200 dark:text-slate-800"
                        strokeWidth="1"
                      />
                    ))}

                    {/* User Throat Curve */}
                    <polyline
                      fill="none"
                      stroke="#ea580c"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      points={userFingerprint.bandEnergies
                        .map(
                          (val, idx) =>
                            `${14 + idx * 36.8},${100 - val * 85}`
                        )
                        .join(' ')}
                    />

                    {/* Matched US Output Curve */}
                    {matchedFingerprint && (
                      <polyline
                        fill="none"
                        stroke="#10b981"
                        strokeWidth="2"
                        strokeDasharray="4 4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        points={matchedFingerprint.bandEnergies
                          .map(
                            (val, idx) =>
                              `${14 + idx * 36.8},${100 - val * 85}`
                          )
                          .join(' ')}
                      />
                    )}

                    {/* X-axis Hz labels */}
                    {BAND_LABELS.map((lbl, idx) => (
                      <text
                        key={lbl}
                        x={14 + idx * 36.8}
                        y="116"
                        textAnchor="middle"
                        className="fill-slate-400 text-[9px] font-mono"
                      >
                        {lbl}
                      </text>
                    ))}
                  </svg>
                </div>
              </div>
            </>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
              Record or upload 4–10 seconds of your voice to extract your vocal-tract formant signature.
            </div>
          )}

          {/* Calibration Sliders */}
          <div className="space-y-3 pt-1">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
                <Sliders className="w-3.5 h-3.5 text-orange-600" />
                Throat-Tone DSP Calibration
              </span>
              {rawUsBuffer && userFingerprint && (
                <button
                  type="button"
                  disabled={isDspProcessing}
                  onClick={() =>
                    runThroatDspTransfer(rawUsBuffer, rawUsBase64, userFingerprint, calibration)
                  }
                  className="inline-flex items-center gap-1 text-xs font-semibold text-orange-600 dark:text-orange-400 hover:underline cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3 h-3 ${isDspProcessing ? 'animate-spin' : ''}`}
                  />
                  <span>Re-Apply Live</span>
                </button>
              )}
            </div>

            <CalibrationSlider
              label="Pitch Register Lock"
              value={calibration.pitchLockStrength}
              unit="%"
              min={0}
              max={100}
              onChange={(v) =>
                setCalibration((c) => ({ ...c, pitchLockStrength: v }))
              }
            />
            <CalibrationSlider
              label="Throat Formant Match"
              value={calibration.throatFormantMatch}
              unit="%"
              min={0}
              max={100}
              onChange={(v) =>
                setCalibration((c) => ({ ...c, throatFormantMatch: v }))
              }
            />
            <CalibrationSlider
              label="Chest Warmth Boost"
              value={calibration.chestWarmthBoost}
              unit=" dB"
              min={-4}
              max={8}
              step={0.5}
              onChange={(v) =>
                setCalibration((c) => ({ ...c, chestWarmthBoost: v }))
              }
            />
            <CalibrationSlider
              label="Glottal Cord Texture"
              value={calibration.glottalPresence}
              unit="%"
              min={0}
              max={100}
              onChange={(v) =>
                setCalibration((c) => ({ ...c, glottalPresence: v }))
              }
            />
            <CalibrationSlider
              label="US Consonant Articulation"
              value={calibration.usArticulationClarity}
              unit="%"
              min={0}
              max={100}
              onChange={(v) =>
                setCalibration((c) => ({ ...c, usArticulationClarity: v }))
              }
            />
          </div>

          {/* Pluggable External GPU Neural Clone Bridge */}
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
                <Cpu className="w-3.5 h-3.5 text-orange-600" />
                External Neural Clone Hook (Seed-VC / OpenVoice)
              </span>
            </div>

            <div className="flex flex-wrap gap-2">
              <div className="relative flex-1 min-w-[180px]">
                <Link2 className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="url"
                  value={externalCloneUrl}
                  onChange={(e) => {
                    setExternalCloneUrl(e.target.value);
                    setEndpointTestStatus(null);
                  }}
                  placeholder="Optional HTTPS URL (.hf.space or REST /clone)"
                  aria-label="External neural voice clone HTTPS URL"
                  className="w-full min-h-[40px] pl-8 pr-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400"
                />
              </div>
              <select
                value={externalCloneMode}
                onChange={(e) =>
                  setExternalCloneMode(
                    e.target.value as 'auto' | 'rest' | 'gradio'
                  )
                }
                aria-label="External clone protocol mode"
                className="min-h-[40px] px-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-800 dark:text-slate-200"
              >
                <option value="auto">Auto</option>
                <option value="rest">REST /clone</option>
                <option value="gradio">Gradio HF</option>
              </select>
              <button
                type="button"
                disabled={isTestingEndpoint || !externalCloneUrl.trim()}
                onClick={handleTestExternalEndpoint}
                className="min-h-[40px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer"
              >
                {isTestingEndpoint ? 'Testing...' : 'Test'}
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <span>
                Leave blank for built-in FFmpeg Rubberband + 20-band EQ.
              </span>
              <button
                type="button"
                onClick={() => {
                  setExternalCloneUrl('https://plachta-seed-vc.hf.space');
                  setExternalCloneMode('gradio');
                  setEndpointTestStatus(null);
                }}
                className="text-orange-600 dark:text-orange-400 hover:underline font-medium cursor-pointer"
              >
                Use Public Seed-VC HF
              </button>
            </div>
            {endpointTestStatus && (
              <p
                className={`text-[11px] font-medium ${
                  endpointTestStatus.ok
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {endpointTestStatus.message}
              </p>
            )}
          </div>

          {/* Save Throat Profile & Multi-Sample Python Training */}
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
                <Sparkles className="w-3.5 h-3.5 text-orange-600" />
                Multi-Clip Speaker Training (Python)
              </span>
              <span className="text-[11px] font-mono-tabular text-slate-500">
                {trainingSamples.length} clips queued
              </span>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!recordedBase64}
                onClick={handleAddCurrentClipToTraining}
                className="inline-flex items-center gap-1 min-h-[36px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-orange-600" />
                <span>Add Current Clip</span>
              </button>

              <label className="inline-flex items-center gap-1 min-h-[36px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                <Upload className="w-3.5 h-3.5 text-orange-600" />
                <span>Upload Clips</span>
                <input
                  type="file"
                  accept="audio/*"
                  multiple
                  onChange={handleUploadTrainingClips}
                  className="sr-only"
                />
              </label>

              <button
                type="button"
                disabled={isTrainingSpeaker || (trainingSamples.length === 0 && !recordedBase64)}
                onClick={handleTrainSpeakerModel}
                className="flex-1 min-h-[36px] px-3 rounded-lg bg-orange-600 hover:bg-orange-700 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                {isTrainingSpeaker ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Training...</span>
                  </>
                ) : (
                  <span>Train Speaker Model</span>
                )}
              </button>
            </div>

            {trainingSamples.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {trainingSamples.map((ts) => (
                  <span
                    key={ts.id}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] text-slate-700 dark:text-slate-300"
                  >
                    <span className="truncate max-w-[140px]">{ts.label}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setTrainingSamples((prev) => prev.filter((x) => x.id !== ts.id))
                      }
                      aria-label={`Remove ${ts.label}`}
                      className="text-slate-400 hover:text-red-500 cursor-pointer"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            {trainingProgress && (
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-2.5 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-700 dark:text-slate-300 font-medium">
                  <span className="truncate">{trainingProgress.message}</span>
                  <span className="font-mono-tabular">{trainingProgress.percent}%</span>
                </div>
                {trainingProgress.resultSummary && (
                  <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-mono-tabular">
                    {trainingProgress.resultSummary}
                  </p>
                )}
              </div>
            )}
          </div>

          {userFingerprint && (
            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex gap-2">
              <input
                type="text"
                value={profileName}
                onChange={(e) => setProfileName(e.target.value)}
                placeholder="Profile name"
                className="flex-1 min-h-[42px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100"
              />
              <button
                type="button"
                onClick={handleSaveCurrentProfile}
                className="inline-flex items-center gap-1.5 min-h-[42px] px-4 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold hover:opacity-90 whitespace-nowrap cursor-pointer"
              >
                <Bookmark className="w-3.5 h-3.5" />
                <span>Save Profile</span>
              </button>
            </div>
          )}
        </section>

        {/* Saved Profiles List */}
        {profiles.length > 0 && (
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Saved Throat Profiles
            </h3>
            <div className="space-y-2">
              {profiles.map((p) => {
                const isActive = p.id === activeProfileId;
                return (
                  <div
                    key={p.id}
                    className={`flex items-center justify-between gap-2 rounded-xl border p-3 transition-colors ${
                      isActive
                        ? 'border-orange-500 bg-orange-50/50 dark:bg-orange-950/20'
                        : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectProfile(p.id)}
                      className="flex-1 text-left min-w-0 cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {isActive && (
                          <Check className="w-3.5 h-3.5 text-orange-600 shrink-0" />
                        )}
                        <span className="truncate">{p.name}</span>
                      </div>
                      <div className="text-xs font-mono-tabular text-slate-500 dark:text-slate-400 truncate mt-0.5">
                        {p.fingerprint.f0MedianHz} Hz · {p.baseVoice} ·{' '}
                        {Math.round(p.fingerprint.throatWarmth * 100)}% throat
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${p.name}`}
                      onClick={() => onDeleteProfile(p.id)}
                      className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};

const CalibrationSlider: React.FC<{
  label: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  step?: number;
  onChange: (val: number) => void;
}> = ({ label, value, unit, min, max, step = 1, onChange }) => (
  <div className="space-y-1">
    <div className="flex items-center justify-between text-xs">
      <span className="text-slate-600 dark:text-slate-400">{label}</span>
      <span className="font-mono-tabular font-semibold text-slate-900 dark:text-slate-100">
        {value}
        {unit}
      </span>
    </div>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      className="w-full accent-orange-600 cursor-pointer"
    />
  </div>
);
