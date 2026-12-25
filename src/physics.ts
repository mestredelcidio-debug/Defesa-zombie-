import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { createBarrelTexture, createCrateTexture } from './textures';
import type { WallAABB } from './world';

export type PropKind = 'crate' | 'barrel';

export interface PhysicsProp {
  id: number;
  kind: PropKind;
  mesh: THREE.Mesh;
  mat: THREE.MeshStandardMaterial;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  hp: number;
  maxHp: number;
  radius: number;
  hitFlash: number;
  destroyed: boolean;
}

interface PhysicsDebris {
  mesh: THREE.Mesh;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  age: number;
  maxAge: number;
  baseScale: number;
}

const FIXED_DT = 1 / 60;
const MAX_DEBRIS = 42;

export class PhysicsWorld {
  public readonly group = new THREE.Group();
  public readonly props: PhysicsProp[] = [];
  private world!: RAPIER.World;
  private debris: PhysicsDebris[] = [];
  private staticWallColliders: RAPIER.Collider[] = [];
  private dynamicGateColliders = new Map<string, RAPIER.Collider>();
  private accumulator = 0;
  private nextPropId = 1;

  // Shared geometries & materials
  private crateGeo = new THREE.BoxGeometry(0.92, 0.92, 0.92);
  private barrelGeo = new THREE.CylinderGeometry(0.42, 0.44, 1.08, 14);
  private debrisGeo = new THREE.BoxGeometry(0.32, 0.32, 0.32);
  private crateTex!: THREE.CanvasTexture;
  private barrelTex!: THREE.CanvasTexture;
  private debrisGreenMat = new THREE.MeshStandardMaterial({ color: 0x26c736, roughness: 0.55 });
  private debrisDarkGreenMat = new THREE.MeshStandardMaterial({ color: 0x157a28, roughness: 0.6 });
  private debrisWoodMat = new THREE.MeshStandardMaterial({ color: 0xc9843e, roughness: 0.65 });
  private debrisSteelMat = new THREE.MeshStandardMaterial({ color: 0xd9352b, roughness: 0.4, metalness: 0.35 });

  public async init(): Promise<void> {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: -18.5, z: 0 });
    this.crateTex = createCrateTexture();
    this.barrelTex = createBarrelTexture();

    // Infinite-like flat ground slab collider
    const groundDesc = RAPIER.ColliderDesc.cuboid(90, 0.5, 90).setTranslation(0, -0.5, 0);
    groundDesc.setFriction(0.75);
    groundDesc.setRestitution(0.25);
    this.world.createCollider(groundDesc);
  }

  public syncStaticWalls(walls: WallAABB[]): void {
    for (const c of this.staticWallColliders) {
      this.world.removeCollider(c, false);
    }
    this.staticWallColliders.length = 0;

    for (const w of walls) {
      const hx = Math.max(0.1, (w.maxX - w.minX) * 0.5);
      const hz = Math.max(0.1, (w.maxZ - w.minZ) * 0.5);
      const cx = (w.minX + w.maxX) * 0.5;
      const cz = (w.minZ + w.maxZ) * 0.5;
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, 1.4, hz).setTranslation(cx, 1.4, cz).setRestitution(0.3)
      );
      this.staticWallColliders.push(col);
    }
  }

  public setDynamicBarrier(key: string, aabb: WallAABB | null): void {
    const existing = this.dynamicGateColliders.get(key);
    if (existing) {
      this.world.removeCollider(existing, false);
      this.dynamicGateColliders.delete(key);
    }
    if (aabb) {
      const hx = Math.max(0.1, (aabb.maxX - aabb.minX) * 0.5);
      const hz = Math.max(0.1, (aabb.maxZ - aabb.minZ) * 0.5);
      const cx = (aabb.minX + aabb.maxX) * 0.5;
      const cz = (aabb.minZ + aabb.maxZ) * 0.5;
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, 1.4, hz).setTranslation(cx, 1.4, cz).setRestitution(0.3)
      );
      this.dynamicGateColliders.set(key, col);
    }
  }

  public spawnProp(kind: PropKind, x: number, z: number): PhysicsProp {
    const isBarrel = kind === 'barrel';
    const y = isBarrel ? 0.55 : 0.47;

    const mat = new THREE.MeshStandardMaterial({
      map: isBarrel ? this.barrelTex : this.crateTex,
      roughness: isBarrel ? 0.42 : 0.72,
      metalness: isBarrel ? 0.35 : 0.04,
    });
    const mesh = new THREE.Mesh(isBarrel ? this.barrelGeo : this.crateGeo, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(x, y, z)
      .setLinearDamping(2.6)
      .setAngularDamping(2.8);
    const body = this.world.createRigidBody(bodyDesc);

    const colDesc = isBarrel
      ? RAPIER.ColliderDesc.cylinder(0.54, 0.43).setDensity(1.4).setFriction(0.65).setRestitution(0.22)
      : RAPIER.ColliderDesc.cuboid(0.46, 0.46, 0.46).setDensity(1.1).setFriction(0.7).setRestitution(0.2);
    const collider = this.world.createCollider(colDesc, body);

    const prop: PhysicsProp = {
      id: this.nextPropId++,
      kind,
      mesh,
      mat,
      body,
      collider,
      hp: isBarrel ? 28 : 34,
      maxHp: isBarrel ? 28 : 34,
      radius: isBarrel ? 0.48 : 0.56,
      hitFlash: 0,
      destroyed: false,
    };
    this.props.push(prop);
    return prop;
  }

  public spawnInitialProps(): void {
    this.clearProps();
    // Along the Escape Street (outside south)
    this.spawnProp('crate', -2.6, 13.5);
    this.spawnProp('crate', 2.8, 11.2);
    this.spawnProp('barrel', -2.5, 9.2);

    // Inside Room 1 (Small Safe Room)
    this.spawnProp('crate', -4.8, 3.6);
    this.spawnProp('crate', -4.6, 2.5);
    this.spawnProp('barrel', 3.4, -3.2);
    this.spawnProp('crate', -2.4, -1.2);

    // Inside Room 2 (Arsenal Room)
    this.spawnProp('crate', 8.2, -1.6);
    this.spawnProp('barrel', 15.2, -1.8);
    this.spawnProp('crate', 15.4, 1.8);
    this.spawnProp('barrel', 12.2, -1.4);
  }

  public pushPropsFromCircle(cx: number, cz: number, radius: number, pushStrength: number): void {
    for (const p of this.props) {
      if (p.destroyed) continue;
      const t = p.body.translation();
      const dx = t.x - cx;
      const dz = t.z - cz;
      const minD = radius + p.radius;
      const dSq = dx * dx + dz * dz;
      if (dSq > 0.0001 && dSq < minD * minD) {
        const d = Math.sqrt(dSq);
        const nx = dx / d;
        const nz = dz / d;
        const overlap = minD - d;
        p.body.applyImpulse({ x: nx * pushStrength * (0.4 + overlap * 2.2), y: 0.3, z: nz * pushStrength * (0.4 + overlap * 2.2) }, true);
      }
    }
  }

  public damageProp(
    prop: PhysicsProp,
    dmg: number,
    impulseX: number,
    impulseZ: number
  ): { destroyed: boolean; x: number; z: number; kind: PropKind } {
    if (prop.destroyed) return { destroyed: false, x: 0, z: 0, kind: prop.kind };
    prop.hp -= dmg;
    prop.hitFlash = 1.0;
    prop.body.applyImpulse({ x: impulseX, y: 1.2, z: impulseZ }, true);
    prop.body.applyTorqueImpulse(
      { x: (Math.random() - 0.5) * 1.4, y: (Math.random() - 0.5) * 1.4, z: (Math.random() - 0.5) * 1.4 },
      true
    );

    if (prop.hp <= 0) {
      prop.destroyed = true;
      const t = prop.body.translation();
      this.spawnDebrisBurst(
        t.x,
        t.y,
        t.z,
        prop.kind === 'barrel' ? 'steel' : 'wood',
        prop.kind === 'barrel' ? 6 : 5,
        impulseX * 0.5,
        impulseZ * 0.5
      );
      this.group.remove(prop.mesh);
      prop.mat.dispose();
      this.world.removeRigidBody(prop.body);
      return { destroyed: true, x: t.x, z: t.z, kind: prop.kind };
    }
    return { destroyed: false, x: 0, z: 0, kind: prop.kind };
  }

  public applyExplosionImpulse(x: number, z: number, radius: number, strength: number): void {
    for (const p of this.props) {
      if (p.destroyed) continue;
      const t = p.body.translation();
      const dx = t.x - x;
      const dz = t.z - z;
      const d = Math.hypot(dx, dz);
      if (d < radius && d > 0.05) {
        const falloff = 1 - d / radius;
        p.body.applyImpulse(
          { x: (dx / d) * strength * falloff, y: 4.5 * falloff, z: (dz / d) * strength * falloff },
          true
        );
      }
    }
  }

  public spawnDebrisBurst(
    x: number,
    y: number,
    z: number,
    style: 'zombie' | 'brute' | 'wood' | 'steel',
    count: number,
    dirX = 0,
    dirZ = 0
  ): void {
    const mat =
      style === 'brute'
        ? this.debrisDarkGreenMat
        : style === 'zombie'
          ? this.debrisGreenMat
          : style === 'wood'
            ? this.debrisWoodMat
            : this.debrisSteelMat;

    for (let i = 0; i < count; i++) {
      if (this.debris.length >= MAX_DEBRIS) {
        const oldest = this.debris.shift()!;
        this.group.remove(oldest.mesh);
        this.world.removeRigidBody(oldest.body);
      }

      const scale = (style === 'brute' ? 1.25 : 0.85) * (0.72 + Math.random() * 0.55);
      const mesh = new THREE.Mesh(this.debrisGeo, mat);
      mesh.scale.setScalar(scale);
      mesh.castShadow = true;
      mesh.receiveShadow = true;

      const ox = x + (Math.random() - 0.5) * 0.55;
      const oy = Math.max(0.3, y + Math.random() * 0.75);
      const oz = z + (Math.random() - 0.5) * 0.55;
      mesh.position.set(ox, oy, oz);
      this.group.add(mesh);

      const body = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(ox, oy, oz)
          .setLinearDamping(0.55)
          .setAngularDamping(0.6)
      );
      const half = 0.16 * scale;
      const collider = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(half, half, half).setDensity(0.9).setRestitution(0.45).setFriction(0.6),
        body
      );

      const ang = Math.random() * Math.PI * 2;
      const spd = 2.5 + Math.random() * 4.5;
      body.setLinvel(
        {
          x: Math.cos(ang) * spd + dirX * 1.4,
          y: 3.8 + Math.random() * 4.4,
          z: Math.sin(ang) * spd + dirZ * 1.4,
        },
        true
      );
      body.setAngvel(
        {
          x: (Math.random() - 0.5) * 14,
          y: (Math.random() - 0.5) * 14,
          z: (Math.random() - 0.5) * 14,
        },
        true
      );

      this.debris.push({
        mesh,
        body,
        collider,
        age: 0,
        maxAge: 2.0 + Math.random() * 0.9,
        baseScale: scale,
      });
    }
  }

  public step(dt: number): void {
    this.accumulator = Math.min(this.accumulator + dt, FIXED_DT * 4);
    while (this.accumulator >= FIXED_DT) {
      this.world.step();
      this.accumulator -= FIXED_DT;
    }

    // Sync props
    for (let i = this.props.length - 1; i >= 0; i--) {
      const p = this.props[i];
      if (p.destroyed) {
        this.props.splice(i, 1);
        continue;
      }
      const t = p.body.translation();
      const q = p.body.rotation();
      p.mesh.position.set(t.x, t.y, t.z);
      p.mesh.quaternion.set(q.x, q.y, q.z, q.w);

      if (p.hitFlash > 0) {
        p.hitFlash = Math.max(0, p.hitFlash - dt * 6);
        p.mat.emissive.setHex(0xffffff);
        p.mat.emissiveIntensity = p.hitFlash * 0.7;
      }
    }

    // Sync physics debris
    for (let i = this.debris.length - 1; i >= 0; i--) {
      const d = this.debris[i];
      d.age += dt;
      if (d.age >= d.maxAge) {
        this.group.remove(d.mesh);
        this.world.removeRigidBody(d.body);
        this.debris.splice(i, 1);
        continue;
      }
      const t = d.body.translation();
      const q = d.body.rotation();
      d.mesh.position.set(t.x, t.y, t.z);
      d.mesh.quaternion.set(q.x, q.y, q.z, q.w);

      // Shrink gently in final 0.5s
      if (d.age > d.maxAge - 0.5) {
        const k = Math.max(0.05, (d.maxAge - d.age) / 0.5);
        d.mesh.scale.setScalar(d.baseScale * k);
      }
    }
  }

  public clearProps(): void {
    for (const p of this.props) {
      if (!p.destroyed) {
        this.group.remove(p.mesh);
        p.mat.dispose();
        this.world.removeRigidBody(p.body);
      }
    }
    this.props.length = 0;

    for (const d of this.debris) {
      this.group.remove(d.mesh);
      this.world.removeRigidBody(d.body);
    }
    this.debris.length = 0;
  }
}
