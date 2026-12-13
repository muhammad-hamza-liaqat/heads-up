"""Synthesize heads-up's sounds as 16-bit mono PCM WAV files.

    python3 tools/make_sounds.py sounds

bell       a struck bell
chime      a two-note rising chime
marimba    a warm four-note marimba arpeggio
sparkle    a quick, glassy rising run
attention  a double ping, for "Claude needs your decision"
"""
import math
import os
import struct
import sys
import wave

RATE = 44100


def render(seconds, notes, echoes=()):
    """notes: (start s, freq Hz, amp, [(ratio, partial amp, decay /s)])."""
    n = int(RATE * seconds)
    out = [0.0] * n
    for start, freq, amp, partials in notes:
        first = int(start * RATE)
        for i in range(first, n):
            t = (i - first) / RATE
            attack = min(1.0, t / 0.004)  # 4 ms attack, avoids a click
            s = 0.0
            for ratio, a, decay in partials:
                s += a * math.exp(-decay * t) * math.sin(2 * math.pi * freq * ratio * t)
            out[i] += amp * attack * s
    if echoes:
        dry = out[:]
        for delay, gain in echoes:
            d = int(delay * RATE)
            for i in range(d, n):
                out[i] += gain * dry[i - d]
    # Fade the last 60 ms so nothing clicks at the end.
    fade = int(0.06 * RATE)
    for i in range(fade):
        out[n - fade + i] *= 1 - i / fade
    return out


def save(path, samples, peak_level=0.7):
    peak = max(abs(s) for s in samples) or 1.0
    scale = peak_level * 32767 / peak
    frames = b"".join(struct.pack("<h", int(s * scale)) for s in samples)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(frames)
    print(f"{path}: {len(samples) / RATE:.2f} s, {len(frames) + 44} bytes")


ROOM = [(0.043, 0.18), (0.067, 0.14), (0.091, 0.11), (0.137, 0.08)]

# Inharmonic partials give a bell its timbre.
BELL = [(0.50, 0.35, 2.2), (1.00, 1.00, 3.0), (1.19, 0.45, 3.8), (1.50, 0.30, 4.5),
        (2.00, 0.40, 5.0), (2.74, 0.20, 7.0), (3.76, 0.12, 9.0)]
SOFT = [(1.0, 1.0, 3.5), (2.0, 0.25, 6.0), (3.0, 0.08, 9.0)]


def marimba(decay):
    # A marimba bar's strong overtone sits near 4x, and dies fast; the 10x
    # partial is the mallet's knock.
    return [(1.0, 1.0, decay), (3.93, 0.35, 18.0), (10.0, 0.10, 40.0)]


def glass(decay):
    # Two sines a hair apart shimmer against each other.
    return [(1.0, 0.6, decay), (1.003, 0.4, decay), (2.0, 0.15, decay * 2)]


PING = [(1.0, 1.0, 5.0), (2.0, 0.30, 7.0), (2.76, 0.25, 9.0), (5.4, 0.08, 14.0)]

SOUNDS = {
    "bell": lambda: render(1.6, [(0.0, 1046.5, 1.0, BELL)]),
    "chime": lambda: render(1.6, [
        (0.00, 987.77, 0.85, SOFT),   # B5
        (0.16, 1318.51, 1.0, SOFT),   # E6
    ], ROOM),
    "marimba": lambda: render(1.4, [
        (0.000, 523.25, 0.80, marimba(5.0)),   # C5
        (0.085, 659.26, 0.80, marimba(5.0)),   # E5
        (0.170, 783.99, 0.85, marimba(5.0)),   # G5
        (0.255, 1046.50, 1.00, marimba(3.5)),  # C6
    ], ROOM),
    "sparkle": lambda: render(1.5, [
        (0.000, 1046.50, 0.55, glass(6.0)),  # C6
        (0.045, 1174.66, 0.60, glass(6.0)),  # D6
        (0.090, 1318.51, 0.65, glass(6.0)),  # E6
        (0.135, 1567.98, 0.70, glass(6.0)),  # G6
        (0.180, 1760.00, 0.80, glass(5.0)),  # A6
        (0.225, 2093.00, 1.00, glass(3.0)),  # C7
    ], ROOM),
    "attention": lambda: render(1.0, [
        (0.00, 880.0, 0.85, PING),  # A5
        (0.18, 880.0, 1.00, PING),
    ], ROOM),
}

if __name__ == "__main__":
    folder = sys.argv[1] if len(sys.argv) > 1 else "sounds"
    os.makedirs(folder, exist_ok=True)
    for name, make in SOUNDS.items():
        save(os.path.join(folder, f"{name}.wav"), make())
