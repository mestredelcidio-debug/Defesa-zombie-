import * as THREE from 'three';
import { WEAPONS, type WeaponDef, type WeaponId } from './types';
import { createContactShadowMaterial } from './textures';

export type EnemyKind = 'normal' | 'runner' | 'brute';

export interface EnemyEntity {
  id: number;
  kind: EnemyKind;
  root: THREE.Group;
  model: THREE.Object3D;
  legL: THREE.Object3D | null;
  legR: THREE.Object3D | null;
  armL: THREE.Object3D | null;
  armR: THREE.Object3D | null;
  materials: THREE.MeshStandardMaterial[];
  x: number;
  z: number;
  vx: number;
  vz: number;
  staggerTilt: number;
  radius: number;
  hp: number;
  maxHp: number;
  speed: number;
  damage: number;
  targetGateIdx: number;
  phase: number;
  hitFlash: number;
  attackCooldown: number;
  coinDrop: number;
  gemChance: number;
  isChaser?: boolean;
}

export interface SentryTowerEntity {
  slotIndex: number;
  x: number;
  z: number;
  built: boolean;
  level: number;
  root: THREE.Group | null;
  gunnerPivot: THREE.Object3D | null;
  muzzleFlash: THREE.Mesh | null;
  fireCooldown: number;
  muzzleTimer: number;
  popScale: number;
}

export interface ProjectileEntity {
  mesh: THREE.Mesh;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  damage: number;
  splashRadius: number;
  life: number;
  isFlame: boolean;
  isRocket: boolean;
}

export interface PickupEntity {
  kind: 'coin' | 'gem';
  mesh: THREE.Object3D;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rotSpeed: number;
  value: number;
  age: number;
  forceMagnet: boolean;
}

export interface ParticleEntity {
  mesh: THREE.Mesh;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  gravity: number;
  age: number;
  maxAge: number;
  bounces: boolean;
  shrink: boolean;
}

export interface ModelTemplates {
  player: THREE.Object3D;
  enemy: THREE.Object3D;
  sentry: THREE.Object3D;
  weapons: Record<string, THREE.Object3D>;
  coin: THREE.Object3D;
  gem: THREE.Object3D;
}

export class EntityManager {
  public readonly group = new THREE.Group();
  public readonly enemies: EnemyEntity[] = [];
  public readonly towers: SentryTowerEntity[] = [];
  public readonly projectiles: ProjectileEntity[] = [];
  public readonly pickups: PickupEntity[] = [];
  public readonly particles: ParticleEntity[] = [];

  public readonly playerGroup = new THREE.Group();
  public playerModel!: THREE.Object3D;
  public playerX = 0;
  public playerZ = 16.0;
  public playerAngle = 0;
  public playerHp = 100;
  public playerMaxHp = 100;
  public playerFireCooldown = 0;
  public playerHurtFlash = 0;
  public playerWalkPhase = 0;
  private playerLeanX = 0;
  private playerLeanZ = 0;
  private playerSquash = 0;

  private playerLegL: THREE.Object3D | null = null;
  private playerLegR: THREE.Object3D | null = null;
  private playerTorso: THREE.Object3D | null = null;
  private playerWeaponMount: THREE.Object3D | null = null;
  private playerActiveWeaponObj: THREE.Object3D | null = null;
  private playerMuzzleFlash: THREE.Mesh;
  private muzzleLight: THREE.PointLight;
  private playerMuzzleTimer = 0;
  private playerRecoil = 0;
  private playerMats: THREE.MeshStandardMaterial[] = [];

  private nextEnemyId = 1;
  private shadowGeo = new THREE.PlaneGeometry(1.32, 1.32);
  private shadowMat = createContactShadowMaterial();

  // Shared VFX geometries & materials
  private bulletGeo = new THREE.BoxGeometry(0.12, 0.12, 1.15);
  private bulletMat = new THREE.MeshBasicMaterial({ color: 0xfff58a });
  private flameGeo = new THREE.SphereGeometry(0.3, 8, 6);
  private flameMat = new THREE.MeshBasicMaterial({ color: 0xff6b1a });
  private rocketGeo = new THREE.CylinderGeometry(0.09, 0.11, 0.72, 8);
  private rocketMat = new THREE.MeshBasicMaterial({ color: 0xffd633 });
  private casingGeo = new THREE.BoxGeometry(0.06, 0.06, 0.16);
  private casingMat = new THREE.MeshStandardMaterial({ color: 0xffdc3b, roughness: 0.25, metalness: 0.7 });
  private sparkGeo = new THREE.BoxGeometry(0.16, 0.16, 0.16);
  private sparkOrangeMat = new THREE.MeshBasicMaterial({ color: 0xff9224 });
  private sparkGreenMat = new THREE.MeshBasicMaterial({ color: 0x3ef04f });
  private sparkSmokeMat = new THREE.MeshBasicMaterial({ color: 0xdfe8f2, transparent: true, opacity: 0.55 });
  private plankGeo = new THREE.BoxGeometry(0.75, 0.10, 0.18);
  private plankMat = new THREE.MeshStandardMaterial({ color: 0xe68b24, roughness: 0.6 });
  private muzzleGeo = new THREE.ConeGeometry(0.28, 0.85, 7);
  private muzzleMat = new THREE.MeshBasicMaterial({ color: 0xffe96b, transparent: true, opacity: 0.94 });
  private explosionGeo = new THREE.SphereGeometry(0.62, 12, 8);
  private explosionMat = new THREE.MeshBasicMaterial({ color: 0xff781f, transparent: true, opacity: 0.88 });
  private coinRingGeo = new THREE.RingGeometry(0.24, 0.38, 14);
  private coinRingMat = new THREE.MeshBasicMaterial({
    color: 0xffe45c,
    transparent: true,
    opacity: 0.55,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  constructor(private templates: ModelTemplates, towerPositions: Array<{ x: number; z: number }>) {
    this.shadowGeo.rotateX(-Math.PI / 2);
    this.rocketGeo.rotateX(Math.PI / 2);
    this.muzzleGeo.rotateX(-Math.PI / 2);
    this.coinRingGeo.rotateX(-Math.PI / 2);

    // Setup Player
    const pModel = templates.player.clone(true);
    pModel.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        const m = (o.material as THREE.MeshStandardMaterial).clone();
        m.roughness = Math.min(0.45, m.roughness);
        o.material = m;
        this.playerMats.push(m);
      }
    });
    this.playerModel = pModel;
    this.playerLegL = pModel.getObjectByName('leg_l') ?? null;
    this.playerLegR = pModel.getObjectByName('leg_r') ?? null;
    this.playerTorso = pModel.getObjectByName('torso') ?? null;
    this.playerWeaponMount = pModel.getObjectByName('weapon_mount') ?? null;

    const pShadow = new THREE.Mesh(this.shadowGeo, this.shadowMat);
    pShadow.position.y = 0.02;
    this.playerGroup.add(pModel, pShadow);

    this.playerMuzzleFlash = new THREE.Mesh(this.muzzleGeo, this.muzzleMat);
    this.playerMuzzleFlash.visible = false;
    if (this.playerWeaponMount) {
      this.playerMuzzleFlash.position.set(0, 0.04, -1.0);
      this.playerWeaponMount.add(this.playerMuzzleFlash);
    }

    // Dynamic pooled muzzle/explosion PointLight (always visible=true; intensity=0 when idle)
    this.muzzleLight = new THREE.PointLight(0xffcb57, 0, 10, 1.8);
    this.muzzleLight.position.set(0, 1.2, 0);
    this.group.add(this.muzzleLight);

    this.playerGroup.position.set(this.playerX, 0, this.playerZ);
    this.group.add(this.playerGroup);
    this.equipWeapon('rifle');

    towerPositions.forEach((pos, idx) => {
      this.towers.push({
        slotIndex: idx,
        x: pos.x,
        z: pos.z,
        built: false,
        level: 0,
        root: null,
        gunnerPivot: null,
        muzzleFlash: null,
        fireCooldown: 0,
        muzzleTimer: 0,
        popScale: 1,
      });
    });
  }

  public equipWeapon(weaponId: WeaponId): void {
    const def = WEAPONS.find((w) => w.id === weaponId) ?? WEAPONS[0];
    if (!this.playerWeaponMount) return;
    if (this.playerActiveWeaponObj) {
      this.playerWeaponMount.remove(this.playerActiveWeaponObj);
      this.playerActiveWeaponObj = null;
    }
    const tpl = this.templates.weapons[def.modelName];
    if (tpl) {
      const clone = tpl.clone(true);
      clone.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.castShadow = true;
        }
      });
      this.playerWeaponMount.add(clone);
      this.playerActiveWeaponObj = clone;
    }
  }

  public buildOrUpgradeTower(slotIndex: number): SentryTowerEntity {
    const t = this.towers[slotIndex];
    if (!t.built) {
      t.built = true;
      t.level = 1;
      t.popScale = 0.1;
      const root = new THREE.Group();
      root.position.set(t.x, 0, t.z);
      const model = this.templates.sentry.clone(true);
      model.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      const shadow = new THREE.Mesh(this.shadowGeo, this.shadowMat);
      shadow.scale.setScalar(1.55);
      shadow.position.y = 0.02;
      root.add(model, shadow);

      const pivot = model.getObjectByName('gunner_pivot') ?? null;
      const flash = new THREE.Mesh(this.muzzleGeo, this.muzzleMat);
      flash.visible = false;
      flash.position.set(0.1, 0.86, -1.05);
      if (pivot) pivot.add(flash);

      this.group.add(root);
      t.root = root;
      t.gunnerPivot = pivot;
      t.muzzleFlash = flash;
    } else {
      t.level = Math.min(4, t.level + 1);
      t.popScale = 0.72;
    }
    return t;
  }

  public spawnEnemy(
    kind: EnemyKind,
    x: number,
    z: number,
    targetGateIdx: number,
    level: number,
    isChaser = false
  ): EnemyEntity {
    const root = new THREE.Group();
    const model = this.templates.enemy.clone(true);
    const mats: THREE.MeshStandardMaterial[] = [];

    const colorHex = kind === 'brute' ? 0x167828 : kind === 'runner' ? 0x7be827 : 0x28cc38;
    const scale = kind === 'brute' ? 1.48 : kind === 'runner' ? 0.88 : 1.0;

    model.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        const m = (o.material as THREE.MeshStandardMaterial).clone();
        m.color.setHex(colorHex);
        m.roughness = 0.48;
        o.material = m;
        mats.push(m);
      }
    });
    model.scale.setScalar(scale);

    const shadow = new THREE.Mesh(this.shadowGeo, this.shadowMat);
    shadow.scale.setScalar(scale * 0.92);
    shadow.position.y = 0.02;
    root.add(model, shadow);
    root.position.set(x, 0, z);
    this.group.add(root);

    const hpScale = 1 + (level - 1) * 0.24;
    const baseHp = kind === 'brute' ? 135 : kind === 'runner' ? 24 : 34;
    const maxHp = Math.round(baseHp * hpScale);
    const speed = isChaser ? 4.4 : kind === 'brute' ? 2.15 : kind === 'runner' ? 4.45 : 3.15;
    const damage = kind === 'brute' ? 22 : kind === 'runner' ? 9 : 11;

    const e: EnemyEntity = {
      id: this.nextEnemyId++,
      kind,
      root,
      model,
      legL: model.getObjectByName('leg_l') ?? null,
      legR: model.getObjectByName('leg_r') ?? null,
      armL: model.getObjectByName('arm_l') ?? null,
      armR: model.getObjectByName('arm_r') ?? null,
      materials: mats,
      x,
      z,
      vx: 0,
      vz: 0,
      staggerTilt: 0,
      radius: 0.42 * scale,
      hp: maxHp,
      maxHp,
      speed: speed + Math.min(1.2, (level - 1) * 0.08),
      damage,
      targetGateIdx,
      phase: Math.random() * Math.PI * 2,
      hitFlash: 0,
      attackCooldown: 0,
      coinDrop: kind === 'brute' ? 22 : level === 1 ? 10 : kind === 'runner' ? 7 : 6,
      gemChance: kind === 'brute' ? 1.0 : 0.12,
      isChaser,
    };
    this.enemies.push(e);
    return e;
  }

  public removeEnemy(index: number): void {
    const e = this.enemies[index];
    this.group.remove(e.root);
    for (const m of e.materials) m.dispose();
    this.enemies.splice(index, 1);
  }

  public spawnProjectile(
    x: number,
    y: number,
    z: number,
    angle: number,
    weapon: WeaponDef,
    damage: number
  ): void {
    const isFlame = weapon.id === 'flamethrower';
    const isRocket = weapon.id === 'rocket';
    const geo = isFlame ? this.flameGeo : isRocket ? this.rocketGeo : this.bulletGeo;
    const mat = isFlame ? this.flameMat : isRocket ? this.rocketMat : this.bulletMat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.rotation.y = angle;
    this.group.add(mesh);

    const dirX = -Math.sin(angle);
    const dirZ = -Math.cos(angle);
    this.projectiles.push({
      mesh,
      x,
      y,
      z,
      vx: dirX * weapon.projectileSpeed,
      vy: 0,
      vz: dirZ * weapon.projectileSpeed,
      damage,
      splashRadius: weapon.splashRadius,
      life: weapon.range / weapon.projectileSpeed + 0.08,
      isFlame,
      isRocket,
    });
  }

  public triggerPlayerMuzzle(angle: number): void {
    this.playerMuzzleTimer = 0.065;
    this.playerRecoil = 0.18;
    this.playerSquash = Math.min(0.18, this.playerSquash + 0.09);
    this.playerMuzzleFlash.visible = true;
    this.playerMuzzleFlash.rotation.z = Math.random() * Math.PI * 2;
    this.playerMuzzleFlash.scale.setScalar(0.9 + Math.random() * 0.35);

    const bx = this.playerX - Math.sin(angle) * 0.9;
    const bz = this.playerZ - Math.cos(angle) * 0.9;
    this.muzzleLight.position.set(bx, 1.15, bz);
    this.muzzleLight.color.setHex(0xffd25a);
    this.muzzleLight.intensity = 9.0;

    this.spawnShellCasing(this.playerX, 0.96, this.playerZ, angle);
    this.spawnSmokePuff(bx, 0.96, bz);
  }

  public triggerHurtSquash(): void {
    this.playerHurtFlash = 1.0;
    this.playerSquash = 0.28;
  }

  public spawnSmokePuff(x: number, y: number, z: number): void {
    if (this.particles.length > 95) return;
    const mesh = new THREE.Mesh(this.sparkGeo, this.sparkSmokeMat);
    mesh.position.set(x, y, z);
    mesh.scale.setScalar(0.9);
    this.group.add(mesh);
    this.particles.push({
      mesh,
      x,
      y,
      z,
      vx: (Math.random() - 0.5) * 1.1,
      vy: 1.4 + Math.random() * 0.8,
      vz: (Math.random() - 0.5) * 1.1,
      rx: 2,
      ry: 2,
      rz: 2,
      gravity: -0.5,
      age: 0,
      maxAge: 0.28,
      bounces: false,
      shrink: true,
    });
  }

  public spawnShellCasing(x: number, y: number, z: number, angle: number): void {
    if (this.particles.length > 95) return;
    const mesh = new THREE.Mesh(this.casingGeo, this.casingMat);
    mesh.position.set(x, y, z);
    this.group.add(mesh);

    const rightX = Math.cos(angle);
    const rightZ = -Math.sin(angle);
    const spd = 2.6 + Math.random() * 1.8;
    this.particles.push({
      mesh,
      x,
      y,
      z,
      vx: rightX * spd + (Math.random() - 0.5) * 1.2,
      vy: 3.0 + Math.random() * 1.6,
      vz: rightZ * spd + (Math.random() - 0.5) * 1.2,
      rx: 12,
      ry: 15,
      rz: 8,
      gravity: 16,
      age: 0,
      maxAge: 1.4,
      bounces: true,
      shrink: false,
    });
  }

  public spawnHitSparks(x: number, y: number, z: number, count: number, green = true): void {
    for (let i = 0; i < count; i++) {
      if (this.particles.length > 120) break;
      const mesh = new THREE.Mesh(this.sparkGeo, green ? this.sparkGreenMat : this.sparkOrangeMat);
      mesh.position.set(x, y, z);
      this.group.add(mesh);
      const a = Math.random() * Math.PI * 2;
      const spd = 2.6 + Math.random() * 4.6;
      this.particles.push({
        mesh,
        x,
        y,
        z,
        vx: Math.cos(a) * spd,
        vy: 2.5 + Math.random() * 3.5,
        vz: Math.sin(a) * spd,
        rx: 10,
        ry: 10,
        rz: 10,
        gravity: 15,
        age: 0,
        maxAge: 0.36 + Math.random() * 0.24,
        bounces: true,
        shrink: true,
      });
    }
  }

  public spawnWoodSplinters(x: number, z: number, dirX: number, dirZ: number, count: number): void {
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(this.plankGeo, this.plankMat);
      mesh.position.set(x + (Math.random() - 0.5) * 1.6, 0.8 + Math.random() * 0.8, z + (Math.random() - 0.5) * 1.6);
      mesh.castShadow = true;
      this.group.add(mesh);
      this.particles.push({
        mesh,
        x: mesh.position.x,
        y: mesh.position.y,
        z: mesh.position.z,
        vx: -dirX * (3.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 3.5,
        vy: 3.5 + Math.random() * 3.0,
        vz: -dirZ * (3.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 3.5,
        rx: (Math.random() - 0.5) * 12,
        ry: (Math.random() - 0.5) * 12,
        rz: (Math.random() - 0.5) * 12,
        gravity: 16,
        age: 0,
        maxAge: 2.0,
        bounces: true,
        shrink: false,
      });
    }
  }

  public spawnExplosion(x: number, z: number, radius: number): void {
    const mesh = new THREE.Mesh(this.explosionGeo, this.explosionMat);
    mesh.position.set(x, 0.72, z);
    mesh.scale.setScalar(Math.max(1.2, radius * 0.6));
    this.group.add(mesh);
    this.particles.push({
      mesh,
      x,
      y: 0.72,
      z,
      vx: 0,
      vy: 1.4,
      vz: 0,
      rx: 0,
      ry: 5,
      rz: 0,
      gravity: 0,
      age: 0,
      maxAge: 0.36,
      bounces: false,
      shrink: true,
    });
    this.muzzleLight.position.set(x, 1.8, z);
    this.muzzleLight.color.setHex(0xff7722);
    this.muzzleLight.intensity = 18.0;
    this.spawnHitSparks(x, 0.85, z, 12, false);
  }

  public spawnPickup(
    kind: 'coin' | 'gem',
    x: number,
    z: number,
    value: number,
    biasTowardX?: number,
    biasTowardZ?: number
  ): void {
    const tpl = kind === 'gem' ? this.templates.gem : this.templates.coin;
    const holder = new THREE.Group();
    const model = tpl.clone(true);
    holder.add(model);

    if (kind === 'coin') {
      const ring = new THREE.Mesh(this.coinRingGeo, this.coinRingMat);
      ring.position.y = -0.28;
      holder.add(ring);
    }

    holder.position.set(x, 0.55, z);
    this.group.add(holder);

    const a = Math.random() * Math.PI * 2;
    const spd = 2.2 + Math.random() * 2.2;
    let vx = Math.cos(a) * spd;
    let vz = Math.sin(a) * spd;

    // Slight toss bias toward the player when enemy dies outside a wall/gate
    if (biasTowardX !== undefined && biasTowardZ !== undefined) {
      const dx = biasTowardX - x;
      const dz = biasTowardZ - z;
      const d = Math.hypot(dx, dz) || 1;
      vx += (dx / d) * 2.2;
      vz += (dz / d) * 2.2;
    }

    this.pickups.push({
      kind,
      mesh: holder,
      x,
      y: 0.55,
      z,
      vx,
      vy: 5.4 + Math.random() * 2.2,
      vz,
      rotSpeed: 4.5 + Math.random() * 3.5,
      value,
      age: 0,
      forceMagnet: false,
    });
  }

  public magnetizeAllPickups(): void {
    for (const pk of this.pickups) {
      pk.forceMagnet = true;
    }
  }

  public updatePlayerAnimation(dt: number, moveSpeed: number, moveDirX = 0, moveDirZ = 0): void {
    this.playerGroup.position.set(this.playerX, 0, this.playerZ);
    this.playerGroup.rotation.y = this.playerAngle;

    // Smooth physical lean into movement direction
    const targetLeanX = moveDirZ * 0.14;
    const targetLeanZ = -moveDirX * 0.14;
    this.playerLeanX += (targetLeanX - this.playerLeanX) * Math.min(1, dt * 10);
    this.playerLeanZ += (targetLeanZ - this.playerLeanZ) * Math.min(1, dt * 10);

    // Squash & stretch decay
    this.playerSquash = Math.max(0, this.playerSquash - dt * 1.8);
    const sx = 1 + this.playerSquash * 0.35;
    const sy = 1 - this.playerSquash * 0.28;
    const sz = 1 + this.playerSquash * 0.35;
    this.playerModel.scale.set(sx, sy, sz);

    // Convert world lean to local tilt
    const cosA = Math.cos(this.playerAngle);
    const sinA = Math.sin(this.playerAngle);
    this.playerModel.rotation.x = this.playerLeanX * cosA + this.playerLeanZ * sinA;
    this.playerModel.rotation.z = -this.playerLeanX * sinA + this.playerLeanZ * cosA;

    if (moveSpeed > 0.15) {
      this.playerWalkPhase += dt * 14.0;
      const swing = Math.sin(this.playerWalkPhase) * 0.74;
      if (this.playerLegL) this.playerLegL.rotation.x = swing;
      if (this.playerLegR) this.playerLegR.rotation.x = -swing;
      if (this.playerTorso) this.playerTorso.position.y = 0.88 + Math.abs(Math.sin(this.playerWalkPhase)) * 0.06;
    } else {
      if (this.playerLegL) this.playerLegL.rotation.x *= 0.82;
      if (this.playerLegR) this.playerLegR.rotation.x *= 0.82;
      if (this.playerTorso) this.playerTorso.position.y = 0.88;
    }

    if (this.playerMuzzleTimer > 0) {
      this.playerMuzzleTimer -= dt;
      if (this.playerMuzzleTimer <= 0) this.playerMuzzleFlash.visible = false;
    }
    if (this.muzzleLight.intensity > 0.05) {
      this.muzzleLight.intensity *= Math.pow(0.0005, dt);
    } else {
      this.muzzleLight.intensity = 0;
    }
    if (this.playerRecoil > 0 && this.playerActiveWeaponObj) {
      this.playerRecoil = Math.max(0, this.playerRecoil - dt * 1.5);
      this.playerActiveWeaponObj.position.z = this.playerRecoil;
    }
    if (this.playerHurtFlash > 0) {
      this.playerHurtFlash = Math.max(0, this.playerHurtFlash - dt * 4.5);
      for (const m of this.playerMats) {
        m.emissive.setHex(0xff2b3a);
        m.emissiveIntensity = this.playerHurtFlash * 0.85;
      }
    }
  }

  public updateParticles(dt: number): void {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.group.remove(p.mesh);
        this.particles.splice(i, 1);
        continue;
      }
      p.vy -= p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.y < 0.06) {
        p.y = 0.06;
        if (p.bounces) {
          p.vy = -p.vy * 0.38;
          p.vx *= 0.68;
          p.vz *= 0.68;
        } else {
          p.vx *= 0.5;
          p.vz *= 0.5;
        }
      }
      p.mesh.position.set(p.x, p.y, p.z);
      p.mesh.rotation.x += p.rx * dt;
      p.mesh.rotation.y += p.ry * dt;
      p.mesh.rotation.z += p.rz * dt;
      if (p.shrink) {
        const s = Math.max(0.05, 1 - p.age / p.maxAge);
        p.mesh.scale.setScalar(s);
      }
    }
  }

  public resetAll(): void {
    for (let i = this.enemies.length - 1; i >= 0; i--) this.removeEnemy(i);
    for (const p of this.projectiles) this.group.remove(p.mesh);
    this.projectiles.length = 0;
    for (const pk of this.pickups) this.group.remove(pk.mesh);
    this.pickups.length = 0;
    for (const pt of this.particles) this.group.remove(pt.mesh);
    this.particles.length = 0;

    for (const t of this.towers) {
      if (t.root) this.group.remove(t.root);
      t.root = null;
      t.gunnerPivot = null;
      t.muzzleFlash = null;
      t.built = false;
      t.level = 0;
      t.fireCooldown = 0;
    }

    this.playerX = 0;
    this.playerZ = 16.0;
    this.playerAngle = 0;
    this.playerHp = this.playerMaxHp;
    this.playerFireCooldown = 0;
    this.playerHurtFlash = 0;
    this.playerSquash = 0;
    this.playerLeanX = 0;
    this.playerLeanZ = 0;
    this.muzzleLight.intensity = 0;
    this.playerGroup.position.set(this.playerX, 0, this.playerZ);
    this.playerGroup.rotation.y = 0;
  }
}
