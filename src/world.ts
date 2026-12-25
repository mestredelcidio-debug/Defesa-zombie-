import * as THREE from 'three';
import type { BiomeType } from './types';
import {
  createArsenalFloorTexture,
  createAsphaltTexture,
  createChainLinkTexture,
  createConcreteTexture,
  createHazardStripeTexture,
  createSkyDomeMaterial,
  createTerrainTexture,
  createWaterMaterial,
  drawPadCanvas,
  type PadVisualOptions,
} from './textures';

export interface WallAABB {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface GateEntity {
  id: string;
  x: number;
  z: number;
  rotationY: number;
  width: number;
  hp: number;
  maxHp: number;
  level: number;
  broken: boolean;
  group: THREE.Group;
  planks: THREE.Mesh[];
  hitFlash: number;
  spawnDirX: number;
  spawnDirZ: number;
  aabb: WallAABB;
  requiresArsenal?: boolean;
}

export interface FloorPad {
  id: string;
  kind: 'tower' | 'upgrade_tower' | 'gate' | 'bench' | 'heal' | 'unlock_room' | 'arsenal';
  x: number;
  z: number;
  radius: number;
  cost: number;
  label: string;
  progress: number;
  maxed: boolean;
  hidden?: boolean;
  requiresArsenal?: boolean;
  targetIndex: number;
  mesh: THREE.Mesh;
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  lastKey: string;
}

export interface EnvPropTemplates {
  pine: THREE.Object3D;
  rock: THREE.Object3D;
  cactus: THREE.Object3D;
  bench: THREE.Object3D;
}

export const ROOM1_MIN_X = -6.5;
export const ROOM1_MAX_X = 6.5;
export const ROOM1_MIN_Z = -5.5;
export const ROOM1_MAX_Z = 6.5;

export const ROOM2_MIN_X = 6.5;
export const ROOM2_MAX_X = 17.5;
export const ROOM2_MIN_Z = -5.5;
export const ROOM2_MAX_Z = 6.5;

export const ARSENAL_UNLOCK_COST = 60;

export class GameWorld {
  public readonly group = new THREE.Group();
  public readonly walls: WallAABB[] = [];
  public readonly gates: GateEntity[] = [];
  public readonly pads: FloorPad[] = [];
  public readonly towerPositions: Array<{ x: number; z: number; requiresArsenal: boolean }> = [
    { x: -4.2, z: -3.8, requiresArsenal: false },
    { x: 9.0, z: -3.8, requiresArsenal: true },
    { x: 15.0, z: -3.8, requiresArsenal: true },
  ];

  // Dynamic sliding security doors
  public entranceGateClosed = false;
  public arsenalUnlocked = false;
  public readonly entranceGateAABB: WallAABB = { minX: -2.2, maxX: 2.2, minZ: 6.15, maxZ: 6.85 };
  public readonly arsenalDoorAABB: WallAABB = { minX: 6.15, maxX: 6.85, minZ: -1.2, maxZ: 2.6 };

  private entranceDoorPanel!: THREE.Group;
  private entranceBeaconMat!: THREE.MeshStandardMaterial;
  private entranceCloseAnim = 0; // 0 = open, 1 = closed

  private arsenalDoorPanel!: THREE.Group;
  private arsenalBeaconMat!: THREE.MeshStandardMaterial;
  private arsenalVeilMesh!: THREE.Mesh;
  private arsenalOpenAnim = 0; // 0 = locked, 1 = open

  private guideArrows: THREE.Mesh[] = [];
  private arsenalLight!: THREE.PointLight;

  private grassTex: THREE.CanvasTexture;
  private desertTex: THREE.CanvasTexture;
  private terrainMat: THREE.MeshStandardMaterial;
  private waterMat: THREE.ShaderMaterial;
  private skyMat: THREE.ShaderMaterial;
  private grassProps = new THREE.Group();
  private desertProps = new THREE.Group();
  private riverMesh: THREE.Mesh;
  private oasisMesh: THREE.Mesh;
  private currentBiome: BiomeType = 'grass';

  constructor(templates: EnvPropTemplates) {
    this.grassTex = createTerrainTexture('grass');
    this.desertTex = createTerrainTexture('desert');
    this.waterMat = createWaterMaterial();
    this.skyMat = createSkyDomeMaterial();

    // Sky dome
    const sky = new THREE.Mesh(new THREE.SphereGeometry(130, 24, 16), this.skyMat);
    this.group.add(sky);

    // Outer terrain plane
    this.terrainMat = new THREE.MeshStandardMaterial({
      map: this.grassTex,
      roughness: 0.88,
      metalness: 0.0,
    });
    const terrain = new THREE.Mesh(new THREE.PlaneGeometry(180, 180), this.terrainMat);
    terrain.rotation.x = -Math.PI / 2;
    terrain.position.y = -0.03;
    terrain.receiveShadow = true;
    this.group.add(terrain);

    // River (further north so it frames the battlefield nicely)
    this.riverMesh = new THREE.Mesh(new THREE.PlaneGeometry(160, 6.2), this.waterMat);
    this.riverMesh.rotation.x = -Math.PI / 2;
    this.riverMesh.position.set(5, 0.0, -23.5);
    this.group.add(this.riverMesh);

    // Desert oasis pond
    const oasisGeo = new THREE.CircleGeometry(6.5, 24);
    oasisGeo.scale(1.6, 0.85, 1);
    this.oasisMesh = new THREE.Mesh(oasisGeo, this.waterMat);
    this.oasisMesh.rotation.x = -Math.PI / 2;
    this.oasisMesh.position.set(-14, 0.01, -21.0);
    this.oasisMesh.visible = false;
    this.group.add(this.oasisMesh);

    // Escape Street (Asphalt path leading North into Room 1)
    this.buildEscapeStreet();

    // Room 1 Concrete Floor Slab
    const concreteTex = createConcreteTexture();
    const slab1Mat = new THREE.MeshStandardMaterial({
      map: concreteTex,
      roughness: 0.76,
      metalness: 0.04,
    });
    const slab1 = new THREE.Mesh(new THREE.BoxGeometry(13.0, 0.16, 12.0), slab1Mat);
    slab1.position.set(0, -0.08, 0.5);
    slab1.receiveShadow = true;
    this.group.add(slab1);

    // Room 2 Arsenal Tactical Metal Floor Slab
    const arsenalTex = createArsenalFloorTexture();
    const slab2Mat = new THREE.MeshStandardMaterial({
      map: arsenalTex,
      roughness: 0.52,
      metalness: 0.28,
    });
    const slab2 = new THREE.Mesh(new THREE.BoxGeometry(11.0, 0.16, 12.0), slab2Mat);
    slab2.position.set(12.0, -0.08, 0.5);
    slab2.receiveShadow = true;
    this.group.add(slab2);

    // Build all walls, fences, breakable gates, and sliding security doors
    this.buildCompoundWallsAndDoors();

    // Build Arsenal Room interior (Weapon Display Rack + Upgrade Bench + Lighting)
    this.buildArsenalInterior(templates);

    // Build Floor Pads
    this.buildFloorPads();

    // Exterior props for Grass & Desert biomes
    this.buildBiomeProps(templates);
  }

  private buildEscapeStreet(): void {
    const asphaltTex = createAsphaltTexture();
    const roadMat = new THREE.MeshStandardMaterial({
      map: asphaltTex,
      roughness: 0.85,
      metalness: 0.05,
    });
    const road = new THREE.Mesh(new THREE.BoxGeometry(7.8, 0.1, 21.0), roadMat);
    road.position.set(0, -0.05, 17.0);
    road.receiveShadow = true;
    this.group.add(road);

    // Concrete curbs flanking the street
    const curbMat = new THREE.MeshStandardMaterial({ color: 0xb9b6ab, roughness: 0.8 });
    for (const sx of [-4.15, 4.15]) {
      const curb = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.24, 21.0), curbMat);
      curb.position.set(sx, 0.12, 17.0);
      curb.castShadow = true;
      curb.receiveShadow = true;
      this.group.add(curb);
    }

    // Streetlamps along the escape road
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x3b4654, roughness: 0.4, metalness: 0.65 });
    const bulbMat = new THREE.MeshStandardMaterial({
      color: 0xfff0b3,
      emissive: 0xffd25a,
      emissiveIntensity: 1.6,
    });
    for (const [lx, lz] of [
      [-4.6, 10.5],
      [4.6, 10.5],
      [-4.6, 18.5],
      [4.6, 18.5],
    ]) {
      const lampGroup = new THREE.Group();
      lampGroup.position.set(lx, 0, lz);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 3.8, 8), poleMat);
      pole.position.y = 1.9;
      pole.castShadow = true;
      const arm = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.1, 0.1), poleMat);
      arm.position.set(lx < 0 ? 0.5 : -0.5, 3.7, 0);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.16, 0.28), bulbMat);
      head.position.set(lx < 0 ? 0.95 : -0.95, 3.62, 0);
      lampGroup.add(pole, arm, head);
      this.group.add(lampGroup);
    }

    // Glowing green directional chevrons on the street guiding player into Room 1
    const arrowShape = new THREE.Shape();
    arrowShape.moveTo(0, 0.9);
    arrowShape.lineTo(0.85, -0.35);
    arrowShape.lineTo(0.45, -0.35);
    arrowShape.lineTo(0, 0.3);
    arrowShape.lineTo(-0.45, -0.35);
    arrowShape.lineTo(-0.85, -0.35);
    arrowShape.closePath();
    const arrowGeo = new THREE.ShapeGeometry(arrowShape);
    arrowGeo.rotateX(-Math.PI / 2);

    for (const az of [14.2, 11.4, 8.6]) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0x3dff7a,
        transparent: true,
        opacity: 0.78,
        depthWrite: false,
      });
      const m = new THREE.Mesh(arrowGeo, mat);
      m.position.set(0, 0.03, az);
      this.group.add(m);
      this.guideArrows.push(m);
    }
  }

  private buildCompoundWallsAndDoors(): void {
    const wallMat = new THREE.MeshStandardMaterial({ color: 0xc8c2b0, roughness: 0.72, metalness: 0.04 });
    const capMat = new THREE.MeshStandardMaterial({ color: 0x8d97a5, roughness: 0.5, metalness: 0.35 });
    const postMat = new THREE.MeshStandardMaterial({ color: 0x7c8796, roughness: 0.42, metalness: 0.55 });
    const fenceTex = createChainLinkTexture();
    const fenceMat = new THREE.MeshStandardMaterial({
      map: fenceTex,
      transparent: true,
      alphaTest: 0.15,
      side: THREE.DoubleSide,
      roughness: 0.38,
      metalness: 0.5,
    });
    const hazardTex = createHazardStripeTexture();
    const hazardMat = new THREE.MeshStandardMaterial({ map: hazardTex, roughness: 0.6 });

    const addWallSegment = (cx: number, cz: number, sx: number, sz: number, withFence = true) => {
      const h = 0.82;
      const wall = new THREE.Mesh(new THREE.BoxGeometry(sx, h, sz), wallMat);
      wall.position.set(cx, h * 0.5, cz);
      wall.castShadow = true;
      wall.receiveShadow = true;
      this.group.add(wall);

      // Architectural coping cap on top of concrete wall
      const cap = new THREE.Mesh(new THREE.BoxGeometry(sx + 0.08, 0.1, sz + 0.08), capMat);
      cap.position.set(cx, h + 0.05, cz);
      cap.castShadow = true;
      this.group.add(cap);

      if (withFence) {
        const len = Math.max(sx, sz);
        const fenceH = 1.25;
        const fTex = fenceTex.clone();
        fTex.needsUpdate = true;
        fTex.repeat.set(Math.max(1, Math.round(len * 0.9)), 1);
        const fMat = fenceMat.clone();
        fMat.map = fTex;
        const fence = new THREE.Mesh(new THREE.PlaneGeometry(len, fenceH), fMat);
        fence.position.set(cx, h + 0.1 + fenceH * 0.5, cz);
        if (sz > sx) fence.rotation.y = Math.PI * 0.5;
        this.group.add(fence);

        // Reinforced end posts
        const pGeo = new THREE.CylinderGeometry(0.11, 0.12, h + fenceH + 0.25, 8);
        const dx = sx > sz ? sx * 0.5 : 0;
        const dz = sz > sx ? sz * 0.5 : 0;
        for (const s of [-1, 1]) {
          const post = new THREE.Mesh(pGeo, postMat);
          post.position.set(cx + dx * s, (h + fenceH + 0.1) * 0.5, cz + dz * s);
          post.castShadow = true;
          this.group.add(post);
        }
      }

      this.walls.push({
        minX: cx - sx * 0.5,
        maxX: cx + sx * 0.5,
        minZ: cz - sz * 0.5,
        maxZ: cz + sz * 0.5,
      });
    };

    const t = 0.55;

    // --- ROOM 1 (Small Safe Room: x ∈ [-6.5, 6.5], z ∈ [-5.5, 6.5]) ---
    // North wall (gap at x ∈ [-2.1, 2.1] for gate_0)
    addWallSegment(-4.3, -5.5, 4.4, t);
    addWallSegment(4.3, -5.5, 4.4, t);
    // West wall (solid)
    addWallSegment(-6.5, 0.5, t, 12.5);
    // South wall (gap at x ∈ [-2.2, 2.2] for South Entrance Security Gate)
    addWallSegment(-4.35, 6.5, 4.3, t);
    addWallSegment(4.35, 6.5, 4.3, t);

    // East Partition Wall between Room 1 & Room 2 (gap at z ∈ [-1.2, 2.6] for Arsenal Door)
    addWallSegment(6.5, -3.35, t, 4.3);
    addWallSegment(6.5, 4.55, t, 3.9);

    // --- ROOM 2 (Arsenal Room: x ∈ [6.5, 17.5], z ∈ [-5.5, 6.5]) ---
    // North wall (gap at x ∈ [9.9, 14.1] for gate_1)
    addWallSegment(8.2, -5.5, 3.4, t);
    addWallSegment(15.8, -5.5, 3.4, t);
    // South wall (solid)
    addWallSegment(12.0, 6.5, 11.5, t);
    // East wall (gap at z ∈ [-1.4, 2.4] for gate_2)
    addWallSegment(17.5, -3.45, t, 4.1);
    addWallSegment(17.5, 4.45, t, 4.1);

    // Hazard threshold strips at doorways
    const hStrip1 = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 0.65), hazardMat);
    hStrip1.rotation.x = -Math.PI / 2;
    hStrip1.position.set(0, 0.02, 6.5);
    this.group.add(hStrip1);

    const hStrip2 = new THREE.Mesh(new THREE.PlaneGeometry(3.8, 0.65), hazardMat);
    hStrip2.rotation.x = -Math.PI / 2;
    hStrip2.rotation.z = Math.PI * 0.5;
    hStrip2.position.set(6.5, 0.02, 0.7);
    this.group.add(hStrip2);

    // --- SOUTH ENTRANCE SECURITY GATE (Starts OPEN, slams SHUT when player enters Room 1) ---
    const entFrame = new THREE.Group();
    entFrame.position.set(0, 0, 6.5);
    const steelMat = new THREE.MeshStandardMaterial({ color: 0x384657, roughness: 0.4, metalness: 0.65 });
    const entPostL = new THREE.Mesh(new THREE.BoxGeometry(0.32, 2.4, 0.42), steelMat);
    entPostL.position.set(-2.2, 1.2, 0);
    entPostL.castShadow = true;
    const entPostR = new THREE.Mesh(new THREE.BoxGeometry(0.32, 2.4, 0.42), steelMat);
    entPostR.position.set(2.2, 1.2, 0);
    entPostR.castShadow = true;
    const entBeam = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.28, 0.46), steelMat);
    entBeam.position.set(0, 2.38, 0);
    entBeam.castShadow = true;
    this.entranceBeaconMat = new THREE.MeshStandardMaterial({
      color: 0x3dff7a,
      emissive: 0x26e860,
      emissiveIntensity: 1.8,
    });
    const entBeacon = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.18, 0.28), this.entranceBeaconMat);
    entBeacon.position.set(0, 2.6, 0);
    entFrame.add(entPostL, entPostR, entBeam, entBeacon);
    this.group.add(entFrame);

    // Sliding steel door panel (starts slid to the left at x = -4.2, closes to x = 0)
    this.entranceDoorPanel = new THREE.Group();
    const doorSlab = new THREE.Mesh(
      new THREE.BoxGeometry(4.15, 2.1, 0.22),
      new THREE.MeshStandardMaterial({ color: 0x4b5c70, roughness: 0.45, metalness: 0.55 })
    );
    doorSlab.position.y = 1.05;
    doorSlab.castShadow = true;
    doorSlab.receiveShadow = true;
    const doorStripe = new THREE.Mesh(new THREE.BoxGeometry(4.18, 0.34, 0.26), hazardMat);
    doorStripe.position.y = 0.42;
    this.entranceDoorPanel.add(doorSlab, doorStripe);
    this.entranceDoorPanel.position.set(-4.1, 0, 6.5);
    this.group.add(this.entranceDoorPanel);

    // --- EAST ARSENAL LOCKED DOOR (Starts CLOSED, opens when player buys Unlock Pad) ---
    const arsFrame = new THREE.Group();
    arsFrame.position.set(6.5, 0, 0.7);
    const arsPostN = new THREE.Mesh(new THREE.BoxGeometry(0.42, 2.45, 0.32), steelMat);
    arsPostN.position.set(0, 1.22, -1.9);
    arsPostN.castShadow = true;
    const arsPostS = new THREE.Mesh(new THREE.BoxGeometry(0.42, 2.45, 0.32), steelMat);
    arsPostS.position.set(0, 1.22, 1.9);
    arsPostS.castShadow = true;
    const arsBeam = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.3, 4.2), steelMat);
    arsBeam.position.set(0, 2.4, 0);
    arsBeam.castShadow = true;
    this.arsenalBeaconMat = new THREE.MeshStandardMaterial({
      color: 0xffc82e,
      emissive: 0xff9f1a,
      emissiveIntensity: 1.8,
    });
    const arsBeacon = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.2, 1.5), this.arsenalBeaconMat);
    arsBeacon.position.set(0, 2.62, 0);
    arsFrame.add(arsPostN, arsPostS, arsBeam, arsBeacon);
    this.group.add(arsFrame);

    // Locked steel door panel in East doorway
    this.arsenalDoorPanel = new THREE.Group();
    const arsSlab = new THREE.Mesh(
      new THREE.BoxGeometry(0.24, 2.15, 3.65),
      new THREE.MeshStandardMaterial({ color: 0x2f435a, roughness: 0.4, metalness: 0.6 })
    );
    arsSlab.position.y = 1.075;
    arsSlab.castShadow = true;
    const arsStripe = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.38, 3.68), hazardMat);
    arsStripe.position.y = 1.05;
    this.arsenalDoorPanel.add(arsSlab, arsStripe);
    this.arsenalDoorPanel.position.set(6.5, 0, 0.7);
    this.group.add(this.arsenalDoorPanel);

    // Subtle dark locked veil over Room 2 until unlocked
    this.arsenalVeilMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(10.6, 11.6),
      new THREE.MeshBasicMaterial({
        color: 0x0b1626,
        transparent: true,
        opacity: 0.38,
        depthWrite: false,
      })
    );
    this.arsenalVeilMesh.rotation.x = -Math.PI / 2;
    this.arsenalVeilMesh.position.set(12.0, 0.05, 0.5);
    this.group.add(this.arsenalVeilMesh);

    // --- 3 BREAKABLE DEFENSE GATES ---
    this.createGate('gate_north_1', 0, -5.5, 0, 4.2, 0, -1, false);
    this.createGate('gate_north_2', 12.0, -5.5, 0, 4.2, 0, -1, true);
    this.createGate('gate_east_2', 17.5, 0.5, Math.PI * 0.5, 3.8, 1, 0, true);
  }

  private buildArsenalInterior(templates: EnvPropTemplates): void {
    // 1. Tactical Weapon Rack / Terminal in Room 2 (x = 11.8, z = 5.1)
    const rack = new THREE.Group();
    rack.position.set(11.8, 0, 5.15);

    const baseMat = new THREE.MeshStandardMaterial({ color: 0x223244, roughness: 0.42, metalness: 0.58 });
    const trimMat = new THREE.MeshStandardMaterial({ color: 0x38b6ff, emissive: 0x1688e0, emissiveIntensity: 1.4 });
    const table = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.88, 1.15), baseMat);
    table.position.y = 0.44;
    table.castShadow = true;
    table.receiveShadow = true;

    const neonBar = new THREE.Mesh(new THREE.BoxGeometry(3.1, 0.1, 1.05), trimMat);
    neonBar.position.set(0, 0.91, 0);

    // Stylized weapon silhouettes displayed flat/angled on top of the Arsenal counter
    const gunBodyMat = new THREE.MeshStandardMaterial({ color: 0xffa824, roughness: 0.32, metalness: 0.45 });
    const gunBarrelMat = new THREE.MeshStandardMaterial({ color: 0x1e2633, roughness: 0.28, metalness: 0.72 });
    for (const [gx, gz] of [
      [-0.78, -0.1],
      [0.78, -0.1],
    ]) {
      const gBody = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.16, 0.24), gunBodyMat);
      gBody.position.set(gx, 1.06, gz);
      gBody.castShadow = true;
      const gBarrel = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.1, 0.1), gunBarrelMat);
      gBarrel.position.set(gx + 0.62, 1.06, gz - 0.04);
      rack.add(gBody, gBarrel);
    }

    rack.add(table, neonBar);
    this.group.add(rack);
    this.walls.push({ minX: 10.1, maxX: 13.5, minZ: 4.5, maxZ: 5.8 });

    // 2. Upgrade Bench in Room 2 south-east corner
    const bench = templates.bench.clone(true);
    bench.position.set(15.2, 0, 5.1);
    bench.rotation.y = Math.PI;
    bench.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    this.group.add(bench);
    this.walls.push({ minX: 13.8, maxX: 16.6, minZ: 4.4, maxZ: 5.9 });

    // 3. Dedicated Arsenal Room atmospheric accent light (kept visible=true, intensity toggled)
    this.arsenalLight = new THREE.PointLight(0x4fd2ff, 0, 14, 1.6);
    this.arsenalLight.position.set(12.0, 3.4, 2.2);
    this.group.add(this.arsenalLight);
  }

  private createGate(
    id: string,
    x: number,
    z: number,
    rotY: number,
    width: number,
    spawnDirX: number,
    spawnDirZ: number,
    requiresArsenal: boolean
  ): void {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY;

    const frameMat = new THREE.MeshStandardMaterial({ color: 0x9e4b12, roughness: 0.55 });
    const plankMat = new THREE.MeshStandardMaterial({ color: 0xf28d1e, roughness: 0.5 });

    const postGeo = new THREE.BoxGeometry(0.26, 2.1, 0.3);
    const pL = new THREE.Mesh(postGeo, frameMat);
    pL.position.set(-width * 0.5 + 0.13, 1.05, 0);
    pL.castShadow = true;
    const pR = new THREE.Mesh(postGeo, frameMat);
    pR.position.set(width * 0.5 - 0.13, 1.05, 0);
    pR.castShadow = true;
    const topBeam = new THREE.Mesh(new THREE.BoxGeometry(width, 0.24, 0.3), frameMat);
    topBeam.position.set(0, 2.02, 0);
    topBeam.castShadow = true;
    g.add(pL, pR, topBeam);

    const planks: THREE.Mesh[] = [];
    for (const py of [0.46, 0.96, 1.46]) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(width - 0.32, 0.32, 0.18), plankMat.clone());
      plank.position.set(0, py, 0);
      plank.castShadow = true;
      plank.receiveShadow = true;
      g.add(plank);
      planks.push(plank);
    }

    this.group.add(g);

    const isHorizontal = Math.abs(rotY) < 0.2;
    const halfX = isHorizontal ? width * 0.5 : 0.35;
    const halfZ = isHorizontal ? 0.35 : width * 0.5;

    this.gates.push({
      id,
      x,
      z,
      rotationY: rotY,
      width,
      hp: 180,
      maxHp: 180,
      level: 1,
      broken: false,
      group: g,
      planks,
      hitFlash: 0,
      spawnDirX,
      spawnDirZ,
      requiresArsenal,
      aabb: {
        minX: x - halfX,
        maxX: x + halfX,
        minZ: z - halfZ,
        maxZ: z + halfZ,
      },
    });
  }

  private buildFloorPads(): void {
    // 1. Unlock Arsenal Room Pad (inside Room 1, right next to the locked East door!)
    this.createPad({
      id: 'pad_unlock_arsenal',
      kind: 'unlock_room',
      x: 4.5,
      z: 0.7,
      radius: 1.55,
      cost: ARSENAL_UNLOCK_COST,
      label: 'ARSENAL',
      targetIndex: -1,
      requiresArsenal: false,
    });

    // 2. Sentry Tower Pads
    const towerCosts = [45, 65, 95];
    this.towerPositions.forEach((pos, idx) => {
      this.createPad({
        id: `pad_tower_${idx}`,
        kind: 'tower',
        x: pos.x,
        z: pos.z + 1.55,
        radius: 1.38,
        cost: towerCosts[idx],
        label: 'Torre',
        targetIndex: idx,
        requiresArsenal: pos.requiresArsenal,
      });
    });

    // 3. Gate Repair / Fortify Pads
    const gatePadCoords = [
      { x: 0, z: -3.7, requiresArsenal: false },
      { x: 12.0, z: -3.7, requiresArsenal: true },
      { x: 15.8, z: 0.5, requiresArsenal: true },
    ];
    gatePadCoords.forEach((p, idx) => {
      this.createPad({
        id: `pad_gate_${idx}`,
        kind: 'gate',
        x: p.x,
        z: p.z,
        radius: 1.32,
        cost: 35,
        label: 'Portão',
        targetIndex: idx,
        requiresArsenal: p.requiresArsenal,
      });
    });

    // 4. Arsenal Weapon Shop Pad (inside Room 2)
    this.createPad({
      id: 'pad_arsenal',
      kind: 'arsenal',
      x: 11.8,
      z: 3.1,
      radius: 1.6,
      cost: 0,
      label: 'ARSENAL',
      targetIndex: -1,
      requiresArsenal: true,
    });

    // 5. Upgrade Bench Pad (inside Room 2)
    this.createPad({
      id: 'pad_bench',
      kind: 'bench',
      x: 15.2,
      z: 3.1,
      radius: 1.5,
      cost: 0,
      label: 'MELHORAR',
      targetIndex: -1,
      requiresArsenal: true,
    });

    // 6. Medkit Heal Pad (inside Room 2)
    this.createPad({
      id: 'pad_heal',
      kind: 'heal',
      x: 8.6,
      z: 4.5,
      radius: 1.38,
      cost: 25,
      label: 'Curar',
      targetIndex: -1,
      requiresArsenal: true,
    });
  }

  private createPad(cfg: {
    id: string;
    kind: FloorPad['kind'];
    x: number;
    z: number;
    radius: number;
    cost: number;
    label: string;
    targetIndex: number;
    requiresArsenal: boolean;
  }): void {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    const size = cfg.radius * 1.85;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(cfg.x, 0.03, cfg.z);
    this.group.add(mesh);

    const pad: FloorPad = {
      id: cfg.id,
      kind: cfg.kind,
      x: cfg.x,
      z: cfg.z,
      radius: cfg.radius,
      cost: cfg.cost,
      label: cfg.label,
      progress: 0,
      maxed: false,
      hidden: false,
      requiresArsenal: cfg.requiresArsenal,
      targetIndex: cfg.targetIndex,
      mesh,
      canvas,
      texture,
      lastKey: '',
    };
    this.refreshPadVisual(pad, false);
    this.pads.push(pad);
  }

  public refreshPadVisual(pad: FloorPad, affordable: boolean): void {
    pad.mesh.visible = !pad.hidden;
    if (pad.hidden) return;
    const progBucket = Math.round(pad.progress * 20);
    const key = `${pad.kind}|${pad.label}|${pad.cost}|${progBucket}|${affordable}|${pad.maxed}`;
    if (key === pad.lastKey) return;
    pad.lastKey = key;

    const opts: PadVisualOptions = {
      kind: pad.kind,
      label: pad.label,
      cost: pad.cost,
      progress: pad.progress,
      affordable,
      maxed: pad.maxed,
    };
    drawPadCanvas(pad.canvas, opts);
    pad.texture.needsUpdate = true;
  }

  public closeEntranceGate(): void {
    if (this.entranceGateClosed) return;
    this.entranceGateClosed = true;
    this.entranceBeaconMat.color.setHex(0xff5245);
    this.entranceBeaconMat.emissive.setHex(0xe8241a);
    for (const a of this.guideArrows) a.visible = false;
  }

  public unlockArsenalRoom(): void {
    if (this.arsenalUnlocked) return;
    this.arsenalUnlocked = true;
    this.arsenalBeaconMat.color.setHex(0x3dff7a);
    this.arsenalBeaconMat.emissive.setHex(0x26e860);
    this.arsenalVeilMesh.visible = false;
    this.arsenalLight.intensity = 10.0;
    const unlockPad = this.pads.find((p) => p.id === 'pad_unlock_arsenal');
    if (unlockPad) {
      unlockPad.hidden = true;
      unlockPad.mesh.visible = false;
    }
  }

  private buildBiomeProps(templates: EnvPropTemplates): void {
    const treeCoords: Array<[number, number, number]> = [
      [-13, -12, 1.15],
      [-9, -15, 0.95],
      [6, -14, 1.1],
      [18, -13, 1.25],
      [23, -8, 1.15],
      [-14, -2, 1.1],
      [-15, 7, 1.3],
      [-11, 14, 1.05],
      [-10, 21, 1.15],
      [10, 13, 1.1],
      [12, 20, 1.2],
      [23, 2, 1.2],
      [22, 10, 1.15],
      [-7, -29, 1.25],
      [6, -30, 1.3],
      [19, -28, 1.1],
    ];

    const rockCoords: Array<[number, number, number]> = [
      [-11, -8, 0.9],
      [15, -10, 1.1],
      [-11, 4, 1.2],
      [21, 6, 1.0],
      [2, -16.5, 0.85],
      [-7, 15, 0.95],
      [8, 16, 1.1],
    ];

    for (const [x, z, s] of treeCoords) {
      const pine = templates.pine.clone(true);
      pine.position.set(x, 0, z);
      pine.scale.setScalar(s);
      pine.rotation.y = (x * 1.7 + z) % 6.28;
      pine.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.grassProps.add(pine);

      const cactus = templates.cactus.clone(true);
      cactus.position.set(x, 0, z);
      cactus.scale.setScalar(s * 0.95);
      cactus.rotation.y = (x * 2.1 + z) % 6.28;
      cactus.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.desertProps.add(cactus);
    }

    for (const [x, z, s] of rockCoords) {
      const r1 = templates.rock.clone(true);
      r1.position.set(x, 0, z);
      r1.scale.setScalar(s);
      r1.rotation.y = x + z;
      r1.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.grassProps.add(r1);

      const r2 = templates.rock.clone(true);
      r2.position.set(x, 0, z);
      r2.scale.setScalar(s * 1.1);
      r2.rotation.y = x - z;
      r2.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.desertProps.add(r2);
    }

    this.desertProps.visible = false;
    this.group.add(this.grassProps, this.desertProps);
  }

  public setBiome(biome: BiomeType, sceneFog: THREE.Fog): void {
    if (this.currentBiome === biome) return;
    this.currentBiome = biome;
    const isDesert = biome === 'desert';
    this.terrainMat.map = isDesert ? this.desertTex : this.grassTex;
    this.terrainMat.needsUpdate = true;
    this.grassProps.visible = !isDesert;
    this.desertProps.visible = isDesert;
    this.riverMesh.visible = !isDesert;
    this.oasisMesh.visible = isDesert;

    if (isDesert) {
      this.skyMat.uniforms.uZenith.value.set('#4aaef0');
      this.skyMat.uniforms.uHorizon.value.set('#ffe4a8');
      this.skyMat.uniforms.uGround.value.set('#e5c973');
      sceneFog.color.set('#f5e2b5');
    } else {
      this.skyMat.uniforms.uZenith.value.set('#2d8fd8');
      this.skyMat.uniforms.uHorizon.value.set('#bfe9ff');
      this.skyMat.uniforms.uGround.value.set('#73cc33');
      sceneFog.color.set('#bfe9ff');
    }
  }

  public update(dt: number, elapsed: number): void {
    this.waterMat.uniforms.uTime.value = elapsed;

    // Animate South Entrance Gate sliding shut
    const targetClose = this.entranceGateClosed ? 1 : 0;
    this.entranceCloseAnim += (targetClose - this.entranceCloseAnim) * Math.min(1, dt * 11);
    this.entranceDoorPanel.position.x = THREE.MathUtils.lerp(-4.15, 0, this.entranceCloseAnim);

    // Animate East Arsenal Door sliding open (slides down/north into wall pocket)
    const targetOpen = this.arsenalUnlocked ? 1 : 0;
    this.arsenalOpenAnim += (targetOpen - this.arsenalOpenAnim) * Math.min(1, dt * 8);
    this.arsenalDoorPanel.position.z = THREE.MathUtils.lerp(0.7, -3.15, this.arsenalOpenAnim);

    // Pulse directional street arrows during Phase 1
    if (!this.entranceGateClosed) {
      this.guideArrows.forEach((m, idx) => {
        m.visible = true;
        const mat = m.material as THREE.MeshBasicMaterial;
        mat.opacity = 0.45 + 0.45 * Math.sin(elapsed * 6 - idx * 1.1);
      });
    }

    for (const gate of this.gates) {
      if (gate.hitFlash > 0) {
        gate.hitFlash = Math.max(0, gate.hitFlash - dt * 5);
        for (const plank of gate.planks) {
          const mat = plank.material as THREE.MeshStandardMaterial;
          mat.emissive.setHex(0xffffff);
          mat.emissiveIntensity = gate.hitFlash * 0.65;
        }
      }
      const ratio = gate.hp / gate.maxHp;
      gate.planks[0].visible = !gate.broken && ratio > 0;
      gate.planks[1].visible = !gate.broken && ratio > 0.34;
      gate.planks[2].visible = !gate.broken && ratio > 0.67;
    }
  }

  public resolveCircleCollisions(
    x: number,
    z: number,
    radius: number,
    includeIntactGates: boolean
  ): { x: number; z: number } {
    let rx = x;
    let rz = z;

    const pushOut = (box: WallAABB) => {
      const closestX = Math.max(box.minX, Math.min(rx, box.maxX));
      const closestZ = Math.max(box.minZ, Math.min(rz, box.maxZ));
      const dx = rx - closestX;
      const dz = rz - closestZ;
      const distSq = dx * dx + dz * dz;
      if (distSq < radius * radius) {
        const dist = Math.sqrt(distSq);
        if (dist > 0.0001) {
          const push = radius - dist;
          rx += (dx / dist) * push;
          rz += (dz / dist) * push;
        } else {
          const dLeft = Math.abs(rx - box.minX);
          const dRight = Math.abs(box.maxX - rx);
          const dTop = Math.abs(rz - box.minZ);
          const dBot = Math.abs(box.maxZ - rz);
          const m = Math.min(dLeft, dRight, dTop, dBot);
          if (m === dLeft) rx = box.minX - radius;
          else if (m === dRight) rx = box.maxX + radius;
          else if (m === dTop) rz = box.minZ - radius;
          else rz = box.maxZ + radius;
        }
      }
    };

    for (const w of this.walls) pushOut(w);
    if (this.entranceGateClosed) pushOut(this.entranceGateAABB);
    if (!this.arsenalUnlocked) pushOut(this.arsenalDoorAABB);

    if (includeIntactGates) {
      for (const g of this.gates) {
        if (!g.broken) pushOut(g.aabb);
      }
    }
    return { x: rx, z: rz };
  }

  public isInsideActiveCompound(x: number, z: number): boolean {
    const inRoom1 =
      x > ROOM1_MIN_X + 0.4 && x < ROOM1_MAX_X - 0.4 && z > ROOM1_MIN_Z + 0.4 && z < ROOM1_MAX_Z - 0.4;
    if (inRoom1) return true;
    if (this.arsenalUnlocked) {
      const inRoom2 =
        x > ROOM2_MIN_X - 0.3 && x < ROOM2_MAX_X - 0.4 && z > ROOM2_MIN_Z + 0.4 && z < ROOM2_MAX_Z - 0.4;
      if (inRoom2) return true;
    }
    return false;
  }

  public resetWorld(): void {
    this.entranceGateClosed = false;
    this.entranceCloseAnim = 0;
    this.entranceDoorPanel.position.x = -4.15;
    this.entranceBeaconMat.color.setHex(0x3dff7a);
    this.entranceBeaconMat.emissive.setHex(0x26e860);
    for (const a of this.guideArrows) a.visible = true;

    this.arsenalUnlocked = false;
    this.arsenalOpenAnim = 0;
    this.arsenalDoorPanel.position.z = 0.7;
    this.arsenalBeaconMat.color.setHex(0xffc82e);
    this.arsenalBeaconMat.emissive.setHex(0xff9f1a);
    this.arsenalVeilMesh.visible = true;
    this.arsenalLight.intensity = 0;

    const unlockPad = this.pads.find((p) => p.id === 'pad_unlock_arsenal');
    if (unlockPad) {
      unlockPad.hidden = false;
      unlockPad.mesh.visible = true;
      unlockPad.progress = 0;
      unlockPad.lastKey = '';
    }

    for (const g of this.gates) {
      g.level = 1;
      g.maxHp = 180;
      g.hp = 180;
      g.broken = false;
      g.hitFlash = 0;
    }
  }
}
