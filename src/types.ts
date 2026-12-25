export type ScreenMode = 'title' | 'playing' | 'gameover';
export type BiomeType = 'grass' | 'desert';
export type WeaponId = 'rifle' | 'shotgun' | 'smg' | 'flamethrower' | 'rocket';
export type MissionPhase = 'escape' | 'defend_room' | 'arsenal_unlocked';

export interface WeaponDef {
  id: WeaponId;
  name: string;
  desc: string;
  damage: number;
  fireRate: number; // shots per second
  range: number;
  pellets: number;
  spread: number;
  projectileSpeed: number;
  splashRadius: number;
  currency: 'coins' | 'gems';
  cost: number;
  modelName: string;
  sfx: string;
  color: string;
}

export const WEAPONS: WeaponDef[] = [
  {
    id: 'rifle',
    name: 'Rifle Tático',
    desc: 'Equilibrado, preciso e confiável contra ondas iniciais.',
    damage: 16,
    fireRate: 5.4,
    range: 14.0,
    pellets: 1,
    spread: 0.04,
    projectileSpeed: 38,
    splashRadius: 0,
    currency: 'coins',
    cost: 0,
    modelName: 'weapon_rifle',
    sfx: 'shoot_rifle',
    color: '#8e6bc7',
  },
  {
    id: 'shotgun',
    name: 'Escopeta',
    desc: 'Dispara 5 projéteis em leque com alto impacto e empurrão.',
    damage: 13,
    fireRate: 1.9,
    range: 11.0,
    pellets: 5,
    spread: 0.28,
    projectileSpeed: 32,
    splashRadius: 0,
    currency: 'coins',
    cost: 65,
    modelName: 'weapon_shotgun',
    sfx: 'shoot_shotgun',
    color: '#ad5c29',
  },
  {
    id: 'smg',
    name: 'Metralhadora',
    desc: 'Cadência extrema para varrer grandes grupos rapidamente.',
    damage: 11,
    fireRate: 10.8,
    range: 13.5,
    pellets: 1,
    spread: 0.11,
    projectileSpeed: 40,
    splashRadius: 0,
    currency: 'coins',
    cost: 160,
    modelName: 'weapon_smg',
    sfx: 'shoot_rifle',
    color: '#f5701f',
  },
  {
    id: 'flamethrower',
    name: 'Lança-Chamas',
    desc: 'Jato contínuo de fogo que queima vários inimigos à frente.',
    damage: 10,
    fireRate: 12.0,
    range: 9.2,
    pellets: 2,
    spread: 0.22,
    projectileSpeed: 16,
    splashRadius: 1.5,
    currency: 'gems',
    cost: 12,
    modelName: 'weapon_flamethrower',
    sfx: 'shoot_flame',
    color: '#ff6619',
  },
  {
    id: 'rocket',
    name: 'Lança-Foguetes',
    desc: 'Explosões poderosas que dizimam hordas inteiras no portão.',
    damage: 64,
    fireRate: 1.3,
    range: 16.0,
    pellets: 1,
    spread: 0.02,
    projectileSpeed: 24,
    splashRadius: 3.6,
    currency: 'gems',
    cost: 24,
    modelName: 'weapon_rocket',
    sfx: 'shoot_rocket',
    color: '#f2c829',
  },
];

export interface SavedProgress {
  bestLevel: number;
  unlockedWeapons: WeaponId[];
  equippedWeapon: WeaponId;
  gems: number;
}

export interface GameStateSnapshot {
  screen: ScreenMode;
  missionPhase: MissionPhase;
  entranceGateClosed: boolean;
  arsenalUnlocked: boolean;
  score: number;
  lives: number;
  level: number;
  biome: BiomeType;
  coins: number;
  gems: number;
  kills: number;
  waveKilled: number;
  waveTotal: number;
  damageLevel: number;
  fireRateLevel: number;
  towersBuilt: number;
  equippedWeapon: WeaponId;
  armoryOpen: boolean;
  player: {
    x: number;
    z: number;
    hp: number;
    maxHp: number;
  };
}

export interface GameHandle {
  state: GameStateSnapshot;
  sim(seconds: number): void;
  pause(): void;
  resume(): void;
  startGame(): void;
  moveTo(x: number, z: number): void;
  addCurrency(coins: number, gems?: number): void;
}

declare global {
  interface Window {
    game?: GameHandle;
  }
}
