#!/usr/bin/env node
/* -------------------------------------------------------------------------
 * Real-car asset pipeline (real-car-models plan, Task 4).
 *
 *   npm run optimize-cars [id ...]                 (default: all six)
 *   (same as node scripts/optimize-cars.mjs)
 *
 * Reads the raw Sketchfab GLBs from assets-src/<id>.glb (gitignored, partner
 * download) and writes optimised runtime assets to public/models/<id>.glb:
 *
 *   · prune authored light meshes (>15% tri share WARNs and still drops;
 *     >30% keeps everything and demands review)
 *   · cluster wheel meshes → canonical wheel-fl-lr / -fr-lr / -rl-lr / -rr-lr
 *     nodes, plus synthesized brake-<c>-lr disc + caliper-<c>-lr lug
 *   · weld + simplify to the per-car triangle budget
 *   · hue-similarity paint mask: body-panel materials renamed paint-<n>
 *     (the runtime swaps those for the game clearcoat paint); if no body hue
 *     separates, report bakedPaint: true (spec-sanctioned fallback)
 *   · glass candidates renamed glass-<n>
 *   · webp textures (sharp), unit-normalised to the 4.55 m footprint, wheels
 *     touching y=0 (ground-sit)
 *   · degenerate TANGENT vertices (∥ NORMAL) repaired before write — a NaN
 *     bitangent in the normalMap shader made SwiftShader drop the whole
 *     car_model_carrera frame behind the rear tire (see sanitizeTangents)
 *   · budget gate: ≤60k tris and ≤4 MB per car, ≤12 MB across all six
 *
 * rigs/reports/<id>.report.json records the measurements (committed); scripts/emit-rigs.mjs
 * consumes those reports and REGENERATES src/assets/CarRigs.ts — the rig
 * table is never hand-pasted (PR #21: copy-paste is how stale caliperColors
 * and mislabelled L/R hubs shipped). `npm run optimize-cars && npm run
 * emit-rigs` is the full asset rebuild. Tuning knobs live in CARS below.
 * ----------------------------------------------------------------------- */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NodeIO, Accessor } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { dedup, prune, simplify, simplifyPrimitive, textureCompress, weld } from '@gltf-transform/functions'
import { MeshoptSimplifier } from 'meshoptimizer'

// THE shared contract (sanity bands + synthesized part names), read from the
// same JSON the runtime and tests import (PR #21 r4: pipeline, emitter and
// runtime each kept their own copies and drifted).
const CONTRACT = JSON.parse(readFileSync(new URL('../src/assets/car-contract.json', import.meta.url), 'utf8'))
const MAT_BRAKE_DISC = CONTRACT.materials.brakeDisc
const MAT_CALIPER_PAINT = CONTRACT.materials.caliperPaint
// node prefixes come from the contract too (PR #21 r5: the producer here was
// the last hardcode — rename a prefix in the JSON and the runtime gates move
// while the pipeline keeps emitting the old names under a "single source"
// that lied).
const P = CONTRACT.nodePrefixes
const SYNTH_NODE_RE = new RegExp(`^(${P.wheel}|${P.brake}|${P.caliper})-`)
const WHEEL_NODE_RE = new RegExp(`^${P.wheel}-`)
const SYNTH_NAME_RE = new RegExp(`^(${P.wheel}|${P.brake}|${P.caliper})`)
const POSE = CONTRACT.pose
import sharp from 'sharp'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(root, 'assets-src')
const OUT = join(root, 'public', 'models')
// One spelling for the staged-tmp name (PR #21 r7 t9): the writer stamps
// it, the sweeper matches with it, and a self-check at the write site
// reddens any future format slip that would leave corpses invisible to
// the sweep (the old split — hand-built writer string vs hand-copied
// sweeper alphabet — meant a suffix change silently resurrected the r6 t1
// stray-gate false blame).
const STAGED_RE = /\.glb\.[0-9a-fA-F-]+\.tmp$/

/* Per-car tuning table — the single source of pipeline knobs. wheelMatch /
 * drop / glass are regex strings matched against node AND material names.
 * wheelMeshes forces an explicit node-name list (merged-wheel bakes the name
 * regex can't see); nose is where the model's NOSE points relative to the
 * procedural convention (-z) — '+z' cars get a 180° spin in the rig grouper. */
const CARS = {
  r34: {
    file: 'r34.glb', page: 'https://sketchfab.com/3d-models/nissan-skyline-gtr-r34-ff8fb2251dfa4bb9979e7022c5a6666c',
    tris: 45000, tex: 1024, nose: '+z',
    wheelMeshes: ['Object_13', 'Object_14'], wheelMatch: 'tire|tyre|wheel|rim|pneu|jante', wheelExclude: 'spare',
    drop: null, glass: 'glass|wind|window',
  },
  '930': {
    file: '930.glb', page: 'https://sketchfab.com/3d-models/porsche-911-turbo-8568d9d14a994b9cae59499f0dbed21e',
    tris: 45000, tex: 1024, nose: '+z', error: 3e-3,
    wheelMatch: 'tire|rim', wheelExclude: 'spare',
    drop: 'lights_refraction|930_lights|wunderbaum', glass: 'glass',
  },
  s15: {
    file: 's15.glb', page: 'https://sketchfab.com/3d-models/nissan-silvia-s15-18348c1698f74d9db1497a791bd21a2f',
    tris: 50000, tex: 1024, nose: '-z', error: 5e-3, wheelTris: 16000,
    wheelMatch: 'blitz03|blitz_bolts_gold', wheelExclude: 'spare',
    drop: 'lights', glass: 'windows|glass',
    paint: '^BODY$',
    interior: 'steeringwheel|gauage|gauge|pedal|dashglow|interior_mats|pioneer_avh|pillownaoki|turbine|turboisolation|waterreservoir|sr20|nfsframe',
  },
  centenario: {
    file: 'centenario.glb', page: 'https://sketchfab.com/3d-models/lamborghini-centenario-lp-770-4-d679af35b5694301a185c7454a700c73',
    tris: 45000, tex: 1024, nose: '+z', error: 3e-3,
    wheelMatch: 'wheel|pneu|crbn_jante|tire32', wheelExclude: 'spare',
    drop: 'display|logo|^Object_12$', glass: 'glass|vitre',
    paint: 'plastique',
    interior: 'steering|dash|cuir|seat',
  },
  terzo: {
    file: 'terzo.glb', page: 'https://sketchfab.com/3d-models/lamborghini-terzo-millennio-7ad3dffa9d344c3c978eafcc220cb709',
    tris: 45000, tex: 1024, nose: '+z',
    wheelMatch: 'tire|wheel|jante', wheelExclude: 'spare',
    drop: 'display|Material\\.044', glass: 'vitres|glass',
  },
  carrera: {
    file: 'carrera.glb', page: 'https://sketchfab.com/3d-models/free-porsche-911-carrera-4s-d01b254483794de3819786d93e0e1ebf',
    tris: 50000, tex: 1024, nose: '+z', error: 3e-3,
    wheelMatch: 'cylinder\\.00[01]', wheelExclude: 'spare',
    drop: '^plane_0$|license|logo|coat', glass: 'window|glass',
  },
}
const TARGET_LEN = POSE.targetLen // matches the procedural footprint (spec: undistorted uniform scale)
const CORNERS = ['fl', 'fr', 'rl', 'rr']
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)

const fail = (msg) => { console.error(`[cars] ERROR: ${msg}`); process.exit(1) }

/* ------------------------------------------------------------- measurements */

function worldMatrix(doc, node, parentMat) {
  const t = node.getTranslation(), r = node.getRotation(), s = node.getScale()
  // compose TRS manually (rotation is a quaternion xyzw)
  const [x, y, z, w] = r
  const m = mat4trs(t, [x, y, z, w], s)
  return mat4mul(parentMat, m)
}
function mat4trs(t, q, s) {
  const [x, y, z, w] = q
  const x2 = x + x, y2 = y + y, z2 = z + z
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2
  const wx = w * x2, wy = w * y2, wz = w * z2
  const [sx, sy, sz] = s
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ]
}
function mat4mul(a, b) {
  const o = new Array(16)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]
  }
  return o
}
function xformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ]
}
/** direction transform (rotation/scale part only) + normalise — for NORMALs */
function xformDir(m, v) {
  const x = m[0] * v[0] + m[4] * v[1] + m[8] * v[2]
  const y = m[1] * v[0] + m[5] * v[1] + m[9] * v[2]
  const z = m[2] * v[0] + m[6] * v[1] + m[10] * v[2]
  const l = Math.hypot(x, y, z) || 1
  return [x / l, y / l, z / l]
}
function attrMinMax(pos) {
  // Accessor.getMin caches into metadata and throws without it — compute manually
  const arr = pos.getArray(), n = pos.getCount(), item = arr.length / n
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    const v = arr[i * item + k]
    if (v < min[k]) min[k] = v
    if (v > max[k]) max[k] = v
  }
  return { min, max }
}
function meshBBox(mesh, mat) {
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION')
    if (!pos) continue
    const { min: pmin, max: pmax } = attrMinMax(pos)
    for (let ix = 0; ix < 8; ix++) {
      const p = xformPoint(mat, [ix & 1 ? pmax[0] : pmin[0], ix & 2 ? pmax[1] : pmin[1], ix & 4 ? pmax[2] : pmin[2]])
      for (let k = 0; k < 3; k++) { if (p[k] < min[k]) min[k] = p[k]; if (p[k] > max[k]) max[k] = p[k] }
    }
  }
  return { min, max, center: min.map((v, i) => (v + max[i]) / 2) }
}
const primTris = (prim) => (prim.getIndices() ? prim.getIndices().getCount() / 3 : (prim.getAttribute('POSITION')?.getCount() ?? 0) / 3)
function sceneBBox(doc) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (const { node, mat } of sceneNodes(doc)) {
    if (!node.getMesh()) continue
    const b = meshBBox(node.getMesh(), mat)
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], b.min[k]); max[k] = Math.max(max[k], b.max[k]) }
  }
  return { min, max }
}
function nodeTris(node) {
  const mesh = node.getMesh()
  return mesh ? mesh.listPrimitives().reduce((a, p) => a + primTris(p), 0) : 0
}
const nodeMats = (node) => (node.getMesh()?.listPrimitives() ?? []).map((p) => p.getMaterial()).filter(Boolean)

function sceneNodes(doc) {
  const out = []
  for (const scene of doc.getRoot().listScenes()) {
    const walk = (node, mat) => {
      const m = worldMatrix(doc, node, mat)
      out.push({ node, mat: m })
      for (const c of node.listChildren()) walk(c, m)
    }
    for (const n of scene.listChildren()) walk(n, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  }
  return out
}

/* ------------------------------------------------------------ hue analysis */

function rgbToHue(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn
  if (d < 1e-4 || mx < 0.08 || mx > 0.95 * 255 && d / mx < 0.18) return null
  let h
  if (mx === r) h = ((g - b) / d) % 6
  else if (mx === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  h = (h * 60 + 360) % 360
  const sat = mx === 0 ? 0 : d / mx
  if (sat < 0.35) return null
  return { h, sat }
}
async function textureHueHist(texture) {
  const img = texture?.getImage()
  if (!img?.value) return null
  const raw = await sharp(Buffer.from(img.value)).resize(224, 224, { fit: 'inside' }).removeAlpha().raw().toBuffer()
  const bins = new Array(36).fill(0)
  let total = 0
  for (let i = 0; i < raw.length; i += 3) {
    const s = rgbToHue(raw[i], raw[i + 1], raw[i + 2])
    if (!s) continue
    bins[Math.min(35, Math.floor(s.h / 10))]++
    total++
  }
  return total > 120 ? { bins, total } : null
}
function factorHue(factor) {
  if (!factor) return null
  const s = rgbToHue(factor[0] * 255, factor[1] * 255, factor[2] * 255)
  return s ? { h: s.h } : null
}

/* ------------------------------------------------------------ pipeline body */

async function processCar(id) {
  const cfg = CARS[id]
  const src = join(SRC, cfg.file)
  if (!existsSync(src)) fail(`${id}: missing ${cfg.file} — download it from ${cfg.page} (glTF format) into assets-src/`)
  mkdirSync(OUT, { recursive: true })
  console.log(`[cars] ${id}: reading ${cfg.file}`)
  const doc = await io.read(src)
  const scene = doc.getRoot().listScenes()[0]


  const re = (s) => s ? new RegExp(s, 'i') : null
  cfg.paintRe = re(cfg.paint)
  const wheelRe = re(cfg.wheelMatch), dropRe = re(cfg.drop), glassRe = re(cfg.glass), exclRe = re(cfg.wheelExclude)

  // 1. prune authored light/display meshes (best-effort, spec §lamps)
  if (dropRe) {
    const kill = []
    let totalTris = 0, killTris = 0
    for (const { node } of sceneNodes(doc)) {
      totalTris += nodeTris(node)
      const matHit = nodeMats(node).some((m) => dropRe.test(m.getName() ?? ''))
      if ((node.getMesh() && dropRe.test(node.getName() ?? '')) || matHit) { kill.push(node); killTris += nodeTris(node) }
    }
    const dropShare = killTris / Math.max(1, totalTris)
    if (dropShare > 0.3) {
      console.warn(`[cars] ${id}: drop-list covers ${(100 * dropShare).toFixed(1)}% of tris (>30%) — keeping all, REVIEW`)
    } else {
      if (dropShare > 0.15)
        console.warn(`[cars] ${id}: drop-list covers ${(100 * dropShare).toFixed(1)}% of tris (>15%) — dropping anyway, verify the drop list against the source model`)
      for (const n of kill) n.getParentNode()?.removeChild(n)
      console.log(`[cars] ${id}: dropped ${kill.length} light/display nodes (${killTris} tris)`)
    }
  }

  // 1b. interior/engine-bay strip: through-glass occluders at racing scale
  // are pure triangle tax. No % guard — deleting a big interior is intentional.
  const interiorRe = re(cfg.interior)
  if (interiorRe) {
    const kill = []
    for (const { node } of sceneNodes(doc)) {
      if (!node.getMesh()) continue
      const matHit = nodeMats(node).some((m) => interiorRe.test(m.getName() ?? ''))
      if (matHit || interiorRe.test(node.getName() ?? '')) kill.push(node)
    }
    let killTris = 0
    for (const n of kill) { killTris += nodeTris(n); n.getParentNode()?.removeChild(n) }
    console.log(`[cars] ${id}: stripped ${kill.length} interior nodes (${killTris} tris)`)
  }

  // 2. wheel clustering → canonical corner nodes — TRIANGLE level. Sketchfab
  // bakes all four wheels into one mesh per material (pneu.005, Cylinder.000,
  // Object_13…), so node-level assignment is not enough: every candidate
  // triangle is classified by its world centroid against the split planes and
  // the per-corner primitives are rebuilt from the subsets, originals emptied.
  const max0 = sceneBBox(doc)
  let cands = []
  const wantNodes = cfg.wheelMeshes?.length ? new Set(cfg.wheelMeshes) : null
  for (const { node, mat } of sceneNodes(doc)) {
    if (!node.getMesh()) continue
    const name = node.getName() ?? ''
    if (wantNodes) { if (wantNodes.has(name)) cands.push({ node, mat }); continue }
    const matNames = nodeMats(node).map((m) => m.getName() ?? '')
    if (exclRe && (exclRe.test(name) || matNames.some((n) => exclRe.test(n)))) continue
    if (!wheelRe.test(name) && !matNames.some((n) => wheelRe.test(n))) continue
    // name matches lie (the Terzo names sills/wing stays "Jantes" too): a
    // road wheel must read round from the front — y-extent ≈ z-extent.
    const b = meshBBox(node.getMesh(), mat)
    const dy = b.max[1] - b.min[1], dz = b.max[2] - b.min[2]
    if (Math.abs(dy - dz) > 0.35 * (dy + dz) / 2) continue
    cands.push({ node, mat })
  }
  if (cands.length === 0 && !wantNodes) {
    // generic Sketchfab names (Object_N): detect wheels GEOMETRICALLY — flat
    // rotating bodies: y-extent ≈ z-extent (circular profile), narrow x (the
    // axle axis), radius within the plausible road-wheel band.
    console.log(`[cars] ${id}: name match found no wheels — geometric fallback`)
    const carLen = max0.max[2] - max0.min[2]
    for (const { node, mat } of sceneNodes(doc)) {
      if (!node.getMesh()) continue
      const b = meshBBox(node.getMesh(), mat)
      const dy = b.max[1] - b.min[1], dz = b.max[2] - b.min[2], dx = b.max[0] - b.min[0]
      const radius = (dy + dz) / 4
      if (radius < 0.08 * carLen || radius > 0.19 * carLen) continue
      if (Math.abs(dy - dz) > 0.35 * radius) continue
      if (dx > 0.9 * radius) continue
      cands.push({ node, mat })
    }
  }
  if (cands.length === 0) fail(`${id}: no wheel candidates matched /${cfg.wheelMatch}/ (name, list or geometry) — tune CARS.${id}`)

  // harvest every candidate triangle in world space
  const triPool = [] // { prim, material, ws: number[9], li: number[3] }
  let sMinX = Infinity, sMaxX = -Infinity, sMinZ = Infinity, sMaxZ = -Infinity
  for (const { node, mat } of cands) {
    for (const prim of node.getMesh().listPrimitives()) {
      const pos = prim.getAttribute('POSITION')
      if (!pos) continue
      const arr = pos.getArray(), item = pos.getElementSize()
      const idxAcc = prim.getIndices(), ia = idxAcc ? idxAcc.getArray() : null
      const nTri = Math.floor((ia ? ia.length : pos.getCount()) / 3)
      const material = prim.getMaterial()
      const nrmAcc = prim.getAttribute('NORMAL')
      const na = nrmAcc ? nrmAcc.getArray() : null
      const nes = nrmAcc ? nrmAcc.getElementSize() : 0
      for (let t = 0; t < nTri; t++) {
        const li = ia ? [ia[t * 3], ia[t * 3 + 1], ia[t * 3 + 2]] : [t * 3, t * 3 + 1, t * 3 + 2]
        const ws = new Array(9)
        for (let k = 0; k < 3; k++) {
          const w = xformPoint(mat, [arr[li[k] * item], arr[li[k] * item + 1], arr[li[k] * item + 2]])
          ws[k * 3] = w[0]; ws[k * 3 + 1] = w[1]; ws[k * 3 + 2] = w[2]
          if (w[0] < sMinX) sMinX = w[0]; if (w[0] > sMaxX) sMaxX = w[0]
          if (w[2] < sMinZ) sMinZ = w[2]; if (w[2] > sMaxZ) sMaxZ = w[2]
        }
        triPool.push({ prim, material, mat, na, nes, ws, li })
      }
    }
  }
  const splitX = (sMinX + sMaxX) / 2, splitZ = (sMinZ + sMaxZ) / 2
  const nosePlusZ = cfg.nose === '+z'
  // corner → source prim → { material, vmap: localIdx→newIdx, verts, tris }
  const cornerGroups = new Map()
  for (const t of triPool) {
    const cxT = (t.ws[0] + t.ws[3] + t.ws[6]) / 3
    const czT = (t.ws[2] + t.ws[5] + t.ws[8]) / 3
    // l/r follows the WORLD layout after the grouper: +z-nose cars get spun
    // 180° about y, which mirrors x too — so their source +x wheel becomes the
    // world front-left (world −x with the nose at −z). Labeling by raw source
    // x left wheel-fl-lr on world +x for every flipped car: the hub box still
    // validated (node + rig pair out of the same bucket) but the table said
    // "fl" for the physical right wheel — wrong radius/brake owner the moment
    // a model has asymmetric tyres.
    const corner = `${(nosePlusZ ? czT > splitZ : czT < splitZ) ? 'f' : 'r'}${(nosePlusZ ? cxT > splitX : cxT < splitX) ? 'l' : 'r'}`
    let byPrim = cornerGroups.get(corner)
    if (!byPrim) cornerGroups.set(corner, byPrim = new Map())
    let e = byPrim.get(t.prim)
    if (!e) byPrim.set(t.prim, e = { material: t.material, vmap: new Map(), verts: [], tris: [] })
    const ni = []
    for (let k = 0; k < 3; k++) {
      let n = e.vmap.get(t.li[k])
      if (n === undefined) {
        n = e.verts.length; e.vmap.set(t.li[k], n)
        e.verts.push({
          li: t.li[k],
          world: [t.ws[k * 3], t.ws[k * 3 + 1], t.ws[k * 3 + 2]],
          nrm: t.na ? xformDir(t.mat, [t.na[t.li[k] * t.nes], t.na[t.li[k] * t.nes + 1], t.na[t.li[k] * t.nes + 2]]) : null,
        })
      }
      ni.push(n)
    }
    e.tris.push(ni)
  }

  const wheelReport = {}
  for (const corner of CORNERS) {
    const byPrim = cornerGroups.get(corner)
    if (!byPrim || byPrim.size === 0) fail(`${id}: no wheel triangles for ${corner} (${triPool.length} harvested) — tune CARS.${id}`)
    const pivot = doc.createNode(`${P.wheel}-${corner}-lr`)
    const mesh = doc.createMesh(`${P.wheel}-${corner}-lr`)
    pivot.setMesh(mesh)
    scene.addChild(pivot)
    const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }
    let triCount = 0
    for (const [src, e] of byPrim) {
      mesh.addPrimitive(primFromSubset(doc, src, e.verts, e.tris, e.material))
      triCount += e.tris.length
      for (const v of e.verts) for (let k = 0; k < 3; k++) {
        if (v.world[k] < box.min[k]) box.min[k] = v.world[k]
        if (v.world[k] > box.max[k]) box.max[k] = v.world[k]
      }
    }
    const center = box.min.map((v, i) => (v + box.max[i]) / 2)
    for (const [src, e] of byPrim) if (process.env.CARS_DEBUG)
      console.log(`  [dbg ${id} ${corner}] ${src.getMaterial()?.getName()} verts=${e.verts.length} y=[${Math.min(...e.verts.map((v) => v.world[1])).toFixed(2)},${Math.max(...e.verts.map((v) => v.world[1])).toFixed(2)}]`)
    const radius = (Math.max(box.max[1] - box.min[1], box.max[2] - box.min[2])) / 2
    wheelReport[corner] = { prims: byPrim.size, tris: triCount, center: center.map((v) => +v.toFixed(3)), radius: +radius.toFixed(3), bottom: +box.min[1].toFixed(3) }

    // synthesized brake disc + caliper (tests require brake-<c>-lr under the wheel)
    const [cx, cy, cz] = center
    const brake = buildDiscMesh(doc, `${P.brake}-${corner}-lr`, radius * 0.72, cx, cy, cz)
    pivot.addChild(brake)
    const cal = buildCaliperMesh(doc, `${P.caliper}-${corner}-lr`, radius, cx, cy, cz, Math.sign(cx) || 1)
    pivot.addChild(cal)
  }
  // empty the consumed source meshes in place — non-candidate children keep
  // their ancestors (and thus their world placement); prune() cleans the husks
  for (const { node } of cands) {
    const mesh = node.getMesh()
    for (const p of [...mesh.listPrimitives()]) p.dispose()
  }
  console.log(`[cars] ${id}: wheels rebuilt — scene children=${scene.listChildren().length} rootMeshes=${doc.getRoot().listMeshes().length}`)

  // 3. weld + simplify to budget
  // Sketchfab export debris: attribute accessors without data crash weld/simplify.
  // Rebuild those primitives without the dead attributes (drop the primitive
  // only if POSITION itself was dead).
  for (const mesh of [...doc.getRoot().listMeshes()]) {
    for (const p of [...mesh.listPrimitives()]) {
      const dead = !p.getAttribute('POSITION')?.getArray()
        || p.listSemantics().some((s) => !p.getAttribute(s)?.getArray())
        || (p.getIndices() && !p.getIndices().getArray())
      if (!dead) continue
      const q = doc.createPrimitive()
      for (const s of p.listSemantics()) { const a = p.getAttribute(s); if (a?.getArray()) q.setAttribute(s, a) }
      if (p.getIndices()?.getArray()) q.setIndices(p.getIndices())
      if (p.getMaterial()) q.setMaterial(p.getMaterial())
      mesh.removePrimitive(p)
      if (q.getAttribute('POSITION')?.getArray()) mesh.addPrimitive(q)
      else q.dispose()
    }
    if (mesh.listPrimitives().length === 0) mesh.dispose()
  }
  await doc.transform(weld())
  // 3b. micro-strip: disconnected detail specks — tire tread blocks, wheel
  // bolts, stitching — are topologically locked triangle tax (meshopt only
  // collapses edges, it never deletes a component). A component with ≤64
  // tris and a sub-12 cm bbox is garnish: drop it, then let simplify breathe.
  //
  // ORIENTED BODY CLOUD: every mesh-owning non-wheel node, snapshotted
  // BEFORE the strip (which rewrites primitive index buffers and left a
  // merged wheel mesh reading with the first wheel's node matrix once —
  // PR #21 r3). Group nodes that OWN a mesh are legitimate (flatten cannot
  // merge a group that carries a transform+mesh, PR #21 r4): the node
  // check is getMesh(), never leaf-ness — weld()'d group SHELLS fall out
  // because they ended up meshless, not because they have children. Each
  // node contributes its own mesh under its own matrix, exactly what
  // meshBBox does; the absolute sanity bands below fail the run if the
  // resulting measurement is not the car.
  const bodySample = [] // { node, mat } per mesh-owning non-wheel node, pre-strip
  for (const { node, mat } of sceneNodes(doc)) {
    if (!node.getMesh() || node.getMesh().listPrimitives().length === 0) continue
    if (SYNTH_NODE_RE.test(node.getName() ?? '')) continue
    bodySample.push({ node, mat })
  }
  const MICRO_TRIS = 64, MICRO_DIAG = 0.12
  let microTris = 0
  for (const mesh of [...doc.getRoot().listMeshes()]) {
    for (const p of mesh.listPrimitives()) {
      const matName = p.getMaterial()?.getName() ?? ''
      if (matName === MAT_BRAKE_DISC || matName === MAT_CALIPER_PAINT) continue
      const pos = p.getAttribute('POSITION')
      const idxAcc = p.getIndices()
      if (!pos?.getArray() || !idxAcc?.getArray()) continue
      const arr = pos.getArray(), ia = idxAcc.getArray(), n = pos.getCount()
      const par = new Int32Array(n).fill(-1)
      const find = (x) => { while (par[x] >= 0) { if (par[par[x]] >= 0) par[x] = par[par[x]]; x = par[x] } return x }
      const uni = (a, b) => {
        const ra = find(a), rb = find(b)
        if (ra === rb) return
        if (par[ra] > par[rb]) { par[ra] += par[rb]; par[rb] = ra } else { par[rb] += par[ra]; par[ra] = rb }
      }
      for (let i = 0; i < ia.length; i += 3) { uni(ia[i], ia[i + 1]); uni(ia[i], ia[i + 2]) }
      // component stats keyed by root
      const stats = new Map()
      for (let i = 0; i < ia.length; i += 3) {
        const r = find(ia[i])
        let s = stats.get(r)
        if (!s) stats.set(r, s = { tris: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] })
        s.tris++
        for (let k = 0; k < 3; k++) for (let e = 0; e < 3; e++) {
          const v = arr[ia[i + e] * 3 + k]
          if (v < s.min[k]) s.min[k] = v
          if (v > s.max[k]) s.max[k] = v
        }
      }
      const doomed = new Set()
      for (const [r, s] of stats) {
        const diag = Math.hypot(s.max[0] - s.min[0], s.max[1] - s.min[1], s.max[2] - s.min[2])
        if (s.tris <= MICRO_TRIS && diag < MICRO_DIAG) doomed.add(r)
      }
      if (doomed.size === 0) continue
      const keep = []
      for (let i = 0; i < ia.length; i += 3) if (!doomed.has(find(ia[i]))) keep.push(ia[i], ia[i + 1], ia[i + 2])
      microTris += (ia.length - keep.length) / 3
      if (keep.length === 0) { p.dispose(); continue }
      const Ctor = ia.constructor
      p.setIndices(doc.createAccessor().setType(Accessor.Type.SCALAR).setArray(new Ctor(keep)))
    }
  }
  if (microTris > 0) console.log(`[cars] ${id}: micro-strip removed ${microTris} garnish tris`)
  // SCENE-REACHABLE, UNIQUE meshes: (a) document meshes no node references
  // are excluded — wheel rebuilds orphan prims after the last prune, and
  // 930 shipped 1945 such phantom tris in the report that no container walk
  // can reproduce; (b) a mesh shared under two nodes counts ONCE — it is
  // one definition in the GLB, and the container-side tie-in must be able
  // to replay this number exactly (r5: the old listMeshes() walk failed
  // both ways against the shipped 930).
  const trisOf = () => {
    const seen = new Set()
    let t = 0
    for (const { node } of sceneNodes(doc)) {
      const mesh = node.getMesh()
      if (!mesh || seen.has(mesh)) continue
      seen.add(mesh)
      t += mesh.listPrimitives().reduce((b, p) => b + primTris(p), 0)
    }
    return t
  }
  let preTrim = trisOf()
  for (let i = 0; i < 6 && preTrim > cfg.tris; i++) {
    // meshopt aims for ratio of the CURRENT count; repeat passes only if its
    // error cap stopped it short (ratio of the target/current, single shot)
    await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(0.95, cfg.tris / preTrim), error: (cfg.error ?? 1e-3) * Math.pow(4, i) }))
    const next = trisOf()
    if (next >= preTrim) break
    preTrim = next
  }
  if (preTrim > 60000) console.warn(`[cars] ${id}: ${preTrim} tris before wheel trim (over the 60k cap)`)
  // NB: no flatten() — it would merge the canonical wheel/brake nodes away.
  // Wheels spin: they can carry far fewer tris than a still body would allow,
  // and tire tread / bolt fields are the prims meshopt refuses to crack open.
  {
    const wheelPrims = []
    for (const node of doc.getRoot().listNodes()) {
      if (!WHEEL_NODE_RE.test(node.getName() ?? '') || !node.getMesh()) continue
      for (const p of node.getMesh().listPrimitives()) if (p.getMaterial()?.getName() !== MAT_BRAKE_DISC && p.getMaterial()?.getName() !== MAT_CALIPER_PAINT) wheelPrims.push(p)
    }
    const wheelTris = wheelPrims.reduce((a, p) => a + primTris(p), 0)
    const budget = cfg.wheelTris ?? 14000
    if (wheelTris > budget) {
      const ratio = Math.min(0.9, budget / wheelTris)
      // POSE.wheelSimplifyError is a CONTRACT key (PR #21 r7 t14): the
      // carassets hub tolerance is this number × poseScale + rounding, so
      // retuning it silently would redden a correct GLB forever (m11 class).
      for (const p of wheelPrims) simplifyPrimitive(p, { simplifier: MeshoptSimplifier, ratio, error: POSE.wheelSimplifyError })
      console.log(`[cars] ${id}: wheels ${wheelTris} -> ${wheelPrims.reduce((a, p) => a + primTris(p), 0)} tris (spin budget ${budget})`)
    }
  }
  // The REPORTED tris is measured at WRITE time (see the staged write),
  // never here: dedup(), the paint-mask pass and the sub-floor drop all
  // mutate the scene after this point, and a mid-pipeline number could never
  // be reproduced from the shipped container (r5: 930's report led the
  // container by 1945 orphan/shared tris). The hard 60k cap runs on the
  // final count at the staged bytes.
  await doc.transform(dedup())

  // 4. paint mask (hue-similarity) + glass rename
  const triByMat = new Map()
  for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) {
    const k = p.getMaterial()?.getName() ?? ''
    triByMat.set(k, (triByMat.get(k) ?? 0) + primTris(p))
  }
  const totalTris2 = [...triByMat.values()].reduce((a, b) => a + b, 0)
  const matHue = new Map()
  const bins = new Array(36).fill(0)
  for (const mat of doc.getRoot().listMaterials()) {
    const tex = mat.getBaseColorTexture()
    const img = tex?.getImage?.()?.value
    // texture-less Sketchfab rigs carry the paint in baseColorFactor — both
    // sources vote for the body hue, weighted by the material's tri share
    const h = img ? await textureHueHist(tex) : factorHue(mat.getBaseColorFactor())
    if (!h) continue
    matHue.set(mat, h)
    const w = triByMat.get(mat.getName() ?? '') ?? 0
    if (w === 0) continue
    if (h.bins) { for (let i = 0; i < 36; i++) bins[i] += (h.bins[i] / h.total) * w }
    else bins[Math.min(35, Math.floor(h.h / 10))] += w
  }
  let bodyBin = -1, bodyCount = 0
  for (let i = 0; i < 36; i++) if (bins[i] > bodyCount) { bodyBin = i; bodyCount = bins[i] }
  let bakedPaint = true, paintN = 0, glassN = 0
  for (const mat of doc.getRoot().listMaterials()) {
    const name = mat.getName() ?? ''
    if (glassRe?.test(name)) { if (!/^glass/.test(name)) mat.setName(`glass-${glassN++}`); continue }
    if (SYNTH_NAME_RE.test(name)) continue
    // alpha-blended backstop: Sketchfab glass is often just "Material.006"
    // (BLEND + low opacity + transmission) — name matching misses it, and the
    // runtime glass-tint pass keys on the glass- name.
    if (!/^paint/.test(name) && mat.getAlphaMode?.() === 'BLEND' && mat.getAlpha() < 0.96) { mat.setName(`glass-${glassN++}`); continue }
    // author-named body material: trust the naming (silver/white/black cars
    // have no dominant hue for the mask below to key on). cfg.paint names the
    // body paint material explicitly for models with opaque author naming.
    const tr = triByMat.get(name) ?? 0
    if ((/(^|[^a-z])paint([^a-z]|$)/i.test(name) || (cfg.paintRe && cfg.paintRe.test(name))) && tr / Math.max(1, totalTris2) >= 0.02) { mat.setName(`paint-${paintN++}`); bakedPaint = false }
  }
  if (bodyBin >= 0) {
    for (const mat of doc.getRoot().listMaterials()) {
      const name = mat.getName() ?? ''
      if (/^paint-/.test(name) || /^glass/.test(name)) continue
      const h = matHue.get(mat)
      const tr = triByMat.get(name) ?? 0
      if (!h) continue
      let matchFrac = 0
      if (h.bins) {
        let m = 0
        for (let d = -1; d <= 1; d++) m += h.bins[(bodyBin + d + 36) % 36]
        matchFrac = m / h.total
      } else if (Math.abs(((h.h / 10) | 0) - bodyBin) <= 1) matchFrac = 1
      if (matchFrac >= 0.55 && tr / Math.max(1, totalTris2) >= 0.04) { mat.setName(`paint-${paintN++}`); bakedPaint = false }
    }
  }

  // 5. textures → webp
  await doc.transform(textureCompress({ encoder: sharp, targetFormat: 'webp', quality: 82, resize: [cfg.tex, cfg.tex] }))
  await doc.transform(prune())

  // 6. unit normalize + ground-sit on a fresh root node — centred on the
  // wheelbase midpoint (physics pivots at the car centre) and spun 180° when
  // the model's nose points +z (procedural convention: nose at -z).
  // The SCALE is measured on the CAR BODY, not the scene: Sketchfab rigs
  // park display planes/decor metres away. Outlier rejection: a node counts
  // toward the body only if its centre sits within the wheel footprint
  // (+2 wheel radii of overhang in z, 1.2 track in x) and its own extent
  // stays under 1.9× the wheelbase (kills full-size ground/shadow planes).
  const wheelBottom = Math.min(...CORNERS.map((c) => wheelReport[c].bottom))
  const wheelMid = [0, 0, 0]
  for (const c of CORNERS) for (let k = 0; k < 3; k++) wheelMid[k] += wheelReport[c].center[k] / 4
  const wheelbase = Math.abs(wheelReport.fl.center[2] - wheelReport.rl.center[2])
  const wheelR = Math.max(...CORNERS.map((c) => wheelReport[c].radius))
  const track = Math.abs(wheelReport.fl.center[0] - wheelReport.fr.center[0])
  const maxSpan = 1.9 * Math.max(wheelbase, wheelR * 4)
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  let bodyMinY = Infinity
  // Oriented body vertex cloud (source space) for the rig measurements below.
  // A plain bbox let one stray spire — an unpruned light bar, a decal that
  // survived the name filters — define the tail end-face: every lamp/logo/
  // nitro anchor then shifted by the spike's depth on that one car (PR #21
  // r3). Per-axis 1st/99th percentiles say "the body is HERE" and ignore
  // outliers that only thin the cloud.
  const keepNodes = new Set(bodySample.map(({ node }) => node))
  const bodyPts = []
  for (const { node, mat } of sceneNodes(doc)) {
    if (!node.getMesh() || node.getMesh().listPrimitives().length === 0) continue
    if (SYNTH_NODE_RE.test(node.getName() ?? '')) continue
    if (!keepNodes.has(node)) continue // authored leaves only (husks/strays out)
    const b = meshBBox(node.getMesh(), mat)
    // fully-sub-floor strays — paint-shop decals, jack stands, parking lines —
    // can never be seen once the wheels sit on the road: delete them outright
    // so they neither clip the floor nor poison the scale/clearance metrics.
    // POSE.subFloorDrop is a CONTRACT key (r7 t14): the tie-in mirrors this
    // drop rule at 0.02·scale; the two halves must move together.
    if (b.max[1] < wheelBottom - POSE.subFloorDrop) {
      console.log(`[cars] ${id}: dropped sub-floor node ${node.getName()} (${nodeTris(node)} tris)`)
      node.getParentNode()?.removeChild(node)
      continue
    }
    if (process.env.CARS_DEBUG && b.min[1] < wheelBottom - 0.05)
      console.log(`  [dbg ${id} low] ${node.getName()} mats=${nodeMats(node).map((m) => m.getName()).join('/')} min=[${b.min.map((v) => v.toFixed(2))}]`)
    const cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2
    const ex = b.max[0] - b.min[0], ez = b.max[2] - b.min[2]
    if (Math.abs(cx - wheelMid[0]) > 1.2 * Math.max(track, 1) || Math.abs(cz - wheelMid[2]) > wheelbase / 2 + 2 * wheelR) {
      continue
    }
    if (ex > maxSpan || ez > maxSpan) continue
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], b.min[k]); max[k] = Math.max(max[k], b.max[k]) }
    if (b.min[1] < bodyMinY) bodyMinY = b.min[1]
    // the percentile cloud: REAL vertices under the node's own matrix,
    // deterministically strided. The sampler caps the STRIDE, not the
    // sample count: stride = max(1, floor(n/cap)) means a prim contributes
    // ≤ min(n, 2·cap − 1) samples (n ∈ (cap, 2·cap) strides at 1 — PR #21
    // r7 t12: the old comment promised "≤ cap samples/prim", which the
    // floor never delivered, and the tie-in's slack calibration cites this
    // bound). Byte-reproducible either way. The cap
    // lives in car-contract.json because the carassets tie-in mirrors this
    // exact cloud — a silent knob change here must be a contract edit both
    // sides read (PR #21 r6 t12). The r3 8-corner-per-primitive cloud failed
    // its own purpose (PR #21 r4): a lone spire primitive put 8 of a few
    // dozen cloud points AT the spire, so the 1% tail could not cut it —
    // p99 == raw max and "outlier rejection" degraded to raw bbox. Real
    // vertex mass makes the percentile mean what it says. Vertices are
    // within their primitive's attrMinMax, so this cannot poison past what
    // the bbox fold already reads with the SAME matrix.
    for (const prim of node.getMesh().listPrimitives()) {
      const pos = prim.getAttribute('POSITION')
      if (!pos) continue
      const arr = pos.getArray()
      const n = pos.getCount()
      const stride = Math.max(1, Math.floor(n / POSE.strideCap))
      for (let i = 0; i < n; i += stride)
        bodyPts.push(xformPoint(mat, [arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]]))
    }
  }
  if (!Number.isFinite(min[2])) fail(`${id}: body bbox empty after outlier rejection — review node layout`)
  const bodyLen = percentile(bodyPts, 2, 0.99) - percentile(bodyPts, 2, 0.01)
  const scale = TARGET_LEN / bodyLen
  // absolute sanity bands (PR #21 r4): percentile + spike-guard can be
  // made to measure ANYTHING by a node layout they mis-handle, and a
  // silently wrong scale ships wheels outside physics' expectations with
  // every relative gate still green. These bounds define "the measurement
  // measured the car" — outside them the pipeline FAILS, it does not guess.
  if (!(scale >= POSE.scale[0] && scale <= POSE.scale[1]))
    fail(`${id}: pose scale ${scale.toFixed(3)} outside [${POSE.scale}] — bodyLen ${bodyLen.toFixed(2)} m from ${bodyPts.length} cloud points; review node layout / sampling`)
  if (!(bodyLen >= POSE.bodyLen[0] && bodyLen <= POSE.bodyLen[1]))
    fail(`${id}: bodyLen ${bodyLen.toFixed(2)} m outside [${POSE.bodyLen}] — the percentile cloud is not the car body`)
  const rootScene = doc.getRoot().listScenes()[0]
  // SIT ON THE WHEELS: the tyre contact patch at y=0 is the one pose physics
  // promises. A splitter hanging below the contact patch (s15, Centenario —
  // see the report's negative groundClearance) clips the road plane by a few
  // cm: the industry-standard trade, invisible from the chase camera, unlike
  // floating wheels which read instantly.
  const sitRef = wheelBottom
  // THE pose transform, defined exactly once: world(p) = TO(p − mid)·scale
  // with mid = [source wheel-centre x, contact-patch y, source body-centre z]
  // and TO mirroring x/z for cars authored nose-+z (they ride inside the
  // grouper's π-about-y rotation; the body-centre origin makes the mirror
  // symmetric, so wheelMid's z never leaks into the pose). Every rig number
  // below — wheels, lamps, badge, nitro, report worldBox — is emitted through
  // toWorld, so measurement can never re-derive (or mis-derive) the nose
  // again. (PR #21 r3: an x sign, an end swap and a label ternary each
  // re-read the same nose fact independently; a dropped x mirror only the
  // table-vs-convention unit test could see, and that test reads the table,
  // not the transform.)
  const sgn = nosePlusZ ? 1 : -1
  const bodyMidZ = (percentile(bodyPts, 2, 0.01) + percentile(bodyPts, 2, 0.99)) / 2
  const toWorld = (p) => [
    -sgn * (p[0] - wheelMid[0]) * scale,
    (p[1] - sitRef) * scale,
    -sgn * (p[2] - bodyMidZ) * scale,
  ]
  const grouper = doc.createNode('vr-rig').setScale([scale, scale, scale])
  if (nosePlusZ) grouper.setRotation([0, 1, 0, 0])
  grouper.setTranslation([sgn * wheelMid[0] * scale, -sitRef * scale, sgn * bodyMidZ * scale])
  for (const n of [...rootScene.listChildren()]) grouper.addChild(n)
  rootScene.addChild(grouper)
  // the grouper TRS and toWorld are TWO ENCODINGS OF ONE POSE — the GLB
  // bakes vertices through the TRS, every table number comes from toWorld.
  // They must agree to the micrometre or wheels float while every
  // table-reading gate stays green. The check re-reads the TRS AS SET on the
  // node (getTranslation/getRotation/getScale) and composes it — reading
  // back from the node is the whole point (PR #21 r4 n14: the first version
  // retyped toWorld's algebra beside the check, comparing toWorld against
  // itself, a tautology that could never fire when setTranslation/setRotation
  // drifted).
  const gT = grouper.getTranslation()
  const gR = grouper.getRotation()
  const gS = grouper.getScale()
  const bake = (p) => {
    const v = [p[0] * gS[0], p[1] * gS[1], p[2] * gS[2]]
    const [x, y, z, w] = gR
    const cr = [y * v[2] - z * v[1], z * v[0] - x * v[2], x * v[1] - y * v[0]]
    const t = [2 * cr[0], 2 * cr[1], 2 * cr[2]]
    return [
      v[0] + w * t[0] + (y * t[2] - z * t[1]) + gT[0],
      v[1] + w * t[1] + (z * t[0] - x * t[2]) + gT[1],
      v[2] + w * t[2] + (x * t[1] - y * t[0]) + gT[2],
    ]
  }
  for (const c of CORNERS) {
    const p = wheelReport[c].center
    const g = bake(p)
    const w = toWorld(p)
    if (g.some((v, i) => Math.abs(v - w[i]) > 1e-6))
      fail(`${id}: grouper TRS drifted from toWorld at ${c} — baked ${g.map((x) => x.toFixed(4))} vs table ${w.map((x) => x.toFixed(4))}`)
  }
  const groundClearance = (bodyMinY - sitRef) * scale
  // Body end-faces in WORLD z: the TRUE bbox extrema of the outlier-rejected
  // body, through the SAME toWorld the rig emits — tail is +z by the nose
  // convention for every car. The percentile surfaces (what the scale was
  // normalised to) sit at exactly ±TARGET_LEN/2 by construction — p99−p1 IS
  // bodyLen and scale IS TARGET_LEN/bodyLen — so they serve as the SPIKE
  // GUARD, not as the measurement: an extremum reaching more than SPIKE_TOL
  // beyond the percentile surface is the very outlier the percentile scale
  // chose to ignore, and must not drag the lamp/badge/nitro anchors with it;
  // such a side falls back to the percentile surface and says so. (PR #21 r3
  // measured percentile-vs-percentile and read a constant ±2.275 for all six
  // cars: that was the identity, not the body.)
  const endPairs = [toWorld([0, 0, min[2]])[2], toWorld([0, 0, max[2]])[2]]
  const band = TARGET_LEN / 2 // == |toWorld(p99)| exactly: (p99−mid)·scale with
  // scale = TARGET_LEN/(p99−p1) is the normalisation identity, see the
  // comment above. It is the spike CEILING, never a measurement.
  const SPIKE_TOL = POSE.spikeTol
  const spikeClamped = { nose: false, tail: false }
  const endFace = (v, side) => {
    if (Math.abs(v) <= band + SPIKE_TOL) return v
    spikeClamped[side] = true // durable evidence says which side, if any, clamped
    console.warn(`[cars] ${id}: ${side} extremum ${v.toFixed(3)} m sits more than ${SPIKE_TOL} m beyond the percentile body end — treated as a spire, using the percentile surface`)
    return Math.sign(v) * band
  }
  const bodyNearZ = endFace(Math.min(...endPairs), 'nose')
  const bodyFarZ = endFace(Math.max(...endPairs), 'tail')
  // A clamped TAIL is a review event, not a ship (PR #21 r5 t5): logoAnchor
  // z and nitroAnchor z derive from bodyFarZ, so a percentile-clamped tail
  // would bake the badge and the flame origins INSIDE the real shell (fins
  // > band + SPIKE_TOL), and the carassets anchor-formula asserts would
  // faithfully certify the burial. No shipped car tail-clamps today; if a
  // partner model does, fix the drop list or add an explicit per-car anchor
  // policy — do not ship anchors the eye will call a bug. Nose-side clamps
  // stay legal: only lampZ derives from them, every shipped lampGlow is
  // false, and the glow plane rides the measured percentile surface.
  if (spikeClamped.tail)
    fail(`${id}: tail extremum exceeds the percentile surface by > ${SPIKE_TOL} m — badge/nitro anchors would bake inside the shell; review the drop list`)
  // roof height off the percentile too (PR #21 r4): the raw max[Y] let an
  // antenna survive pruning and report the 930's topY as 2.049 against
  // 0.96–1.33 for the other five — anchors capped by "roof" rode the spire.
  const bodyTopY = (percentile(bodyPts, 1, 0.99) - sitRef) * scale
  // how far the raw sampled cloud tops the p99 roof — durable evidence that
  // the percentile is not being dragged by a >1%-mass spire (strided
  // sampling weights SAMPLES, not area; PR #21 r5 t12). Beyond the warn
  // threshold a human looks at the frame before the table ships; the
  // carassets tie-in re-measures p99 from ALL vertices as the hard check.
  const ySpread = +(((Math.max(...bodyPts.map((p) => p[1])) - sitRef) * scale) - bodyTopY).toFixed(3)
  if (ySpread > POSE.ySpikeWarn) console.warn(`[cars] ${id}: raw cloud max[Y] sits ${ySpread} m above the p99 roof — a small prim dominates the 1% tail; inspect the topY-derived anchors`)
  // tail-cluster roof for the badge height (needs bodyFarZ, so after endFace).
  // An EMPTY window is a measurement failure, not a fallback (PR #21 r5 t4):
  // the old `: max[1]` silently returned the whole-car raw roof — the very
  // antenna value r4 removed from bodyTopY — and the badge rode it, report
  // still claiming "p99 tail roof". Fail and raise the sample cap instead.
  const tailPts = bodyPts.filter((p) => toWorld(p)[2] >= bodyFarZ - CONTRACT.badge.tailWindow)
  if (tailPts.length === 0)
    fail(`${id}: tail cluster empty (no sampled vertex within ${CONTRACT.badge.tailWindow} m of the tail face) — striding skipped the tail; raise the sample cap`)
  const tailTopY = (percentile(tailPts, 1, 0.99) - sitRef) * scale

  // 7. write + budgets + report
  // TANGENT guard (PR #21 r4 audit): Sketchfab wheel bakes export sidewall
  // vertices whose tangent is ±normal (carrera rear tires: 27 of 204). The
  // shader's bitangent = normalize(cross(n,t)) then NaNs; the fragment is
  // discarded while SwiftShader's tiler still corrupts the surrounding
  // draws' depth — the entire car_model_carrera pose frame rendered black
  // left of x≈960 while the mesh's own data looked spotless. Fix once, in
  // the durable artifact: Gram-Schmidt every TANGENT against its NORMAL
  // (stable perpendicular for fully-parallel pairs).
  const tangentFixed = sanitizeTangents(doc, id)
  if (tangentFixed) console.log(`[cars] ${id}: sanitized ${tangentFixed} degenerate tangent vertex/vertices`)
  // STAGED write (PR #21 r5 t13): the bake lands in a tmp sibling; the
  // budgets gate the STAGED bytes; only then rename over the tracked GLB.
  // The old order wrote public/models/<id>.glb first and rmSync'd it when a
  // budget check failed — one over-budget partner deleted the committed
  // asset from the working tree (next suite red with ENOENT, wrong blame).
  // The tmp suffix matches the *.tmp gitignore, like emit-rigs' staging.
  const out = join(OUT, `${id}.glb`)
  const staged = `${out}.${randomUUID()}.tmp`
  // If this ever fails, the STAGED_RE sweeper above is blind to the new
  // name and ctrl-C corpses will come back as "untracked strays" (r7 t9).
  if (!STAGED_RE.test(staged)) fail(`${id}: staged path "${staged}" does not match STAGED_RE — fix the writer or the sweep breaks`)
  // writeBinary, NOT io.write(staged): NodeIO picks GLB-vs-text-gltf from
  // the file EXTENSION (/\.glb$/), and a .tmp staged path silently became a
  // TEXT glTF plus a sidecar .bin of loose textures sprayed into
  // public/models (r5 self-catch: the first staged bake wrote a 69 KB
  // `{"asset"` file over the tracked GLB). writeBinary returns the exact
  // bytes we stage and hash — one buffer, no format inference, no race.
  const stagedBuf = Buffer.from(await io.writeBinary(doc))
  writeFileSync(staged, stagedBuf)
  const bytes = stagedBuf.byteLength
  // tris is measured HERE, on the exact document those bytes came from —
  // the container-side tie-in decodes the same bytes and must replay this
  // number digit for digit (r5: the mid-pipeline measure shipped reports
  // 1945 tris away from their own GLB)
  const tris = trisOf()
  const rig = {
    wheelRadius: CORNERS.map((c) => +(wheelReport[c].radius * scale).toFixed(3)),
    // WORLD space, emitted through the ONE pose transform above (nose
    // convention: front wheels at −z for every car, left hubs at −x).
    wheelPos: CORNERS.map((c) => toWorld(wheelReport[c].center).map((v) => +v.toFixed(3))),
    groundClearance: +groundClearance.toFixed(3),
    bakedPaint,
    // All six shipped models carry BAKED head-/tail-light textures (verified
    // in the camfix captures, PR #21 review round 2). Runtime glow rectangles
    // were therefore always wrong: buried at ±2.16 inside the shell they were
    // invisible (the original finding), and measured outboard they float as
    // opaque slabs over the baked lamps. The runtime honours this flag — a
    // future lamp-less GLB flips it true and the rectangles return.
    lampGlow: false,
    // world-z of the lamp faces, MEASURED off the body bbox (same transform as
    // wheelPos), pushed 12 mm outboard so the glow planes sit in front of the
    // shell instead of buried ~11 cm inside it at the old fixed ±2.16.
    lampZ: [+(bodyNearZ - 0.012).toFixed(3), +(bodyFarZ + 0.012).toFixed(3)],
    // rear badge decal on the TAIL (+z): z is the measured tail face + 20 mm;
    // y is measured off the TAIL cluster's p99 height (vertices whose world
    // z sits within 350 mm of the tail face), NOT the whole-car roof — the
    // old min(groundClearance + 0.35, bodyTopY − 0.05) never fired its
    // second term on a real car (roof ≫ tail), so all six shipped the
    // constant and the badge floated at spoiler height over low decks
    // (PR #21 r4: every committed report had logoY === gc + 0.35). Floored
    // at gc + 0.08 so a measurement near the road cannot bury the decal.
    logoAnchor: [0, +Math.max(groundClearance + CONTRACT.badge.minAboveGc, Math.min(groundClearance + CONTRACT.badge.maxAboveGc, tailTopY - CONTRACT.badge.tailUnder)).toFixed(3), +(bodyFarZ + 0.02).toFixed(3)],
    // nitro nozzles MEASURED at the tail face, 150 mm inboard so the 1.1 m
    // cone (which grows toward +z from its origin) spits its plume out of the
    // bumper: the old TARGET_LEN/2 − 0.05 constant put the 930's flame origin
    // at 2.345 against a shell ending at 2.384 — over half the plume inside
    // the body. The runtime attaches AT this point; no further nudge.
    nitroAnchor: [[-0.18, +(groundClearance * 0.6 + 0.12).toFixed(3), +(bodyFarZ - 0.15).toFixed(3)], [0.18, +(groundClearance * 0.6 + 0.12).toFixed(3), +(bodyFarZ - 0.15).toFixed(3)]],
  }
  const report = {
    id, bytes, tris, wheels: wheelReport, scale: +scale.toFixed(4), bakedPaint, rig,
    // sha256 ties the report to THE EXACT GLB it measured. Reports are
    // committed under rigs/reports/ and CI re-hashes public/models against
    // them, then regenerates CarRigs.ts byte-for-byte — a hand-edited table
    // or an out-of-sync GLB both fail the unit suite (PR #21 r3: reports
    // lived only in disposable build/, so the table was unregeneratable in CI).
    glbSha256: createHash('sha256').update(stagedBuf).digest('hex'),
    // orientation-agnostic world box (percentile body box, scaled) — the
    // evidence the runtime wheel/anchor checks compare against.
    worldBox: { nearZ: +bodyNearZ.toFixed(3), farZ: +bodyFarZ.toFixed(3), topY: +bodyTopY.toFixed(3), tailTopY: +tailTopY.toFixed(3) },
    // raw sampled max[Y] minus the p99 roof (see the warn above) — durable
    // evidence for how close a spire rode the percentile (PR #21 r5 t12)
    ySpread,
    // which end-face sides exceeded the percentile ceiling (null/false today;
    // durable evidence the anchors were measured, not clamped guesses)
    spikeClamped,
    // degenerate-tangent vertices repaired by the write-time guard above
    // (evidence the guard ran; 0 = source was already clean)
    tangentSanitized: tangentFixed,
  }
  // committed evidence — the ONE report location (PR #21 r4: the old
  // build/cars twin was gitignored and header :24 led maintainers there).
  // CI ties public/models/<id>.glb to glbSha256 and re-derives CarRigs.ts.
  // Budget gates run FIRST, on the STAGED bytes: a failing run must not
  // leave a self-consistent GLB+report pair (hash included) in the tracked
  // tree, and must not touch the previously committed GLB either.
  if (tris > 60000) { rmSync(staged, { force: true }); fail(`${id}: tri budget exceeded (${tris} > 60000)`) }
  if (bytes > 4 * 1024 * 1024) { rmSync(staged, { force: true }); fail(`${id}: ${(bytes / 1e6).toFixed(1)} MB > 4 MB per-car budget — drop texture size or tri budget`) }
  renameSync(staged, out)
  writeFileSync(join(root, 'rigs', 'reports', `${id}.report.json`), JSON.stringify(report, null, 2))
  console.log(`[cars] ${id}: ${(bytes / 1e6).toFixed(1)} MB, ${tris} tris, bakedPaint=${bakedPaint}, rig:`)
  console.log(`  ${id}: ${JSON.stringify(rig)},`)
  return report
}

/** exact quantile of a coordinate column (linear interpolation between ranks).
 * The rig measurements (body ends, pose scale) must survive a single stray
 * spire in the source mesh, so they read percentiles, never a raw bbox. */
/**
 * Repair degenerate TANGENTs and audit NORMALs across the document (see the
 * call site). EVERY threshold below is judged on the NORMALIZED normal
 * (PR #21 r6 t5): glTF demands unit normals but no validator enforces it,
 * and these thresholds are calibrated for unit vectors — judging the raw
 * normal let t ∥ n leave "repaired" output still parallel (n=(0.5,0,0),
 * t=(1,0,0) shipped at dot 0.5 under the old 0.99 wall) while the SAME
 * geometry at |n|=2 tripped the post-scan. One normalize, one verdict.
 * Scope is the whole document AND both attributes (r6 t4): the zero/NaN
 * NORMAL audit runs on every prim carrying a NORMAL — the flat-shaded
 * majority ship NORMAL without TANGENT, and the shader lights with that
 * normal whether or not it has a tangent frame. A TANGENT+NORMAL pair whose
 * vertex COUNTS disagree fails the bake (r6 t11: the old code skipped such
 * pairs, shipping un-repaired geometry that the carassets equality assert
 * then reddened forever — one policy, enforced here, enforced there). NaN
 * is unfixable data so it is REPLACED with a clean perpendicular; a
 * non-finite or non-±1 w collapses to its own sign (NaN → +1) — three.js
 * multiplies the bitangent by t.w, so a NaN/zero w is the same black-frame
 * class as a NaN xyz, and keeping the sign preserves the frame's handedness
 * (r6 t3).
 * A zero normal cannot be repaired toward anything, so the car FAILS rather
 * than ship a shader bomb. A TANGENT WITHOUT A NORMAL also fails the bake
 * (PR #21 r7 t5: the pair predicate has nothing to judge against, three.js
 * cannot light it, and a silent skip let one TANGENT-only prim smuggle
 * quantized/NaN tangents past every pass — the exact m04 asymmetry run
 * through the other door). The magnitude of t is judged too: a finite
 * monster like (1e20,0,0) normalizes clean in f64 but its fp32 GPU copy
 * overflows dot(t,t) to INF inside the shader's bitangent normalize —
 * the same NaN-black class r4 shipped, so |t| outside (unitFloor, magMax)
 * is repaired to a unit direction. Every threshold is a car-contract.json
 * `tangent` key (r7 t11): the carassets gate imports the SAME object, so
 * a "tighten the gate" commit that forgets the pipeline is now a compile-
 * visible edit, not a silent half-move. Every pass ends with a full
 * re-scan (w included): one surviving degenerate/NaN vertex aborts the
 * bake.
 */
function sanitizeTangents(doc, id) {
  const TANG = CONTRACT.tangent
  let fixed = 0
  const unit = (n) => {
    const l = Math.hypot(n[0], n[1], n[2])
    if (!(l > TANG.unitFloor)) return null
    return [n[0] / l, n[1] / l, n[2] / l]
  }
  // true when the (unit n, any t) pair would make the shader's bitangent
  // NaN or INF: zero-length or NaN tangent, a finite monster that fp32
  // overflows in the shader's own normalize (r7 t5: dot(1e20,1e20) = INF →
  // 0/0 → NaN bitangent), near-parallel with a collapsed cross product,
  // or any NaN in the products. Judges t only through its own direction.
  const badPair = (un, t) => {
    const tl = Math.hypot(t[0], t[1], t[2])
    if (!(tl > TANG.unitFloor) || !(tl < TANG.magMax)) return true
    const u = [t[0] / tl, t[1] / tl, t[2] / tl]
    const dot = un[0] * u[0] + un[1] * u[1] + un[2] * u[2]
    const cx = un[1] * u[2] - un[2] * u[1]
    const cy = un[2] * u[0] - un[0] * u[2]
    const cz = un[0] * u[1] - un[1] * u[0]
    if (!(Number.isFinite(dot) && Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz))) return true
    return Math.abs(dot) > TANG.pairDot && Math.hypot(cx, cy, cz) < TANG.pairCross
  }
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const T = prim.getAttribute('TANGENT')
      const N = prim.getAttribute('NORMAL')
      // r7 t5: a tangent frame with no normal to be tangent to is a broken
      // bake, not an audit edge case — nothing judges or consumes it, and
      // skipping it silently was the door a quantized/NaN TANGENT walked
      // through while every pass looked the other way.
      if (T && !N)
        fail(`${id}: mesh ${mesh.getName()} declares TANGENT without NORMAL — no pair exists to audit; fix the source bake`)
      if (!N) continue
      // float32 is the contract (weld/simplify upstream already require it);
      // a quantized normal/tangent would sail past every decode-side gate
      // silently — enforced on NORMAL alone too, not only inside pairs
      for (const [name, a] of [['NORMAL', N], ['TANGENT', T]]) {
        if (a && (a.getComponentType() !== 5126 || a.getNormalized()))
          fail(`${id}: mesh ${mesh.getName()} ${name} is not float32 — the pipeline contract is float32`)
      }
      if (T && T.getCount() !== N.getCount())
        fail(`${id}: mesh ${mesh.getName()} TANGENT count ${T.getCount()} != NORMAL count ${N.getCount()} — a desynced pair cannot be audited vertex-wise; fix the source bake`)
      const count = N.getCount()
      for (let i = 0; i < count; i++) {
        const un = unit(N.getElement(i, [0, 0, 0]))
        if (!un) fail(`${id}: mesh ${mesh.getName()} vertex ${i} has a zero/NaN NORMAL — unreparable, fix the source bake`)
        if (!T) continue // NORMAL-only prim: audited above, nothing to repair
        const t0 = T.getElement(i, [0, 0, 0, 1])
        const wBad = !(t0[3] === 1 || t0[3] === -1)
        if (!badPair(un, [t0[0], t0[1], t0[2]]) && !wBad) continue
        // NaN skips Gram-Schmidt entirely (any NaN input re-poisons the
        // output); a zero-length Gram-Schmidt result falls to the same
        // deterministic perpendicular. On the UNIT normal, t − (t·n̂)n is
        // the complete Gram-Schmidt step — the |n|² divisor is already gone.
        let t = [t0[0], t0[1], t0[2]]
        const dot = un[0] * t[0] + un[1] * t[1] + un[2] * t[2]
        const cx = un[1] * t[2] - un[2] * t[1]
        const cy = un[2] * t[0] - un[0] * t[2]
        const cz = un[0] * t[1] - un[1] * t[0]
        const clean = Number.isFinite(dot) && Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz)
        if (clean) t = [t[0] - dot * un[0], t[1] - dot * un[1], t[2] - dot * un[2]]
        let len = Math.hypot(t[0], t[1], t[2])
        // Inf magnitudes normalize to 0/0 = NaN, so they join NaN in the
        // REPLACED branch (r7 t5): no repair arithmetic survives them.
        if (!(len > 1e-5) || !Number.isFinite(len)) {
          const ax = Math.abs(un[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
          t = [un[1] * ax[2] - un[2] * ax[1], un[2] * ax[0] - un[0] * ax[2], un[0] * ax[1] - un[1] * ax[0]]
          len = Math.hypot(t[0], t[1], t[2]) || 1
        }
        T.setElement(i, [t[0] / len, t[1] / len, t[2] / len, wBad ? (t0[3] < 0 ? -1 : 1) : t0[3]])
        fixed++
      }
    }
  }
  // post-repair scan: the function's promise is "the document leaves here
  // shader-safe", not "we tried" — anything still degenerate aborts the
  // bake. Same unit-judged rule, and it reads the fourth tangent component
  // too (r6 t3: the old scan never looked at w, so a NaN-w vertex was
  // certified "sanitized" while three.js' bitangent = cross(n,t)·t.w was
  // still NaN).
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const T = prim.getAttribute('TANGENT')
      const N = prim.getAttribute('NORMAL')
      if (!T || !N) continue // counts enforced equal above
      for (let i = 0; i < T.getCount(); i++) {
        const un = unit(N.getElement(i, [0, 0, 0]))
        if (!un) fail(`${id}: mesh ${mesh.getName()} vertex ${i} lost its NORMAL to the sanitizer`)
        const t = T.getElement(i, [0, 0, 0, 1])
        if (!(t[3] === 1 || t[3] === -1) || badPair(un, [t[0], t[1], t[2]]))
          fail(`${id}: mesh ${mesh.getName()} vertex ${i} left the sanitizer degenerate/NaN — refusing to bake`)
      }
    }
  }
  return fixed
}

function percentile(pts, axis, q) {
  const v = pts.map((p) => p[axis]).sort((a, b) => a - b)
  if (!v.length) return 0
  const i = (v.length - 1) * q
  const lo = Math.floor(i)
  const hi = Math.ceil(i)
  return v[lo] + (v[hi] - v[lo]) * (i - lo)
}

/* synthesized meshes (no three.js in node: hand-built accessors) */
function primFromSubset(doc, src, verts, triList, material) {
  const out = doc.createPrimitive()
  // POSITION/NORMAL must land in WORLD space (the pivot node is identity and
  // the wheel report / brake / caliper are all measured in world): copying the
  // source array would bake wheels at their SOURCE node's local origin — the
  // merged Sketchfab wheel meshes put all four wheels around (0,0,0), which
  // once shipped every GLB with its wheels stacked inside the cabin.
  const worldNrm = src.getAttribute('NORMAL') && verts.every((v) => v.nrm)
  for (const semantic of src.listSemantics()) {
    if (semantic === 'POSITION' || (semantic === 'NORMAL' && worldNrm)) {
      const dst = new Float32Array(verts.length * 3)
      for (let v = 0; v < verts.length; v++) {
        const s = semantic === 'POSITION' ? verts[v].world : verts[v].nrm
        dst[v * 3] = s[0]; dst[v * 3 + 1] = s[1]; dst[v * 3 + 2] = s[2]
      }
      out.setAttribute(semantic, doc.createAccessor().setType(Accessor.Type.VEC3).setArray(dst))
      continue
    }
    const a = src.getAttribute(semantic)
    const arr = a?.getArray()
    if (!arr) continue
    const es = a.getElementSize()
    const dst = new arr.constructor(verts.length * es)
    for (let v = 0; v < verts.length; v++) for (let k = 0; k < es; k++) dst[v * es + k] = arr[verts[v].li * es + k]
    const acc = doc.createAccessor().setType(a.getType()).setArray(dst)
    if (a.getNormalized && a.getNormalized()) acc.setNormalized(true)
    out.setAttribute(semantic, acc)
  }
  const Ctor = verts.length > 65535 ? Uint32Array : Uint16Array
  const idx = new Ctor(triList.length * 3)
  let o = 0
  for (const t of triList) for (const i of t) idx[o++] = i
  out.setIndices(doc.createAccessor().setType(Accessor.Type.SCALAR).setArray(idx))
  if (material) out.setMaterial(material)
  return out
}
/** per-face normals for the synthesized disc/caliper geometry. MeshStandard-
 *  shaded primitives WITHOUT a NORMAL attribute make three sample an unbound
 *  attribute (zeros) → normalize(0) = NaN → one NaN pixel blooms across the
 *  whole HDR chain (black canvas under ANGLE/OpenGL, invisible under
 *  SwiftShader). Flat faces ⇒ last-write-per-vertex is exact. */
function flatNormalAttr(doc, pos, idx) {
  const n = new Float32Array(pos.length)
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const ia = idx[t] * 3, ib = idx[t + 1] * 3, ic = idx[t + 2] * 3
    const ux = pos[ib] - pos[ia], uy = pos[ib + 1] - pos[ia + 1], uz = pos[ib + 2] - pos[ia + 2]
    const vx = pos[ic] - pos[ia], vy = pos[ic + 1] - pos[ia + 1], vz = pos[ic + 2] - pos[ia + 2]
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const l = Math.hypot(nx, ny, nz) || 1
    nx /= l; ny /= l; nz /= l
    for (const i of [ia, ib, ic]) { n[i] = nx; n[i + 1] = ny; n[i + 2] = nz }
  }
  return doc.createAccessor().setType(Accessor.Type.VEC3).setArray(n)
}
function buildDiscMesh(doc, name, radius, cx, cy, cz) {
  const SEGS = 20
  const pos = [], idx = []
  // disc in the y-z plane (axle along x), at the hub centre
  pos.push(cx, cy, cz)
  for (let i = 0; i <= SEGS; i++) {
    const a = (i / SEGS) * Math.PI * 2
    pos.push(cx, cy + Math.cos(a) * radius, cz + Math.sin(a) * radius)
  }
  for (let i = 1; i <= SEGS; i++) idx.push(0, i, i + 1)
  const p = doc.createAccessor().setType(Accessor.Type.VEC3).setArray(new Float32Array(pos))
  const inx = doc.createAccessor().setType(Accessor.Type.SCALAR).setArray(new Uint16Array(idx))
  const mat = doc.createMaterial(MAT_BRAKE_DISC).setBaseColorFactor([0.25, 0.25, 0.27, 1]).setRoughnessFactor(0.5).setMetallicFactor(0.6)
  const mesh = doc.createMesh(name).addPrimitive(doc.createPrimitive().setAttribute('POSITION', p).setAttribute('NORMAL', flatNormalAttr(doc, pos, idx)).setIndices(inx).setMaterial(mat))
  return doc.createNode(name).setMesh(mesh)
}
function buildCaliperMesh(doc, name, wheelR, cx, cy, cz, sideSign = 1) {
  const w = 0.02, h = wheelR * 0.36, d = wheelR * 0.5
  const ox = cx - sideSign * 0.005 // hug the inboard face of the wheel
  const y0 = cy + wheelR * 0.18, z0 = cz - d / 2
  const box = [
    [ox, y0, z0], [ox + w, y0, z0], [ox + w, y0 + h, z0], [ox, y0 + h, z0],
    [ox, y0, z0 + d], [ox + w, y0, z0 + d], [ox + w, y0 + h, z0 + d], [ox, y0 + h, z0 + d],
  ]
  const faces = [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 3, 7, 4]]
  const pos = [], idx = []
  for (const f of faces) {
    const b = pos.length / 3
    for (const v of f) pos.push(...box[v])
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3)
  }
  const p = doc.createAccessor().setType(Accessor.Type.VEC3).setArray(new Float32Array(pos))
  const inx = doc.createAccessor().setType(Accessor.Type.SCALAR).setArray(new Uint16Array(idx))
  const mat = doc.createMaterial(MAT_CALIPER_PAINT).setBaseColorFactor([0.76, 0.23, 0.16, 1]).setRoughnessFactor(0.4)
  const mesh = doc.createMesh(name).addPrimitive(doc.createPrimitive().setAttribute('POSITION', p).setAttribute('NORMAL', flatNormalAttr(doc, pos, idx)).setIndices(inx).setMaterial(mat))
  return doc.createNode(name).setMesh(mesh)
}

const ids = process.argv.slice(2).filter((a) => !a.startsWith('-'))
if (ids.length === 0) Object.keys(CARS).forEach((k) => ids.push(k))
for (const id of ids) {
  if (!CARS[id]) fail(`unknown car '${id}' — known: ${Object.keys(CARS).join(', ')}; run \`npm run optimize-cars\` for all`)
  await processCar(id)
}
const total = ids.reduce((a, id) => a + readFileSync(join(OUT, `${id}.glb`)).byteLength, 0)
console.log(`[cars] total ${(total / 1e6).toFixed(1)} MB across ${ids.length} cars (budget 12 MB)`)
if (total > 12 * 1024 * 1024) fail(`total ${(total / 1e6).toFixed(1)} MB > 12 MB — tighten budgets`)
// Sweep stale staged tmps left by a bake killed between writeFileSync and
// renameSync (Ctrl-C, OOM). They are .gitignored so the checkout looks
// clean, but the end-of-run GLBs-only gate below would blame whatever run
// happens to finish next for the previous run's corpse (PR #21 r6 t1).
// AGE GUARD (r7 t9): two terminals may per-car-bake in parallel — the
// documented tuning workflow — so only corpses older than a whole bake
// (30 min) die here; a live sibling run's staged file is minutes young.
for (const f of readdirSync(OUT))
  if (STAGED_RE.test(f) && Date.now() - statSync(join(OUT, f)).mtimeMs > 30 * 60_000) rmSync(join(OUT, f))
// OUT is GLBs-only by contract (git tracks exactly these six files). A
// format slip — e.g. io.write inferring text-gltf from an unexpected staged
// extension — sprays sidecar .bin/webp next to the models, which the game
// never fetches but CI shasums and reviewers read (r5 self-catch). Fail
// loudly instead of shipping a directory that drifts from the checkout.
// expected is the FULL tracked set, not the argv subset: `optimize-cars
// carrera` must not report the other five committed GLBs as "strays"
// (r6 t1 — partial runs are the documented single-car tuning workflow).
{
  const expected = new Set(Object.keys(CARS).map((id) => `${id}.glb`))
  const stray = readdirSync(OUT).filter((f) => !expected.has(f))
  if (stray.length) fail(`public/models holds untracked strays: ${stray.join(', ')} — the bake wrote sidecars; clean them and fix the writer`)
}
void existsSync; void dirname
