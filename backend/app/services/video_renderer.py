import math
import os
import struct
import subprocess
import tempfile
import zlib
from typing import Any, Dict, List, Optional, Tuple

PALETTE_RGB: Dict[str, Tuple[Tuple[int, int, int], Tuple[int, int, int], Tuple[int, int, int]]] = {
    "slate-amber": ((11, 17, 32), (30, 41, 59), (249, 115, 22)),
    "midnight-cyan": ((3, 7, 18), (15, 23, 42), (14, 165, 233)),
    "emerald-noir": ((4, 20, 16), (15, 41, 34), (16, 185, 129)),
    "warm-editorial": ((28, 21, 18), (45, 34, 28), (234, 88, 12)),
    "crimson-dusk": ((22, 11, 20), (43, 19, 33), (225, 29, 72)),
}


def has_nvenc_gpu() -> bool:
    """Detects NVIDIA NVENC hardware encoder availability on Cloud Run L4 / GKE GPU nodes."""
    try:
        res = subprocess.run(
            ["ffmpeg", "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return "h264_nvenc" in res.stdout and os.path.exists("/dev/nvidia0")
    except Exception:
        return False


def format_ass_time(sec: float) -> str:
    sec = max(0.0, sec)
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    cs = min(99, int(round((sec - int(sec)) * 100)))
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def escape_ass_text(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace("{", "\\{")
        .replace("}", "\\}")
        .replace("\n", "\\N")
    )


def escape_drawtext(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace(":", "\\:")
        .replace("'", "\\'")
        .replace("%", "\\%")
        .replace(",", "\\,")
    )


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def generate_backdrop_png(
    out_png_path: str,
    width: int,
    height: int,
    palette: str,
    scene_type: str,
    seed_idx: int,
) -> None:
    gw = max(320, width // 2)
    gh = max(180, height // 2)
    top_rgb, bot_rgb, acc_rgb = PALETTE_RGB.get(palette, PALETTE_RGB["slate-amber"])

    cx = 0.72 if seed_idx % 2 == 0 else 0.28
    cy = 0.34 if scene_type != "cinematic-horizon" else 0.62

    rows: List[bytes] = []
    for y in range(gh):
        ty = y / max(1, gh - 1)
        base_r = top_rgb[0] + (bot_rgb[0] - top_rgb[0]) * ty
        base_g = top_rgb[1] + (bot_rgb[1] - top_rgb[1]) * ty
        base_b = top_rgb[2] + (bot_rgb[2] - top_rgb[2]) * ty
        is_horiz_grid = y % 44 == 0

        row = bytearray(1 + gw * 3)
        row[0] = 0
        dy = (y / gh) - cy
        horizon_glow = (
            math.exp(-((ty - 0.64) ** 2) * 32.0) * 0.22
            if scene_type == "cinematic-horizon"
            else 0.0
        )
        for x in range(gw):
            dx = (x / gw) - cx
            dist2 = dx * dx * 1.4 + dy * dy
            glow = max(math.exp(-dist2 * 4.5) * 0.32, horizon_glow)
            grid_boost = 7.0 if (is_horiz_grid or x % 44 == 0) else 0.0

            off = 1 + x * 3
            row[off] = int(min(255, max(0, base_r + acc_rgb[0] * glow + grid_boost)))
            row[off + 1] = int(min(255, max(0, base_g + acc_rgb[1] * glow + grid_boost)))
            row[off + 2] = int(min(255, max(0, base_b + acc_rgb[2] * glow + grid_boost)))
        rows.append(bytes(row))

    ihdr = struct.pack(">IIBBBBB", gw, gh, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"".join(rows), level=3)
    with open(out_png_path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(_png_chunk(b"IHDR", ihdr))
        f.write(_png_chunk(b"IDAT", idat))
        f.write(_png_chunk(b"IEND", b""))


def generate_ass_file(
    scenes: List[Dict[str, Any]],
    width: int,
    height: int,
    show_captions: bool,
    show_lower_thirds: bool,
    ass_path: str,
) -> None:
    is_vertical = height > width
    cap_font_size = 34 if is_vertical else 30
    lt_font_size = 24 if is_vertical else 22
    margin_v = 110 if is_vertical else 48

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,DejaVu Sans,{cap_font_size},&H00FFFFFF,&H000000FF,&H00020617,&HA0020617,1,0,0,0,100,100,0,0,3,10,0,2,60,60,{margin_v},1
Style: LowerThird,DejaVu Sans,{lt_font_size},&H00F8FAFC,&H000000FF,&H000F172A,&HC00F172A,1,0,0,0,100,100,0,0,3,10,0,1,48,48,{margin_v + 95},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    events: List[str] = []
    cursor = 0.0
    for sc in scenes:
        dur = max(1.5, float(sc.get("lockedDurationSec") or sc.get("durationSec") or 10))
        start_s = format_ass_time(cursor)

        if show_lower_thirds:
            lt = str(sc.get("lowerThirdLabel") or sc.get("title") or "").strip()
            if lt:
                lt_end = format_ass_time(cursor + min(dur, 5.5))
                events.append(
                    f"Dialogue: 1,{start_s},{lt_end},LowerThird,,0,0,0,,{escape_ass_text(lt)}"
                )

        if show_captions:
            audio_segments = sc.get("audioSegments")
            if isinstance(audio_segments, list) and audio_segments:
                for seg in audio_segments:
                    seg_text = str(seg.get("text") or "").strip()
                    if not seg_text:
                        continue
                    s_rel = float(seg.get("startSec", 0.0))
                    e_rel = float(seg.get("endSec", dur))
                    words = seg_text.split()
                    chunk_size = 12 if is_vertical else 16
                    chunks = [
                        " ".join(words[i : i + chunk_size])
                        for i in range(0, len(words), chunk_size)
                    ]
                    seg_span = max(0.4, e_rel - s_rel)
                    sub_span = seg_span / max(1, len(chunks))
                    for c_idx, chunk in enumerate(chunks):
                        cs = format_ass_time(cursor + s_rel + c_idx * sub_span)
                        ce = format_ass_time(cursor + s_rel + (c_idx + 1) * sub_span)
                        events.append(
                            f"Dialogue: 0,{cs},{ce},Caption,,0,0,0,,{escape_ass_text(chunk)}"
                        )
            else:
                cap = str(sc.get("captionText") or sc.get("narrationText") or "").strip()
                if cap:
                    words = cap.split()
                    chunk_size = 14 if is_vertical else 18
                    chunks = [
                        " ".join(words[i : i + chunk_size])
                        for i in range(0, len(words), chunk_size)
                    ]
                    sub_dur = dur / max(1, len(chunks))
                    for c_idx, chunk in enumerate(chunks):
                        cs = format_ass_time(cursor + c_idx * sub_dur)
                        ce = format_ass_time(cursor + (c_idx + 1) * sub_dur)
                        events.append(
                            f"Dialogue: 0,{cs},{ce},Caption,,0,0,0,,{escape_ass_text(chunk)}"
                        )

        cursor += dur

    with open(ass_path, "w", encoding="utf-8") as f:
        f.write(header + "\n".join(events) + "\n")


def render_scene_clip(
    scene: Dict[str, Any],
    idx: int,
    scene_start_sec: float,
    voice_wav: Optional[str],
    width: int,
    height: int,
    fps: int,
    tmp_dir: str,
    out_clip_path: str,
) -> None:
    dur = max(1.5, float(scene.get("lockedDurationSec") or scene.get("durationSec") or 10))
    palette = scene.get("palette", "slate-amber")
    _, _, acc_rgb = PALETTE_RGB.get(palette, PALETTE_RGB["slate-amber"])
    acc_hex = f"0x{acc_rgb[0]:02x}{acc_rgb[1]:02x}{acc_rgb[2]:02x}"

    media_path: Optional[str] = scene.get("mediaPath")
    media_type: str = scene.get("mediaType", "")
    motion: str = scene.get("cameraMotion", "zoom-in")
    scene_type: str = scene.get("sceneType", "cinematic-horizon")
    title = str(scene.get("title") or f"Scene {idx + 1}").strip()

    fade_dur = min(0.32, dur * 0.2)
    fade_out_st = max(0.0, dur - fade_dur)
    fade_filter = f"fade=t=in:st=0:d={fade_dur:.2f},fade=t=out:st={fade_out_st:.2f}:d={fade_dur:.2f}"

    if media_path and os.path.exists(media_path):
        if media_type == "video":
            vf = (
                f"scale={width}:{height}:force_original_aspect_ratio=increase,"
                f"crop={width}:{height},setsar=1,fps={fps},"
                f"drawbox=x=0:y=0:w=iw:h=ih:color=black@0.28:t=fill,{fade_filter}"
            )
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-stream_loop", "-1", "-i", media_path,
                "-t", f"{dur:.3f}", "-vf", vf,
                "-an", "-c:v", "libx264", "-preset", "ultrafast",
                "-pix_fmt", "yuv420p", out_clip_path,
            ]
        else:
            frames = max(1, int(round(dur * fps)))
            if motion == "zoom-out":
                z_expr, x_expr = f"max(1.0,1.16-0.16*on/{frames})", "iw/2-(iw/zoom/2)"
            elif motion == "pan-left":
                z_expr, x_expr = "1.14", f"(iw-iw/zoom)*(1-on/{frames})"
            elif motion == "pan-right":
                z_expr, x_expr = "1.14", f"(iw-iw/zoom)*(on/{frames})"
            else:
                z_expr, x_expr = f"min(1.16,1.0+0.16*on/{frames})", "iw/2-(iw/zoom/2)"

            vf = (
                f"scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,"
                f"zoompan=z='{z_expr}':x='{x_expr}':y='ih/2-(ih/zoom/2)':"
                f"d={frames}:s={width}x{height}:fps={fps},"
                f"drawbox=x=0:y=0:w=iw:h=ih:color=black@0.32:t=fill,{fade_filter}"
            )
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-loop", "1", "-i", media_path,
                "-t", f"{dur:.3f}", "-vf", vf,
                "-an", "-c:v", "libx264", "-preset", "ultrafast",
                "-pix_fmt", "yuv420p", out_clip_path,
            ]
    else:
        bg_png = os.path.join(tmp_dir, f"bg_{idx:03d}.png")
        generate_backdrop_png(bg_png, width, height, palette, scene_type, idx)

        frames = max(1, int(round(dur * fps)))
        title_size = 50 if height <= width else 44
        label_y = int(height * 0.24)
        title_y = int(height * 0.31)
        pad_x = int(width * 0.08)
        safe_title = escape_drawtext(title[:58])
        scene_tag = f"CHAPTER {idx + 1:02d}"

        z_expr = f"min(1.12,1.0+0.12*on/{frames})" if idx % 2 == 0 else f"max(1.0,1.12-0.12*on/{frames})"
        base_vf = (
            f"zoompan=z='{z_expr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':"
            f"d={frames}:s={width}x{height}:fps={fps},"
            f"drawbox=x={pad_x}:y={label_y - 22}:w=110:h=4:color={acc_hex}:t=fill,"
            f"drawtext=text='{scene_tag}':fontcolor={acc_hex}:fontsize=22:x={pad_x}:y={label_y},"
            f"drawtext=text='{safe_title}':fontcolor=0xF8FAFC:fontsize={title_size}:x={pad_x}:y={title_y}"
        )

        if voice_wav and os.path.exists(voice_wav) and scene_type in ("waveform-stage", "neural-particles", "editorial-split"):
            wave_w = int(width * 0.84)
            wave_h = 110 if height <= width else 140
            wave_y = int(height * 0.56)
            fc = (
                f"[0:v]{base_vf}[bg];"
                f"[1:a]atrim=start={scene_start_sec:.3f}:duration={dur:.3f},asetpts=PTS-STARTPTS,"
                f"showwaves=s={wave_w}x{wave_h}:mode=cline:rate={fps}:colors={acc_hex}@0.55[wv];"
                f"[bg][wv]overlay=x={pad_x}:y={wave_y}:shortest=1,{fade_filter}[vout]"
            )
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-loop", "1", "-i", bg_png, "-i", voice_wav,
                "-filter_complex", fc, "-map", "[vout]",
                "-t", f"{dur:.3f}", "-an", "-c:v", "libx264", "-preset", "ultrafast",
                "-pix_fmt", "yuv420p", out_clip_path,
            ]
        else:
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-loop", "1", "-i", bg_png,
                "-t", f"{dur:.3f}", "-vf", f"{base_vf},{fade_filter}",
                "-an", "-c:v", "libx264", "-preset", "ultrafast",
                "-pix_fmt", "yuv420p", out_clip_path,
            ]

    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"Scene {idx + 1} render failed: {res.stderr.strip()}")


def render_full_mp4_job(job: Dict[str, Any], output_mp4_path: str) -> Dict[str, Any]:
    aspect = job.get("aspectRatio", "16:9")
    width, height = (720, 1280) if aspect == "9:16" else (1280, 720)
    fps = 30
    scenes: List[Dict[str, Any]] = job.get("scenes", [])
    if not scenes:
        raise ValueError("No scenes provided to render.")

    voice_wav: Optional[str] = job.get("voiceWavPath")
    ambient_audio: Optional[str] = job.get("ambientAudioPath")
    show_captions = bool(job.get("showCaptions", True))
    show_lower_thirds = bool(job.get("showLowerThirds", True))
    ambient_enabled = bool(job.get("ambientBedEnabled", True))
    ambient_vol = float(job.get("ambientVolume", 0.14))

    total_dur = sum(
        max(1.5, float(s.get("lockedDurationSec") or s.get("durationSec") or 10))
        for s in scenes
    )

    use_nvenc = has_nvenc_gpu()
    video_codec_args = (
        ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "21"]
        if use_nvenc
        else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22"]
    )

    with tempfile.TemporaryDirectory(prefix="swarreel_py_vid_") as tmp:
        clip_paths: List[str] = []
        cursor = 0.0
        for idx, sc in enumerate(scenes):
            dur = max(1.5, float(sc.get("lockedDurationSec") or sc.get("durationSec") or 10))
            cpath = os.path.join(tmp, f"scene_{idx:03d}.mp4")
            render_scene_clip(
                sc, idx, cursor, voice_wav, width, height, fps, tmp, cpath
            )
            clip_paths.append(cpath)
            cursor += dur

        concat_txt = os.path.join(tmp, "concat.txt")
        with open(concat_txt, "w", encoding="utf-8") as cf:
            for cp in clip_paths:
                cf.write(f"file '{cp}'\n")

        merged_video = os.path.join(tmp, "merged_silent.mp4")
        res = subprocess.run(
            [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-f", "concat", "-safe", "0", "-i", concat_txt,
                "-c", "copy", merged_video,
            ],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            raise RuntimeError(f"FFmpeg concat failed: {res.stderr.strip()}")

        ass_path = os.path.join(tmp, "overlay.ass")
        generate_ass_file(scenes, width, height, show_captions, show_lower_thirds, ass_path)

        inputs: List[str] = ["-i", merged_video]
        has_voice = bool(voice_wav and os.path.exists(voice_wav))
        has_custom_amb = bool(ambient_audio and os.path.exists(ambient_audio))
        filter_parts: List[str] = []
        v_chain = f"[0:v]ass='{ass_path}'[vout]"

        if has_voice:
            inputs.extend(["-i", voice_wav])
            if ambient_enabled:
                if has_custom_amb:
                    inputs.extend(["-stream_loop", "-1", "-i", ambient_audio])
                else:
                    inputs.extend([
                        "-f", "lavfi", "-i",
                        f"aevalsrc=0.18*sin(2*PI*65.41*t)+0.12*sin(2*PI*98*t)+0.08*sin(2*PI*146.83*t):s=24000:d={total_dur:.3f}"
                    ])
                filter_parts.append(
                    f"[1:a]aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono,apad=whole_dur={total_dur:.3f},asplit=2[v1][v2];"
                    f"[2:a]aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono,volume={max(0.04, min(0.35, ambient_vol)):.2f}[amb];"
                    f"[amb][v2]sidechaincompress=threshold=0.04:ratio=4:attack=25:release=300[ducked];"
                    f"[v1][ducked]amix=inputs=2:duration=first:dropout_transition=2[aout]"
                )
            else:
                filter_parts.append(
                    f"[1:a]aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono,apad=whole_dur={total_dur:.3f}[aout]"
                )
        elif ambient_enabled and has_custom_amb:
            inputs.extend(["-stream_loop", "-1", "-i", ambient_audio])
            filter_parts.append(f"[1:a]volume={max(0.05, min(0.35, ambient_vol)):.2f}[aout]")
        else:
            inputs.extend(["-f", "lavfi", "-i", f"anullsrc=r=24000:cl=mono:d={total_dur:.3f}"])
            filter_parts.append("[1:a]anull[aout]")

        final_cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            *inputs,
            "-filter_complex", ";".join([v_chain] + filter_parts),
            "-map", "[vout]", "-map", "[aout]",
            "-t", f"{total_dur:.3f}",
            *video_codec_args,
            "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k",
            "-movflags", "+faststart",
            output_mp4_path,
        ]
        res2 = subprocess.run(final_cmd, capture_output=True, text=True)
        if res2.returncode != 0:
            raise RuntimeError(f"FFmpeg MP4 render failed: {res2.stderr.strip()}")

    return {
        "durationSec": round(total_dur, 2),
        "sizeBytes": os.path.getsize(output_mp4_path),
        "width": width,
        "height": height,
        "engine": "python3-ffmpeg-nvenc" if use_nvenc else "python3-ffmpeg-libx264",
    }
