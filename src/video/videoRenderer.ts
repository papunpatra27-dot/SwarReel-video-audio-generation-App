import {
  AspectRatio,
  ScenePalette,
  VideoProject,
  VideoScene,
} from '../types';

export interface SceneMediaCache {
  images: Map<string, HTMLImageElement>;
  videos: Map<string, HTMLVideoElement>;
}

const PALETTE_THEMES: Record<
  ScenePalette,
  {
    bgTop: string;
    bgBottom: string;
    primary: string;
    secondary: string;
    accent: string;
    text: string;
    muted: string;
  }
> = {
  'slate-amber': {
    bgTop: '#0b1120',
    bgBottom: '#1e293b',
    primary: '#f97316',
    secondary: '#fbbf24',
    accent: '#38bdf8',
    text: '#f8fafc',
    muted: '#94a3b8',
  },
  'midnight-cyan': {
    bgTop: '#030712',
    bgBottom: '#0f172a',
    primary: '#0ea5e9',
    secondary: '#22d3ee',
    accent: '#a78bfa',
    text: '#f8fafc',
    muted: '#94a3b8',
  },
  'emerald-noir': {
    bgTop: '#041410',
    bgBottom: '#0f2922',
    primary: '#10b981',
    secondary: '#34d399',
    accent: '#fbbf24',
    text: '#ecfdf5',
    muted: '#a7f3d0',
  },
  'warm-editorial': {
    bgTop: '#1c1512',
    bgBottom: '#2d221c',
    primary: '#ea580c',
    secondary: '#f59e0b',
    accent: '#e7e5e4',
    text: '#fafaf9',
    muted: '#d6d3d1',
  },
  'crimson-dusk': {
    bgTop: '#160b14',
    bgBottom: '#2b1321',
    primary: '#e11d48',
    secondary: '#fb7185',
    accent: '#fdba74',
    text: '#fff1f2',
    muted: '#fda4af',
  },
};

export function getCanvasDimensions(aspectRatio: AspectRatio): {
  width: number;
  height: number;
} {
  return aspectRatio === '9:16'
    ? { width: 720, height: 1280 }
    : { width: 1280, height: 720 };
}

export async function preloadSceneMedia(
  scenes: VideoScene[]
): Promise<SceneMediaCache> {
  const images = new Map<string, HTMLImageElement>();
  const videos = new Map<string, HTMLVideoElement>();

  await Promise.all(
    scenes.map(async (scene) => {
      if (!scene.mediaDataUrl) return;
      if (scene.mediaType === 'video') {
        const video = document.createElement('video');
        video.src = scene.mediaDataUrl;
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        await new Promise<void>((resolve) => {
          const done = () => resolve();
          video.onloadeddata = done;
          video.onerror = done;
          setTimeout(done, 2500);
        });
        videos.set(scene.id, video);
      } else {
        const img = new Image();
        if (scene.mediaDataUrl.startsWith('https://')) {
          img.crossOrigin = 'anonymous';
        }
        img.src = scene.mediaDataUrl;
        await new Promise<void>((resolve) => {
          img.onload = () => resolve();
          img.onerror = () => resolve();
        });
        images.set(scene.id, img);
      }
    })
  );

  return { images, videos };
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const candidate = line ? `${line} ${w}` : w;
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function drawCoverMedia(
  ctx: CanvasRenderingContext2D,
  media: HTMLImageElement | HTMLVideoElement,
  naturalW: number,
  naturalH: number,
  width: number,
  height: number,
  motion: VideoScene['cameraMotion'],
  progress: number
) {
  if (!naturalW || !naturalH) return;
  const baseScale = Math.max(width / naturalW, height / naturalH);
  let zoom = 1.08;
  let offsetX = 0;
  let offsetY = 0;

  if (motion === 'zoom-in') {
    zoom = 1.02 + progress * 0.14;
  } else if (motion === 'zoom-out') {
    zoom = 1.16 - progress * 0.14;
  } else if (motion === 'pan-left') {
    zoom = 1.14;
    offsetX = (0.5 - progress) * width * 0.08;
  } else if (motion === 'pan-right') {
    zoom = 1.14;
    offsetX = (progress - 0.5) * width * 0.08;
  } else {
    zoom = 1.1 + Math.sin(progress * Math.PI) * 0.04;
    offsetY = Math.cos(progress * Math.PI) * height * 0.02;
  }

  const drawW = naturalW * baseScale * zoom;
  const drawH = naturalH * baseScale * zoom;
  const dx = (width - drawW) / 2 + offsetX;
  const dy = (height - drawH) / 2 + offsetY;
  ctx.drawImage(media, dx, dy, drawW, drawH);
}

export function computeSceneTimeline(scenes: VideoScene[]): Array<{
  scene: VideoScene;
  startSec: number;
  endSec: number;
}> {
  let cursor = 0;
  return scenes.map((scene) => {
    const startSec = cursor;
    const dur = scene.lockedDurationSec ?? scene.durationSec;
    const endSec = cursor + Math.max(1.5, dur);
    cursor = endSec;
    return { scene, startSec, endSec };
  });
}

export function renderVideoFrameAtTime(
  ctx: CanvasRenderingContext2D,
  project: VideoProject,
  globalTimeSec: number,
  audioLevel: number,
  mediaCache?: SceneMediaCache
) {
  const { width, height } = getCanvasDimensions(project.aspectRatio);
  const isVertical = project.aspectRatio === '9:16';
  const timeline = computeSceneTimeline(project.scenes);
  if (timeline.length === 0) return;

  const totalDur = timeline[timeline.length - 1].endSec;
  const t = Math.max(0, Math.min(globalTimeSec, totalDur));

  let activeIdx = timeline.findIndex((item) => t >= item.startSec && t < item.endSec);
  if (activeIdx === -1) activeIdx = timeline.length - 1;

  const entry = timeline[activeIdx];
  const scene = entry.scene;
  const sceneElapsed = t - entry.startSec;
  const sceneProgress = Math.min(
    1,
    Math.max(0, sceneElapsed / Math.max(0.1, scene.durationSec))
  );
  const theme = PALETTE_THEMES[scene.palette] || PALETTE_THEMES['slate-amber'];

  // 1. Base gradient sky/canvas
  const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
  bgGrad.addColorStop(0, theme.bgTop);
  bgGrad.addColorStop(1, theme.bgBottom);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // Subtle ambient radial glow reactive to audio
  const glowRadius = Math.max(width, height) * (0.48 + audioLevel * 0.14);
  const radGrad = ctx.createRadialGradient(
    width * (0.35 + Math.sin(t * 0.25) * 0.15),
    height * 0.35,
    10,
    width * 0.5,
    height * 0.45,
    glowRadius
  );
  radGrad.addColorStop(0, `${theme.primary}38`);
  radGrad.addColorStop(0.55, `${theme.secondary}14`);
  radGrad.addColorStop(1, 'transparent');
  ctx.fillStyle = radGrad;
  ctx.fillRect(0, 0, width, height);

  // 2. If user attached photo or B-roll video to this scene, draw it with Ken Burns motion
  const img = mediaCache?.images.get(scene.id);
  const vid = mediaCache?.videos.get(scene.id);

  if (vid && vid.readyState >= 2) {
    drawCoverMedia(
      ctx,
      vid,
      vid.videoWidth,
      vid.videoHeight,
      width,
      height,
      scene.cameraMotion,
      sceneProgress
    );
    ctx.fillStyle = 'rgba(2, 6, 23, 0.42)';
    ctx.fillRect(0, 0, width, height);
  } else if (img && img.complete && img.naturalWidth > 0) {
    drawCoverMedia(
      ctx,
      img,
      img.naturalWidth,
      img.naturalHeight,
      width,
      height,
      scene.cameraMotion,
      sceneProgress
    );
    ctx.fillStyle = 'rgba(2, 6, 23, 0.42)';
    ctx.fillRect(0, 0, width, height);
  } else {
    // 3. Procedural Cinematic Visual Engine
    if (scene.sceneType === 'cinematic-horizon') {
      // Parallax mountain/architectural horizon + volumetric light rays + floating particles
      const layers = 4;
      for (let l = 0; l < layers; l++) {
        const depth = (l + 1) / layers;
        const baseY = height * (0.52 + l * 0.1);
        const shift =
          (scene.cameraMotion === 'pan-left' ? -1 : 1) *
          sceneProgress *
          60 *
          depth;
        ctx.beginPath();
        ctx.moveTo(0, height);
        for (let x = -40; x <= width + 40; x += 40) {
          const wave =
            Math.sin((x + shift) * 0.004 * (l + 1) + l * 2.1) *
              (48 - l * 7) +
            Math.cos((x + shift * 0.6) * 0.011 + t * 0.2) * 18;
          ctx.lineTo(x, baseY + wave);
        }
        ctx.lineTo(width, height);
        ctx.closePath();
        ctx.fillStyle =
          l === layers - 1
            ? `${theme.bgTop}ee`
            : `rgba(15, 23, 42, ${0.28 + l * 0.16})`;
        ctx.fill();
      }
      // Floating dust motes
      for (let p = 0; p < 34; p++) {
        const px = ((p * 173 + t * (16 + (p % 5) * 6)) % (width + 40)) - 20;
        const py =
          ((p * 97 + Math.sin(t * 0.7 + p) * 28) % (height * 0.85)) + 30;
        const r = 1.5 + (p % 3) + audioLevel * 1.8;
        ctx.fillStyle = `${theme.secondary}${p % 2 === 0 ? '88' : '44'}`;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (scene.sceneType === 'neural-particles') {
      // Flowing ribbon waves reactive to audio amplitude
      for (let r = 0; r < 6; r++) {
        ctx.beginPath();
        const amp = (28 + r * 11) * (1 + audioLevel * 0.9);
        const yCenter = height * (0.42 + r * 0.045);
        for (let x = 0; x <= width; x += 16) {
          const y =
            yCenter +
            Math.sin(x * 0.0055 + t * (1.2 + r * 0.18) + r) * amp +
            Math.cos(x * 0.012 - t * 0.8) * (amp * 0.35);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle =
          r % 2 === 0 ? `${theme.primary}99` : `${theme.accent}77`;
        ctx.lineWidth = 2.5 - r * 0.25;
        ctx.stroke();
      }
    } else if (scene.sceneType === 'waveform-stage') {
      // Studio concentric acoustic resonance rings + live 48-bar voice spectrum
      const cx = width / 2;
      const cy = height * 0.44;
      for (let ring = 1; ring <= 4; ring++) {
        const rad =
          (isVertical ? 85 : 110) * ring * 0.55 +
          audioLevel * 28 * ring +
          Math.sin(t * 2 + ring) * 6;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.strokeStyle = `${theme.primary}${ring === 1 ? '88' : '33'}`;
        ctx.lineWidth = ring === 1 ? 3 : 1.5;
        ctx.stroke();
      }
      const bars = 44;
      const barSpan = width * (isVertical ? 0.78 : 0.62);
      const barW = barSpan / bars;
      const startX = (width - barSpan) / 2;
      for (let b = 0; b < bars; b++) {
        const distFromCenter = Math.abs(b - bars / 2) / (bars / 2);
        const envelope = 1 - distFromCenter * 0.75;
        const h =
          18 +
          envelope *
            (40 + audioLevel * 140) *
            (0.55 + 0.45 * Math.abs(Math.sin(t * 5.2 + b * 0.45)));
        ctx.fillStyle = b % 2 === 0 ? theme.primary : theme.secondary;
        const x = startX + b * barW + barW * 0.2;
        ctx.fillRect(x, cy - h / 2, barW * 0.6, h);
      }
    } else if (scene.sceneType === 'editorial-split') {
      // Editorial geometric architectural grid + big chapter numeral
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      const gridStep = 64;
      for (let x = 0; x < width; x += gridStep) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      for (let y = 0; y < height; y += gridStep) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      ctx.fillStyle = `${theme.primary}22`;
      ctx.fillRect(
        width * 0.08,
        height * 0.16,
        width * 0.84,
        height * 0.56
      );
      ctx.strokeStyle = `${theme.primary}88`;
      ctx.lineWidth = 2;
      ctx.strokeRect(
        width * 0.08,
        height * 0.16,
        width * 0.84,
        height * 0.56
      );
    } else {
      // kinetic-typography backdrop grid
      for (let i = 0; i < 14; i++) {
        const y = ((i * height) / 14 + t * 14) % height;
        ctx.fillStyle = 'rgba(255,255,255,0.03)';
        ctx.fillRect(0, y, width, 1);
      }
    }

    // Draw bold editorial scene headline for non-media scenes
    const paddingX = width * 0.1;
    const titleAlpha = Math.min(1, sceneElapsed * 2.2);
    ctx.save();
    ctx.globalAlpha = titleAlpha;
    ctx.fillStyle = theme.secondary;
    ctx.font = `600 ${isVertical ? 22 : 20}px "JetBrains Mono", monospace`;
    ctx.textAlign = 'left';
    ctx.fillText(
      `SCENE ${String(scene.index + 1).padStart(2, '0')}`,
      paddingX,
      height * (isVertical ? 0.24 : 0.26)
    );

    ctx.fillStyle = theme.text;
    const titleSize = isVertical ? 48 : 54;
    ctx.font = `700 ${titleSize}px "Bricolage Grotesque", sans-serif`;
    const titleLines = wrapText(ctx, scene.title, width - paddingX * 2);
    titleLines.slice(0, 3).forEach((line, idx) => {
      ctx.fillText(
        line,
        paddingX,
        height * (isVertical ? 0.3 : 0.34) + idx * (titleSize * 1.18)
      );
    });

    // Subtle visual prompt sub-note
    if (scene.visualPrompt && scene.sceneType !== 'waveform-stage') {
      ctx.fillStyle = theme.muted;
      ctx.font = `400 ${isVertical ? 22 : 20}px "DM Sans", sans-serif`;
      const descLines = wrapText(ctx, scene.visualPrompt, width - paddingX * 2);
      descLines.slice(0, 2).forEach((line, idx) => {
        ctx.fillText(
          line,
          paddingX,
          height * (isVertical ? 0.48 : 0.55) + idx * 30
        );
      });
    }
    ctx.restore();
  }

  // 4. Cinematic Vignette & Bottom Contrast Scrim
  const scrim = ctx.createLinearGradient(0, height * 0.55, 0, height);
  scrim.addColorStop(0, 'rgba(2, 6, 23, 0)');
  scrim.addColorStop(1, 'rgba(2, 6, 23, 0.88)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, height * 0.55, width, height * 0.45);

  // 5. Lower-Third Documentary Tag
  if (project.showLowerThirds && scene.lowerThirdLabel) {
    const lPad = width * 0.06;
    const lY = height * (project.showCaptions ? 0.72 : 0.84);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
    ctx.font = `600 ${isVertical ? 20 : 18}px "DM Sans", sans-serif`;
    const labelW = Math.min(
      width * 0.78,
      ctx.measureText(scene.lowerThirdLabel).width + 36
    );
    ctx.fillRect(lPad, lY - 28, labelW, 40);
    ctx.fillStyle = theme.primary;
    ctx.fillRect(lPad, lY - 28, 5, 40);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(scene.lowerThirdLabel, lPad + 18, lY - 2);
  }

  // 6. Synchronized Burned-In US English Captions
  if (project.showCaptions && scene.captionText) {
    const capFont = isVertical ? 28 : 26;
    ctx.font = `600 ${capFont}px "DM Sans", sans-serif`;
    ctx.textAlign = 'center';
    const maxCapW = width * 0.84;
    const lines = wrapText(ctx, scene.captionText, maxCapW).slice(0, 3);
    const lineH = capFont * 1.32;
    const blockH = lines.length * lineH + 22;
    const startY = height - blockH - (isVertical ? 84 : 44);

    ctx.fillStyle = 'rgba(2, 6, 23, 0.76)';
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 160);
    const boxW = Math.min(width * 0.9, widest + 48);
    ctx.beginPath();
    ctx.roundRect((width - boxW) / 2, startY, boxW, blockH, 12);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    lines.forEach((line, idx) => {
      ctx.fillText(line, width / 2, startY + 34 + idx * lineH);
    });
    ctx.textAlign = 'left';
  }

  // 7. Scene Transition Fade / Wipe
  const transDur = 0.55;
  if (sceneElapsed < transDur && activeIdx > 0) {
    const alpha = 1 - sceneElapsed / transDur;
    if (scene.transition === 'wipe') {
      ctx.fillStyle = theme.bgTop;
      ctx.fillRect(0, 0, width * alpha, height);
    } else {
      ctx.fillStyle = `rgba(2, 6, 23, ${alpha * 0.85})`;
      ctx.fillRect(0, 0, width, height);
    }
  }

  // 8. Thin top progress rule
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.fillRect(0, 0, width, 4);
  ctx.fillStyle = theme.primary;
  ctx.fillRect(0, 0, width * (t / Math.max(0.1, totalDur)), 4);
}

/**
 * Picks the best supported MediaRecorder video MIME type on Chrome/Android/Desktop.
 */
export function getSupportedVideoMimeType(): string {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  for (const mime of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return 'video/webm';
}

/**
 * Computes an RMS amplitude envelope array (30 samples/sec) from an AudioBuffer
 * so video visuals pulse smoothly in sync with the converted US voiceover.
 */
function buildAmplitudeEnvelope(
  audioBuffer: AudioBuffer | null,
  totalDurationSec: number,
  fps = 30
): Float32Array {
  const totalFrames = Math.ceil(totalDurationSec * fps);
  const env = new Float32Array(totalFrames);
  if (!audioBuffer) return env;

  const pcm = audioBuffer.getChannelData(0);
  const sr = audioBuffer.sampleRate;
  const samplesPerFrame = Math.floor(sr / fps);

  for (let f = 0; f < totalFrames; f++) {
    const start = f * samplesPerFrame;
    if (start >= pcm.length) break;
    const end = Math.min(pcm.length, start + samplesPerFrame);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      sumSq += pcm[i] * pcm[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    env[f] = Math.min(1, rms * 3.8);
  }
  return env;
}

export interface VideoExportProgress {
  percent: number;
  elapsedSec: number;
  totalSec: number;
  currentSceneTitle: string;
}

/**
 * Renders the complete long-form video with synchronized throat-matched US audio
 * and optional ambient background pad into a downloadable video Blob.
 */
export async function exportProjectToVideo(params: {
  project: VideoProject;
  voiceAudioBuffer: AudioBuffer | null;
  ambientAudioBuffer?: AudioBuffer | null;
  onProgress: (p: VideoExportProgress) => void;
  signal: AbortSignal;
}): Promise<{
  blob: Blob;
  mimeType: string;
  durationSec: number;
  thumbnailDataUrl: string;
}> {
  const { project, voiceAudioBuffer, ambientAudioBuffer, onProgress, signal } = params;
  const timeline = computeSceneTimeline(project.scenes);
  const timelineDuration =
    timeline.length > 0 ? timeline[timeline.length - 1].endSec : 15;
  const totalDurationSec = Math.max(
    timelineDuration,
    voiceAudioBuffer ? voiceAudioBuffer.duration : 0
  );

  const { width, height } = getCanvasDimensions(project.aspectRatio);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D video canvas.');
  }

  const mediaCache = await preloadSceneMedia(project.scenes);
  const fps = 30;
  const ampEnvelope = buildAmplitudeEnvelope(voiceAudioBuffer, totalDurationSec, fps);

  // Capture initial frame for thumbnail
  renderVideoFrameAtTime(ctx, project, 0.6, ampEnvelope[0] || 0.25, mediaCache);
  const thumbnailDataUrl = canvas.toDataURL('image/jpeg', 0.8);

  const audioCtx = new AudioContext();
  const dest = audioCtx.createMediaStreamDestination();

  // Route voiceover buffer into the recorded stream
  if (voiceAudioBuffer) {
    const voiceSrc = audioCtx.createBufferSource();
    voiceSrc.buffer = voiceAudioBuffer;
    const voiceGain = audioCtx.createGain();
    voiceGain.gain.value = 1.0;
    voiceSrc.connect(voiceGain);
    voiceGain.connect(dest);
    voiceSrc.start(audioCtx.currentTime + 0.05);
  }

  // Optional ambient musical bed
  if (project.ambientBedEnabled) {
    if (ambientAudioBuffer) {
      const ambSrc = audioCtx.createBufferSource();
      ambSrc.buffer = ambientAudioBuffer;
      ambSrc.loop = true;
      const ambGain = audioCtx.createGain();
      ambGain.gain.value = Math.min(0.35, Math.max(0.05, project.ambientVolume));
      ambSrc.connect(ambGain);
      ambGain.connect(dest);
      ambSrc.start(audioCtx.currentTime + 0.05);
    } else {
      // Soft synthesized warm studio drone pad (C2 + G2 + D3)
      const padGain = audioCtx.createGain();
      padGain.gain.value = Math.min(0.14, project.ambientVolume * 0.25);
      const lpf = audioCtx.createBiquadFilter();
      lpf.type = 'lowpass';
      lpf.frequency.value = 380;
      padGain.connect(lpf);
      lpf.connect(dest);

      [65.41, 98.0, 146.83].forEach((freq) => {
        const osc = audioCtx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = freq;
        osc.connect(padGain);
        osc.start(audioCtx.currentTime + 0.05);
      });
    }
  }

  // Start any B-roll video elements
  mediaCache.videos.forEach((v) => {
    v.currentTime = 0;
    v.play().catch(() => {});
  });

  const canvasStream = canvas.captureStream(fps);
  const combinedStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...dest.stream.getAudioTracks(),
  ]);

  const mimeType = getSupportedVideoMimeType();
  const recorder = new MediaRecorder(combinedStream, {
    mimeType,
    videoBitsPerSecond: project.aspectRatio === '9:16' ? 3_200_000 : 4_200_000,
    audioBitsPerSecond: 128_000,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  return await new Promise((resolve, reject) => {
    let rafId = 0;
    const startMs = performance.now();

    const cleanup = () => {
      cancelAnimationFrame(rafId);
      mediaCache.videos.forEach((v) => v.pause());
      audioCtx.close().catch(() => {});
    };

    signal.addEventListener('abort', () => {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
      cleanup();
      reject(new Error('Video export cancelled.'));
    });

    recorder.onerror = () => {
      cleanup();
      reject(new Error('MediaRecorder failed while encoding video.'));
    };

    recorder.onstop = () => {
      cleanup();
      if (signal.aborted) return;
      const blob = new Blob(chunks, { type: mimeType });
      resolve({
        blob,
        mimeType,
        durationSec: totalDurationSec,
        thumbnailDataUrl,
      });
    };

    recorder.start(250);

    const tick = () => {
      if (signal.aborted) return;
      const elapsedSec = (performance.now() - startMs) / 1000;
      const frameIdx = Math.min(
        ampEnvelope.length - 1,
        Math.max(0, Math.floor(elapsedSec * fps))
      );

      renderVideoFrameAtTime(
        ctx,
        project,
        elapsedSec,
        ampEnvelope[frameIdx] || 0,
        mediaCache
      );

      const activeScene =
        timeline.find((s) => elapsedSec >= s.startSec && elapsedSec < s.endSec)
          ?.scene || project.scenes[project.scenes.length - 1];

      onProgress({
        percent: Math.min(99, Math.round((elapsedSec / totalDurationSec) * 100)),
        elapsedSec: Math.min(totalDurationSec, elapsedSec),
        totalSec: totalDurationSec,
        currentSceneTitle: activeScene?.title || 'Finalizing',
      });

      if (elapsedSec >= totalDurationSec) {
        onProgress({
          percent: 100,
          elapsedSec: totalDurationSec,
          totalSec: totalDurationSec,
          currentSceneTitle: 'Encoding complete',
        });
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
        return;
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
  });
}
