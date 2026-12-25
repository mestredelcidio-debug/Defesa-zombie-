import * as THREE from 'three';
import { WEAPONS, type GameStateSnapshot, type WeaponDef, type WeaponId } from './types';
import { ARSENAL_UNLOCK_COST } from './world';

interface FloatingPopup {
  el: HTMLDivElement;
  wx: number;
  wy: number;
  wz: number;
  age: number;
  maxAge: number;
}

export interface UICallbacks {
  onStart: () => void;
  onRestart: () => void;
  onToggleMute: () => boolean;
  onOpenArmory: () => void;
  onCloseArmory: () => void;
  onSelectOrBuyWeapon: (id: WeaponId) => void;
  onUpgradeDamage: () => void;
  onUpgradeFireRate: () => void;
}

export class GameUI {
  private hudEl = document.getElementById('hud')!;
  private worldUiEl = document.getElementById('world-ui')!;
  private coinsEl = document.getElementById('hud-coins')!;
  private gemsEl = document.getElementById('hud-gems')!;
  private biomeEl = document.getElementById('hud-biome')!;
  private waveCurEl = document.getElementById('hud-wave-cur')!;
  private waveNextEl = document.getElementById('hud-wave-next')!;
  private waveFillEl = document.getElementById('hud-wave-fill')!;
  private waveLabelEl = document.getElementById('hud-wave-label')!;
  private missionPillEl = document.getElementById('hud-mission-pill')!;
  private waveBannerEl = document.getElementById('wave-banner')!;
  private armoryWrapEl = document.getElementById('hud-armory-wrap')!;
  private armoryDotEl = document.getElementById('armory-dot')!;
  private benchPanelEl = document.getElementById('upgrade-bench-panel')!;
  private dmgCardBtn = document.getElementById('btn-upg-damage') as HTMLButtonElement;
  private frCardBtn = document.getElementById('btn-upg-firerate') as HTMLButtonElement;
  private dmgLvlEl = document.getElementById('upg-dmg-lvl')!;
  private dmgCostEl = document.getElementById('upg-dmg-cost')!;
  private frLvlEl = document.getElementById('upg-fr-lvl')!;
  private frCostEl = document.getElementById('upg-fr-cost')!;

  private titleOverlay = document.getElementById('title-overlay')!;
  private startBtn = document.getElementById('btn-start') as HTMLButtonElement;
  private armoryOverlay = document.getElementById('armory-overlay')!;
  private armoryGrid = document.getElementById('armory-grid')!;
  private armoryPreview = document.getElementById('armory-preview') as HTMLCanvasElement;
  private armoryWName = document.getElementById('armory-w-name')!;
  private armoryWDmg = document.getElementById('armory-w-dmg')!;
  private armoryWFr = document.getElementById('armory-w-fr')!;
  private armoryWDesc = document.getElementById('armory-w-desc')!;
  private armoryActionBtn = document.getElementById('btn-armory-action') as HTMLButtonElement;

  private gameoverOverlay = document.getElementById('gameover-overlay')!;
  private goLevelEl = document.getElementById('go-level')!;
  private goKillsEl = document.getElementById('go-kills')!;
  private goCoinsEl = document.getElementById('go-coins')!;

  private soundOnIcon = document.getElementById('icon-sound-on')!;
  private soundOffIcon = document.getElementById('icon-sound-off')!;
  private joyRing = document.getElementById('joystick-ring')!;
  private joyKnob = document.getElementById('joystick-knob')!;

  private playerHpEl: HTMLDivElement;
  private playerHpFill: HTMLDivElement;
  private gateHpEls: Array<{ root: HTMLDivElement; fill: HTMLDivElement }> = [];
  private towerBadges: HTMLDivElement[] = [];
  private popups: FloatingPopup[] = [];
  private bannerTimer = 0;

  private selectedWeaponId: WeaponId = 'rifle';
  private tmpVec = new THREE.Vector3();

  constructor(private cb: UICallbacks) {
    const isCoarse = window.matchMedia?.('(pointer: coarse)').matches;
    if (isCoarse) {
      const note = document.getElementById('title-controls-note');
      const hint = document.getElementById('hud-hint');
      if (note) note.textContent = 'Arraste na tela para mover • Tiro automático';
      if (hint) hint.textContent = 'Arraste para mover • Tiro automático';
    }

    // Player floating HP bar
    this.playerHpEl = document.createElement('div');
    this.playerHpEl.className = 'world-hp';
    this.playerHpFill = document.createElement('div');
    this.playerHpFill.className = 'world-hp-fill';
    this.playerHpEl.appendChild(this.playerHpFill);
    this.playerHpEl.style.display = 'none';
    this.worldUiEl.appendChild(this.playerHpEl);

    // 3 Gate floating HP bars
    for (let i = 0; i < 3; i++) {
      const root = document.createElement('div');
      root.className = 'world-hp gate';
      const fill = document.createElement('div');
      fill.className = 'world-hp-fill';
      root.appendChild(fill);
      root.style.display = 'none';
      this.worldUiEl.appendChild(root);
      this.gateHpEls.push({ root, fill });
    }

    // 3 Tower level badges
    for (let i = 0; i < 3; i++) {
      const badge = document.createElement('div');
      badge.className = 'tower-badge';
      badge.style.display = 'none';
      this.worldUiEl.appendChild(badge);
      this.towerBadges.push(badge);
    }

    // Wire buttons
    this.startBtn.addEventListener('click', () => {
      if (this.startBtn.getAttribute('data-gate') !== 'ready') return;
      this.cb.onStart();
    });
    document.getElementById('btn-restart')!.addEventListener('click', () => this.cb.onRestart());
    document.getElementById('btn-mute')!.addEventListener('click', () => {
      const muted = this.cb.onToggleMute();
      this.setMutedIcon(muted);
    });
    document.getElementById('btn-armory')!.addEventListener('click', () => this.cb.onOpenArmory());
    document.getElementById('btn-close-armory')!.addEventListener('click', () => this.cb.onCloseArmory());
    this.armoryActionBtn.addEventListener('click', () => this.cb.onSelectOrBuyWeapon(this.selectedWeaponId));
    this.dmgCardBtn.addEventListener('click', () => this.cb.onUpgradeDamage());
    this.frCardBtn.addEventListener('click', () => this.cb.onUpgradeFireRate());
  }

  public markReady(): void {
    this.startBtn.setAttribute('data-gate', 'ready');
    this.startBtn.textContent = 'JOGAR';
  }

  public setMutedIcon(muted: boolean): void {
    this.soundOnIcon.style.display = muted ? 'none' : 'block';
    this.soundOffIcon.style.display = muted ? 'block' : 'none';
  }

  public showTitle(): void {
    this.titleOverlay.classList.remove('hidden');
    this.gameoverOverlay.classList.add('hidden');
    this.armoryOverlay.classList.add('hidden');
    this.hudEl.classList.remove('visible');
    this.playerHpEl.style.display = 'none';
    for (const g of this.gateHpEls) g.root.style.display = 'none';
    for (const b of this.towerBadges) b.style.display = 'none';
  }

  public showPlaying(): void {
    this.titleOverlay.classList.add('hidden');
    this.gameoverOverlay.classList.add('hidden');
    this.hudEl.classList.add('visible');
    this.playerHpEl.style.display = 'block';
  }

  public showGameOver(level: number, kills: number, totalCoins: number): void {
    this.goLevelEl.textContent = String(level);
    this.goKillsEl.textContent = String(kills);
    this.goCoinsEl.textContent = String(totalCoins);
    this.armoryOverlay.classList.add('hidden');
    this.benchPanelEl.classList.remove('show');
    this.gameoverOverlay.classList.remove('hidden');
  }

  public showWaveBanner(text: string): void {
    this.waveBannerEl.textContent = text;
    this.waveBannerEl.classList.add('show');
    this.bannerTimer = 2.4;
  }

  public setJoystickVisual(active: boolean, ox: number, oy: number, dx: number, dy: number): void {
    if (!active) {
      this.joyRing.style.display = 'none';
      return;
    }
    this.joyRing.style.display = 'block';
    this.joyRing.style.left = `${ox}px`;
    this.joyRing.style.top = `${oy}px`;
    this.joyKnob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
  }

  public updateHud(
    snap: GameStateSnapshot,
    unlockedWeapons: WeaponId[],
    dmgCost: number,
    dmgMax: boolean,
    frCost: number,
    frMax: boolean,
    showBench: boolean
  ): void {
    this.coinsEl.textContent = String(snap.coins);
    this.gemsEl.textContent = String(snap.gems);
    this.biomeEl.textContent = snap.biome === 'desert' ? 'Deserto' : 'Planície';
    this.biomeEl.classList.toggle('desert', snap.biome === 'desert');

    this.waveCurEl.textContent = String(snap.level);
    this.waveNextEl.textContent = String(snap.level + 1);
    this.waveLabelEl.textContent =
      snap.missionPhase === 'escape' ? 'Fuga!' : `Onda ${snap.level}`;
    const pct = snap.waveTotal > 0 ? Math.min(100, (snap.waveKilled / snap.waveTotal) * 100) : 0;
    this.waveFillEl.style.width = `${pct.toFixed(1)}%`;

    // Mission objective pill
    this.missionPillEl.classList.remove('escape', 'ready', 'arsenal');
    if (snap.missionPhase === 'escape') {
      this.missionPillEl.textContent = 'Fuja dos zumbis e entre no abrigo!';
      this.missionPillEl.classList.add('escape');
    } else if (snap.missionPhase === 'defend_room') {
      if (snap.coins >= ARSENAL_UNLOCK_COST) {
        this.missionPillEl.textContent = 'Pise no painel à direita para abrir o Arsenal!';
        this.missionPillEl.classList.add('ready');
      } else {
        this.missionPillEl.textContent = `Mate zumbis e junte moedas (${snap.coins}/${ARSENAL_UNLOCK_COST})`;
      }
    } else {
      this.missionPillEl.textContent = 'Arsenal liberado! Compre armas e defenda a base!';
      this.missionPillEl.classList.add('arsenal');
    }

    // Show quick Armory button only once Arsenal Room is unlocked
    this.armoryWrapEl.style.display = snap.arsenalUnlocked ? 'flex' : 'none';
    const canBuyAny = WEAPONS.some(
      (w) =>
        !unlockedWeapons.includes(w.id) &&
        (w.currency === 'coins' ? snap.coins >= w.cost : snap.gems >= w.cost)
    );
    this.armoryDotEl.classList.toggle('show', canBuyAny);

    // Upgrade bench contextual cards
    this.benchPanelEl.classList.toggle('show', showBench && snap.screen === 'playing' && !snap.armoryOpen);
    if (showBench) {
      this.dmgLvlEl.textContent = `Nível ${snap.damageLevel}`;
      this.dmgCostEl.textContent = dmgMax ? 'MÁXIMO' : `🪙 ${dmgCost}`;
      this.dmgCostEl.classList.toggle('max', dmgMax);
      this.dmgCardBtn.classList.toggle('disabled', dmgMax || snap.coins < dmgCost);

      this.frLvlEl.textContent = `Nível ${snap.fireRateLevel}`;
      this.frCostEl.textContent = frMax ? 'MÁXIMO' : `🪙 ${frCost}`;
      this.frCostEl.classList.toggle('max', frMax);
      this.frCardBtn.classList.toggle('disabled', frMax || snap.coins < frCost);
    }
  }

  public openArmory(snap: GameStateSnapshot, unlocked: WeaponId[]): void {
    this.selectedWeaponId = snap.equippedWeapon;
    this.armoryOverlay.classList.remove('hidden');
    this.renderArmory(snap, unlocked);
  }

  public closeArmory(): void {
    this.armoryOverlay.classList.add('hidden');
  }

  public renderArmory(snap: GameStateSnapshot, unlocked: WeaponId[]): void {
    const def = WEAPONS.find((w) => w.id === this.selectedWeaponId) ?? WEAPONS[0];
    this.armoryWName.textContent = def.name;
    this.armoryWDmg.textContent = String(Math.round(def.damage * (1 + (snap.damageLevel - 1) * 0.22)));
    this.armoryWFr.textContent = `${(def.fireRate * (1 + (snap.fireRateLevel - 1) * 0.14)).toFixed(1)}/s`;
    this.armoryWDesc.textContent = def.desc;

    const isOwned = unlocked.includes(def.id);
    const isEquipped = snap.equippedWeapon === def.id;
    const canAfford = def.currency === 'coins' ? snap.coins >= def.cost : snap.gems >= def.cost;

    this.armoryActionBtn.className = 'weapon-action-btn';
    if (isEquipped) {
      this.armoryActionBtn.classList.add('equipped');
      this.armoryActionBtn.textContent = 'EQUIPADA';
    } else if (isOwned) {
      this.armoryActionBtn.classList.add('equip');
      this.armoryActionBtn.textContent = 'EQUIPAR';
    } else if (canAfford) {
      this.armoryActionBtn.classList.add(def.currency === 'gems' ? 'buy-gem' : 'buy');
      this.armoryActionBtn.textContent = `DESBLOQUEAR (${def.currency === 'gems' ? '💎' : '🪙'} ${def.cost})`;
    } else {
      this.armoryActionBtn.classList.add('locked');
      this.armoryActionBtn.textContent = `PRECISA ${def.currency === 'gems' ? '💎' : '🪙'} ${def.cost}`;
    }

    this.drawArmoryCharacterPreview(def);

    this.armoryGrid.innerHTML = '';
    for (const w of WEAPONS) {
      const owned = unlocked.includes(w.id);
      const eq = snap.equippedWeapon === w.id;
      const btn = document.createElement('button');
      btn.className = 'weapon-slot';
      if (w.id === this.selectedWeaponId) btn.classList.add('selected');
      if (eq) btn.classList.add('equipped-mark');
      const iconEmoji =
        w.id === 'rifle' ? '🔫' : w.id === 'shotgun' ? '💥' : w.id === 'smg' ? '⚡' : w.id === 'flamethrower' ? '🔥' : '🚀';
      btn.innerHTML = `
        <div style="font-size:28px;line-height:1">${owned ? iconEmoji : '🔒'}</div>
        <div class="weapon-slot-name">${w.name}</div>
        <div class="weapon-slot-tag ${owned ? 'owned' : ''}">${eq ? 'Em uso' : owned ? 'Liberada' : (w.currency === 'gems' ? '💎 ' : '🪙 ') + w.cost}</div>
      `;
      btn.addEventListener('click', () => {
        this.selectedWeaponId = w.id;
        this.renderArmory(snap, unlocked);
      });
      this.armoryGrid.appendChild(btn);
    }
  }

  private drawArmoryCharacterPreview(weapon: WeaponDef): void {
    const ctx = this.armoryPreview.getContext('2d')!;
    const w = this.armoryPreview.width;
    const h = this.armoryPreview.height;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.beginPath();
    ctx.ellipse(w * 0.45, h * 0.85, 42, 12, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#149eff';
    ctx.strokeStyle = '#0a5ca8';
    ctx.lineWidth = 4;

    ctx.beginPath();
    ctx.roundRect(74, 134, 18, 48, 9);
    ctx.roundRect(102, 134, 18, 48, 9);
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.roundRect(72, 82, 50, 62, 22);
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(97, 56, 24, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = 'rgba(255,255,255,0.38)';
    ctx.beginPath();
    ctx.ellipse(90, 48, 8, 5, -0.4, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.translate(105, 108);
    ctx.fillStyle = weapon.color;
    ctx.strokeStyle = '#18202c';
    ctx.lineWidth = 3.5;
    if (weapon.id === 'rocket') {
      ctx.beginPath();
      ctx.roundRect(-18, -14, 90, 22, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffe047';
      ctx.fillRect(62, -16, 14, 26);
    } else if (weapon.id === 'flamethrower') {
      ctx.beginPath();
      ctx.roundRect(-10, -8, 76, 14, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#4aa642';
      ctx.beginPath();
      ctx.roundRect(8, 4, 34, 16, 6);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.roundRect(-12, -10, 68, 16, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#2d3748';
      ctx.fillRect(46, -7, 32, 8);
      ctx.fillRect(16, 4, 12, 18);
    }
    ctx.restore();

    ctx.fillStyle = '#149eff';
    ctx.strokeStyle = '#0a5ca8';
    ctx.beginPath();
    ctx.roundRect(84, 96, 36, 15, 7);
    ctx.fill();
    ctx.stroke();
  }

  public spawnPopup(
    wx: number,
    wy: number,
    wz: number,
    text: string,
    variant: 'coin' | 'gem' | 'heal' | 'info' = 'coin'
  ): void {
    // Merge rapid +N coin/gem pickups into a single clean accumulating popup
    if (variant === 'coin' || variant === 'gem') {
      const m = text.match(/^\+(\d+)/);
      if (m) {
        const addVal = parseInt(m[1], 10);
        const existing = this.popups.find((p) => p.el.classList.contains(variant) && p.age < 0.55);
        if (existing) {
          const prevMatch = existing.el.textContent?.match(/^\+(\d+)/);
          const total = (prevMatch ? parseInt(prevMatch[1], 10) : 0) + addVal;
          existing.el.textContent = variant === 'gem' ? `+${total} 💎` : `+${total}`;
          existing.wx = wx;
          existing.wz = wz;
          existing.age = 0;
          return;
        }
      }
    }

    if (this.popups.length > 18) {
      const oldest = this.popups.shift()!;
      oldest.el.remove();
    }

    // Offset coin vs gem popups horizontally so simultaneous pickups never overlap
    const offsetX = variant === 'coin' ? -0.9 : variant === 'gem' ? 1.15 : 0;
    let adjustedY = wy;
    for (const p of this.popups) {
      if (Math.hypot(p.wx - (wx + offsetX), p.wz - wz) < 2.2) {
        adjustedY = Math.max(adjustedY, p.wy + 1.35);
      }
    }

    const el = document.createElement('div');
    el.className = `float-popup ${variant}`;
    el.textContent = text;
    this.worldUiEl.appendChild(el);
    this.popups.push({ el, wx: wx + offsetX, wy: adjustedY, wz, age: 0, maxAge: 0.78 });
  }

  public updateWorldOverlays(
    dt: number,
    camera: THREE.PerspectiveCamera,
    playerPos: THREE.Vector3,
    playerHp: number,
    playerMaxHp: number,
    gates: Array<{ x: number; z: number; hp: number; maxHp: number; broken: boolean }>,
    towers: Array<{ x: number; z: number; level: number; built: boolean }>
  ): void {
    const w = window.innerWidth;
    const h = window.innerHeight;

    if (this.bannerTimer > 0) {
      this.bannerTimer -= dt;
      if (this.bannerTimer <= 0) this.waveBannerEl.classList.remove('show');
    }

    const project = (x: number, y: number, z: number) => {
      this.tmpVec.set(x, y, z).project(camera);
      return {
        sx: (this.tmpVec.x * 0.5 + 0.5) * w,
        sy: (-this.tmpVec.y * 0.5 + 0.5) * h,
        inFront: this.tmpVec.z < 1,
      };
    };

    const pProj = project(playerPos.x, 2.25, playerPos.z);
    if (pProj.inFront && this.hudEl.classList.contains('visible')) {
      this.playerHpEl.style.display = 'block';
      this.playerHpEl.style.left = `${pProj.sx}px`;
      this.playerHpEl.style.top = `${pProj.sy}px`;
      this.playerHpFill.style.width = `${Math.max(0, Math.min(100, (playerHp / playerMaxHp) * 100))}%`;
    } else {
      this.playerHpEl.style.display = 'none';
    }

    gates.forEach((g, idx) => {
      const el = this.gateHpEls[idx];
      if (!el) return;
      if (!g.broken && g.hp < g.maxHp && this.hudEl.classList.contains('visible')) {
        const gp = project(g.x, 2.45, g.z);
        el.root.style.display = gp.inFront ? 'block' : 'none';
        el.root.style.left = `${gp.sx}px`;
        el.root.style.top = `${gp.sy}px`;
        el.fill.style.width = `${Math.max(0, (g.hp / g.maxHp) * 100)}%`;
      } else {
        el.root.style.display = 'none';
      }
    });

    towers.forEach((t, idx) => {
      const badge = this.towerBadges[idx];
      if (!badge) return;
      if (t.built && this.hudEl.classList.contains('visible')) {
        const tp = project(t.x, 3.35, t.z);
        badge.style.display = tp.inFront ? 'block' : 'none';
        badge.style.left = `${tp.sx}px`;
        badge.style.top = `${tp.sy}px`;
        badge.textContent = String(t.level);
      } else {
        badge.style.display = 'none';
      }
    });

    const minPopupTop = this.bannerTimer > 0 ? (h < 450 ? 164 : 185) : 115;
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.el.remove();
        this.popups.splice(i, 1);
        continue;
      }
      const t = p.age / p.maxAge;
      const proj = project(p.wx, p.wy + t * 1.1, p.wz);
      p.el.style.left = `${proj.sx}px`;
      p.el.style.top = `${Math.max(minPopupTop, proj.sy)}px`;
      p.el.style.opacity = String(1 - t * t);
    }
  }
}
