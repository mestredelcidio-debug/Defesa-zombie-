#!/usr/bin/env python3
"""Generate crisp layered .wav SFX for Bastiao Azul."""
import os
import wave
import numpy as np

SR = 44100
OUT_DIR = "assets/audio"
os.makedirs(OUT_DIR, exist_ok=True)


def save_wav(name: str, data: np.ndarray) -> None:
    peak = np.max(np.abs(data))
    if peak > 0:
        data = data / peak * 0.88
    pcm = (np.clip(data, -1.0, 1.0) * 32767.0).astype(np.int16)
    path = os.path.join(OUT_DIR, name)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())


def lowpass(sig: np.ndarray, cutoff_hz: float) -> np.ndarray:
    rc = 1.0 / (2.0 * np.pi * cutoff_hz)
    dt = 1.0 / SR
    alpha = dt / (rc + dt)
    out = np.empty_like(sig)
    y = 0.0
    for i in range(len(sig)):
        y += alpha * (sig[i] - y)
        out[i] = y
    return out


def env_exp(n: int, decay: float) -> np.ndarray:
    t = np.linspace(0.0, 1.0, n, endpoint=False)
    return np.exp(-t * decay)


rng = np.random.default_rng(42)

# 1. shoot_rifle.wav - punchy crisp pop + transient click
n = int(SR * 0.11)
t = np.arange(n) / SR
freq = 420.0 * np.exp(-t * 32.0) + 95.0
body = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-t * 28.0)
noise = lowpass(rng.uniform(-1, 1, n), 3800.0) * np.exp(-t * 42.0)
click = np.sin(2 * np.pi * 1650 * t) * np.exp(-t * 95.0)
save_wav("shoot_rifle.wav", body * 0.75 + noise * 0.65 + click * 0.35)

# 2. shoot_shotgun.wav - heavy scatter boom
n = int(SR * 0.24)
t = np.arange(n) / SR
freq = 240.0 * np.exp(-t * 18.0) + 52.0
boom = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-t * 14.0)
blast = lowpass(rng.uniform(-1, 1, n), 2400.0) * np.exp(-t * 16.0)
snap = rng.uniform(-1, 1, n) * np.exp(-t * 60.0)
save_wav("shoot_shotgun.wav", boom * 0.9 + blast * 0.75 + snap * 0.3)

# 3. shoot_flame.wav - airy fire whoosh
n = int(SR * 0.18)
t = np.arange(n) / SR
envelope = np.sin(np.pi * t / 0.18) ** 0.7
whoosh = lowpass(rng.uniform(-1, 1, n), 1300.0) * envelope
crackle = lowpass(rng.uniform(-1, 1, n), 4500.0) * (rng.uniform(0, 1, n) > 0.85) * envelope
save_wav("shoot_flame.wav", whoosh * 0.85 + crackle * 0.25)

# 4. shoot_rocket.wav - launch thump + hiss
n = int(SR * 0.28)
t = np.arange(n) / SR
thump = np.sin(2 * np.pi * (170 * np.exp(-t * 16) + 55) * t) * np.exp(-t * 18)
hiss = lowpass(rng.uniform(-1, 1, n), 2800.0) * (1.0 - np.exp(-t * 40)) * np.exp(-t * 7.5)
save_wav("shoot_rocket.wav", thump * 0.7 + hiss * 0.65)

# 5. explosion.wav - big layered kaboom
n = int(SR * 0.45)
t = np.arange(n) / SR
sub = np.sin(2 * np.pi * (120 * np.exp(-t * 10) + 34) * t) * np.exp(-t * 7.5)
rumble = lowpass(rng.uniform(-1, 1, n), 750.0) * np.exp(-t * 6.0)
debris = lowpass(rng.uniform(-1, 1, n), 3200.0) * np.exp(-t * 14.0)
save_wav("explosion.wav", sub * 0.9 + rumble * 0.8 + debris * 0.45)

# 6. hit.wav - crisp arcade impact pop
n = int(SR * 0.08)
t = np.arange(n) / SR
pop = np.sin(2 * np.pi * (580 * np.exp(-t * 35) + 180) * t) * np.exp(-t * 38)
nz = lowpass(rng.uniform(-1, 1, n), 2200.0) * np.exp(-t * 50)
save_wav("hit.wav", pop * 0.8 + nz * 0.4)

# 7. coin.wav - bright two-tone gold chime
n = int(SR * 0.18)
t = np.arange(n) / SR
f1 = np.where(t < 0.06, 987.77, 1318.51)  # B5 -> E6
phase = 2 * np.pi * np.cumsum(f1) / SR
sig = (np.sin(phase) + 0.3 * np.sin(2 * phase)) * np.exp(-t * 15.0)
save_wav("coin.wav", sig)

# 8. gem.wav - sparkling crystal triad
n = int(SR * 0.28)
t = np.arange(n) / SR
notes = [(0.0, 1046.5), (0.055, 1318.5), (0.11, 1568.0), (0.165, 2093.0)]
sig = np.zeros(n)
for start, freq in notes:
    mask = t >= start
    dt_local = t[mask] - start
    sig[mask] += (np.sin(2 * np.pi * freq * dt_local) + 0.25 * np.sin(4 * np.pi * freq * dt_local)) * np.exp(-dt_local * 18.0)
save_wav("gem.wav", sig)

# 9. build.wav - wooden clunk + uplifting chime
n = int(SR * 0.30)
t = np.arange(n) / SR
clunk = np.sin(2 * np.pi * (240 * np.exp(-t * 25) + 110) * t) * np.exp(-t * 26.0)
chime = np.zeros(n)
for start, freq in [(0.05, 523.25), (0.11, 659.25), (0.17, 783.99)]:
    mask = t >= start
    dt_l = t[mask] - start
    chime[mask] += np.sin(2 * np.pi * freq * dt_l) * np.exp(-dt_l * 16.0)
save_wav("build.wav", clunk * 0.65 + chime * 0.6)

# 10. gate_hit.wav - woody knock
n = int(SR * 0.12)
t = np.arange(n) / SR
knock = np.sin(2 * np.pi * 195 * t) * np.exp(-t * 32) + 0.5 * np.sin(2 * np.pi * 340 * t) * np.exp(-t * 45)
nz = lowpass(rng.uniform(-1, 1, n), 1400.0) * np.exp(-t * 35)
save_wav("gate_hit.wav", knock * 0.7 + nz * 0.55)

# 11. gate_break.wav - wood splinter crash
n = int(SR * 0.32)
t = np.arange(n) / SR
crash = lowpass(rng.uniform(-1, 1, n), 2400.0) * np.exp(-t * 9.0)
snaps = np.zeros(n)
for s in [0.0, 0.04, 0.09, 0.14]:
    mask = t >= s
    dt_l = t[mask] - s
    snaps[mask] += np.sin(2 * np.pi * (380 + s * 900) * dt_l) * np.exp(-dt_l * 45.0)
save_wav("gate_break.wav", crash * 0.75 + snaps * 0.55)

# 12. level_up.wav - upbeat 4-note victory fanfare
n = int(SR * 0.55)
t = np.arange(n) / SR
fanfare = [(0.0, 523.25), (0.09, 659.25), (0.18, 783.99), (0.28, 1046.5)]
sig = np.zeros(n)
for start, freq in fanfare:
    mask = t >= start
    dt_l = t[mask] - start
    sig[mask] += (
        0.7 * np.sin(2 * np.pi * freq * dt_l)
        + 0.25 * np.sin(4 * np.pi * freq * dt_l)
        + 0.1 * np.sin(6 * np.pi * freq * dt_l)
    ) * np.exp(-dt_l * 7.5)
save_wav("level_up.wav", sig)

# 13. hurt.wav - low impact thud
n = int(SR * 0.16)
t = np.arange(n) / SR
freq = 190 * np.exp(-t * 14) + 65
sig = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-t * 18)
nz = lowpass(rng.uniform(-1, 1, n), 900.0) * np.exp(-t * 24)
save_wav("hurt.wav", sig * 0.85 + nz * 0.4)

# 14. ui_click.wav - clean tactile click
n = int(SR * 0.05)
t = np.arange(n) / SR
sig = np.sin(2 * np.pi * (880 * np.exp(-t * 40) + 440) * t) * np.exp(-t * 55)
save_wav("ui_click.wav", sig)

print("Generated 14 SFX WAV files in", OUT_DIR)
