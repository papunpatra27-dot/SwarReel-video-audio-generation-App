import math
import os
import struct
import subprocess
import tempfile
import wave
from typing import Any, Dict, List, Optional, Tuple

BANDS_10_HZ = [80, 140, 250, 400, 650, 1000, 1600, 2600, 4200, 6800]
BANDS_20_HZ = [
    70, 105, 145, 195, 255, 330, 425, 550, 710, 920,
    1180, 1500, 1900, 2400, 3000, 3750, 4600, 5600, 6700, 7800,
]


def decode_to_wav_24k(input_path: str, out_wav_path: str) -> None:
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", input_path,
        "-ac", "1", "-ar", "24000", "-sample_fmt", "s16",
        out_wav_path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg decode failed: {res.stderr.strip()}")


def read_wav_mono_float(wav_path: str) -> Tuple[List[float], int]:
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    if sampwidth != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got {sampwidth * 8}-bit")

    total_samples = len(raw) // 2
    ints = struct.unpack(f"<{total_samples}h", raw)
    if n_channels == 1:
        samples = [s / 32768.0 for s in ints]
    else:
        samples = [
            sum(ints[i + c] for c in range(n_channels)) / (n_channels * 32768.0)
            for i in range(0, total_samples, n_channels)
        ]
    return samples, sr


def estimate_frame_f0(frame: List[float], sr: int) -> Optional[float]:
    n = len(frame)
    rms = math.sqrt(sum(x * x for x in frame) / max(1, n))
    if rms < 0.014:
        return None

    min_lag = max(1, int(sr / 350))
    max_lag = min(int(sr / 65), n - 1)
    if max_lag <= min_lag:
        return None

    zero_lag = sum(frame[i] * frame[i] for i in range(n - max_lag))
    if zero_lag <= 1e-8:
        return None

    corrs: List[Tuple[int, float]] = []
    best_lag = -1
    best_corr = 0.0

    for lag in range(min_lag, max_lag + 1):
        limit = n - lag
        s = 0.0
        e_lag = 0.0
        for i in range(limit):
            a = frame[i]
            b = frame[i + lag]
            s += a * b
            e_lag += b * b
        denom = math.sqrt(zero_lag * e_lag) or 1.0
        c = s / denom
        corrs.append((lag, c))
        if c > best_corr:
            best_corr = c
            best_lag = lag

    if best_lag > 0 and best_corr > 0.42:
        idx = best_lag - min_lag
        if 0 < idx < len(corrs) - 1:
            y0 = corrs[idx - 1][1]
            y1 = corrs[idx][1]
            y2 = corrs[idx + 1][1]
            denom = y0 - 2.0 * y1 + y2
            if abs(denom) > 1e-9:
                shift = max(-0.5, min(0.5, 0.5 * (y0 - y2) / denom))
                return sr / (best_lag + shift)
        return sr / best_lag
    return None


def goertzel_power(windowed_frame: List[float], sr: int, target_hz: float) -> float:
    n = len(windowed_frame)
    k = round((n * target_hz) / sr)
    omega = (2.0 * math.pi * k) / n
    coeff = 2.0 * math.cos(omega)
    s1 = 0.0
    s2 = 0.0
    for x in windowed_frame:
        s0 = x + coeff * s1 - s2
        s2 = s1
        s1 = s0
    power = s1 * s1 + s2 * s2 - coeff * s1 * s2
    return max(0.0, power) / (n * n)


def analyze_wav(wav_path: str) -> Dict[str, Any]:
    samples, sr = read_wav_mono_float(wav_path)
    duration_sec = len(samples) / max(1, sr)
    frame_size = min(1536, len(samples))
    if frame_size < 256:
        raise ValueError("Audio sample is too short to analyze.")
    hop_size = max(512, frame_size // 2)

    hann = [
        0.54 - 0.46 * math.cos((2.0 * math.pi * i) / (frame_size - 1))
        for i in range(frame_size)
    ]

    f0_values: List[float] = []
    rms_values: List[float] = []
    sums_10 = [0.0] * len(BANDS_10_HZ)
    sums_20 = [0.0] * len(BANDS_20_HZ)
    voiced_frames = 0

    for start in range(0, len(samples) - frame_size + 1, hop_size):
        frame = samples[start : start + frame_size]
        rms = math.sqrt(sum(x * x for x in frame) / frame_size)
        rms_values.append(rms)
        if rms < 0.015:
            continue

        voiced_frames += 1
        f0 = estimate_frame_f0(frame, sr)
        if f0 is not None:
            f0_values.append(f0)

        wframe = [frame[i] * hann[i] for i in range(frame_size)]
        for idx, hz in enumerate(BANDS_10_HZ):
            if hz < sr * 0.46:
                sums_10[idx] += goertzel_power(wframe, sr, hz)
        for idx, hz in enumerate(BANDS_20_HZ):
            if hz < sr * 0.46:
                sums_20[idx] += goertzel_power(wframe, sr, hz)

    f0_values.sort()
    if f0_values:
        f0_median = f0_values[int(len(f0_values) * 0.5)]
        f0_min = f0_values[int(len(f0_values) * 0.1)]
        f0_max = f0_values[int(len(f0_values) * 0.9)]
    else:
        f0_median, f0_min, f0_max = 145.0, 115.0, 185.0

    div = max(1, voiced_frames)

    def to_norm_energy(sums: List[float]) -> List[float]:
        out: List[float] = []
        for s in sums:
            db = 10.0 * math.log10((s / div) + 1e-10)
            norm = min(1.0, max(0.0, (db + 85.0) / 65.0))
            out.append(round(norm, 3))
        return out

    bands_10 = to_norm_energy(sums_10)
    bands_20 = to_norm_energy(sums_20)

    weighted_freq = sum(BANDS_10_HZ[i] * (bands_10[i] ** 2) for i in range(len(BANDS_10_HZ)))
    total_weight = sum(bands_10[i] ** 2 for i in range(len(BANDS_10_HZ)))
    centroid = weighted_freq / total_weight if total_weight > 0 else 1050.0

    chest = sum(bands_10[0:3]) / 3.0
    throat = sum(bands_10[3:6]) / 3.0
    mask = sum(bands_10[6:9]) / 3.0

    active_rms = sorted([r for r in rms_values if r > 0.005])
    if active_rms:
        p95 = active_rms[int(len(active_rms) * 0.95)]
        p20 = active_rms[int(len(active_rms) * 0.2)]
        dyn_db = max(4.0, min(32.0, 20.0 * math.log10(p95 / max(1e-4, p20))))
    else:
        dyn_db = 14.0

    return {
        "f0MedianHz": round(f0_median, 1),
        "f0MinHz": round(f0_min, 1),
        "f0MaxHz": round(f0_max, 1),
        "spectralCentroidHz": round(centroid, 0),
        "bandEnergies": bands_10,
        "bandEnergies20": bands_20,
        "chestResonance": round(chest, 3),
        "throatWarmth": round(throat, 3),
        "maskBrightness": round(mask, 3),
        "dynamicRangeDb": round(dyn_db, 1),
        "durationSec": round(duration_sec, 2),
        "engine": "python3-goertzel-autocorr",
    }


def analyze_audio_file(input_path: str) -> Dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="swarreel_py_a_") as tmp:
        wav_path = os.path.join(tmp, "decoded.wav")
        decode_to_wav_24k(input_path, wav_path)
        return analyze_wav(wav_path)


def transfer_throat_tone(
    tts_wav_path: str,
    user_profile: Dict[str, Any],
    calibration: Dict[str, Any],
    out_wav_path: str,
) -> Dict[str, Any]:
    tts_fp = analyze_wav(tts_wav_path)

    user_f0 = float(user_profile.get("f0MedianHz", 145.0))
    tts_f0 = max(70.0, float(tts_fp.get("f0MedianHz", 145.0)))
    pitch_lock = float(calibration.get("pitchLockStrength", 88)) / 100.0
    formant_match = float(calibration.get("throatFormantMatch", 85)) / 100.0
    chest_boost = float(calibration.get("chestWarmthBoost", 2.0))
    glottal_presence = float(calibration.get("glottalPresence", 42)) / 100.0
    us_clarity = (float(calibration.get("usArticulationClarity", 78)) - 50.0) / 50.0

    raw_ratio = user_f0 / tts_f0
    pitch_ratio = max(0.72, min(1.38, 1.0 + (raw_ratio - 1.0) * pitch_lock))

    user_bands = user_profile.get("bandEnergies20") or user_profile.get("bandEnergies") or []
    tts_bands = tts_fp["bandEnergies20"] if len(user_bands) == 20 else tts_fp["bandEnergies"]
    freqs = BANDS_20_HZ if len(user_bands) == 20 else BANDS_10_HZ

    gain_entries: List[str] = []
    for idx, hz in enumerate(freqs):
        u_val = float(user_bands[idx]) if idx < len(user_bands) else 0.5
        t_val = float(tts_bands[idx]) if idx < len(tts_bands) else 0.5
        delta_db = (u_val - t_val) * 20.0 * formant_match
        if 240 <= hz <= 1250:
            delta_db *= 1.25
        if hz <= 210:
            delta_db += chest_boost * 0.75
        if hz >= 3000:
            delta_db += us_clarity * 2.5
        delta_db = max(-10.0, min(10.0, delta_db))
        gain_entries.append(f"entry({hz},{delta_db:.2f})")

    eq_spec = ";".join(gain_entries)
    filters = [
        "highpass=f=60",
        f"rubberband=pitch={pitch_ratio:.4f}:formant=preserved:pitchq=quality",
        f"firequalizer=gain_entry='{eq_spec}'",
    ]
    if glottal_presence > 0.15:
        drive_db = round(glottal_presence * 2.2, 2)
        filters.append(f"equalizer=f=320:t=q:w=1.2:g={drive_db}")

    filters.append("compand=attacks=0.005:decays=0.14:points=-80/-80|-24/-24|-12/-16|0/-3")
    filters.append("dynaudnorm=f=120:g=11:p=0.90")

    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", tts_wav_path,
        "-af", ",".join(filters),
        "-ac", "1", "-ar", "24000", "-sample_fmt", "s16",
        out_wav_path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg throat transfer failed: {res.stderr.strip()}")

    matched_fp = analyze_wav(out_wav_path)
    return {
        "ttsFingerprint": tts_fp,
        "matchedFingerprint": matched_fp,
        "appliedPitchRatio": round(pitch_ratio, 4),
        "engine": "python3-ffmpeg-rubberband-firequalizer",
    }
