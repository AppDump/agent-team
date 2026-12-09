"""Transcribe an audio file locally with faster-whisper. Nothing leaves the machine.
Usage: python transcribe.py <audio> <output.txt>
Model: set AGENT_CHAT_WHISPER_MODEL (default "base"; "small" is more accurate but slower)."""
import os
import sys

from faster_whisper import WhisperModel


def stamp(t):
    t = int(t)
    return f"{t // 60:02d}:{t % 60:02d}"


def main():
    src, dst = sys.argv[1], sys.argv[2]
    model = WhisperModel(os.environ.get("AGENT_CHAT_WHISPER_MODEL", "base"), device="cpu", compute_type="int8")
    segments, info = model.transcribe(src, vad_filter=True)
    lines = [f"# Transcript (language: {info.language}, {stamp(info.duration)} long)", ""]
    for s in segments:
        lines.append(f"[{stamp(s.start)}] {s.text.strip()}")
    if len(lines) == 2:
        lines.append("(no speech detected)")
    with open(dst, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
