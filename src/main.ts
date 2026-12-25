import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { loadState, registerAutoSave, saveState } from '@pillowfort/web-kit/platform';
import { GameAudio } from './audio';
import { EntityManager, type EnemyKind, type ModelTemplates } from './entities';
import { PhysicsWorld } from './physics';
import { warmupShaders } from './shaderWarmup';
import {
  WEAPONS,
  type BiomeType,
  type GameStateSnapshot,
  type MissionPhase,
  type SavedProgress,
  type ScreenMode,
  type WeaponId,
} from './types';
import { GameUI } from './ui';
import {
  ARSENAL_UNLOCK_COST,
  GameWorld,
  ROOM1_MAX_X,
  ROOM1_MAX_Z,
  ROOM1_MIN_X,
  ROOM1_MIN_Z,
  ROOM2_MAX_X,
  type EnvPropTemplates,
  type FloorPad,
} from './world';

const SAVE_KEY = 'bastiao_azul_v2';
const DEFAULT_SAVE: SavedProgress = {
  bestLevel: 1,
  unlockedWeapons: ['rifle'],
  equippedWeapon: 'rifle',
  gems: 4,
};

const MAX_STAT_LEVEL = 8;

async function main(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
  });

  const scene = new THREE.Scene();
  const sceneFog = new THREE.Fog('#bfe9ff', 42, 105);
  scene.fog = sceneFog;

  // Subtle PMREM environment for crisp metallic/clearcoat specular highlights
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  scene.environmentIntensity = 0.52;
  pmrem.dispose();

  const camera = new THREE.PerspectiveCamera(46, window.innerWidth / window.innerHeight, 0.5, 190);
  camera.position.set(0, 17.5, 29.5);
  camera.lookAt(0, 0.5, 12.0);

  // Balanced 3-point sunlight rig with crisp 2048 player-following shadow frustum
  const hemiLight = new THREE.HemisphereLight(0xf0f9ff, 0x5c8542, 1.32);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff4d6, 2.45);
  sunLight.position.set(14, 26, 28);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 4;
  sunLight.shadow.camera.far = 75;
  const shadowSpan = 22;
  sunLight.shadow.camera.left = -shadowSpan;
  sunLight.shadow.camera.right = shadowSpan;
  sunLight.shadow.camera.top = shadowSpan;
  sunLight.shadow.camera.bottom = -shadowSpan;
  sunLight.shadow.bias = -0.0006;
  sunLight.shadow.normalBias = 0.02;
  scene.add(sunLight);
  scene.add(sunLight.target);

  const rimLight = new THREE.DirectionalLight(0x9bd6ff, 0.62);
  rimLight.position.set(-16, 14, -14);
  scene.add(rimLight);

  // Load Audio, Saved Progress, Rapier3D Physics, and GLB Models in parallel
  const audio = new GameAudio();
  const physics = new PhysicsWorld();
  const loader = new GLTFLoader();
  const loadGlb = (url: string) => loader.loadAsync(url);

  const [saved, , , playerGltf, enemyGltf, sentryGltf, benchGltf, weaponsGltf, propsGltf] = await Promise.all([
    loadState<SavedProgress>(SAVE_KEY, DEFAULT_SAVE),
    audio.preload(),
    physics.init(),
    loadGlb('assets/models/player.glb'),
    loadGlb('assets/models/enemy.glb'),
    loadGlb('assets/models/sentry_tower.glb'),
    loadGlb('assets/models/upgrade_bench.glb'),
    loadGlb('assets/models/weapons.glb'),
    loadGlb('assets/models/env_props.glb'),
  ]);

  const weaponMap: Record<string, THREE.Object3D> = {};
  for (const w of WEAPONS) {
    const obj = weaponsGltf.scene.getObjectByName(w.modelName);
    if (obj) weaponMap[w.modelName] = obj;
  }

  const envTemplates: EnvPropTemplates = {
    pine: propsGltf.scene.getObjectByName('pine_tree')!,
    rock: propsGltf.scene.getObjectByName('rock_prop')!,
    cactus: propsGltf.scene.getObjectByName('cactus_prop')!,
    bench: benchGltf.scene,
  };

  const entityTemplates: ModelTemplates = {
    player: playerGltf.scene,
    enemy: enemyGltf.scene,
    sentry: sentryGltf.scene,
    weapons: weaponMap,
    coin: propsGltf.scene.getObjectByName('coin_prop')!,
    gem: propsGltf.scene.getObjectByName('gem_prop')!,
  };

  const world = new GameWorld(envTemplates);
  scene.add(world.group);

  const entities = new EntityManager(entityTemplates, world.towerPositions);
  scene.add(entities.group);

  // Wire physics barriers & spawn initial crates/barrels
  scene.add(physics.group);
  physics.syncStaticWalls(world.walls);
  physics.setDynamicBarrier('arsenal_door', world.arsenalDoorAABB);
  for (const g of world.gates) {
    physics.setDynamicBarrier(g.id, g.aabb);
  }
  physics.spawnInitialProps();

  // Runtime game state
  let screen: ScreenMode = 'title';
  let missionPhase: MissionPhase = 'escape';
  let paused = false;
  let armoryOpen = false;
  let armoryPadCooldown = 0;
  let level = 1;
  let biome: BiomeType = 'grass';
  let coins = 10;
  let totalCoinsEarned = 10;
  let gems = saved.gems ?? 4;
  let kills = 0;
  let score = 0;
  let damageLevel = 1;
  let fireRateLevel = 1;
  let unlockedWeapons: WeaponId[] =
    Array.isArray(saved.unlockedWeapons) && saved.unlockedWeapons.length > 0 ? [...saved.unlockedWeapons] : ['rifle'];
  let equippedWeapon: WeaponId = unlockedWeapons.includes(saved.equippedWeapon) ? saved.equippedWeapon : 'rifle';
  entities.equipWeapon(equippedWeapon);

  // Wave spawner state
  let waveTotal = 8;
  let waveSpawned = 0;
  let waveKilled = 0;
  let spawnTimer = 0.6;
  let waveClearPause = 0;
  let screenShake = 0;
  let onBenchPad = false;
  let elapsed = 0;

  const getDmgCost = () => 35 + (damageLevel - 1) * 30;
  const getFrCost = () => 35 + (fireRateLevel - 1) * 30;
  const getActiveWeapon = () => WEAPONS.find((w) => w.id === equippedWeapon) ?? WEAPONS[0];

  const buildSnapshot = (): GameStateSnapshot => ({
    screen,
    missionPhase,
    entranceGateClosed: world.entranceGateClosed,
    arsenalUnlocked: world.arsenalUnlocked,
    score,
    lives: entities.playerHp > 0 ? 1 : 0,
    level,
    biome,
    coins,
    gems,
    kills,
    waveKilled,
    waveTotal,
    damageLevel,
    fireRateLevel,
    towersBuilt: entities.towers.filter((t) => t.built).length,
    equippedWeapon,
    armoryOpen,
    player: {
      x: Number(entities.playerX.toFixed(2)),
      z: Number(entities.playerZ.toFixed(2)),
      hp: Math.round(entities.playerHp),
      maxHp: entities.playerMaxHp,
    },
  });

  const persistProgress = () => {
    void saveState<SavedProgress>(SAVE_KEY, {
      bestLevel: Math.max(saved.bestLevel ?? 1, level),
      unlockedWeapons,
      equippedWeapon,
      gems,
    });
  };
  registerAutoSave(
    () => ({
      bestLevel: Math.max(saved.bestLevel ?? 1, level),
      unlockedWeapons,
      equippedWeapon,
      gems,
    }),
    { key: SAVE_KEY }
  );

  const ui = new GameUI({
    onStart: () => startGame(),
    onRestart: () => restartGame(),
    onToggleMute: () => {
      audio.unlockAndStartBgm();
      return audio.toggleMute();
    },
    onOpenArmory: () => {
      if (screen !== 'playing' || !world.arsenalUnlocked) return;
      audio.play('ui_click');
      armoryOpen = true;
      ui.openArmory(buildSnapshot(), unlockedWeapons);
    },
    onCloseArmory: () => {
      audio.play('ui_click');
      armoryOpen = false;
      armoryPadCooldown = 1.6;
      ui.closeArmory();
    },
    onSelectOrBuyWeapon: (id: WeaponId) => {
      const def = WEAPONS.find((w) => w.id === id);
      if (!def) return;
      if (unlockedWeapons.includes(id)) {
        equippedWeapon = id;
        entities.equipWeapon(id);
        audio.play('ui_click');
        persistProgress();
        ui.renderArmory(buildSnapshot(), unlockedWeapons);
        return;
      }
      if (def.currency === 'coins' && coins >= def.cost) {
        coins -= def.cost;
        unlockedWeapons.push(id);
        equippedWeapon = id;
        entities.equipWeapon(id);
        audio.play('build');
        persistProgress();
        ui.renderArmory(buildSnapshot(), unlockedWeapons);
      } else if (def.currency === 'gems' && gems >= def.cost) {
        gems -= def.cost;
        unlockedWeapons.push(id);
        equippedWeapon = id;
        entities.equipWeapon(id);
        audio.play('gem');
        persistProgress();
        ui.renderArmory(buildSnapshot(), unlockedWeapons);
      }
    },
    onUpgradeDamage: () => {
      if (damageLevel >= MAX_STAT_LEVEL) return;
      const cost = getDmgCost();
      if (coins < cost) return;
      coins -= cost;
      damageLevel++;
      audio.play('build');
      ui.spawnPopup(entities.playerX, 2.3, entities.playerZ, 'DANO +1!', 'info');
    },
    onUpgradeFireRate: () => {
      if (fireRateLevel >= MAX_STAT_LEVEL) return;
      const cost = getFrCost();
      if (coins < cost) return;
      coins -= cost;
      fireRateLevel++;
      audio.play('build');
      ui.spawnPopup(entities.playerX, 2.3, entities.playerZ, 'CADÊNCIA +1!', 'info');
    },
  });
  ui.setMutedIcon(audio.isMuted());

  // Input state (Keyboard + Virtual Joystick + Hardware Gamepad)
  const keys = new Set<string>();
  window.addEventListener('keydown', (e) => {
    keys.add(e.code);
    if (e.code === 'KeyB' && screen === 'playing' && world.arsenalUnlocked) {
      if (armoryOpen) {
        armoryOpen = false;
        armoryPadCooldown = 1.0;
        ui.closeArmory();
      } else {
        armoryOpen = true;
        ui.openArmory(buildSnapshot(), unlockedWeapons);
      }
    }
    if (e.code === 'Escape' && armoryOpen) {
      armoryOpen = false;
      armoryPadCooldown = 1.0;
      ui.closeArmory();
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));

  let joyActive = false;
  let joyPointerId = -1;
  let joyOriginX = 0;
  let joyOriginY = 0;
  let joyVecX = 0;
  let joyVecZ = 0;
  const JOY_MAX_R = 46;

  canvas.addEventListener('pointerdown', (e) => {
    if (screen !== 'playing' || armoryOpen) return;
    audio.unlockAndStartBgm();
    joyActive = true;
    joyPointerId = e.pointerId;
    joyOriginX = e.clientX;
    joyOriginY = e.clientY;
    joyVecX = 0;
    joyVecZ = 0;
    ui.setJoystickVisual(true, joyOriginX, joyOriginY, 0, 0);
  });

  window.addEventListener('pointermove', (e) => {
    if (!joyActive || e.pointerId !== joyPointerId) return;
    const dx = e.clientX - joyOriginX;
    const dy = e.clientY - joyOriginY;
    const len = Math.hypot(dx, dy);
    const clamped = Math.min(len, JOY_MAX_R);
    const nx = len > 4 ? (dx / len) * (clamped / JOY_MAX_R) : 0;
    const ny = len > 4 ? (dy / len) * (clamped / JOY_MAX_R) : 0;
    joyVecX = nx;
    joyVecZ = ny;
    ui.setJoystickVisual(true, joyOriginX, joyOriginY, nx * JOY_MAX_R, ny * JOY_MAX_R);
  });

  const endJoy = (e: PointerEvent) => {
    if (!joyActive || e.pointerId !== joyPointerId) return;
    joyActive = false;
    joyPointerId = -1;
    joyVecX = 0;
    joyVecZ = 0;
    ui.setJoystickVisual(false, 0, 0, 0, 0);
  };
  window.addEventListener('pointerup', endJoy);
  window.addEventListener('pointercancel', endJoy);

  function getMoveInput(): { x: number; z: number } {
    let ix = joyVecX;
    let iz = joyVecZ;
    if (keys.has('KeyW') || keys.has('ArrowUp')) iz -= 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) iz += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) ix -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) ix += 1;

    const pads = navigator.getGamepads?.();
    if (pads) {
      for (const gp of pads) {
        if (!gp) continue;
        const ax = gp.axes[0] ?? 0;
        const ay = gp.axes[1] ?? 0;
        if (Math.hypot(ax, ay) > 0.18) {
          ix += ax;
          iz += ay;
          break;
        }
      }
    }

    const len = Math.hypot(ix, iz);
    if (len > 1) {
      ix /= len;
      iz /= len;
    }
    return { x: ix, z: iz };
  }

  function startEscapePhase(): void {
    missionPhase = 'escape';
    level = 1;
    biome = 'grass';
    world.setBiome('grass', sceneFog);
    entities.playerX = 0;
    entities.playerZ = 16.0;
    entities.playerAngle = 0;
    waveTotal = 8;
    waveSpawned = 0;
    waveKilled = 0;

    // Spawn 5 pursuing zombies behind the player on the escape street!
    const chaserCoords: Array<[number, number]> = [
      [-1.8, 21.0],
      [0.2, 22.0],
      [2.1, 21.2],
      [-0.9, 23.8],
      [1.4, 24.0],
    ];
    for (const [cx, cz] of chaserCoords) {
      entities.spawnEnemy('normal', cx, cz, 0, 1, true);
    }

    ui.showWaveBanner('CORRA PARA O ABRIGO!');
  }

  function triggerEnterSafeRoom(): void {
    if (missionPhase !== 'escape') return;
    missionPhase = 'defend_room';
    world.closeEntranceGate();
    physics.setDynamicBarrier('entrance_gate', world.entranceGateAABB);
    audio.play('gate_break', { volume: 0.6, rate: 0.72 });
    screenShake = Math.max(screenShake, 0.34);
    ui.showWaveBanner('PORTÃO FECHADO! DERROTE OS ZUMBIS!');
    ui.spawnPopup(0, 2.6, 5.6, 'PORTÃO TRANCADO!', 'info');

    // Clear any street chasers left outside south so wave 1 attacks cleanly from North Gate
    for (let i = entities.enemies.length - 1; i >= 0; i--) {
      const e = entities.enemies[i];
      if (e.isChaser && e.z > ROOM1_MAX_Z - 0.2) {
        entities.removeEnemy(i);
      } else {
        e.isChaser = false;
      }
    }

    // Configure Phase 2 Wave 1 (8 zombies attacking the small room, enough coins for Arsenal!)
    level = 1;
    waveTotal = 8;
    waveSpawned = 0;
    waveKilled = 0;
    spawnTimer = 0.4;
  }

  function configureWave(lvl: number): void {
    level = lvl;
    const nextBiome: BiomeType = Math.floor((lvl - 1) / 3) % 2 === 1 ? 'desert' : 'grass';
    biome = nextBiome;
    world.setBiome(biome, sceneFog);

    waveTotal = 9 + lvl * 4;
    waveSpawned = 0;
    waveKilled = 0;
    spawnTimer = 0.65;
    ui.showWaveBanner(biome === 'desert' && lvl % 3 === 1 ? `DESERTO • ONDA ${lvl}` : `ONDA ${lvl}`);
  }

  function startGame(): void {
    audio.unlockAndStartBgm();
    audio.play('ui_click');
    screen = 'playing';
    armoryOpen = false;
    ui.showPlaying();
    startEscapePhase();
    syncWindowGame();
  }

  function restartGame(): void {
    audio.unlockAndStartBgm();
    audio.play('ui_click');
    entities.resetAll();
    world.resetWorld();
    physics.setDynamicBarrier('entrance_gate', null);
    physics.setDynamicBarrier('arsenal_door', world.arsenalDoorAABB);
    for (const g of world.gates) {
      physics.setDynamicBarrier(g.id, g.aabb);
    }
    physics.spawnInitialProps();

    const towerCosts = [45, 65, 95];
    for (const pad of world.pads) {
      pad.progress = 0;
      pad.maxed = false;
      if (pad.id.startsWith('pad_tower_')) {
        pad.kind = 'tower';
        pad.label = 'Torre';
        pad.cost = towerCosts[pad.targetIndex] ?? 80;
      } else if (pad.id.startsWith('pad_gate_')) {
        pad.cost = 35;
        pad.label = 'Portão';
      } else if (pad.id === 'pad_unlock_arsenal') {
        pad.hidden = false;
        pad.cost = ARSENAL_UNLOCK_COST;
      }
      pad.lastKey = '';
    }
    coins = 10;
    totalCoinsEarned = 10;
    kills = 0;
    score = 0;
    damageLevel = 1;
    fireRateLevel = 1;
    waveClearPause = 0;
    screen = 'playing';
    armoryOpen = false;
    ui.showPlaying();
    startEscapePhase();
    syncWindowGame();
  }

  function spawnWaveEnemy(): void {
    // Only use gates belonging to unlocked rooms
    const availableGates = world.arsenalUnlocked ? [0, 1, 2] : [0];
    const gateIdx = availableGates[waveSpawned % availableGates.length];
    const gate = world.gates[gateIdx];

    // Spawn closer to the gate so action is immediate and coins land nearby
    const dist = 4.5 + Math.random() * 4.0;
    const spread = (Math.random() - 0.5) * 3.2;
    const sx = gate.x + gate.spawnDirX * dist + (gate.spawnDirZ !== 0 ? spread : 0);
    const sz = gate.z + gate.spawnDirZ * dist + (gate.spawnDirX !== 0 ? spread : 0);

    let kind: EnemyKind = 'normal';
    if (waveSpawned === waveTotal - 1 && level >= 2) {
      kind = 'brute';
    } else if (level >= 3 && waveSpawned % 6 === 5) {
      kind = 'brute';
    } else if (level >= 2 && waveSpawned % 4 === 2) {
      kind = 'runner';
    }

    entities.spawnEnemy(kind, sx, sz, gateIdx, level, false);
    waveSpawned++;
  }

  function damageEnemy(idx: number, dmg: number, knockX: number, knockZ: number): void {
    const e = entities.enemies[idx];
    if (!e) return;
    e.hp -= dmg;
    e.hitFlash = 1.0;
    e.vx += knockX;
    e.vz += knockZ;
    e.staggerTilt = Math.min(0.55, e.staggerTilt + 0.32);
    entities.spawnHitSparks(e.x, 1.0, e.z, 4, true);
    audio.play('hit', { volume: 0.4, jitter: 0.15, minGapMs: 55 });

    if (e.hp <= 0) {
      const ex = e.x;
      const ez = e.z;
      const dropCoins = e.coinDrop;
      const dropGem = Math.random() < e.gemChance;
      const isBrute = e.kind === 'brute';
      const wasChaser = Boolean(e.isChaser);
      entities.removeEnemy(idx);

      kills++;
      if (!wasChaser) waveKilled++;
      score += isBrute ? 50 : 15;

      // Real Rapier3D physics debris cubes tumbling outward on enemy death!
      physics.spawnDebrisBurst(
        ex,
        0.75,
        ez,
        isBrute ? 'brute' : 'zombie',
        isBrute ? 8 : 5,
        knockX * 0.45,
        knockZ * 0.45
      );

      if (isBrute) {
        entities.spawnExplosion(ex, ez, 2.5);
        physics.applyExplosionImpulse(ex, ez, 4.5, 8.0);
        audio.play('explosion', { volume: 0.55 });
        screenShake = Math.max(screenShake, 0.35);
      }

      // Drop coins with a gentle toss bias toward player so they are always reachable
      const coinCount = isBrute ? 5 : 2;
      const perCoin = Math.max(1, Math.round(dropCoins / coinCount));
      for (let c = 0; c < coinCount; c++) {
        entities.spawnPickup('coin', ex, ez, perCoin, entities.playerX, entities.playerZ);
      }
      if (dropGem) {
        entities.spawnPickup('gem', ex, ez, isBrute ? 3 : 1, entities.playerX, entities.playerZ);
      }
    }
  }

  function triggerBarrelExplosion(bx: number, bz: number): void {
    entities.spawnExplosion(bx, bz, 3.8);
    physics.applyExplosionImpulse(bx, bz, 5.5, 11.0);
    audio.play('explosion', { volume: 0.65 });
    screenShake = Math.max(screenShake, 0.42);
    ui.spawnPopup(bx, 2.0, bz, 'BOOM!', 'info');

    // Damage all nearby enemies with heavy knockback
    for (let k = entities.enemies.length - 1; k >= 0; k--) {
      const ek = entities.enemies[k];
      const d = Math.hypot(ek.x - bx, ek.z - bz);
      if (d <= 4.2) {
        const nx = (ek.x - bx) / Math.max(0.1, d);
        const nz = (ek.z - bz) / Math.max(0.1, d);
        damageEnemy(k, 85, nx * 9.0, nz * 9.0);
      }
    }
  }

  function findNearestEnemy(x: number, z: number, maxRange: number): number {
    let bestIdx = -1;
    let bestDistSq = maxRange * maxRange;
    for (let i = 0; i < entities.enemies.length; i++) {
      const e = entities.enemies[i];
      const dx = e.x - x;
      const dz = e.z - z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function handlePadAction(pad: FloorPad): void {
    if (pad.kind === 'unlock_room') {
      if (world.arsenalUnlocked || coins < pad.cost) return;
      coins -= pad.cost;
      missionPhase = 'arsenal_unlocked';
      world.unlockArsenalRoom();
      physics.setDynamicBarrier('arsenal_door', null);
      audio.play('level_up', { volume: 0.72 });
      screenShake = Math.max(screenShake, 0.38);
      entities.spawnHitSparks(6.5, 1.3, 0.7, 14, false);
      ui.showWaveBanner('SALA DO ARSENAL DESBLOQUEADA!');
      ui.spawnPopup(6.5, 2.5, 0.7, 'ARSENAL ABERTO!', 'info');
      pad.progress = 0;
      persistProgress();
      return;
    }

    if (pad.kind === 'arsenal') {
      if (!world.arsenalUnlocked || armoryPadCooldown > 0) return;
      audio.play('ui_click');
      armoryOpen = true;
      pad.progress = 0;
      ui.openArmory(buildSnapshot(), unlockedWeapons);
      return;
    }

    if (pad.kind === 'tower') {
      if (coins < pad.cost) return;
      coins -= pad.cost;
      entities.buildOrUpgradeTower(pad.targetIndex);
      pad.kind = 'upgrade_tower';
      pad.label = 'Melhorar';
      pad.cost = 85 + pad.targetIndex * 15;
      pad.progress = 0;
      audio.play('build');
      ui.spawnPopup(pad.x, 2.2, pad.z, 'TORRE CONSTRUÍDA!', 'info');
    } else if (pad.kind === 'upgrade_tower') {
      const tower = entities.towers[pad.targetIndex];
      if (!tower || tower.level >= 4 || coins < pad.cost) return;
      coins -= pad.cost;
      entities.buildOrUpgradeTower(pad.targetIndex);
      pad.cost = Math.round(pad.cost * 1.65);
      pad.progress = 0;
      if (tower.level >= 4) pad.maxed = true;
      audio.play('build');
      ui.spawnPopup(tower.x, 3.0, tower.z, `TORRE NV.${tower.level}!`, 'info');
    } else if (pad.kind === 'gate') {
      const gate = world.gates[pad.targetIndex];
      if (!gate || coins < pad.cost) return;
      coins -= pad.cost;
      if (gate.broken || gate.hp < gate.maxHp) {
        gate.broken = false;
        gate.hp = gate.maxHp;
        physics.setDynamicBarrier(gate.id, gate.aabb);
        ui.spawnPopup(gate.x, 2.3, gate.z, 'PORTÃO REPARADO!', 'heal');
      } else {
        gate.level++;
        gate.maxHp += 100;
        gate.hp = gate.maxHp;
        pad.cost += 25;
        ui.spawnPopup(gate.x, 2.3, gate.z, `PORTÃO NV.${gate.level}!`, 'info');
      }
      pad.progress = 0;
      audio.play('build');
    } else if (pad.kind === 'heal') {
      if (entities.playerHp >= entities.playerMaxHp || coins < pad.cost) return;
      coins -= pad.cost;
      entities.playerHp = entities.playerMaxHp;
      pad.progress = 0;
      audio.play('build');
      ui.spawnPopup(entities.playerX, 2.4, entities.playerZ, '+VIDA CHEIA!', 'heal');
    }
  }

  function stepSimulation(dt: number): void {
    elapsed += dt;
    world.update(dt, elapsed);

    if (screen !== 'playing' || paused || armoryOpen) {
      if (screen === 'title') {
        entities.updatePlayerAnimation(dt, 0);
        physics.step(dt);
      }
      return;
    }

    if (armoryPadCooldown > 0) armoryPadCooldown = Math.max(0, armoryPadCooldown - dt);

    // 1. Player Movement & Physical Prop Pushing
    const move = getMoveInput();
    const moveMag = Math.hypot(move.x, move.z);
    const playerSpeed = missionPhase === 'escape' ? 8.2 : 7.6;
    if (moveMag > 0.05) {
      entities.playerX += move.x * playerSpeed * dt;
      entities.playerZ += move.z * playerSpeed * dt;
      const resolved = world.resolveCircleCollisions(entities.playerX, entities.playerZ, 0.48, true);
      entities.playerX = resolved.x;
      entities.playerZ = resolved.z;

      if (missionPhase === 'escape') {
        // Keep player within the escape street / Room 1 corridor
        entities.playerX = THREE.MathUtils.clamp(entities.playerX, -5.8, 5.8);
        entities.playerZ = THREE.MathUtils.clamp(entities.playerZ, ROOM1_MIN_Z + 0.8, 22.0);
      } else {
        const maxX = world.arsenalUnlocked ? ROOM2_MAX_X - 0.8 : ROOM1_MAX_X - 0.8;
        entities.playerX = THREE.MathUtils.clamp(entities.playerX, ROOM1_MIN_X + 0.8, maxX);
        entities.playerZ = THREE.MathUtils.clamp(entities.playerZ, ROOM1_MIN_Z + 0.8, ROOM1_MAX_Z - 0.8);
      }

      physics.pushPropsFromCircle(entities.playerX, entities.playerZ, 0.56, 4.2);
    }

    // Check Phase 1 -> Phase 2 trigger (Player enters Small Safe Room!)
    if (
      missionPhase === 'escape' &&
      entities.playerZ < ROOM1_MAX_Z - 1.2 &&
      entities.playerX > ROOM1_MIN_X + 0.5 &&
      entities.playerX < ROOM1_MAX_X - 0.5
    ) {
      triggerEnterSafeRoom();
    }

    // 2. Player Auto-Aim & Auto-Fire
    const weapon = getActiveWeapon();
    const effDamage = weapon.damage * (1 + (damageLevel - 1) * 0.22);
    const effFireRate = weapon.fireRate * (1 + (fireRateLevel - 1) * 0.14);
    const targetIdx = findNearestEnemy(entities.playerX, entities.playerZ, weapon.range);

    if (targetIdx !== -1) {
      const target = entities.enemies[targetIdx];
      const dx = target.x - entities.playerX;
      const dz = target.z - entities.playerZ;
      const desiredAngle = Math.atan2(-dx, -dz);
      let diff = desiredAngle - entities.playerAngle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      entities.playerAngle += diff * Math.min(1, dt * 16);

      entities.playerFireCooldown -= dt;
      if (entities.playerFireCooldown <= 0) {
        entities.playerFireCooldown = 1 / effFireRate;
        const barrelX = entities.playerX - Math.sin(entities.playerAngle) * 0.85;
        const barrelZ = entities.playerZ - Math.cos(entities.playerAngle) * 0.85;
        for (let p = 0; p < weapon.pellets; p++) {
          const jitter = (Math.random() - 0.5) * weapon.spread;
          entities.spawnProjectile(barrelX, 0.96, barrelZ, entities.playerAngle + jitter, weapon, effDamage);
        }
        entities.triggerPlayerMuzzle(entities.playerAngle);
        audio.play(weapon.sfx, { volume: 0.45, jitter: 0.1, minGapMs: 55 });
      }
    } else if (moveMag > 0.08) {
      const moveAngle = Math.atan2(-move.x, -move.z);
      let diff = moveAngle - entities.playerAngle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      entities.playerAngle += diff * Math.min(1, dt * 12);
    }
    entities.updatePlayerAnimation(dt, moveMag * playerSpeed, move.x, move.z);

    // 3. Sentry Towers Auto-Fire
    for (const tower of entities.towers) {
      if (!tower.built || !tower.root || !tower.gunnerPivot) continue;
      if (tower.popScale < 1) {
        tower.popScale = Math.min(1, tower.popScale + dt * 4.5);
        const bounce = 1 + Math.sin(tower.popScale * Math.PI) * 0.15;
        tower.root.scale.setScalar(tower.popScale * bounce);
      } else {
        tower.root.scale.setScalar(1);
      }

      if (tower.muzzleTimer > 0) {
        tower.muzzleTimer -= dt;
        if (tower.muzzleTimer <= 0 && tower.muzzleFlash) tower.muzzleFlash.visible = false;
      }

      const range = 13.5 + tower.level * 1.2;
      const tIdx = findNearestEnemy(tower.x, tower.z, range);
      if (tIdx !== -1) {
        const te = entities.enemies[tIdx];
        const ang = Math.atan2(-(te.x - tower.x), -(te.z - tower.z));
        tower.gunnerPivot.rotation.y = ang;
        tower.fireCooldown -= dt;
        if (tower.fireCooldown <= 0) {
          tower.fireCooldown = 1 / (2.4 + tower.level * 0.95);
          const dmg = 11 + tower.level * 5;
          const bx = tower.x - Math.sin(ang) * 0.9;
          const bz = tower.z - Math.cos(ang) * 0.9;
          entities.spawnProjectile(bx, 2.35, bz, ang, WEAPONS[0], dmg);
          if (tower.muzzleFlash) {
            tower.muzzleFlash.visible = true;
            tower.muzzleFlash.rotation.z = Math.random() * Math.PI * 2;
          }
          tower.muzzleTimer = 0.05;
          audio.play('shoot_rifle', { volume: 0.24, rate: 1.18, jitter: 0.1, minGapMs: 75 });
        }
      }
    }

    // 4. Floor Pad Interactions
    onBenchPad = false;
    for (const pad of world.pads) {
      if (pad.hidden) continue;
      if (pad.requiresArsenal && !world.arsenalUnlocked) {
        world.refreshPadVisual(pad, false);
        continue;
      }

      const dist = Math.hypot(entities.playerX - pad.x, entities.playerZ - pad.z);
      const inside = dist < pad.radius;

      if (pad.kind === 'gate') {
        const g = world.gates[pad.targetIndex];
        pad.label = g && (g.broken || g.hp < g.maxHp) ? 'Reparar' : 'Reforçar';
      }

      const canUse =
        pad.kind === 'bench'
          ? true
          : pad.kind === 'arsenal'
            ? armoryPadCooldown <= 0
            : pad.kind === 'heal'
              ? entities.playerHp < entities.playerMaxHp && coins >= pad.cost
              : !pad.maxed && coins >= pad.cost;

      if (inside && pad.kind === 'bench') {
        onBenchPad = true;
        pad.progress = 1;
      } else if (inside && canUse) {
        const fillRate = pad.kind === 'arsenal' ? 2.2 : 1.65;
        pad.progress = Math.min(1, pad.progress + dt * fillRate);
        if (pad.progress >= 1) {
          handlePadAction(pad);
        }
      } else {
        pad.progress = Math.max(0, pad.progress - dt * 2.5);
      }

      world.refreshPadVisual(pad, canUse);
    }

    // 5. Wave Spawner (Active once inside the Safe Room!)
    if (missionPhase !== 'escape') {
      if (waveSpawned < waveTotal) {
        spawnTimer -= dt;
        if (spawnTimer <= 0 && entities.enemies.length < 32) {
          spawnWaveEnemy();
          spawnTimer = Math.max(0.36, 1.1 - level * 0.07);
        }
      } else if (entities.enemies.length === 0) {
        // Auto-magnetize any remaining coins on wave clear so player never misses a single coin!
        entities.magnetizeAllPickups();

        if (waveClearPause <= 0) {
          waveClearPause = 2.0;
          const waveBonus = 25 + level * 10;
          coins += waveBonus;
          totalCoinsEarned += waveBonus;
          gems += 2;
          score += 100;
          audio.play('level_up', { volume: 0.65 });
          ui.spawnPopup(entities.playerX, 2.5, entities.playerZ, `+${waveBonus} MOEDAS!`, 'coin');
          persistProgress();
        } else {
          waveClearPause -= dt;
          if (waveClearPause <= 0) {
            configureWave(level + 1);
          }
        }
      }
    }

    // 6. Enemy AI, Gate Bashing, Prop Pushing & Player Damage
    for (let i = 0; i < entities.enemies.length; i++) {
      const e = entities.enemies[i];
      const gate = world.gates[e.targetGateIdx];
      const insideBase = world.isInsideActiveCompound(e.x, e.z);

      let goalX = entities.playerX;
      let goalZ = entities.playerZ;
      let bashingGate = false;

      if (!e.isChaser && !insideBase) {
        if (!gate.broken) {
          goalX = gate.x + gate.spawnDirX * 0.85;
          goalZ = gate.z + gate.spawnDirZ * 0.85;
          const distGate = Math.hypot(goalX - e.x, goalZ - e.z);
          if (distGate < 1.15 + e.radius) {
            bashingGate = true;
            e.attackCooldown -= dt;
            if (e.attackCooldown <= 0) {
              e.attackCooldown = 0.85;
              gate.hp -= e.damage;
              gate.hitFlash = 1.0;
              audio.play('gate_hit', { volume: 0.35, minGapMs: 110 });
              entities.spawnWoodSplinters(gate.x, gate.z, gate.spawnDirX, gate.spawnDirZ, 2);
              if (gate.hp <= 0) {
                gate.hp = 0;
                gate.broken = true;
                physics.setDynamicBarrier(gate.id, null);
                audio.play('gate_break', { volume: 0.7 });
                entities.spawnWoodSplinters(gate.x, gate.z, gate.spawnDirX, gate.spawnDirZ, 8);
                screenShake = Math.max(screenShake, 0.32);
                ui.spawnPopup(gate.x, 2.3, gate.z, 'PORTÃO QUEBRADO!', 'info');
              }
            }
          }
        } else {
          const distToGate = Math.hypot(gate.x - e.x, gate.z - e.z);
          if (distToGate > 1.8) {
            goalX = gate.x - gate.spawnDirX * 1.2;
            goalZ = gate.z - gate.spawnDirZ * 1.2;
          }
        }
      }

      const dx = goalX - e.x;
      const dz = goalZ - e.z;
      const dist = Math.hypot(dx, dz);
      if (!bashingGate && dist > 0.1) {
        e.x += (dx / dist) * e.speed * dt;
        e.z += (dz / dist) * e.speed * dt;
      }

      // Knockback velocity + decay
      e.x += e.vx * dt;
      e.z += e.vz * dt;
      e.vx *= Math.pow(0.03, dt);
      e.vz *= Math.pow(0.03, dt);

      // Soft separation between nearby enemies
      for (let j = i + 1; j < entities.enemies.length; j++) {
        const o = entities.enemies[j];
        const sx = e.x - o.x;
        const sz = e.z - o.z;
        const minD = e.radius + o.radius;
        const dSq = sx * sx + sz * sz;
        if (dSq > 0.0001 && dSq < minD * minD) {
          const d = Math.sqrt(dSq);
          const push = (minD - d) * 0.45;
          const nx = sx / d;
          const nz = sz / d;
          e.x += nx * push;
          e.z += nz * push;
          o.x -= nx * push;
          o.z -= nz * push;
        }
      }

      const col = world.resolveCircleCollisions(e.x, e.z, e.radius, true);
      e.x = col.x;
      e.z = col.z;

      // Zombies physically push crates & barrels!
      physics.pushPropsFromCircle(e.x, e.z, e.radius + 0.08, 2.4);

      e.root.position.set(e.x, 0, e.z);
      if (dist > 0.05) {
        e.root.rotation.y = Math.atan2(-dx, -dz);
      }

      // Dynamic knockback stagger tilt + run wobble
      e.staggerTilt = Math.max(0, e.staggerTilt - dt * 3.2);
      e.phase += dt * (bashingGate ? 12 : 9.5);
      e.model.rotation.x = e.staggerTilt;
      e.model.rotation.z = Math.sin(e.phase) * 0.08;

      const swing = Math.sin(e.phase) * 0.65;
      if (e.legL) e.legL.rotation.x = bashingGate ? 0 : swing;
      if (e.legR) e.legR.rotation.x = bashingGate ? 0 : -swing;
      if (e.armL) e.armL.rotation.x = 1.25 + Math.sin(e.phase * 1.4) * (bashingGate ? 0.5 : 0.2);
      if (e.armR) e.armR.rotation.x = 1.25 - Math.sin(e.phase * 1.4) * (bashingGate ? 0.5 : 0.2);

      if (e.hitFlash > 0) {
        e.hitFlash = Math.max(0, e.hitFlash - dt * 6);
        for (const m of e.materials) {
          m.emissive.setHex(0xffffff);
          m.emissiveIntensity = e.hitFlash * 0.78;
        }
      }

      // Contact damage to Player
      const distPlayer = Math.hypot(entities.playerX - e.x, entities.playerZ - e.z);
      if (distPlayer < e.radius + 0.55) {
        e.attackCooldown -= dt;
        if (e.attackCooldown <= 0) {
          e.attackCooldown = 0.75;
          entities.playerHp = Math.max(0, entities.playerHp - e.damage);
          entities.triggerHurtSquash();
          screenShake = Math.max(screenShake, 0.24);
          audio.play('hurt', { volume: 0.55 });
          navigator.vibrate?.(25);
          if (entities.playerHp <= 0) {
            screen = 'gameover';
            persistProgress();
            ui.showGameOver(level, kills, totalCoinsEarned);
            syncWindowGame();
            return;
          }
        }
      }
    }

    // 7. Projectiles Collision (Enemies + Destructible Physics Props)
    for (let i = entities.projectiles.length - 1; i >= 0; i--) {
      const p = entities.projectiles[i];
      p.life -= dt;
      p.x += p.vx * dt;
      p.z += p.vz * dt;
      p.mesh.position.set(p.x, p.y, p.z);
      if (p.isFlame) {
        p.mesh.scale.addScalar(dt * 3.5);
      }

      let hit = false;

      // Check enemies
      for (let j = entities.enemies.length - 1; j >= 0; j--) {
        const e = entities.enemies[j];
        const hitR = e.radius + (p.isFlame ? 0.55 : 0.35);
        const dx = p.x - e.x;
        const dz = p.z - e.z;
        if (dx * dx + dz * dz < hitR * hitR) {
          hit = true;
          if (p.splashRadius > 0) {
            if (p.isRocket) {
              entities.spawnExplosion(p.x, p.z, p.splashRadius);
              physics.applyExplosionImpulse(p.x, p.z, p.splashRadius + 1.5, 9.0);
              audio.play('explosion', { volume: 0.55 });
              screenShake = Math.max(screenShake, 0.28);
            }
            for (let k = entities.enemies.length - 1; k >= 0; k--) {
              const ek = entities.enemies[k];
              if (Math.hypot(ek.x - p.x, ek.z - p.z) <= p.splashRadius) {
                damageEnemy(k, p.damage, (ek.x - p.x) * 3.2, (ek.z - p.z) * 3.2);
              }
            }
          } else {
            const spd = Math.hypot(p.vx, p.vz) || 1;
            damageEnemy(j, p.damage, (p.vx / spd) * 4.2, (p.vz / spd) * 4.2);
          }
          break;
        }
      }

      // Check destructible physics props (crates & explosive barrels)
      if (!hit && !p.isFlame) {
        for (const prop of physics.props) {
          if (prop.destroyed) continue;
          const pt = prop.body.translation();
          const dx = p.x - pt.x;
          const dz = p.z - pt.z;
          const r = prop.radius + 0.22;
          if (dx * dx + dz * dz < r * r) {
            hit = true;
            const spd = Math.hypot(p.vx, p.vz) || 1;
            const res = physics.damageProp(prop, p.damage, (p.vx / spd) * 3.8, (p.vz / spd) * 3.8);
            entities.spawnHitSparks(p.x, 0.7, p.z, 3, false);
            audio.play('gate_hit', { volume: 0.25, rate: 1.25, minGapMs: 65 });
            if (res.destroyed) {
              if (res.kind === 'barrel') {
                triggerBarrelExplosion(res.x, res.z);
              } else {
                // Wooden crate drops bonus coins!
                entities.spawnPickup('coin', res.x, res.z, 5, entities.playerX, entities.playerZ);
                entities.spawnPickup('coin', res.x, res.z, 5, entities.playerX, entities.playerZ);
              }
            }
            break;
          }
        }
      }

      if (hit || p.life <= 0) {
        entities.group.remove(p.mesh);
        entities.projectiles.splice(i, 1);
      }
    }

    // 8. Pickups (Bouncing Physics + Generous & Auto-Magnetized Collection over Walls/Gates!)
    for (let i = entities.pickups.length - 1; i >= 0; i--) {
      const pk = entities.pickups[i];
      pk.age += dt;

      const dx = entities.playerX - pk.x;
      const dz = entities.playerZ - pk.z;
      const dist = Math.hypot(dx, dz);

      // Auto-magnetize if within 12.5m, OR after 1.6s anywhere on map, OR forced on wave clear!
      const magnetActive = pk.age > 0.32 && (dist < 12.5 || pk.age > 1.6 || pk.forceMagnet);

      if (magnetActive) {
        const pullSpeed = Math.min(28, 13.5 + pk.age * 7.5);
        pk.x += (dx / Math.max(0.01, dist)) * pullSpeed * dt;
        pk.z += (dz / Math.max(0.01, dist)) * pullSpeed * dt;
        // Gently arc up over fences/walls while flying to the player
        const targetY = dist > 2.2 ? 1.35 : 0.75;
        pk.y += (targetY - pk.y) * Math.min(1, dt * 8);
      } else {
        // Lively bouncing physics before magnetizing
        pk.vy -= 18 * dt;
        pk.x += pk.vx * dt;
        pk.y += pk.vy * dt;
        pk.z += pk.vz * dt;
        if (pk.y < 0.34) {
          pk.y = 0.34;
          if (Math.abs(pk.vy) > 1.1) {
            pk.vy = -pk.vy * 0.48;
            pk.vx *= 0.76;
            pk.vz *= 0.76;
          } else {
            pk.vy = 0;
            pk.vx *= 0.82;
            pk.vz *= 0.82;
          }
        }
      }

      pk.mesh.position.set(pk.x, pk.y + Math.sin(elapsed * 5.5 + i) * 0.06, pk.z);
      pk.mesh.rotation.y += dt * pk.rotSpeed;

      if (dist < 1.25 && pk.age > 0.16) {
        if (pk.kind === 'coin') {
          coins += pk.value;
          totalCoinsEarned += pk.value;
          audio.play('coin', { volume: 0.45, jitter: 0.12, minGapMs: 45 });
          ui.spawnPopup(entities.playerX, 2.0, entities.playerZ, `+${pk.value}`, 'coin');
        } else {
          gems += pk.value;
          audio.play('gem', { volume: 0.55 });
          ui.spawnPopup(entities.playerX, 2.2, entities.playerZ, `+${pk.value} 💎`, 'gem');
        }
        entities.group.remove(pk.mesh);
        entities.pickups.splice(i, 1);
      }
    }

    // 9. Step Rapier3D Physics & Particles
    physics.step(dt);
    entities.updateParticles(dt);

    // 10. Screen shake decay & state sync
    if (screenShake > 0) screenShake = Math.max(0, screenShake - dt * 1.8);
    syncWindowGame();
  }

  function updateCamera(dt: number): void {
    if (screen === 'title') {
      const a = elapsed * 0.24;
      camera.position.set(Math.sin(a) * 9.5, 16.5, 25.5 + Math.cos(a) * 2.5);
      camera.lookAt(0, 0.5, 8.0);
      return;
    }

    const shakeX = screenShake > 0 ? (Math.random() - 0.5) * screenShake : 0;
    const shakeZ = screenShake > 0 ? (Math.random() - 0.5) * screenShake : 0;
    const isPortrait = window.innerHeight > window.innerWidth;
    const camY = isPortrait ? 20.5 : 16.2;
    const camZOffset = isPortrait ? 15.0 : 12.6;

    const targetCamX = entities.playerX * 0.85 + shakeX;
    const targetCamZ = entities.playerZ + camZOffset + shakeZ;
    camera.position.x += (targetCamX - camera.position.x) * Math.min(1, dt * 6.5);
    camera.position.y += (camY - camera.position.y) * Math.min(1, dt * 6.5);
    camera.position.z += (targetCamZ - camera.position.z) * Math.min(1, dt * 6.5);
    camera.lookAt(entities.playerX * 0.82, 0.4, entities.playerZ - 1.5);

    // Keep directional shadow frustum tightly centered on the player
    sunLight.position.set(entities.playerX + 13, 25, entities.playerZ + 12);
    sunLight.target.position.set(entities.playerX, 0, entities.playerZ);
  }

  const onResize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  };
  window.addEventListener('resize', onResize);

  const syncWindowGame = () => {
    if (window.game) {
      window.game.state = buildSnapshot();
    }
  };

  window.game = {
    state: buildSnapshot(),
    sim(seconds: number) {
      const step = 1 / 60;
      const steps = Math.max(1, Math.round(seconds / step));
      for (let i = 0; i < steps; i++) {
        stepSimulation(step);
      }
      updateCamera(step);
      syncWindowGame();
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    startGame() {
      if (screen === 'title') startGame();
    },
    moveTo(x: number, z: number) {
      entities.playerX = x;
      entities.playerZ = z;
      entities.updatePlayerAnimation(0.016, 0);
      syncWindowGame();
    },
    addCurrency(c: number, g = 0) {
      coins += c;
      gems += g;
      syncWindowGame();
    },
  };

  await warmupShaders({
    renderer,
    scene,
    camera,
    deferredObjects: [entityTemplates.enemy, entityTemplates.sentry, entityTemplates.coin, entityTemplates.gem],
  });

  ui.showTitle();
  ui.markReady();

  const timer = new THREE.Timer();
  function animate(time?: number): void {
    requestAnimationFrame(animate);
    timer.update(time);
    const dt = Math.min(timer.getDelta(), 0.05);

    stepSimulation(dt);
    updateCamera(dt);

    const snap = buildSnapshot();
    ui.updateHud(
      snap,
      unlockedWeapons,
      getDmgCost(),
      damageLevel >= MAX_STAT_LEVEL,
      getFrCost(),
      fireRateLevel >= MAX_STAT_LEVEL,
      onBenchPad
    );
    ui.updateWorldOverlays(
      dt,
      camera,
      entities.playerGroup.position,
      entities.playerHp,
      entities.playerMaxHp,
      world.gates,
      entities.towers
    );

    renderer.render(scene, camera);
  }
  requestAnimationFrame(animate);
}

main().catch((err) => {
  console.error('Erro ao inicializar Bastião Azul:', err);
});
