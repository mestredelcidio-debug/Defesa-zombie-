import { createAudio, type AudioManager } from '@pillowfort/web-kit/audio';

const SFX_TRACKS: Record<string, string> = {
  bgm: 'assets/audio/bgm.mp3',
  shoot_rifle: 'assets/audio/shoot_rifle.wav',
  shoot_shotgun: 'assets/audio/shoot_shotgun.wav',
  shoot_flame: 'assets/audio/shoot_flame.wav',
  shoot_rocket: 'assets/audio/shoot_rocket.wav',
  explosion: 'assets/audio/explosion.wav',
  hit: 'assets/audio/hit.wav',
  coin: 'assets/audio/coin.wav',
  gem: 'assets/audio/gem.wav',
  build: 'assets/audio/build.wav',
  gate_hit: 'assets/audio/gate_hit.wav',
  gate_break: 'assets/audio/gate_break.wav',
  level_up: 'assets/audio/level_up.wav',
  hurt: 'assets/audio/hurt.wav',
  ui_click: 'assets/audio/ui_click.wav',
};

export class GameAudio {
  private mgr: AudioManager;
  private loaded = false;
  private bgmStarted = false;

  constructor() {
    this.mgr = createAudio({
      bgmVolume: 0.34,
      sfxVolume: 0.65,
      muteStorageKey: 'bastiao_azul_muted',
      defaultSfxMinGapMs: 40,
    });
  }

  async preload(): Promise<void> {
    if (this.loaded) return;
    await this.mgr.load(SFX_TRACKS);
    this.loaded = true;
  }

  unlockAndStartBgm(): void {
    this.mgr.unlock();
    if (!this.bgmStarted && this.loaded) {
      this.bgmStarted = true;
      this.mgr.playBgm('bgm', { loop: true, volume: 0.32, fadeMs: 450 });
    }
  }

  ensureBgm(): void {
    if (!this.bgmStarted && this.loaded) {
      this.bgmStarted = true;
      this.mgr.playBgm('bgm', { loop: true, volume: 0.32, fadeMs: 450 });
    }
  }

  play(key: string, opts?: { volume?: number; rate?: number; jitter?: number; minGapMs?: number }): void {
    if (!this.loaded) return;
    this.mgr.playSfx(key, opts);
  }

  toggleMute(): boolean {
    const muted = this.mgr.toggleMute();
    if (!muted) this.ensureBgm();
    return muted;
  }

  isMuted(): boolean {
    return this.mgr.isMuted();
  }
}
