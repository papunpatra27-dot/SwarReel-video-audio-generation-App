try {
  await import('dotenv/config');
} catch {
  // Optional in container environments where env vars are injected directly
}
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { spawn } from 'child_process';
import crypto from 'crypto';
import dns from 'dns/promises';
import express from 'express';
import fs from 'fs';
import http from 'http';
import multer from 'multer';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';

interface AcousticProfilePayload {
  f0MedianHz?: number;
  f0MinHz?: number;
  f0MaxHz?: number;
  spectralCentroidHz?: number;
  bandEnergies?: number[];
  bandEnergies20?: number[];
  chestResonance?: number;
  throatWarmth?: number;
  maskBrightness?: number;
  dynamicRangeDb?: number;
  durationSec?: number;
  engine?: string;
}

interface CalibrationPayload {
  pitchLockStrength?: number;
  throatFormantMatch?: number;
  chestWarmthBoost?: number;
  glottalPresence?: number;
  usArticulationClarity?: number;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

type GeminiVoiceName = 'Charon' | 'Fenrir' | 'Puck' | 'Kore' | 'Zephyr';

function getAiClient(apiVersion?: 'v1' | 'v1beta'): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add your key in Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function formatErrorMessage(err: unknown): { status: number; message: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('GEMINI_API_KEY is not configured')) {
    return { status: 500, message: msg };
  }
  if (
    msg.includes('403') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('API_KEY_INVALID')
  ) {
    return {
      status: 403,
      message:
        'Gemini API key error or permission denied. Please check your key in Settings > Secrets.',
    };
  }
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message: 'Rate limit reached. Please wait a moment and try again.',
    };
  }
  if (msg.includes('503') || msg.includes('UNAVAILABLE')) {
    return {
      status: 503,
      message:
        'AI service is momentarily busy due to high demand. Please retry in a moment.',
    };
  }
  return { status: 500, message: msg || 'Unexpected server error.' };
}

/**
 * Splits long scripts into natural sentence-bounded chunks (~380 chars max)
 * so multi-minute narration synthesizes reliably across unlimited lengths.
 */
function splitIntoSpeechChunks(text: string, maxChars = 380): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const sentences = cleaned.match(/[^.!?]+[.!?]*\s*/g) || [cleaned];
  const chunks: string[] = [];
  let current = '';

  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if ((current + ' ' + sentence).trim().length <= maxChars) {
      current = (current + ' ' + sentence).trim();
    } else {
      if (current) chunks.push(current);
      if (sentence.length <= maxChars) {
        current = sentence;
      } else {
        // Hard wrap ultra-long clauses on commas or spaces
        const words = sentence.split(' ');
        let sub = '';
        for (const w of words) {
          if ((sub + ' ' + w).trim().length <= maxChars) {
            sub = (sub + ' ' + w).trim();
          } else {
            if (sub) chunks.push(sub);
            sub = w;
          }
        }
        current = sub;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Extracts raw PCM payload and audio format metadata from a RIFF WAV buffer.
 */
function parseWavPayload(wavBuffer: Buffer): {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
} {
  if (
    wavBuffer.length >= 44 &&
    wavBuffer.toString('ascii', 0, 4) === 'RIFF' &&
    wavBuffer.toString('ascii', 8, 12) === 'WAVE'
  ) {
    let offset = 12;
    let sampleRate = 24000;
    let channels = 1;
    let bitsPerSample = 16;
    while (offset + 8 <= wavBuffer.length) {
      const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
      const chunkSize = wavBuffer.readUInt32LE(offset + 4);
      if (chunkId === 'fmt ' && offset + 24 <= wavBuffer.length) {
        channels = wavBuffer.readUInt16LE(offset + 10);
        sampleRate = wavBuffer.readUInt32LE(offset + 12);
        bitsPerSample = wavBuffer.readUInt16LE(offset + 22);
      } else if (chunkId === 'data') {
        const dataStart = offset + 8;
        const dataEnd = Math.min(dataStart + chunkSize, wavBuffer.length);
        return {
          pcm: wavBuffer.subarray(dataStart, dataEnd),
          sampleRate,
          channels,
          bitsPerSample,
        };
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    return {
      pcm: wavBuffer.subarray(44),
      sampleRate,
      channels,
      bitsPerSample,
    };
  }
  return {
    pcm: wavBuffer,
    sampleRate: 24000,
    channels: 1,
    bitsPerSample: 16,
  };
}

function buildWavFromPcm(
  pcmChunks: Buffer[],
  sampleRate = 24000,
  channels = 1,
  bitsPerSample = 16
): Buffer {
  const totalPcmBytes = pcmChunks.reduce((sum, b) => sum + b.length, 0);
  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + totalPcmBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(totalPcmBytes, 40);

  return Buffer.concat([header, ...pcmChunks]);
}

async function synthesizeSegmentWav(
  _ai: GoogleGenAI,
  text: string,
  voiceName: GeminiVoiceName,
  style: string
): Promise<Buffer> {
  const aiBeta = getAiClient('v1beta');

  const tryInteractions = async (client: GoogleGenAI, modelName: string) => {
    const interaction = await client.interactions.create({
      model: modelName,
      input: [
        {
          type: 'text',
          text,
          annotations: [
            {
              type: 'speech_metadata',
              style,
            },
          ],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [
          {
            language: 'en-US',
            voice: voiceName,
          },
        ],
      },
    });
    const base64Audio = interaction.output_audio?.data;
    if (!base64Audio) {
      throw new Error(`No audio data returned by ${modelName} interactions`);
    }
    return Buffer.from(base64Audio, 'base64');
  };

  const tryGenerateContent = async (client: GoogleGenAI, modelName: string) => {
    const resp = await client.models.generateContent({
      model: modelName,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text,
              speechMetadata: { style },
            } as unknown as { text: string },
          ],
        },
      ],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
      },
    });
    const base64Audio =
      resp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!base64Audio) {
      throw new Error(`No audio data returned by ${modelName} generateContent`);
    }
    return Buffer.from(base64Audio, 'base64');
  };

  const attempts: Array<{ label: string; run: () => Promise<Buffer> }> = [
    {
      label: 'v1beta interactions gemini-3.8-flash-lite-tts',
      run: () => tryInteractions(aiBeta, 'gemini-3.8-flash-lite-tts'),
    },
    {
      label: 'v1beta generateContent gemini-3.8-flash-lite-tts',
      run: () => tryGenerateContent(aiBeta, 'gemini-3.8-flash-lite-tts'),
    },
    {
      label: 'v1beta interactions gemini-3.8-flash-tts',
      run: () => tryInteractions(aiBeta, 'gemini-3.8-flash-tts'),
    },
    {
      label: 'v1beta generateContent gemini-3.8-flash-tts',
      run: () => tryGenerateContent(aiBeta, 'gemini-3.8-flash-tts'),
    },
  ];

  let lastErr: unknown;
  for (const attempt of attempts) {
    for (let retry = 0; retry < 2; retry++) {
      try {
        return await attempt.run();
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes('GEMINI_API_KEY') ||
          msg.includes('403') ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('API_KEY_INVALID')
        ) {
          throw err;
        }
        if (
          retry === 0 &&
          (msg.includes('503') || msg.includes('UNAVAILABLE'))
        ) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        console.warn(`[TTS fallback after ${attempt.label}]:`, msg.slice(0, 180));
        break;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function synthesizeLongScript(
  ai: GoogleGenAI,
  usEnglishScript: string,
  voiceName: GeminiVoiceName,
  style: string
) {
  const chunks = splitIntoSpeechChunks(usEnglishScript, 380);
  if (chunks.length === 0) {
    throw new Error('No spoken text available to synthesize.');
  }

  const pcmParts: Buffer[] = [];
  const segments: Array<{
    index: number;
    text: string;
    startSec: number;
    endSec: number;
    durationSec: number;
  }> = [];

  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let cursorSec = 0;

  for (let i = 0; i < chunks.length; i++) {
    const wavBuf = await synthesizeSegmentWav(ai, chunks[i], voiceName, style);
    const parsed = parseWavPayload(wavBuf);
    sampleRate = parsed.sampleRate;
    channels = parsed.channels;
    bitsPerSample = parsed.bitsPerSample;

    const bytesPerSec = sampleRate * channels * (bitsPerSample / 8);
    const segDur = parsed.pcm.length / Math.max(1, bytesPerSec);

    // Add a short 180ms natural breath gap between chunks
    const gapSamples = i < chunks.length - 1 ? Math.floor(sampleRate * 0.18) : 0;
    const gapBuf = Buffer.alloc(gapSamples * channels * (bitsPerSample / 8));

    pcmParts.push(parsed.pcm);
    if (gapBuf.length > 0) {
      pcmParts.push(gapBuf);
    }

    const gapDur = gapSamples / sampleRate;
    segments.push({
      index: i,
      text: chunks[i],
      startSec: Number(cursorSec.toFixed(3)),
      endSec: Number((cursorSec + segDur).toFixed(3)),
      durationSec: Number(segDur.toFixed(3)),
    });
    cursorSec += segDur + gapDur;
  }

  const combinedWav = buildWavFromPcm(pcmParts, sampleRate, channels, bitsPerSample);
  return {
    audioBase64: combinedWav.toString('base64'),
    durationSec: Number(cursorSec.toFixed(3)),
    segments,
  };
}

function selectFallbackVoiceFromF0(f0Hz: number, chestResonance: number): GeminiVoiceName {
  if (f0Hz > 0 && f0Hz < 130) {
    return chestResonance > 0.55 ? 'Charon' : 'Fenrir';
  }
  if (f0Hz >= 130 && f0Hz < 175) {
    return 'Fenrir';
  }
  if (f0Hz >= 175 && f0Hz < 215) {
    return 'Kore';
  }
  return 'Zephyr';
}

const PYTHON_BIN = process.env.PYTHON_BIN || 'python3';
const PYTHON_CLI_PATH = path.resolve(__dirname, 'backend', 'cli_engine.py');
const PYTHON_BACKEND_URL = (process.env.PYTHON_BACKEND_URL || '').trim().replace(/\/+$/, '');

let cachedCloudRunToken: { audience: string; token: string; expiresAt: number } | null = null;

async function getCloudRunIdToken(audience: string): Promise<string | null> {
  if (!audience.startsWith('https://') || !audience.includes('.run.app')) {
    return null;
  }
  if (
    cachedCloudRunToken &&
    cachedCloudRunToken.audience === audience &&
    cachedCloudRunToken.expiresAt > Date.now()
  ) {
    return cachedCloudRunToken.token;
  }
  try {
    const metaUrl = `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(
      audience
    )}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const resp = await fetch(metaUrl, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (resp.ok) {
      const token = (await resp.text()).trim();
      if (token) {
        cachedCloudRunToken = {
          audience,
          token,
          expiresAt: Date.now() + 45 * 60 * 1000,
        };
        return token;
      }
    }
  } catch {
    // Not running on GCP metadata environment (e.g. GKE internal DNS or local preview)
  }
  return null;
}

async function fetchPythonBackend(
  apiPath: string,
  init: RequestInit = {}
): Promise<Response> {
  const url = `${PYTHON_BACKEND_URL}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
  const headers = new Headers(init.headers || {});
  const token = await getCloudRunIdToken(PYTHON_BACKEND_URL);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return fetch(url, { ...init, headers });
}

function runPythonBackend<T = Record<string, unknown>>(args: string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON_BIN, [PYTHON_CLI_PATH, ...args], {
      cwd: path.resolve(__dirname),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `Python backend exited with code ${code}`));
      }
      try {
        resolve(JSON.parse(stdout.trim() || '{}') as T);
      } catch {
        reject(new Error(`Invalid Python JSON output: ${stdout.slice(0, 200)}`));
      }
    });
  });
}

async function analyzeAudioPython(inputPath: string): Promise<AcousticProfilePayload> {
  return runPythonBackend<AcousticProfilePayload>(['analyze', '--input', inputPath]);
}

async function transferThroatPython(params: {
  ttsWavPath: string;
  userProfile: AcousticProfilePayload;
  calibration: CalibrationPayload;
  outWavPath: string;
}): Promise<Record<string, unknown>> {
  if (PYTHON_BACKEND_URL) {
    try {
      const rawUsWavBase64 = fs.readFileSync(params.ttsWavPath).toString('base64');
      const pyRes = await fetchPythonBackend('/api/voice/throat-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawUsWavBase64,
          fingerprint: params.userProfile,
          calibration: params.calibration,
        }),
      });
      if (pyRes.ok) {
        const data = (await pyRes.json()) as Record<string, unknown> & {
          matchedWavBase64?: string;
        };
        if (data.matchedWavBase64) {
          fs.writeFileSync(params.outWavPath, Buffer.from(data.matchedWavBase64, 'base64'));
          return data;
        }
      }
    } catch {
      // Fallback cleanly to local Python CLI
    }
  }
  const profileJsonPath = `${params.outWavPath}.profile.json`;
  fs.writeFileSync(
    profileJsonPath,
    JSON.stringify({
      fingerprint: params.userProfile,
      calibration: params.calibration,
    })
  );
  try {
    return await runPythonBackend([
      'transfer',
      '--tts-wav',
      params.ttsWavPath,
      '--profile-json',
      profileJsonPath,
      '--out-wav',
      params.outWavPath,
    ]);
  } finally {
    fs.rmSync(profileJsonPath, { force: true });
  }
}

async function renderMp4Python(job: Record<string, unknown>, outMp4Path: string): Promise<Record<string, unknown>> {
  const jobJsonPath = `${outMp4Path}.job.json`;
  fs.writeFileSync(jobJsonPath, JSON.stringify(job));
  try {
    return await runPythonBackend([
      'render-mp4',
      '--job-json',
      jobJsonPath,
      '--out-mp4',
      outMp4Path,
    ]);
  } finally {
    fs.rmSync(jobJsonPath, { force: true });
  }
}

async function runExternalClonePython(params: {
  sourceWavPath: string;
  referenceWavPath: string;
  endpointUrl: string;
  mode: string;
  outWavPath: string;
}): Promise<Record<string, unknown>> {
  if (PYTHON_BACKEND_URL) {
    try {
      const pyRes = await fetchPythonBackend('/api/voice/external-clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawUsWavBase64: fs.readFileSync(params.sourceWavPath).toString('base64'),
          referenceAudioBase64: fs.readFileSync(params.referenceWavPath).toString('base64'),
          referenceMimeType: 'audio/wav',
          endpointUrl: params.endpointUrl,
          mode: params.mode,
        }),
      });
      if (pyRes.ok) {
        const data = (await pyRes.json()) as Record<string, unknown> & {
          matchedWavBase64?: string;
        };
        if (data.matchedWavBase64) {
          fs.writeFileSync(params.outWavPath, Buffer.from(data.matchedWavBase64, 'base64'));
          return data;
        }
      }
    } catch {
      // Fallback cleanly to local Python CLI
    }
  }
  return runPythonBackend([
    'external-clone',
    '--source-wav',
    params.sourceWavPath,
    '--reference-wav',
    params.referenceWavPath,
    '--endpoint-url',
    params.endpointUrl,
    '--mode',
    params.mode,
    '--out-wav',
    params.outWavPath,
  ]);
}

// Bounded TTL response cache for multi-user concurrency
const responseCache = new Map<string, { expiresAt: number; value: unknown }>();
const MAX_CACHE_ENTRIES = 128;

function makeCacheKey(ns: string, payload: unknown): string {
  const digest = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return `${ns}:${digest}`;
}

function getCachedValue<T>(key: string): T | null {
  const hit = responseCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  responseCache.delete(key);
  responseCache.set(key, hit);
  return hit.value as T;
}

function setCachedValue(key: string, value: unknown, ttlMs = 3600_000): void {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest) responseCache.delete(oldest);
  }
  responseCache.set(key, { expiresAt: Date.now() + ttlMs, value });
}

interface LocalJobState {
  jobId: string;
  jobType: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  message: string;
  createdAt: number;
  updatedAt: number;
  result: unknown;
  error: string | null;
}

const localJobs = new Map<string, LocalJobState>();

function extFromMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a')) return '.mp4';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('ogg')) return '.ogg';
  if (lower.includes('wav')) return '.wav';
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  return '.webm';
}

function isPrivateOrBlockedIp(ip: string): boolean {
  if (!net.isIP(ip)) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
    return false;
  }
  const low = ip.toLowerCase();
  if (
    low === '::' ||
    low === '::1' ||
    low.startsWith('fc') ||
    low.startsWith('fd') ||
    low.startsWith('fe80') ||
    low.startsWith('::ffff:127.') ||
    low.startsWith('::ffff:10.') ||
    low.startsWith('::ffff:192.168.') ||
    low.startsWith('::ffff:169.254.')
  ) {
    return true;
  }
  return false;
}

async function validateSafePublicHttpsUrl(
  rawUrl: string,
  allowedHosts?: Set<string>
): Promise<string> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid endpoint URL format.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS URLs are permitted for external endpoints.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new Error('Local or internal hostnames are not permitted.');
  }
  if (allowedHosts && !allowedHosts.has(host)) {
    throw new Error(`Host "${host}" is not in the permitted media allowlist.`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) {
      throw new Error('Private or loopback IP addresses are not permitted.');
    }
  } else {
    const records = await dns.lookup(host, { all: true });
    if (!records || records.length === 0) {
      throw new Error('Could not resolve endpoint hostname.');
    }
    for (const rec of records) {
      if (isPrivateOrBlockedIp(rec.address)) {
        throw new Error('Endpoint resolves to a blocked internal IP address.');
      }
    }
  }
  return parsed.toString();
}

const ALLOWED_STOCK_MEDIA_HOSTS = new Set([
  'upload.wikimedia.org',
  'commons.wikimedia.org',
  'images.pexels.com',
  'videos.pexels.com',
  'api.openverse.org',
]);

async function downloadStockMediaToFile(
  rawUrl: string,
  destBasePath: string
): Promise<string> {
  const safeUrl = await validateSafePublicHttpsUrl(
    rawUrl,
    ALLOWED_STOCK_MEDIA_HOSTS
  );
  const resp = await fetch(safeUrl, {
    redirect: 'manual',
    headers: { 'User-Agent': 'SwarReel-MediaFetcher/1.0' },
  });
  if (resp.status >= 300 && resp.status < 400) {
    const loc = resp.headers.get('location');
    if (!loc) throw new Error('Blocked unsafe redirect on stock media download.');
    const resolved = new URL(loc, safeUrl).toString();
    const safeRedirect = await validateSafePublicHttpsUrl(
      resolved,
      ALLOWED_STOCK_MEDIA_HOSTS
    );
    const resp2 = await fetch(safeRedirect, {
      redirect: 'error',
      headers: { 'User-Agent': 'SwarReel-MediaFetcher/1.0' },
    });
    if (!resp2.ok) {
      throw new Error(`Stock media download failed (${resp2.status}).`);
    }
    const ct = resp2.headers.get('content-type') || 'image/jpeg';
    const outPath = `${destBasePath}${extFromMime(ct)}`;
    const buf = Buffer.from(await resp2.arrayBuffer());
    fs.writeFileSync(outPath, buf);
    return outPath;
  }
  if (!resp.ok) {
    throw new Error(`Stock media download failed (${resp.status}).`);
  }
  const ct = resp.headers.get('content-type') || 'image/jpeg';
  const outPath = `${destBasePath}${extFromMime(ct)}`;
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(outPath, buf);
  return outPath;
}

const STREAM_UPLOAD_ROOT = path.join(os.tmpdir(), 'swarreel-stream-uploads');
fs.mkdirSync(STREAM_UPLOAD_ROOT, { recursive: true });

const uploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, STREAM_UPLOAD_ROOT),
    filename: (_req, file, cb) => {
      const safeExt = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '') || '.bin';
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${safeExt}`);
    },
  }),
  limits: {
    fileSize: 150 * 1024 * 1024, // 150 MB per uploaded clip/audio
    files: 64,
    fieldSize: 12 * 1024 * 1024,
  },
});

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '60mb' }));

  app.use('/api', (_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'X-Render-Duration, X-Render-Engine, X-Cache-Hit, X-Artifact-URI'
    );
    if (_req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  app.get('/api/health', async (_req, res) => {
    let remoteOk = false;
    if (PYTHON_BACKEND_URL) {
      try {
        const r = await fetchPythonBackend('/healthz');
        remoteOk = r.ok;
      } catch {
        remoteOk = false;
      }
    }
    res.json({
      ok: true,
      pythonEngine: PYTHON_BACKEND_URL ? (remoteOk ? 'remote-fastapi-gpu' : 'local-python3-cli') : 'local-python3-cli',
    });
  });

  /**
   * 1. Transcribe Bengali/Hindi/Indian-English voice audio, analyze vocal throat profile,
   * adapt phrasing naturally into General American (US) English, and synthesize US-accent audio
   * ready for client-side WebAudio formant/throat-tone DSP transfer.
   */
  app.post('/api/voice/convert-and-profile', async (req, res) => {
    try {
      const {
        audioBase64,
        mimeType = 'audio/webm',
        sourceLanguage = 'auto',
        acousticProfile,
        deliveryTone = 'Natural conversational storytelling',
        customScript,
      } = req.body as {
        audioBase64?: string;
        mimeType?: string;
        sourceLanguage?: string;
        acousticProfile?: {
          f0MedianHz?: number;
          f0MinHz?: number;
          f0MaxHz?: number;
          spectralCentroidHz?: number;
          chestResonance?: number;
          throatWarmth?: number;
          maskBrightness?: number;
        };
        deliveryTone?: string;
        customScript?: string;
      };

      const ai = getAiClient();
      let transcript = (customScript || '').trim();

      if (audioBase64 && !transcript) {
        const langHint =
          sourceLanguage === 'bn'
            ? 'The speaker is talking in Bengali (বাংলা), possibly mixed with English words.'
            : sourceLanguage === 'hi'
              ? 'The speaker is talking in Hindi (हिन्दी), possibly mixed with English words.'
              : sourceLanguage === 'en-IN'
                ? 'The speaker is talking in Indian-accented English.'
                : 'The speaker may be talking in Bengali (বাংলা), Hindi (हिन्दी), or Indian-accented English.';

        const promptText = `${langHint} Transcribe the exact spoken words verbatim without translating yet.`;
        const aiBeta = getAiClient('v1beta');
        try {
          const transcribeResp = await ai.models.generateContent({
            model: 'gemini-3.5-transcribe',
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType,
                    data: audioBase64,
                  },
                },
                { text: promptText },
              ],
            },
          });
          transcript = (transcribeResp.text ?? '').trim();
        } catch (v1Err) {
          console.warn(
            '[Transcribe fallback to v1beta]:',
            v1Err instanceof Error ? v1Err.message.slice(0, 160) : String(v1Err)
          );
          try {
            const interaction = await aiBeta.interactions.create({
              model: 'gemini-3.5-transcribe',
              input: [
                {
                  type: 'audio',
                  data: audioBase64,
                  mime_type: mimeType,
                },
                {
                  type: 'text',
                  text: promptText,
                },
              ],
            });
            transcript = (interaction.output_text ?? '').trim();
          } catch {
            const betaResp = await aiBeta.models.generateContent({
              model: 'gemini-3.5-transcribe',
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType,
                      data: audioBase64,
                    },
                  },
                  { text: promptText },
                ],
              },
            });
            transcript = (betaResp.text ?? '').trim();
          }
        }
      }

      if (!transcript) {
        return res.status(400).json({
          error:
            'Could not detect spoken words in the recording. Please speak clearly into the mic or enter text.',
        });
      }

      const f0 = Number(acousticProfile?.f0MedianHz || 145);
      const chest = Number(acousticProfile?.chestResonance || 0.55);
      const throat = Number(acousticProfile?.throatWarmth || 0.6);
      const mask = Number(acousticProfile?.maskBrightness || 0.45);
      const centroid = Number(acousticProfile?.spectralCentroidHz || 1100);

      const adaptationPrompt = `You are an expert dialect coach, translator, and voice-design director.
A user spoke the following transcript in ${sourceLanguage === 'auto' ? 'Bengali, Hindi, or Indian English' : sourceLanguage}:
"""
${transcript}
"""

Measured Acoustic Throat & Vocal Fingerprint of the speaker:
- Median Fundamental Pitch (F0): ${f0.toFixed(1)} Hz (Range ${Number(acousticProfile?.f0MinHz || 100).toFixed(0)}–${Number(acousticProfile?.f0MaxHz || 210).toFixed(0)} Hz)
- Spectral Centroid: ${centroid.toFixed(0)} Hz
- Chest Resonance Index: ${(chest * 100).toFixed(0)}%
- Throat / Pharyngeal Warmth: ${(throat * 100).toFixed(0)}%
- Nasal / Mask Brightness: ${(mask * 100).toFixed(0)}%
- Requested Delivery Style: ${deliveryTone}

TASKS:
1. Identify the spoken source language ("Bengali", "Hindi", "Indian English", or "Mixed").
2. Translate/adapt the transcript into completely natural, fluent General American (US) English ("usEnglishScript").
   - If the input is Bengali or Hindi, translate faithfully while converting South Asian idioms into natural American phrasing.
   - If the input is Indian English, gently refine Indian-English idioms/syntax (e.g., "prepone", "do the needful", "revert back", "having a doubt") into natural US conversational phrasing while preserving 100% of the speaker's meaning and emotional tone.
   - Use natural American punctuation (commas, em-dashes, ellipses where the speaker pauses) so the US speech pacing sounds organic.
3. Choose the single closest Gemini base voice from ['Charon', 'Fenrir', 'Puck', 'Kore', 'Zephyr'] matching the speaker's F0 (${f0.toFixed(0)} Hz) and chest/throat warmth:
   - Charon: Deep, grounded, chest-heavy baritone (best when F0 < 135 Hz and high chest resonance).
   - Fenrir: Warm, textured, resonant mid-low voice (best when F0 125-165 Hz).
   - Puck: Expressive, mid-register bright male/neutral voice.
   - Kore: Clear, balanced, expressive mid-high / female voice (best when F0 165-220 Hz).
   - Zephyr: Smooth, warm, airy upper register.
4. Write a concise "speechStyle" instruction for the TTS engine describing General American (en-US) articulation paired with the exact throat resonance, chest weight, and warmth of the speaker's vocal profile.
5. Write a 1-sentence "throatProfileSummary" summarizing the speaker's measured vocal tone.`;

      const directorResp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: adaptationPrompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              detectedLanguage: { type: Type.STRING },
              usEnglishScript: { type: Type.STRING },
              selectedBaseVoice: { type: Type.STRING },
              speechStyle: { type: Type.STRING },
              throatProfileSummary: { type: Type.STRING },
            },
            required: [
              'detectedLanguage',
              'usEnglishScript',
              'selectedBaseVoice',
              'speechStyle',
              'throatProfileSummary',
            ],
          },
        },
      });

      const parsed = JSON.parse((directorResp.text ?? '{}').trim()) as {
        detectedLanguage?: string;
        usEnglishScript?: string;
        selectedBaseVoice?: string;
        speechStyle?: string;
        throatProfileSummary?: string;
      };

      const validVoices: GeminiVoiceName[] = [
        'Charon',
        'Fenrir',
        'Puck',
        'Kore',
        'Zephyr',
      ];
      const chosenVoice: GeminiVoiceName = validVoices.includes(
        parsed.selectedBaseVoice as GeminiVoiceName
      )
        ? (parsed.selectedBaseVoice as GeminiVoiceName)
        : selectFallbackVoiceFromF0(f0, chest);

      const usScript = (parsed.usEnglishScript || transcript).trim();
      const style = (
        parsed.speechStyle ||
        `General American (en-US) accent, preserving warm chest and throat resonance around ${f0.toFixed(0)} Hz, natural conversational cadence.`
      ).trim();

      const tts = await synthesizeLongScript(ai, usScript, chosenVoice, style);

      res.json({
        originalTranscript: transcript,
        detectedLanguage: parsed.detectedLanguage || 'Detected Speech',
        usEnglishScript: usScript,
        selectedBaseVoice: chosenVoice,
        speechStyle: style,
        throatProfileSummary:
          parsed.throatProfileSummary ||
          `Calibrated to ${f0.toFixed(0)} Hz fundamental pitch with ${Math.round(throat * 100)}% throat warmth.`,
        rawUsWavBase64: tts.audioBase64,
        durationSec: tts.durationSec,
        segments: tts.segments,
      });
    } catch (err) {
      const { status, message } = formatErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  /**
   * 2. Synthesize unlimited-length script in US English using a saved throat voice profile.
   * Accepts Bengali, Hindi, or English text; automatically translates/adapts to US English if needed.
   */
  app.post('/api/voice/synthesize-script', async (req, res) => {
    try {
      const {
        script,
        sourceLanguage = 'auto',
        baseVoice = 'Fenrir',
        speechStyle = 'General American (en-US) accent, warm throat resonance, clear storytelling cadence.',
        adaptToUsEnglish = true,
      } = req.body as {
        script?: string;
        sourceLanguage?: string;
        baseVoice?: GeminiVoiceName;
        speechStyle?: string;
        adaptToUsEnglish?: boolean;
      };

      if (!script || !script.trim()) {
        return res.status(400).json({ error: 'Script text cannot be empty.' });
      }

      const ai = getAiClient();
      let usScript = script.trim();

      if (adaptToUsEnglish) {
        const adaptResp = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Convert or translate this ${sourceLanguage === 'auto' ? 'Bengali / Hindi / Indian English / English' : sourceLanguage} script into natural, spoken General American (US) English ready for voiceover narration. Preserve all details, facts, and emotional pacing. Keep it as clean spoken prose without stage brackets.

Script:
"""
${usScript}
"""`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                usEnglishScript: { type: Type.STRING },
              },
              required: ['usEnglishScript'],
            },
          },
        });
        const adapted = JSON.parse((adaptResp.text ?? '{}').trim()) as {
          usEnglishScript?: string;
        };
        if (adapted.usEnglishScript?.trim()) {
          usScript = adapted.usEnglishScript.trim();
        }
      }

      const validVoices: GeminiVoiceName[] = [
        'Charon',
        'Fenrir',
        'Puck',
        'Kore',
        'Zephyr',
      ];
      const safeVoice: GeminiVoiceName = validVoices.includes(baseVoice)
        ? baseVoice
        : 'Fenrir';

      const tts = await synthesizeLongScript(ai, usScript, safeVoice, speechStyle);

      res.json({
        usEnglishScript: usScript,
        selectedBaseVoice: safeVoice,
        speechStyle,
        rawUsWavBase64: tts.audioBase64,
        durationSec: tts.durationSec,
        segments: tts.segments,
      });
    } catch (err) {
      const { status, message } = formatErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  /**
   * 3. Long-Form Video Director: Plans an unlimited-length multi-scene storyboard
   * (e.g., 30s to 10+ minutes) synchronized to the user's topic or US-accent voiceover script.
   */
  app.post('/api/director/plan-video', async (req, res) => {
    try {
      const {
        topic,
        script,
        targetDurationSec = 120,
        aspectRatio = '16:9',
        visualMood = 'Documentary Editorial',
      } = req.body as {
        topic?: string;
        script?: string;
        targetDurationSec?: number;
        aspectRatio?: string;
        visualMood?: string;
      };

      const safeTopic = (topic || '').trim();
      const safeScript = (script || '').trim();
      if (!safeTopic && !safeScript) {
        return res
          .status(400)
          .json({ error: 'Please provide a video topic or narration script.' });
      }

      const clampedDuration = Math.min(Math.max(Number(targetDurationSec) || 60, 15), 900);
      const desiredScenes = Math.min(
        Math.max(Math.round(clampedDuration / 12), 4),
        32
      );

      const directorCacheKey = makeCacheKey('plan-video', {
        topic: safeTopic,
        script: safeScript,
        dur: clampedDuration,
        aspect: aspectRatio,
        mood: visualMood,
      });
      const cachedPlan = getCachedValue<{ projectTitle: string; scenes: unknown[] }>(directorCacheKey);
      if (cachedPlan) {
        res.setHeader('X-Cache-Hit', 'true');
        return res.json({ ...cachedPlan, _cacheHit: true });
      }

      if (PYTHON_BACKEND_URL) {
        try {
          const pyRes = await fetchPythonBackend('/api/director/plan-video', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              topic: safeTopic,
              script: safeScript,
              targetDurationSec: clampedDuration,
              aspectRatio,
              visualMood,
            }),
          });
          if (pyRes.ok) {
            const pyJson = await pyRes.json();
            setCachedValue(directorCacheKey, pyJson);
            res.setHeader('X-Cache-Hit', 'false');
            return res.json(pyJson);
          }
        } catch {
          // Fall back cleanly to direct Gemini planning
        }
      }

      const ai = getAiClient();
      const prompt = `You are a cinematic long-form video director planning a ${clampedDuration}-second (${(clampedDuration / 60).toFixed(1)} minute) ${aspectRatio} video in "${visualMood}" style.
Topic: ${safeTopic || 'Narrated Story'}
${safeScript ? `Existing Narration Script (split and pace this naturally across the scenes):\n"""\n${safeScript}\n"""` : `Write a rich, engaging General American (US) English narration script lasting approximately ${clampedDuration} seconds (~${Math.round(clampedDuration * 2.3)} words total) split cleanly across ${desiredScenes} scenes.`}

Generate exactly ${desiredScenes} sequential scenes whose "durationSec" values sum to approximately ${clampedDuration} seconds.
For each scene, specify:
- title: Short 2-5 word chapter/scene title
- durationSec: integer duration in seconds (between 6 and 25)
- narrationText: Spoken US English narration for this scene
- captionText: Concise 1-2 line subtitle caption summarizing or matching the spoken beat
- lowerThirdLabel: Clean documentary lower-third text (e.g., "Chapter 01 · The Foundation")
- visualPrompt: Concrete visual mood description for this scene
- sceneType: MUST be one of ['cinematic-horizon', 'kinetic-typography', 'neural-particles', 'editorial-split', 'waveform-stage'] (vary them across scenes for visual rhythm!)
- cameraMotion: MUST be one of ['zoom-in', 'zoom-out', 'pan-left', 'pan-right', 'drift']
- palette: MUST be one of ['slate-amber', 'midnight-cyan', 'emerald-noir', 'warm-editorial', 'crimson-dusk']
- transition: MUST be one of ['crossfade', 'dissolve', 'wipe']`;

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              projectTitle: { type: Type.STRING },
              scenes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    durationSec: { type: Type.INTEGER },
                    narrationText: { type: Type.STRING },
                    captionText: { type: Type.STRING },
                    lowerThirdLabel: { type: Type.STRING },
                    visualPrompt: { type: Type.STRING },
                    sceneType: { type: Type.STRING },
                    cameraMotion: { type: Type.STRING },
                    palette: { type: Type.STRING },
                    transition: { type: Type.STRING },
                  },
                  required: [
                    'title',
                    'durationSec',
                    'narrationText',
                    'captionText',
                    'lowerThirdLabel',
                    'visualPrompt',
                    'sceneType',
                    'cameraMotion',
                    'palette',
                    'transition',
                  ],
                },
              },
            },
            required: ['projectTitle', 'scenes'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        projectTitle?: string;
        scenes?: Array<{
          title?: string;
          durationSec?: number;
          narrationText?: string;
          captionText?: string;
          lowerThirdLabel?: string;
          visualPrompt?: string;
          sceneType?: string;
          cameraMotion?: string;
          palette?: string;
          transition?: string;
        }>;
      };

      const validSceneTypes = new Set([
        'cinematic-horizon',
        'kinetic-typography',
        'neural-particles',
        'editorial-split',
        'waveform-stage',
      ]);
      const validMotions = new Set([
        'zoom-in',
        'zoom-out',
        'pan-left',
        'pan-right',
        'drift',
      ]);
      const validPalettes = new Set([
        'slate-amber',
        'midnight-cyan',
        'emerald-noir',
        'warm-editorial',
        'crimson-dusk',
      ]);
      const validTransitions = new Set(['crossfade', 'dissolve', 'wipe']);

      const scenes = (Array.isArray(parsed.scenes) ? parsed.scenes : []).map(
        (s, idx) => ({
          id: `scene-${Date.now()}-${idx}`,
          index: idx,
          title: (s.title || `Scene ${idx + 1}`).trim(),
          durationSec: Math.min(Math.max(Number(s.durationSec) || 10, 4), 45),
          narrationText: (s.narrationText || '').trim(),
          captionText: (s.captionText || s.narrationText || '').trim(),
          lowerThirdLabel: (s.lowerThirdLabel || s.title || '').trim(),
          visualPrompt: (s.visualPrompt || '').trim(),
          sceneType: validSceneTypes.has(s.sceneType || '')
            ? s.sceneType
            : 'cinematic-horizon',
          cameraMotion: validMotions.has(s.cameraMotion || '')
            ? s.cameraMotion
            : 'zoom-in',
          palette: validPalettes.has(s.palette || '')
            ? s.palette
            : 'slate-amber',
          transition: validTransitions.has(s.transition || '')
            ? s.transition
            : 'crossfade',
        })
      );

      if (scenes.length === 0) {
        return res.status(502).json({
          error: 'Could not generate a video storyboard right now. Please retry.',
        });
      }

      const responsePayload = {
        projectTitle: (parsed.projectTitle || safeTopic || 'Untitled Reel').trim(),
        scenes,
      };
      setCachedValue(directorCacheKey, responsePayload);
      res.setHeader('X-Cache-Hit', 'false');
      res.json(responsePayload);
    } catch (err) {
      const { status, message } = formatErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  /**
   * 4. Python 3.11 + FFmpeg Voice Analyzer:
   * Decodes any audio format via FFmpeg and extracts F0 pitch + 20-band vocal-tract fingerprint.
   */
  const handleAnalyzeVoice: express.RequestHandler = async (req, res) => {
    if (PYTHON_BACKEND_URL) {
      try {
        const pyRes = await fetchPythonBackend('/api/voice/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req.body),
        });
        if (pyRes.ok) {
          return res.json(await pyRes.json());
        }
      } catch {
        // Fallback to local Python 3.11 CLI
      }
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarreel-py-a-'));
    try {
      const { audioBase64, mimeType = 'audio/webm' } = req.body as {
        audioBase64?: string;
        mimeType?: string;
      };
      if (!audioBase64) {
        return res.status(400).json({ error: 'Missing audioBase64 payload.' });
      }
      const inPath = path.join(tmpDir, `input${extFromMime(mimeType)}`);
      fs.writeFileSync(inPath, Buffer.from(audioBase64, 'base64'));
      const fingerprint = await analyzeAudioPython(inPath);
      res.json(fingerprint);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
  app.post('/api/voice/analyze', handleAnalyzeVoice);
  app.post('/api/python/analyze-voice', handleAnalyzeVoice);

  /**
   * 5. Python 3.11 + FFmpeg Throat-Tone Transfer (librubberband + 20-band firequalizer):
   * Shifts US TTS voice pitch & vocal-tract spectral envelope to match user's throat tone.
   */
  const handleThroatTransfer: express.RequestHandler = async (req, res) => {
    if (PYTHON_BACKEND_URL) {
      try {
        const pyRes = await fetchPythonBackend('/api/voice/throat-transfer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req.body),
        });
        if (pyRes.ok) {
          return res.json(await pyRes.json());
        }
      } catch {
        // Fallback to local Python 3.11 CLI
      }
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarreel-py-t-'));
    try {
      const { rawUsWavBase64, fingerprint, calibration } = req.body as {
        rawUsWavBase64?: string;
        fingerprint?: AcousticProfilePayload;
        calibration?: CalibrationPayload;
      };
      if (!rawUsWavBase64 || !fingerprint) {
        return res
          .status(400)
          .json({ error: 'Missing rawUsWavBase64 or fingerprint.' });
      }

      const ttsPath = path.join(tmpDir, 'tts.wav');
      const outWavPath = path.join(tmpDir, 'matched.wav');
      fs.writeFileSync(ttsPath, Buffer.from(rawUsWavBase64, 'base64'));

      const meta = await transferThroatPython({
        ttsWavPath: ttsPath,
        userProfile: fingerprint,
        calibration: calibration || {},
        outWavPath,
      });

      const matchedWavBase64 = fs.readFileSync(outWavPath).toString('base64');
      res.json({
        ...meta,
        matchedWavBase64,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
  app.post('/api/voice/throat-transfer', handleThroatTransfer);
  app.post('/api/python/throat-transfer', handleThroatTransfer);

  /**
   * 6. Node + FFmpeg Fast H.264/AAC MP4 Video Renderer:
   * Renders multi-minute 16:9 or 9:16 videos faster than real-time and returns binary MP4.
   */
  app.post('/api/video/render-mp4', async (req, res) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarreel-nv-v-'));
    try {
      const { project, voiceWavBase64, ambientAudioBase64, ambientMimeType } =
        req.body as {
          project?: {
            aspectRatio?: string;
            showCaptions?: boolean;
            showLowerThirds?: boolean;
            ambientBedEnabled?: boolean;
            ambientVolume?: number;
            scenes?: Array<{
              title?: string;
              durationSec?: number;
              captionText?: string;
              narrationText?: string;
              lowerThirdLabel?: string;
              palette?: string;
              cameraMotion?: string;
              mediaDataUrl?: string;
              mediaType?: string;
            }>;
          };
          voiceWavBase64?: string;
          ambientAudioBase64?: string;
          ambientMimeType?: string;
        };

      if (!project || !Array.isArray(project.scenes) || project.scenes.length === 0) {
        return res.status(400).json({ error: 'Project scenes are required.' });
      }

      let voiceWavPath: string | null = null;
      if (voiceWavBase64) {
        voiceWavPath = path.join(tmpDir, 'voice.wav');
        fs.writeFileSync(voiceWavPath, Buffer.from(voiceWavBase64, 'base64'));
      }

      let ambientAudioPath: string | null = null;
      if (ambientAudioBase64) {
        ambientAudioPath = path.join(
          tmpDir,
          `ambient${extFromMime(ambientMimeType || 'audio/mp3')}`
        );
        fs.writeFileSync(
          ambientAudioPath,
          Buffer.from(ambientAudioBase64, 'base64')
        );
      }

      const preparedScenes = project.scenes.map((sc, idx) => {
        let mediaPath: string | null = null;
        if (sc.mediaDataUrl && sc.mediaDataUrl.startsWith('data:')) {
          const commaIdx = sc.mediaDataUrl.indexOf(',');
          if (commaIdx > 0) {
            const header = sc.mediaDataUrl.slice(5, commaIdx);
            const mime = header.split(';')[0] || 'image/jpeg';
            const b64 = sc.mediaDataUrl.slice(commaIdx + 1);
            mediaPath = path.join(tmpDir, `media_${idx}${extFromMime(mime)}`);
            fs.writeFileSync(mediaPath, Buffer.from(b64, 'base64'));
          }
        }
        return {
          title: sc.title || `Scene ${idx + 1}`,
          durationSec: sc.durationSec || 10,
          captionText: sc.captionText || sc.narrationText || '',
          narrationText: sc.narrationText || '',
          lowerThirdLabel: sc.lowerThirdLabel || sc.title || '',
          palette: sc.palette || 'slate-amber',
          cameraMotion: sc.cameraMotion || 'zoom-in',
          mediaPath,
          mediaType: sc.mediaType || '',
        };
      });

      const outMp4Path = path.join(tmpDir, 'output.mp4');
      const meta = await renderMp4Python(
        {
          aspectRatio: project.aspectRatio || '16:9',
          showCaptions: project.showCaptions ?? true,
          showLowerThirds: project.showLowerThirds ?? true,
          ambientBedEnabled: project.ambientBedEnabled ?? true,
          ambientVolume: project.ambientVolume ?? 0.14,
          voiceWavPath,
          ambientAudioPath,
          scenes: preparedScenes,
        },
        outMp4Path
      );
      const mp4Buffer = fs.readFileSync(outMp4Path);

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Render-Duration', String(meta.durationSec ?? 0));
      res.setHeader('X-Render-Engine', String(meta.engine ?? 'python3-ffmpeg-libx264'));
      res.send(mp4Buffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  /**
   * 7. Streaming Multipart MP4 Render (zero base64 JSON bloat for 5-10+ minute HD videos):
   * Receives `metadata` JSON + binary `voiceWav`, `ambientAudio`, and `media_<idx>` files directly on disk.
   */
  const handleRenderMp4Stream: express.RequestHandler = async (req, res) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarreel-py-stream-'));
    const uploadedFiles = (req.files as Express.Multer.File[]) || [];
    try {
      const rawMeta = req.body?.metadata;
      if (!rawMeta || typeof rawMeta !== 'string') {
        return res.status(400).json({ error: 'Missing metadata JSON field.' });
      }

      if (PYTHON_BACKEND_URL) {
        try {
          const remoteForm = new FormData();
          remoteForm.append('metadata', rawMeta);
          for (const f of uploadedFiles) {
            const bytes = fs.readFileSync(f.path);
            remoteForm.append(
              f.fieldname,
              new Blob([bytes], { type: f.mimetype || 'application/octet-stream' }),
              f.originalname || 'file.bin'
            );
          }
          const pyRes = await fetchPythonBackend('/api/video/render-mp4-stream', {
            method: 'POST',
            body: remoteForm,
          });
          if (pyRes.ok && pyRes.body) {
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('X-Render-Duration', pyRes.headers.get('X-Render-Duration') || '0');
            res.setHeader('X-Render-Engine', pyRes.headers.get('X-Render-Engine') || 'python3-fastapi-gpu');
            if (pyRes.headers.get('X-Artifact-URI')) {
              res.setHeader('X-Artifact-URI', pyRes.headers.get('X-Artifact-URI')!);
            }
            const ab = await pyRes.arrayBuffer();
            return res.send(Buffer.from(ab));
          }
        } catch {
          // Fall back cleanly to local Python 3.11 + FFmpeg CLI renderer
        }
      }

      const project = JSON.parse(rawMeta) as {
        aspectRatio?: string;
        showCaptions?: boolean;
        showLowerThirds?: boolean;
        ambientBedEnabled?: boolean;
        ambientVolume?: number;
        scenes?: Array<{
          id?: string;
          title?: string;
          durationSec?: number;
          lockedDurationSec?: number;
          captionText?: string;
          narrationText?: string;
          lowerThirdLabel?: string;
          palette?: string;
          sceneType?: string;
          cameraMotion?: string;
          mediaType?: string;
          stockMediaUrl?: string;
          audioSegments?: Array<{
            text: string;
            startSec: number;
            endSec: number;
          }>;
        }>;
      };

      if (!project || !Array.isArray(project.scenes) || project.scenes.length === 0) {
        return res.status(400).json({ error: 'Project scenes are required.' });
      }

      const fileByField = new Map<string, Express.Multer.File>();
      for (const f of uploadedFiles) {
        fileByField.set(f.fieldname, f);
      }

      const voiceFile = fileByField.get('voiceWav');
      const ambientFile = fileByField.get('ambientAudio');

      const preparedScenes = await Promise.all(
        project.scenes.map(async (sc, idx) => {
          let mediaPath: string | null = null;
          const uploadedMedia = fileByField.get(`media_${idx}`);
          if (uploadedMedia) {
            mediaPath = uploadedMedia.path;
          } else if (sc.stockMediaUrl && sc.stockMediaUrl.startsWith('https://')) {
            mediaPath = await downloadStockMediaToFile(
              sc.stockMediaUrl,
              path.join(tmpDir, `stock_${idx}`)
            );
          }
          return {
            title: sc.title || `Scene ${idx + 1}`,
            durationSec: sc.durationSec || 10,
            lockedDurationSec: sc.lockedDurationSec,
            captionText: sc.captionText || sc.narrationText || '',
            narrationText: sc.narrationText || '',
            lowerThirdLabel: sc.lowerThirdLabel || sc.title || '',
            palette: sc.palette || 'slate-amber',
            sceneType: sc.sceneType || 'cinematic-horizon',
            cameraMotion: sc.cameraMotion || 'zoom-in',
            mediaPath,
            mediaType: sc.mediaType || (mediaPath ? 'image' : ''),
            audioSegments: Array.isArray(sc.audioSegments) ? sc.audioSegments : [],
          };
        })
      );

      const outMp4Path = path.join(tmpDir, 'output.mp4');
      const meta = await renderMp4Python(
        {
          aspectRatio: project.aspectRatio || '16:9',
          showCaptions: project.showCaptions ?? true,
          showLowerThirds: project.showLowerThirds ?? true,
          ambientBedEnabled: project.ambientBedEnabled ?? true,
          ambientVolume: project.ambientVolume ?? 0.14,
          voiceWavPath: voiceFile?.path || null,
          ambientAudioPath: ambientFile?.path || null,
          scenes: preparedScenes,
        },
        outMp4Path
      );

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Render-Duration', String(meta.durationSec ?? 0));
      res.setHeader('X-Render-Engine', String(meta.engine ?? 'python3-ffmpeg-stream'));

      await new Promise<void>((resolve, reject) => {
        const stream = fs.createReadStream(outMp4Path);
        stream.on('error', reject);
        res.on('finish', resolve);
        res.on('close', resolve);
        stream.pipe(res);
      });
    } catch (err) {
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: msg });
      }
    } finally {
      for (const f of uploadedFiles) {
        fs.rmSync(f.path, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
  app.post('/api/video/render-mp4-stream', uploadMiddleware.any(), handleRenderMp4Stream);
  app.post('/api/python/render-mp4-stream', uploadMiddleware.any(), handleRenderMp4Stream);

  /**
   * 8. Per-Scene Speech-Locked Voice Synthesis:
   * Synthesizes each scene cleanly, locks exact spoken durations + chunk timestamps,
   * optionally runs FFmpeg throat-tone transfer or external GPU neural clone per scene,
   * and returns stitched master WAV + exact sceneTimings (zero drift on 10+ min videos).
   */
  app.post('/api/voice/synthesize-scenes', async (req, res) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarreel-scenes-'));
    try {
      const {
        scenes,
        sourceLanguage = 'auto',
        baseVoice = 'Fenrir',
        speechStyle = 'General American (en-US) accent, warm chest and throat resonance, clear storytelling cadence.',
        adaptToUsEnglish = true,
        fingerprint,
        calibration,
        externalCloneUrl,
        externalCloneMode = 'auto',
        referenceAudioBase64,
        referenceMimeType = 'audio/webm',
      } = req.body as {
        scenes?: Array<{ id: string; narrationText: string }>;
        sourceLanguage?: string;
        baseVoice?: GeminiVoiceName;
        speechStyle?: string;
        adaptToUsEnglish?: boolean;
        fingerprint?: AcousticProfilePayload;
        calibration?: CalibrationPayload;
        externalCloneUrl?: string;
        externalCloneMode?: 'auto' | 'rest' | 'gradio';
        referenceAudioBase64?: string;
        referenceMimeType?: string;
      };

      if (!Array.isArray(scenes) || scenes.length === 0) {
        return res.status(400).json({ error: 'Scenes array is required.' });
      }

      const activeExternalUrlRaw =
        externalCloneUrl?.trim() || process.env.EXTERNAL_VOICE_CLONE_URL?.trim() || '';
      let validatedExternalUrl = '';
      if (activeExternalUrlRaw && referenceAudioBase64) {
        validatedExternalUrl = await validateSafePublicHttpsUrl(activeExternalUrlRaw);
      }

      const ai = getAiClient();
      const validVoices: GeminiVoiceName[] = ['Charon', 'Fenrir', 'Puck', 'Kore', 'Zephyr'];
      const safeVoice: GeminiVoiceName = validVoices.includes(baseVoice) ? baseVoice : 'Fenrir';

      let refPath: string | null = null;
      if (validatedExternalUrl && referenceAudioBase64) {
        refPath = path.join(tmpDir, `ref${extFromMime(referenceMimeType)}`);
        fs.writeFileSync(refPath, Buffer.from(referenceAudioBase64, 'base64'));
      }

      const pcmParts: Buffer[] = [];
      const sceneTimings: Array<{
        sceneId: string;
        startSec: number;
        endSec: number;
        exactDurationSec: number;
        usEnglishText: string;
        segments: Array<{
          index: number;
          text: string;
          startSec: number;
          endSec: number;
          durationSec: number;
        }>;
      }> = [];

      let cursorSec = 0;
      let sampleRate = 24000;
      let channels = 1;
      let bitsPerSample = 16;
      let usedEngine = 'gemini-us-tts';

      for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        let text = (sc.narrationText || '').trim();
        if (!text) {
          const silentSamples = Math.floor(sampleRate * 3);
          pcmParts.push(Buffer.alloc(silentSamples * 2));
          sceneTimings.push({
            sceneId: sc.id,
            startSec: Number(cursorSec.toFixed(3)),
            endSec: Number((cursorSec + 3).toFixed(3)),
            exactDurationSec: 3,
            usEnglishText: '',
            segments: [],
          });
          cursorSec += 3;
          continue;
        }

        if (adaptToUsEnglish) {
          const adaptResp = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: `Convert or translate this ${sourceLanguage === 'auto' ? 'Bengali / Hindi / Indian English / English' : sourceLanguage} scene narration into natural spoken General American (US) English prose without stage directions.\n\nText:\n"""\n${text}\n"""`,
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: { usEnglishScript: { type: Type.STRING } },
                required: ['usEnglishScript'],
              },
            },
          });
          const adapted = JSON.parse((adaptResp.text ?? '{}').trim()) as {
            usEnglishScript?: string;
          };
          if (adapted.usEnglishScript?.trim()) {
            text = adapted.usEnglishScript.trim();
          }
        }

        const tts = await synthesizeLongScript(ai, text, safeVoice, speechStyle);
        let sceneWavBuf: Buffer = Buffer.from(tts.audioBase64, 'base64');

        // Apply external neural voice clone OR local Python 3.11 + FFmpeg throat-tone DSP per scene
        if (validatedExternalUrl && refPath) {
          const rawPath = path.join(tmpDir, `raw_${i}.wav`);
          const outPath = path.join(tmpDir, `cloned_${i}.wav`);
          fs.writeFileSync(rawPath, sceneWavBuf);
          const meta = await runExternalClonePython({
            sourceWavPath: rawPath,
            referenceWavPath: refPath,
            endpointUrl: validatedExternalUrl,
            mode: externalCloneMode,
            outWavPath: outPath,
          });
          usedEngine = String(meta.engine || 'external-neural-clone');
          sceneWavBuf = fs.readFileSync(outPath);
        } else if (fingerprint) {
          const rawPath = path.join(tmpDir, `raw_${i}.wav`);
          const outPath = path.join(tmpDir, `matched_${i}.wav`);
          fs.writeFileSync(rawPath, sceneWavBuf);
          await transferThroatPython({
            ttsWavPath: rawPath,
            userProfile: fingerprint,
            calibration: calibration || {},
            outWavPath: outPath,
          });
          usedEngine = 'python3-ffmpeg-rubberband-firequalizer';
          sceneWavBuf = fs.readFileSync(outPath);
        }

        const parsed = parseWavPayload(sceneWavBuf);
        sampleRate = parsed.sampleRate;
        channels = parsed.channels;
        bitsPerSample = parsed.bitsPerSample;
        const bytesPerSec = sampleRate * channels * (bitsPerSample / 8);
        const speechDur = parsed.pcm.length / Math.max(1, bytesPerSec);

        const padDur = i < scenes.length - 1 ? 0.28 : 0.15;
        const padSamples = Math.floor(sampleRate * padDur);
        const padBuf = Buffer.alloc(padSamples * channels * (bitsPerSample / 8));
        const totalSceneDur = speechDur + padDur;

        pcmParts.push(parsed.pcm, padBuf);

        const scale = tts.durationSec > 0 ? speechDur / tts.durationSec : 1.0;
        const alignedSegments = tts.segments.map((seg) => ({
          ...seg,
          startSec: Number((seg.startSec * scale).toFixed(3)),
          endSec: Number((seg.endSec * scale).toFixed(3)),
          durationSec: Number((seg.durationSec * scale).toFixed(3)),
        }));

        sceneTimings.push({
          sceneId: sc.id,
          startSec: Number(cursorSec.toFixed(3)),
          endSec: Number((cursorSec + totalSceneDur).toFixed(3)),
          exactDurationSec: Number(totalSceneDur.toFixed(2)),
          usEnglishText: text,
          segments: alignedSegments,
        });
        cursorSec += totalSceneDur;
      }

      const masterWav = buildWavFromPcm(pcmParts, sampleRate, channels, bitsPerSample);
      res.json({
        masterWavBase64: masterWav.toString('base64'),
        totalDurationSec: Number(cursorSec.toFixed(2)),
        sceneTimings,
        engine: usedEngine,
      });
    } catch (err) {
      const { status, message } = formatErrorMessage(err);
      res.status(status).json({ error: message });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  /**
   * 9. Pluggable External GPU Neural Voice Clone Endpoint:
   * Bridges Gemini US-accent TTS + user's real Bengali/Hindi throat recording to user's
   * Seed-VC / OpenVoice v2 / Gradio Space GPU endpoint with strict URL validation.
   */
  app.post('/api/voice/external-clone', async (req, res) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarreel-ext-'));
    try {
      const {
        rawUsWavBase64,
        referenceAudioBase64,
        referenceMimeType = 'audio/webm',
        endpointUrl,
        mode = 'auto',
      } = req.body as {
        rawUsWavBase64?: string;
        referenceAudioBase64?: string;
        referenceMimeType?: string;
        endpointUrl?: string;
        mode?: 'auto' | 'rest' | 'gradio';
      };

      const targetUrl =
        endpointUrl?.trim() || process.env.EXTERNAL_VOICE_CLONE_URL?.trim() || '';
      if (!targetUrl) {
        return res.status(400).json({
          error:
            'No external voice-clone URL provided. Paste your Colab or Hugging Face Space HTTPS URL.',
        });
      }
      if (!rawUsWavBase64 || !referenceAudioBase64) {
        return res.status(400).json({
          error: 'Both US TTS audio and your original voice recording are required.',
        });
      }

      const safeUrl = await validateSafePublicHttpsUrl(targetUrl);

      const srcPath = path.join(tmpDir, 'source_us.wav');
      const refPath = path.join(tmpDir, `ref${extFromMime(referenceMimeType)}`);
      const outPath = path.join(tmpDir, 'cloned.wav');

      fs.writeFileSync(srcPath, Buffer.from(rawUsWavBase64, 'base64'));
      fs.writeFileSync(refPath, Buffer.from(referenceAudioBase64, 'base64'));

      const cloneMeta = await runExternalClonePython({
        sourceWavPath: srcPath,
        referenceWavPath: refPath,
        endpointUrl: safeUrl,
        mode,
        outWavPath: outPath,
      });

      const matchedFingerprint = await analyzeAudioPython(outPath);
      const matchedWavBase64 = fs.readFileSync(outPath).toString('base64');

      res.json({
        matchedWavBase64,
        matchedFingerprint,
        engine: String(cloneMeta.engine || 'external-neural-clone'),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  /**
   * 9c. Multi-Sample Speaker Voice Model Training (Python FFmpeg VAD + PyTorch Adapter / Ensemble Fingerprint):
   */
  app.post('/api/training/jobs', async (req, res) => {
    if (PYTHON_BACKEND_URL) {
      try {
        const pyRes = await fetchPythonBackend('/api/training/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req.body),
        });
        if (pyRes.ok || pyRes.status === 202) {
          return res.status(pyRes.status).json(await pyRes.json());
        }
      } catch {
        // Fallback to local Python CLI trainer
      }
    }

    try {
      const {
        speakerName = 'Custom Speaker',
        sourceLanguage = 'auto',
        epochs = 24,
        samples = [],
      } = req.body as {
        speakerName?: string;
        sourceLanguage?: string;
        epochs?: number;
        samples?: Array<{ audioBase64?: string; mimeType?: string }>;
      };

      const validSamples = (Array.isArray(samples) ? samples : []).filter(
        (s) => s && typeof s.audioBase64 === 'string' && s.audioBase64.length > 0
      );
      if (validSamples.length === 0) {
        return res.status(400).json({ error: 'Upload or record at least one voice sample.' });
      }

      const jobId = `speaker-train-${crypto.randomBytes(6).toString('hex')}`;
      const jobState: LocalJobState = {
        jobId,
        jobType: 'speaker-train',
        status: 'queued',
        progress: 10,
        message: 'Staging voice samples for Python trainer...',
        createdAt: Date.now() / 1000,
        updatedAt: Date.now() / 1000,
        result: null,
        error: null,
      };
      localJobs.set(jobId, jobState);

      const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarreel-py-train-'));
      const samplePaths: string[] = [];
      for (let i = 0; i < Math.min(validSamples.length, 12); i++) {
        const s = validSamples[i];
        const p = path.join(stageDir, `sample_${i}${extFromMime(s.mimeType || 'audio/webm')}`);
        fs.writeFileSync(p, Buffer.from(s.audioBase64!, 'base64'));
        samplePaths.push(p);
      }

      const jobJsonPath = path.join(stageDir, 'train_job.json');
      const outDir = path.join(stageDir, 'artifacts');
      fs.writeFileSync(
        jobJsonPath,
        JSON.stringify({
          samplePaths,
          speakerName,
          sourceLanguage,
          epochs: Math.max(10, Math.min(120, Number(epochs) || 24)),
          outDir,
        })
      );

      // Run asynchronously in background via Python 3.11 trainer
      void (async () => {
        try {
          jobState.status = 'running';
          jobState.progress = 35;
          jobState.message = 'Trimming silence & calibrating 20-band vocal-tract ensemble...';
          jobState.updatedAt = Date.now() / 1000;

          const manifest = await runPythonBackend<Record<string, unknown>>([
            'train-speaker',
            '--job-json',
            jobJsonPath,
          ]);
          jobState.status = 'completed';
          jobState.progress = 100;
          jobState.message = 'Completed speaker voice profile calibration';
          jobState.result = manifest;
          jobState.updatedAt = Date.now() / 1000;
        } catch (trainErr) {
          jobState.status = 'failed';
          jobState.progress = 100;
          jobState.message = 'Failed';
          jobState.error = trainErr instanceof Error ? trainErr.message : String(trainErr);
          jobState.updatedAt = Date.now() / 1000;
        } finally {
          fs.rmSync(stageDir, { recursive: true, force: true });
        }
      })();

      return res.status(202).json(jobState);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/jobs/:jobId', async (req, res) => {
    const jobId = String(req.params.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!jobId) {
      return res.status(400).json({ error: 'Invalid job ID.' });
    }
    const local = localJobs.get(jobId);
    if (local) {
      return res.json(local);
    }
    if (PYTHON_BACKEND_URL) {
      try {
        const pyRes = await fetchPythonBackend(`/api/jobs/${encodeURIComponent(jobId)}`);
        if (pyRes.ok) {
          return res.json(await pyRes.json());
        }
      } catch {
        // ignore
      }
    }
    return res.status(404).json({ error: 'Job not found.' });
  });

  /**
   * 9b. Test reachability of an external GPU / Gradio voice-clone endpoint
   * with strict public HTTPS URL validation before committing to multi-scene synthesis.
   */
  app.post('/api/voice/test-external', async (req, res) => {
    try {
      const { endpointUrl } = req.body as { endpointUrl?: string };
      const raw =
        endpointUrl?.trim() || process.env.EXTERNAL_VOICE_CLONE_URL?.trim() || '';
      if (!raw) {
        return res
          .status(400)
          .json({ error: 'Please paste an HTTPS Colab or Hugging Face Space URL first.' });
      }
      const safeUrl = await validateSafePublicHttpsUrl(raw);
      const parsed = new URL(safeUrl);
      const isGradio =
        parsed.hostname.endsWith('.hf.space') ||
        safeUrl.includes('gradio_api') ||
        safeUrl.includes('/call/');

      const probeUrl = isGradio
        ? `${parsed.protocol}//${parsed.host}/gradio_api/info`
        : parsed.pathname === '/' || parsed.pathname === ''
          ? `${parsed.protocol}//${parsed.host}/docs`
          : safeUrl;

      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 8000);
      try {
        const probeResp = await fetch(probeUrl, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'ngrok-skip-browser-warning': 'true',
            'User-Agent': 'SwarReel-Probe/1.0',
          },
        });
        clearTimeout(t);
        res.json({
          ok: probeResp.status < 500,
          status: probeResp.status,
          modeDetected: isGradio ? 'gradio' : 'rest',
          message:
            probeResp.status < 400
              ? `Connected (${isGradio ? 'Gradio Space' : 'FastAPI REST'} · HTTP ${probeResp.status})`
              : `Server responded with HTTP ${probeResp.status}. Verify your Colab cell or Space is running.`,
        });
      } catch (probeErr) {
        clearTimeout(t);
        res.status(502).json({
          ok: false,
          error:
            probeErr instanceof Error
              ? `Could not reach endpoint: ${probeErr.message}`
              : 'Endpoint unreachable.',
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ ok: false, error: msg });
    }
  });

  /**
   * 10. Free Stock B-Roll Photography Search:
   * Uses Wikimedia Commons (100% free, zero API key) + optional Pexels API key if configured.
   */
  app.get('/api/media/stock-broll', async (req, res) => {
    try {
      const rawQuery = String(req.query.query || '').trim();
      if (!rawQuery) {
        return res.status(400).json({ error: 'Search query is required.' });
      }
      const limit = Math.min(12, Math.max(2, Number(req.query.perPage) || 6));
      const results: Array<{
        id: string;
        title: string;
        imageUrl: string;
        thumbUrl: string;
        source: 'wikimedia' | 'openverse' | 'pexels';
        credit: string;
      }> = [];

      // Optional Pexels high-res photography if user configured PEXELS_API_KEY in Secrets
      const pexelsKey = process.env.PEXELS_API_KEY?.trim();
      if (pexelsKey) {
        try {
          const pexUrl = `https://api.pexels.com/v1/search?query=${encodeURIComponent(rawQuery)}&per_page=${limit}&orientation=landscape`;
          const pexResp = await fetch(pexUrl, {
            headers: { Authorization: pexelsKey, 'User-Agent': 'SwarReel/1.0' },
          });
          if (pexResp.ok) {
            const pexJson = (await pexResp.json()) as {
              photos?: Array<{
                id: number;
                alt?: string;
                photographer?: string;
                src?: { large2x?: string; large?: string; medium?: string };
              }>;
            };
            for (const ph of pexJson.photos || []) {
              const imgUrl = ph.src?.large2x || ph.src?.large;
              const thumbUrl = ph.src?.medium || imgUrl;
              if (imgUrl && thumbUrl) {
                results.push({
                  id: `pexels-${ph.id}`,
                  title: ph.alt || rawQuery,
                  imageUrl: imgUrl,
                  thumbUrl,
                  source: 'pexels',
                  credit: `Pexels · ${ph.photographer || 'Free Stock'}`,
                });
              }
            }
          }
        } catch {
          // Fall back silently to Wikimedia Commons
        }
      }

      // Free, zero-API-key Wikimedia Commons photograph search
      if (results.length < limit) {
        const wmUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(
          `${rawQuery} filetype:bitmap`
        )}&gsrlimit=${limit * 2}&prop=imageinfo&iiprop=url|mime|extmetadata&iiurlwidth=1280&format=json&origin=*`;

        const wmResp = await fetch(wmUrl, {
          headers: { 'User-Agent': 'SwarReel/1.0 (https://swarreel.app)' },
        });
        if (wmResp.ok) {
          const wmJson = (await wmResp.json()) as {
            query?: {
              pages?: Record<
                string,
                {
                  pageid: number;
                  title: string;
                  imageinfo?: Array<{
                    url?: string;
                    thumburl?: string;
                    mime?: string;
                    extmetadata?: {
                      LicenseShortName?: { value?: string };
                      Artist?: { value?: string };
                    };
                  }>;
                }
              >;
            };
          };
          const pages = Object.values(wmJson.query?.pages || {});
          for (const page of pages) {
            if (results.length >= limit) break;
            const info = page.imageinfo?.[0];
            if (!info) continue;
            const mime = (info.mime || '').toLowerCase();
            if (
              !mime.includes('jpeg') &&
              !mime.includes('jpg') &&
              !mime.includes('png') &&
              !mime.includes('webp')
            ) {
              continue;
            }
            const imgUrl = info.thumburl || info.url;
            if (!imgUrl || !imgUrl.startsWith('https://')) continue;
            const license =
              info.extmetadata?.LicenseShortName?.value || 'Wikimedia Commons';
            results.push({
              id: `wm-${page.pageid}`,
              title: page.title.replace(/^File:/i, '').replace(/\.[^.]+$/, ''),
              imageUrl: imgUrl,
              thumbUrl: imgUrl,
              source: 'wikimedia',
              credit: `Wikimedia (${license})`,
            });
          }
        }
      }

      res.json({ results });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  const server = http.createServer(app);

  if (!isProduction) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) return next();
        const patched = result.code.replace(
          /let\s+wsTransport\s*=\s*createWebSocketModuleRunnerTransport\s*\(\s*\{[\s\S]*?\}\s*\)\s*;?/g,
          'let wsTransport = { connect() {}, disconnect() {}, send() {} };'
        );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.send(patched);
      } catch (err) {
        next(err);
      }
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SwarReel server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start SwarReel server:', err);
  process.exit(1);
});
