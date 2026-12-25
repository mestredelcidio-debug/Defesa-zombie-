import * as THREE from 'three';

export function createConcreteTexture(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = '#d8d2c0';
  ctx.fillRect(0, 0, size, size);

  // Subtle tile shading variation
  const tiles = 4;
  const step = size / tiles;
  for (let ty = 0; ty < tiles; ty++) {
    for (let tx = 0; tx < tiles; tx++) {
      const shade = ((tx * 7 + ty * 13) % 3 - 1) * 5;
      ctx.fillStyle = `rgb(${216 + shade}, ${210 + shade}, ${192 + shade})`;
      ctx.fillRect(tx * step + 2, ty * step + 2, step - 4, step - 4);
      // Subtle inner highlight bevel
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.lineWidth = 2;
      ctx.strokeRect(tx * step + 4, ty * step + 4, step - 8, step - 8);
    }
  }

  // Fine aggregate concrete speckle
  for (let i = 0; i < 2600; i++) {
    const x = (((Math.sin(i * 12.9898) * 43758.5453) % 1) + 1) % 1 * size;
    const y = (((Math.sin(i * 78.233) * 43758.5453) % 1) + 1) % 1 * size;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.16)' : 'rgba(98,92,78,0.13)';
    ctx.fillRect(x, y, 3, 3);
  }

  // Expansion joint grid lines
  ctx.strokeStyle = 'rgba(98, 92, 76, 0.36)';
  ctx.lineWidth = 3;
  for (let i = 0; i <= tiles; i++) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, size);
    ctx.moveTo(0, p);
    ctx.lineTo(size, p);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3.2, 3.0);
  return tex;
}

export function createArsenalFloorTexture(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = '#364659';
  ctx.fillRect(0, 0, size, size);

  const tiles = 4;
  const step = size / tiles;
  for (let ty = 0; ty < tiles; ty++) {
    for (let tx = 0; tx < tiles; tx++) {
      const alt = (tx + ty) % 2 === 0;
      ctx.fillStyle = alt ? '#3d4f64' : '#334254';
      ctx.fillRect(tx * step + 3, ty * step + 3, step - 6, step - 6);

      // Tactical diamond-plate dots
      ctx.fillStyle = 'rgba(130, 185, 235, 0.16)';
      for (let dy = 18; dy < step - 12; dy += 26) {
        for (let dx = 18; dx < step - 12; dx += 26) {
          ctx.fillRect(tx * step + dx, ty * step + dy, 6, 3);
        }
      }
      // Corner rivets
      ctx.fillStyle = 'rgba(180, 215, 250, 0.25)';
      ctx.fillRect(tx * step + 8, ty * step + 8, 5, 5);
      ctx.fillRect((tx + 1) * step - 13, ty * step + 8, 5, 5);
      ctx.fillRect(tx * step + 8, (ty + 1) * step - 13, 5, 5);
      ctx.fillRect((tx + 1) * step - 13, (ty + 1) * step - 13, 5, 5);
    }
  }

  // Metallic panel seam lines
  ctx.strokeStyle = 'rgba(18, 28, 40, 0.65)';
  ctx.lineWidth = 4;
  for (let i = 0; i <= tiles; i++) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, size);
    ctx.moveTo(0, p);
    ctx.lineTo(size, p);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2.8, 3.0);
  return tex;
}

export function createAsphaltTexture(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = '#4c525c';
  ctx.fillRect(0, 0, size, size);

  // Asphalt grit
  for (let i = 0; i < 3200; i++) {
    const x = (((Math.sin(i * 17.31) * 43758.5453) % 1) + 1) % 1 * size;
    const y = (((Math.sin(i * 67.19) * 43758.5453) % 1) + 1) % 1 * size;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.08)' : 'rgba(15,18,24,0.16)';
    ctx.fillRect(x, y, 3, 3);
  }

  // Side white edge lines
  ctx.fillStyle = 'rgba(235, 240, 245, 0.72)';
  ctx.fillRect(22, 0, 12, size);
  ctx.fillRect(size - 34, 0, 12, size);

  // Center yellow dashed line
  ctx.fillStyle = '#f2c12e';
  for (let y = 24; y < size; y += 128) {
    ctx.fillRect(size * 0.5 - 8, y, 16, 72);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 2.4);
  return tex;
}

export function createCrateTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = '#b87638';
  ctx.fillRect(0, 0, size, size);

  // Horizontal planks
  ctx.strokeStyle = '#6e4118';
  ctx.lineWidth = 5;
  for (let y = 42; y < size; y += 42) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
  }

  // Diagonal brace
  ctx.fillStyle = '#cf8c46';
  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.rotate(Math.PI / 4);
  ctx.fillRect(-size * 0.55, -18, size * 1.1, 36);
  ctx.strokeRect(-size * 0.55, -18, size * 1.1, 36);
  ctx.restore();

  // Outer frame border
  ctx.fillStyle = '#d99850';
  const b = 26;
  ctx.fillRect(0, 0, size, b);
  ctx.fillRect(0, size - b, size, b);
  ctx.fillRect(0, 0, b, size);
  ctx.fillRect(size - b, 0, b, size);

  ctx.strokeStyle = '#5a3210';
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, size - 6, size - 6);
  ctx.strokeRect(b, b, size - b * 2, size - b * 2);

  // Corner nails
  ctx.fillStyle = '#38404a';
  for (const [nx, ny] of [
    [13, 13],
    [size - 13, 13],
    [13, size - 13],
    [size - 13, size - 13],
  ]) {
    ctx.beginPath();
    ctx.arc(nx, ny, 5, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createBarrelTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = '#d92b2b';
  ctx.fillRect(0, 0, size, size);

  // Darker metal bands
  ctx.fillStyle = '#8a1a1a';
  ctx.fillRect(0, 20, size, 16);
  ctx.fillRect(0, size - 36, size, 16);

  // Yellow hazard stripe band in center
  ctx.fillStyle = '#ffd230';
  ctx.fillRect(0, size * 0.38, size, size * 0.24);
  ctx.fillStyle = '#1b1f26';
  for (let x = -size; x < size * 2; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, size * 0.38);
    ctx.lineTo(x + 20, size * 0.38);
    ctx.lineTo(x + 4, size * 0.62);
    ctx.lineTo(x - 16, size * 0.62);
    ctx.closePath();
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createTerrainTexture(biome: 'grass' | 'desert'): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  if (biome === 'grass') {
    ctx.fillStyle = '#73cc33';
    ctx.fillRect(0, 0, size, size);
    // Soft sun-dappled patches
    for (let i = 0; i < 48; i++) {
      const x = (((Math.sin(i * 45.164) * 43758.5453) % 1) + 1) % 1 * size;
      const y = (((Math.sin(i * 93.712) * 43758.5453) % 1) + 1) % 1 * size;
      const r = 24 + (i % 5) * 14;
      ctx.fillStyle = i % 2 === 0 ? 'rgba(148, 228, 72, 0.32)' : 'rgba(82, 168, 30, 0.24)';
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    // Stylized grass blades
    ctx.strokeStyle = 'rgba(64, 148, 24, 0.45)';
    ctx.lineWidth = 2.5;
    for (let i = 0; i < 180; i++) {
      const x = (((Math.sin(i * 19.31) * 43758.5453) % 1) + 1) % 1 * size;
      const y = (((Math.sin(i * 63.17) * 43758.5453) % 1) + 1) % 1 * size;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - 4, y - 9);
      ctx.moveTo(x, y);
      ctx.lineTo(x + 4, y - 8);
      ctx.stroke();
    }
  } else {
    ctx.fillStyle = '#e5c973';
    ctx.fillRect(0, 0, size, size);
    for (let y = 0; y < size; y += 32) {
      ctx.fillStyle = 'rgba(208, 172, 88, 0.26)';
      ctx.beginPath();
      ctx.ellipse(size * 0.5, y, size * 0.6, 8, 0.08, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 180; i++) {
      const x = (((Math.sin(i * 29.31) * 43758.5453) % 1) + 1) % 1 * size;
      const y = (((Math.sin(i * 81.17) * 43758.5453) % 1) + 1) % 1 * size;
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255, 244, 198, 0.35)' : 'rgba(182, 146, 72, 0.25)';
      ctx.fillRect(x, y, 4, 4);
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(12, 12);
  return tex;
}

export function createChainLinkTexture(): THREE.CanvasTexture {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(225, 232, 240, 0.92)';
  ctx.lineWidth = 4;
  const step = 32;
  for (let i = -size; i <= size * 2; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + size, size);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(i, size);
    ctx.lineTo(i + size, 0);
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(205, 215, 226, 0.95)';
  ctx.fillRect(0, 0, size, 6);
  ctx.fillRect(0, size - 6, size, 6);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function createHazardStripeTexture(): THREE.CanvasTexture {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f5be18';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#1b2028';
  for (let i = -size; i < size * 2; i += 32) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + 16, 0);
    ctx.lineTo(i + 16 - size, size);
    ctx.lineTo(i - size, size);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export interface PadVisualOptions {
  kind: 'tower' | 'upgrade_tower' | 'gate' | 'bench' | 'heal' | 'unlock_room' | 'arsenal';
  label: string;
  cost: number;
  progress: number; // 0..1
  affordable: boolean;
  maxed?: boolean;
}

export function drawPadCanvas(canvas: HTMLCanvasElement, opts: PadVisualOptions): void {
  const ctx = canvas.getContext('2d')!;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const isGreen = opts.kind === 'bench' || opts.kind === 'heal';
  const isCyan = opts.kind === 'arsenal';
  const isGold = opts.kind === 'unlock_room';

  const borderCol = opts.maxed
    ? '#9fb0c7'
    : isGold
      ? opts.affordable
        ? '#ffe047'
        : 'rgba(255, 224, 71, 0.7)'
      : isCyan
        ? '#3cd4ff'
        : isGreen
          ? '#44e85c'
          : opts.affordable
            ? '#ffffff'
            : 'rgba(255, 255, 255, 0.65)';

  const pad = 12;
  const r = 34;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(pad, pad, w - pad * 2, h - pad * 2, r);
  ctx.fillStyle = isGold
    ? 'rgba(255, 196, 28, 0.28)'
    : isCyan
      ? 'rgba(38, 186, 255, 0.28)'
      : isGreen
        ? 'rgba(42, 185, 68, 0.26)'
        : 'rgba(255, 255, 255, 0.22)';
  ctx.fill();

  if (opts.progress > 0.01 && !opts.maxed) {
    ctx.save();
    ctx.clip();
    const fillH = (h - pad * 2) * Math.min(1, opts.progress);
    ctx.fillStyle = isCyan
      ? 'rgba(60, 212, 255, 0.55)'
      : isGreen
        ? 'rgba(68, 232, 92, 0.55)'
        : 'rgba(255, 214, 54, 0.62)';
    ctx.fillRect(pad, h - pad - fillH, w - pad * 2, fillH);
    ctx.restore();
  }

  ctx.lineWidth = 12;
  ctx.strokeStyle = borderCol;
  ctx.stroke();
  ctx.restore();

  const cx = w * 0.5;
  if (opts.kind === 'tower') {
    ctx.save();
    ctx.fillStyle = '#4c8055';
    ctx.strokeStyle = '#18241c';
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.roundRect(cx - 54, 108, 108, 42, 20);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, 88, 38, Math.PI, 0);
    ctx.lineTo(cx + 46, 98);
    ctx.lineTo(cx - 46, 98);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  } else if (opts.kind === 'heal') {
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#1d2b3a';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 42, 46, 84, 72, 14);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#e82e3c';
    ctx.fillRect(cx - 10, 58, 20, 48);
    ctx.fillRect(cx - 24, 72, 48, 20);
  } else if (opts.kind === 'gate') {
    ctx.fillStyle = '#f08c1c';
    ctx.strokeStyle = '#24180d';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 46, 52, 92, 62, 10);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = '#24180d';
    ctx.beginPath();
    ctx.moveTo(cx - 46, 74);
    ctx.lineTo(cx + 46, 74);
    ctx.moveTo(cx - 46, 94);
    ctx.lineTo(cx + 46, 94);
    ctx.stroke();
  } else if (opts.kind === 'upgrade_tower') {
    ctx.fillStyle = '#33b5ff';
    ctx.strokeStyle = '#10243b';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(cx, 44);
    ctx.lineTo(cx + 42, 92);
    ctx.lineTo(cx + 18, 92);
    ctx.lineTo(cx + 18, 126);
    ctx.lineTo(cx - 18, 126);
    ctx.lineTo(cx - 18, 92);
    ctx.lineTo(cx - 42, 92);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (opts.kind === 'unlock_room') {
    // Padlock + door icon
    ctx.strokeStyle = '#141c28';
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(cx, 66, 22, Math.PI, 0);
    ctx.strokeStyle = '#ffd83b';
    ctx.lineWidth = 10;
    ctx.stroke();
    ctx.fillStyle = '#ffbd2e';
    ctx.strokeStyle = '#141c28';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 34, 68, 68, 52, 10);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#141c28';
    ctx.beginPath();
    ctx.arc(cx, 91, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(cx - 4, 94, 8, 14);
  } else if (opts.kind === 'arsenal') {
    // Stylized gun silhouette
    ctx.fillStyle = '#4ad4ff';
    ctx.strokeStyle = '#0d2238';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 56, 68, 98, 26, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillRect(cx - 34, 92, 18, 28);
    ctx.strokeRect(cx - 34, 92, 18, 28);
    ctx.fillStyle = '#ffe047';
    ctx.fillRect(cx + 38, 74, 22, 14);
    ctx.strokeRect(cx + 38, 74, 22, 14);
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 34px LilitaOne, sans-serif';
  ctx.lineWidth = 7;
  ctx.strokeStyle = '#141c28';

  if (opts.kind === 'bench' || opts.kind === 'arsenal') {
    ctx.font = 'bold 38px LilitaOne, sans-serif';
    const yPos = opts.kind === 'arsenal' ? 172 : h * 0.5;
    ctx.strokeText(opts.label, cx, yPos);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(opts.label, cx, yPos);
    return;
  }

  if (opts.maxed) {
    ctx.strokeText('MÁX', cx, 198);
    ctx.fillStyle = '#d4e2f4';
    ctx.fillText('MÁX', cx, 198);
    return;
  }

  const yCost = 198;
  ctx.beginPath();
  ctx.arc(cx - 40, yCost, 17, 0, Math.PI * 2);
  ctx.fillStyle = '#ffd633';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#8f5900';
  ctx.stroke();

  ctx.font = 'bold 38px LilitaOne, sans-serif';
  ctx.lineWidth = 7;
  ctx.strokeStyle = '#141c28';
  const txt = `${opts.cost}`;
  ctx.strokeText(txt, cx + 16, yCost + 2);
  ctx.fillStyle = opts.affordable ? '#ffffff' : '#ffb8b8';
  ctx.fillText(txt, cx + 16, yCost + 2);

  if (opts.label) {
    ctx.font = 'bold 22px VarelaRound, sans-serif';
    ctx.lineWidth = 5;
    ctx.strokeText(opts.label, cx, 150);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(opts.label, cx, 150);
  }
}

export function createContactShadowMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    uniforms: { uOpacity: { value: 0.46 } },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uOpacity;
      varying vec2 vUv;
      void main() {
        float d = length(vUv - 0.5) * 2.0;
        float alpha = (1.0 - smoothstep(0.18, 1.0, d)) * uOpacity;
        gl_FragColor = vec4(0.04, 0.06, 0.10, alpha);
      }
    `,
  });
}

export function createWaterMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uDeep: { value: new THREE.Color('#1c9ee0') },
      uShallow: { value: new THREE.Color('#5ce1ff') },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uDeep;
      uniform vec3 uShallow;
      varying vec2 vUv;
      void main() {
        float w1 = sin(vUv.x * 26.0 + uTime * 2.2 + sin(vUv.y * 8.0)) * 0.5 + 0.5;
        float w2 = sin(vUv.x * 14.0 - uTime * 1.4 + vUv.y * 12.0) * 0.5 + 0.5;
        float foam = smoothstep(0.78, 0.96, w1 * 0.6 + w2 * 0.4);
        float edge = smoothstep(0.35, 0.5, abs(vUv.y - 0.5));
        vec3 col = mix(uDeep, uShallow, foam * 0.45 + edge * 0.35);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}

export function createSkyDomeMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: new THREE.Color('#2d8fd8') },
      uHorizon: { value: new THREE.Color('#bfe9ff') },
      uGround: { value: new THREE.Color('#73cc33') },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      varying vec3 vDir;
      void main() {
        float h = clamp(vDir.y, -1.0, 1.0);
        vec3 col = h >= 0.0
          ? mix(uHorizon, uZenith, pow(max(h, 0.0001), 0.6))
          : mix(uHorizon, uGround, pow(max(-h, 0.0001), 0.4));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}
