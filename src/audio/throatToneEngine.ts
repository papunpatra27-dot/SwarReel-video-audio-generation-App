import { AcousticFingerprint, ThroatCalibrationSettings } from '../types';

const FORMANT_BANDS_HZ = [80, 140, 250, 400, 650, 1000, 1600, 2600, 4200, 6800];

export const DEFAULT_THROAT_CALIBRATION: ThroatCalibrationSettings = {
  pitchLockStrength: 88,
  throatFormantMatch: 85,
  chestWarmthBoost: 2.0,
  glottalPresence: 42,
  usArticulationClarity: 78,
};

export function createAudioContext(): AudioContext {
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;
  return new Ctx();
}

export async function decodeBlobToAudioBuffer(blob: Blob): Promise<AudioBuffer> {
  const arrayBuffer = await blob.arrayBuffer();
  const ctx = createAudioContext();
  try {
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function decodeBase64WavToAudioBuffer(
  base64Wav: string
): Promise<AudioBuffer> {
  const binary = atob(base64Wav);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const ctx = createAudioContext();
  try {
    return await ctx.decodeAudioData(bytes.buffer.slice(0));
  } finally {
    await ctx.close().catch(() => {});
  }
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read audio file.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Autocorrelation pitch estimator for a single mono frame (65 Hz – 350 Hz).
 */
function estimateFrameF0(
  frame: Float32Array,
  sampleRate: number
): number | null {
  let rms = 0;
  for (let i = 0; i < frame.length; i++) {
    rms += frame[i] * frame[i];
  }
  rms = Math.sqrt(rms / frame.length);
  if (rms < 0.015) return null; // unvoiced / silence

  const minLag = Math.floor(sampleRate / 350);
  const maxLag = Math.min(Math.floor(sampleRate / 65), frame.length - 1);

  let bestLag = -1;
  let bestCorr = 0;
  let zeroLag = 0;
  for (let i = 0; i < frame.length - maxLag; i++) {
    zeroLag += frame[i] * frame[i];
  }
  if (zeroLag <= 1e-8) return null;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    let energyLag = 0;
    const len = frame.length - lag;
    for (let i = 0; i < len; i++) {
      sum += frame[i] * frame[i + lag];
      energyLag += frame[i + lag] * frame[i + lag];
    }
    const denom = Math.sqrt(zeroLag * energyLag) || 1;
    const normCorr = sum / denom;
    if (normCorr > bestCorr) {
      bestCorr = normCorr;
      bestLag = lag;
    }
  }

  if (bestLag > 0 && bestCorr > 0.42) {
    return sampleRate / bestLag;
  }
  return null;
}

/**
 * Goertzel power at a single target frequency for a windowed frame.
 */
function goertzelPower(
  frame: Float32Array,
  sampleRate: number,
  targetHz: number
): number {
  const n = frame.length;
  const k = Math.round((n * targetHz) / sampleRate);
  const omega = (2 * Math.PI * k) / n;
  const coeff = 2 * Math.cos(omega);
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const win = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
    s0 = frame[i] * win + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return Math.max(0, power) / (n * n);
}

/**
 * Extracts a real acoustic throat-tone & vocal fingerprint from any AudioBuffer.
 */
export function analyzeVocalFingerprint(
  audioBuffer: AudioBuffer
): AcousticFingerprint {
  const sampleRate = audioBuffer.sampleRate;
  const raw = audioBuffer.getChannelData(0);
  const frameSize = Math.min(2048, raw.length);
  const hopSize = Math.max(512, Math.floor(frameSize / 2));

  const f0Values: number[] = [];
  const bandSums = new Array<number>(FORMANT_BANDS_HZ.length).fill(0);
  let voicedFrames = 0;
  const frameRmsValues: number[] = [];

  for (let start = 0; start + frameSize <= raw.length; start += hopSize) {
    const frame = raw.subarray(start, start + frameSize);
    let rmsSq = 0;
    for (let i = 0; i < frame.length; i++) {
      rmsSq += frame[i] * frame[i];
    }
    const rms = Math.sqrt(rmsSq / frame.length);
    frameRmsValues.push(rms);

    if (rms < 0.015) continue;
    voicedFrames++;

    const f0 = estimateFrameF0(frame, sampleRate);
    if (f0 !== null) {
      f0Values.push(f0);
    }

    for (let b = 0; b < FORMANT_BANDS_HZ.length; b++) {
      if (FORMANT_BANDS_HZ[b] < sampleRate * 0.45) {
        bandSums[b] += goertzelPower(frame, sampleRate, FORMANT_BANDS_HZ[b]);
      }
    }
  }

  f0Values.sort((a, b) => a - b);
  const f0MedianHz =
    f0Values.length > 0
      ? f0Values[Math.floor(f0Values.length * 0.5)]
      : 145;
  const f0MinHz =
    f0Values.length > 0
      ? f0Values[Math.floor(f0Values.length * 0.1)]
      : Math.max(75, f0MedianHz - 25);
  const f0MaxHz =
    f0Values.length > 0
      ? f0Values[Math.floor(f0Values.length * 0.9)]
      : f0MedianHz + 35;

  const divisor = Math.max(1, voicedFrames);
  const bandLogEnergies = bandSums.map((sum) => {
    const avg = sum / divisor;
    // Convert power to smooth 0..1 perceptual energy curve
    const db = 10 * Math.log10(avg + 1e-10);
    return Math.min(1, Math.max(0, (db + 85) / 65));
  });

  // Normalize spectral centroid across our 10 perceptual bands
  let weightedFreq = 0;
  let totalWeight = 0;
  for (let i = 0; i < FORMANT_BANDS_HZ.length; i++) {
    const w = Math.pow(bandLogEnergies[i], 2);
    weightedFreq += FORMANT_BANDS_HZ[i] * w;
    totalWeight += w;
  }
  const spectralCentroidHz =
    totalWeight > 0 ? weightedFreq / totalWeight : 1050;

  const chestResonance =
    (bandLogEnergies[0] + bandLogEnergies[1] + bandLogEnergies[2]) / 3;
  const throatWarmth =
    (bandLogEnergies[3] + bandLogEnergies[4] + bandLogEnergies[5]) / 3;
  const maskBrightness =
    (bandLogEnergies[6] + bandLogEnergies[7] + bandLogEnergies[8]) / 3;

  const activeRms = frameRmsValues.filter((v) => v > 0.005).sort((a, b) => a - b);
  const p95 = activeRms[Math.floor(activeRms.length * 0.95)] || 0.2;
  const p20 = activeRms[Math.floor(activeRms.length * 0.2)] || 0.02;
  const dynamicRangeDb = Math.max(
    4,
    Math.min(32, 20 * Math.log10(p95 / Math.max(1e-4, p20)))
  );

  return {
    f0MedianHz: Number(f0MedianHz.toFixed(1)),
    f0MinHz: Number(f0MinHz.toFixed(1)),
    f0MaxHz: Number(f0MaxHz.toFixed(1)),
    spectralCentroidHz: Number(spectralCentroidHz.toFixed(0)),
    bandEnergies: bandLogEnergies.map((v) => Number(v.toFixed(3))),
    chestResonance: Number(chestResonance.toFixed(3)),
    throatWarmth: Number(throatWarmth.toFixed(3)),
    maskBrightness: Number(maskBrightness.toFixed(3)),
    dynamicRangeDb: Number(dynamicRangeDb.toFixed(1)),
    durationSec: Number(audioBuffer.duration.toFixed(2)),
  };
}

/**
 * Time-preserving granular Overlap-Add (OLA) pitch shifter.
 * Changes vocal fundamental pitch without changing speaking tempo/duration.
 */
function pitchShiftTimePreserving(
  input: Float32Array,
  sampleRate: number,
  pitchRatio: number
): Float32Array {
  if (Math.abs(pitchRatio - 1) < 0.015) {
    return input;
  }
  const clampedRatio = Math.min(1.36, Math.max(0.74, pitchRatio));
  const grainSize = Math.round(sampleRate * 0.036); // 36ms vocal grain
  const outHop = Math.round(grainSize / 2);
  const inHop = Math.max(32, Math.round(outHop / clampedRatio));

  // Build Hann window
  const win = new Float32Array(grainSize);
  for (let i = 0; i < grainSize; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (grainSize - 1)));
  }

  // First time-stretch via OLA, then resample by clampedRatio back to original length
  const stretchedLen = Math.max(
    input.length,
    Math.ceil((input.length / inHop) * outHop) + grainSize
  );
  const stretched = new Float32Array(stretchedLen);
  const norm = new Float32Array(stretchedLen);

  let inPos = 0;
  let outPos = 0;
  while (inPos + grainSize < input.length && outPos + grainSize < stretchedLen) {
    for (let i = 0; i < grainSize; i++) {
      stretched[outPos + i] += input[inPos + i] * win[i];
      norm[outPos + i] += win[i];
    }
    inPos += inHop;
    outPos += outHop;
  }

  for (let i = 0; i < stretchedLen; i++) {
    if (norm[i] > 1e-4) {
      stretched[i] /= norm[i];
    }
  }

  // Resample stretched signal to original length (yields shifted pitch at original speed)
  const output = new Float32Array(input.length);
  const step = stretchedLen / Math.max(1, input.length);
  for (let i = 0; i < input.length; i++) {
    const pos = i * step;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = stretched[Math.min(idx, stretchedLen - 1)];
    const s1 = stretched[Math.min(idx + 1, stretchedLen - 1)];
    output[i] = s0 + (s1 - s0) * frac;
  }

  return output;
}

function makeGlottalWarmthCurve(amount: number): Float32Array<ArrayBuffer> {
  const nSamples = 1024;
  const buffer = new ArrayBuffer(nSamples * Float32Array.BYTES_PER_ELEMENT);
  const curve = new Float32Array(buffer);
  const drive = 1 + (amount / 100) * 1.45;
  for (let i = 0; i < nSamples; i++) {
    const x = (i * 2) / nSamples - 1;
    // Slight even-order asymmetry mimics natural vocal fold closure warmth
    curve[i] = Math.tanh((x + 0.04 * x * x) * drive) / Math.tanh(drive);
  }
  return curve;
}

export function encodeAudioBufferToWav(audioBuffer: AudioBuffer): Blob {
  const numChannels = 1;
  const sampleRate = audioBuffer.sampleRate;
  const samples = audioBuffer.getChannelData(0);
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Transfers the user's measured throat tone, fundamental pitch register,
 * chest warmth, and 10-band vocal-tract formant profile onto the US-accent TTS buffer.
 */
export async function applyThroatToneToUsAudio(
  rawUsBuffer: AudioBuffer,
  userFingerprint: AcousticFingerprint,
  calibration: ThroatCalibrationSettings
): Promise<{
  buffer: AudioBuffer;
  wavBlob: Blob;
  ttsFingerprint: AcousticFingerprint;
  matchedFingerprint: AcousticFingerprint;
}> {
  const ttsFingerprint = analyzeVocalFingerprint(rawUsBuffer);
  const sampleRate = rawUsBuffer.sampleRate;

  // 1. Fundamental frequency (F0) register alignment
  const rawPitchRatio =
    userFingerprint.f0MedianHz / Math.max(70, ttsFingerprint.f0MedianHz);
  const lockBlend = calibration.pitchLockStrength / 100;
  const targetPitchRatio = 1 + (rawPitchRatio - 1) * lockBlend;

  const inputPcm = rawUsBuffer.getChannelData(0);
  const pitchedPcm = pitchShiftTimePreserving(
    inputPcm,
    sampleRate,
    targetPitchRatio
  );

  // 2. OfflineAudioContext 10-band Formant Matching + Glottal Warmth + Broadcast Clarity
  const offline = new OfflineAudioContext(1, pitchedPcm.length, sampleRate);
  const sourceBuffer = offline.createBuffer(1, pitchedPcm.length, sampleRate);
  sourceBuffer.getChannelData(0).set(pitchedPcm);

  const srcNode = offline.createBufferSource();
  srcNode.buffer = sourceBuffer;

  let prevNode: AudioNode = srcNode;

  // High-pass sub-rumble filter (clean 65Hz floor)
  const highpass = offline.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = 65;
  prevNode.connect(highpass);
  prevNode = highpass;

  // 10-band vocal-tract spectral envelope matching
  const formantMix = calibration.throatFormantMatch / 100;
  for (let i = 0; i < FORMANT_BANDS_HZ.length; i++) {
    const userBand = userFingerprint.bandEnergies[i] ?? 0.5;
    const ttsBand = ttsFingerprint.bandEnergies[i] ?? 0.5;
    // Map normalized perceptual difference into gentle dB EQ corrections
    let deltaDb = (userBand - ttsBand) * 18 * formantMix;
    // Extra emphasis on throat/pharyngeal zone (250Hz - 1kHz)
    if (i >= 2 && i <= 5) {
      deltaDb *= 1.25;
    }
    deltaDb = Math.max(-9, Math.min(9, deltaDb));

    const eq = offline.createBiquadFilter();
    eq.type = 'peaking';
    eq.frequency.value = FORMANT_BANDS_HZ[i];
    eq.Q.value = i < 3 ? 1.3 : 1.8;
    eq.gain.value = deltaDb;
    prevNode.connect(eq);
    prevNode = eq;
  }

  // Chest warmth low-shelf (190 Hz)
  const chestShelf = offline.createBiquadFilter();
  chestShelf.type = 'lowshelf';
  chestShelf.frequency.value = 190;
  chestShelf.gain.value = calibration.chestWarmthBoost;
  prevNode.connect(chestShelf);
  prevNode = chestShelf;

  // Subtle glottal vocal fold warmth (WaveShaper)
  if (calibration.glottalPresence > 5) {
    const shaper = offline.createWaveShaper();
    shaper.curve = makeGlottalWarmthCurve(calibration.glottalPresence);
    shaper.oversample = '2x';
    prevNode.connect(shaper);
    prevNode = shaper;
  }

  // US consonant articulation presence (3.4 kHz gentle boost/cut)
  const usClarity = offline.createBiquadFilter();
  usClarity.type = 'highshelf';
  usClarity.frequency.value = 3400;
  usClarity.gain.value = ((calibration.usArticulationClarity - 50) / 50) * 3.5;
  prevNode.connect(usClarity);
  prevNode = usClarity;

  // Broadcast vocal dynamics compressor
  const compressor = offline.createDynamicsCompressor();
  compressor.threshold.value = -18;
  compressor.knee.value = 14;
  compressor.ratio.value = 3.2;
  compressor.attack.value = 0.004;
  compressor.release.value = 0.14;
  prevNode.connect(compressor);
  compressor.connect(offline.destination);

  srcNode.start(0);
  const rendered = await offline.startRendering();

  // Peak normalize cleanly to -1.0 dBFS so volume matches original voice
  const renderedData = rendered.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < renderedData.length; i++) {
    const abs = Math.abs(renderedData[i]);
    if (abs > peak) peak = abs;
  }
  if (peak > 0.01) {
    const gain = 0.89 / peak;
    for (let i = 0; i < renderedData.length; i++) {
      renderedData[i] *= gain;
    }
  }

  const wavBlob = encodeAudioBufferToWav(rendered);
  const matchedFingerprint = analyzeVocalFingerprint(rendered);

  return {
    buffer: rendered,
    wavBlob,
    ttsFingerprint,
    matchedFingerprint,
  };
}

/**
 * Concatenates multiple mono/stereo AudioBuffers sequentially into one 24 kHz mono AudioBuffer
 * for timeout-free batched multi-minute scene voice synthesis.
 */
export async function concatAudioBuffers(
  buffers: AudioBuffer[]
): Promise<AudioBuffer> {
  if (buffers.length === 0) {
    throw new Error('No audio buffers to concatenate.');
  }
  if (buffers.length === 1) {
    return buffers[0];
  }
  const targetRate = buffers[0].sampleRate || 24000;
  let totalSamples = 0;
  for (const buf of buffers) {
    totalSamples += Math.max(1, Math.round(buf.duration * targetRate));
  }

  const offline = new OfflineAudioContext(1, totalSamples, targetRate);
  let cursorSec = 0;
  for (const buf of buffers) {
    const src = offline.createBufferSource();
    src.buffer = buf;
    src.connect(offline.destination);
    src.start(cursorSec);
    cursorSec += buf.duration;
  }
  return await offline.startRendering();
}
