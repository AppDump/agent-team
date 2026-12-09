"""Transcribe an audio file locally with faster-whisper. Nothing leaves the machine.
Usage: python transcribe.py <audio> <output.txt>
Model: set AGENT_CHAT_WHISPER_MODEL (default "base"; "small" is more accurate but slower)."""
import os
import sys
import wave

import numpy as np
from faster_whisper import WhisperModel


def load_wav(path):
    """Read the 16 kHz mono WAV that Agent Chat makes with ffmpeg.
    (Avoids faster-whisper's own decoder, which breaks with some PyAV versions.)"""
    with wave.open(path, "rb") as w:
        if w.getsampwidth() != 2:
            raise ValueError("expected 16-bit PCM WAV")
        frames = w.readframes(w.getnframes())
        audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        if w.getnchannels() > 1:
            audio = audio.reshape(-1, w.getnchannels()).mean(axis=1)
        return audio


def stamp(t):
    t = int(t)
    return f"{t // 60:02d}:{t % 60:02d}"


def main():
    src, dst = sys.argv[1], sys.argv[2]
    model = WhisperModel(os.environ.get("AGENT_CHAT_WHISPER_MODEL", "base"), device="cpu", compute_type="int8")
    audio = load_wav(src) if src.lower().endswith(".wav") else src
    segments, info = model.transcribe(audio, vad_filter=True)
    lines = [f"# Transcript (language: {info.language}, {stamp(info.duration)} long)", ""]
    for s in segments:
        lines.append(f"[{stamp(s.start)}] {s.text.strip()}")
    if len(lines) == 2:
        lines.append("(no speech detected)")
    with open(dst, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
