#!/usr/bin/env python3
"""
Zero-dependency Python 3.11 CLI bridge for SwarReel backend modules.
Invoked directly by the Node gateway when running in lightweight local/preview
environments without FastAPI installed, sharing the exact same Python DSP,
FFmpeg video renderer, external GPU clone client, and speaker training code
used by the FastAPI production deployment in `backend/app/main.py`.
"""

import argparse
import json
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from app.services.voice_dsp import analyze_audio_file, transfer_throat_tone
from app.services.video_renderer import render_full_mp4_job
from app.services.external_clone import run_external_clone
from training.train_speaker import run_speaker_training


def main() -> None:
    parser = argparse.ArgumentParser(description="SwarReel Python Backend CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_analyze = sub.add_parser("analyze")
    p_analyze.add_argument("--input", required=True)

    p_transfer = sub.add_parser("transfer")
    p_transfer.add_argument("--tts-wav", required=True)
    p_transfer.add_argument("--profile-json", required=True)
    p_transfer.add_argument("--out-wav", required=True)

    p_render = sub.add_parser("render-mp4")
    p_render.add_argument("--job-json", required=True)
    p_render.add_argument("--out-mp4", required=True)

    p_ext = sub.add_parser("external-clone")
    p_ext.add_argument("--source-wav", required=True)
    p_ext.add_argument("--reference-wav", required=True)
    p_ext.add_argument("--endpoint-url", required=True)
    p_ext.add_argument("--mode", default="auto")
    p_ext.add_argument("--out-wav", required=True)

    p_train = sub.add_parser("train-speaker")
    p_train.add_argument("--job-json", required=True)

    args = parser.parse_args()

    if args.cmd == "analyze":
        print(json.dumps(analyze_audio_file(args.input)))
    elif args.cmd == "transfer":
        with open(args.profile_json, "r", encoding="utf-8") as f:
            payload = json.load(f)
        res = transfer_throat_tone(
            args.tts_wav,
            payload.get("fingerprint", {}),
            payload.get("calibration", {}),
            args.out_wav,
        )
        print(json.dumps(res))
    elif args.cmd == "render-mp4":
        with open(args.job_json, "r", encoding="utf-8") as f:
            job = json.load(f)
        print(json.dumps(render_full_mp4_job(job, args.out_mp4)))
    elif args.cmd == "external-clone":
        res = run_external_clone(
            args.source_wav,
            args.reference_wav,
            args.endpoint_url,
            args.mode,
            args.out_wav,
        )
        print(json.dumps(res))
    elif args.cmd == "train-speaker":
        with open(args.job_json, "r", encoding="utf-8") as f:
            job = json.load(f)
        manifest = run_speaker_training(
            sample_paths=job["samplePaths"],
            speaker_name=job.get("speakerName", "Custom Speaker"),
            source_language=job.get("sourceLanguage", "auto"),
            epochs=int(job.get("epochs", 24)),
            out_dir=job.get("outDir", ""),
        )
        print(json.dumps(manifest))


if __name__ == "__main__":
    main()
