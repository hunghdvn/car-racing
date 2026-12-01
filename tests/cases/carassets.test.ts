import { test, assert } from '../harness'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { RIG_BANDS } from '../../src/assets/CarShared'
import CAR_CONTRACT from '../../src/assets/car-contract.json'
import { CAR_SPECS, rigKeyOf } from '../../src/vehicles/CarSpecs'
import { CAR_RIGS } from '../../src/assets/CarRigs'

/** decode-or-fail: the node harness's assert is deliberately `: void`
 * (an assertion SIGNATURE would carry stale narrowing across liveFrame()-
 * style external mutations in unrelated suites), so decoder results —
 * floatVecs/world.get/unit — get their null gate through this one-liner
 * instead of a non-null `!` (PR #21 r6 t2/t7/t14). */
function must<T>(v: T, msg: string): NonNullable<T> {
  assert(v != null, msg)
  return v as NonNullable<T>
}

/* Static container gates for the committed real-car GLBs (Task 2/4). The
 * files are parsed as raw GLB containers — 12-byte header, then chunk
 * length/type/data. NOTE: chunk DATA starts at byte 20 (the plan's snippet
 * said 24; that off-by-four parses spaces and fails on the first car).
 * No three.js, no fetch: a corrupted or misrigged asset must fail the node
 * suite, not the browser battery. */

interface GlbJson {
  nodes?: Array<{ name?: string; children?: number[]; mesh?: number; translation?: number[]; rotation?: number[]; scale?: number[] }>
  meshes?: Array<{ name?: string; primitives: Array<{ attributes: Record<string, number>; material?: number; indices?: number }> }>
  materials?: Array<{ name?: string }>
  accessors?: Array<{ bufferView: number; byteOffset?: number; componentType: number; count: number; type: string }>
  bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }>
  scenes?: Array<{ nodes?: number[] }>
}

function glbJson(path: string): GlbJson {
  const buf = readFileSync(path)
  assert(buf.readUInt32LE(0) === 0x46546c67, `${path}: glTF magic`)
  const type = buf.readUInt32LE(16)
  assert(type === 0x4e4f534a, `${path}: JSON chunk first`)
  const len = buf.readUInt32LE(12)
  return JSON.parse(buf.subarray(20, 20 + len).toString('utf8'))
}

/**
 * A decoded GLB container: parse the JSON chunk ONCE and hand out typed
 * views over the BIN chunk (PR #21 r5 t3: POSITION was never decoded
 * anywhere, so every measurement in the reports was self-declared —
 * this is the tie-in that re-measures them from the bytes we actually
 * ship).
 */
class Glb {
  readonly path: string
  readonly j: GlbJson
  private readonly dv: DataView
  private readonly binStart: number
  private readonly binEnd: number
  constructor(path: string) {
    const buf = readFileSync(path)
    assert(buf.readUInt32LE(0) === 0x46546c67, `${path}: glTF magic`)
    assert(buf.readUInt32LE(16) === 0x4e4f534a, `${path}: JSON chunk first`)
    const len = buf.readUInt32LE(12)
    this.j = JSON.parse(buf.subarray(20, 20 + len).toString('utf8'))
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    this.binStart = 28 + len
    // The BIN chunk header sits right after the JSON chunk DATA: a second
    // [length][type] pair. Its length is the only honest read horizon — an
    // accessor whose count says "2.6 billion floats" must trip THIS assert
    // and name the file, not a DataView RangeError two loops later that
    // kills the whole node process with no car id in sight (PR #21 r6 t14).
    this.binEnd = this.binStart + buf.readUInt32LE(20 + len)
    assert(this.binEnd <= buf.byteLength, `${path}: BIN chunk length exceeds the file`)
    this.path = path
  }
  private inBin(byteStart: number, byteLen: number, what: string): void {
    assert(byteStart >= this.binStart && byteStart + byteLen <= this.binEnd,
      `${this.path}: ${what} reads [${byteStart}, ${byteStart + byteLen}) outside the BIN chunk [${this.binStart}, ${this.binEnd}) — corrupt accessor/geometry`)
  }
  private base(view: { byteOffset?: number }, acc: { byteOffset?: number }): number {
    return this.binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  }
  /** Decode one float32 VEC3/VEC4 accessor, honouring interleave (byteStride).
   * Null means "absent / not float32 / not a vector" — callers that REQUIRE
   * vertices assert isFloat32 first (r6 t2) so null never doubles as a skip. */
  floatVecs(accIndex: number): Float32Array | null {
    const acc = this.j.accessors?.[accIndex]
    if (!acc) return null
    const view = this.j.bufferViews?.[acc.bufferView]
    if (!view) return null
    if (acc.componentType !== 5126) return null
    const comps = acc.type === 'VEC4' ? 4 : acc.type === 'VEC2' ? 2 : 3
    if (!Number.isInteger(comps) || !['VEC2', 'VEC3', 'VEC4'].includes(acc.type)) return null
    if (acc.count === 0) return new Float32Array(0)
    const stride = (view.byteStride ?? comps * 4) / 4
    const base = this.base(view, acc)
    this.inBin(base, (acc.count - 1) * stride * 4 + comps * 4,
      `accessor #${accIndex} (${acc.type} × ${acc.count})`)
    const out = new Float32Array(acc.count * comps)
    for (let i = 0; i < acc.count; i++)
      for (let k = 0; k < comps; k++) out[i * comps + k] = this.dv.getFloat32(base + (i * stride + k) * 4, true)
    return out
  }
  isFloat32(accIndex: number): boolean {
    const acc = this.j.accessors?.[accIndex]
    return !!acc && acc.componentType === 5126
  }
  /** Decode an index accessor (SCALAR, any unsigned component type). */
  uints(accIndex: number): ArrayLike<number> | null {
    const acc = this.j.accessors?.[accIndex]
    if (!acc) return null
    const view = this.j.bufferViews?.[acc.bufferView]
    if (!view || acc.type !== 'SCALAR') return null
    if (acc.count === 0) return new Uint32Array(0)
    const elem = acc.componentType === 5125 ? 4 : acc.componentType === 5123 ? 2 : 1
    const stride = view.byteStride ?? elem
    const base = this.base(view, acc)
    this.inBin(base, (acc.count - 1) * stride + elem, `index accessor #${accIndex} (${acc.count} × ${elem}B)`)
    const read = acc.componentType === 5125 ? (o: number) => this.dv.getUint32(o, true)
      : acc.componentType === 5123 ? (o: number) => this.dv.getUint16(o, true)
      : (o: number) => this.dv.getUint8(o)
    const out = new Uint32Array(acc.count)
    for (let i = 0; i < acc.count; i++) out[i] = read(base + i * stride)
    return out
  }
}

type GlbNode = NonNullable<GlbJson['nodes']>[number]

/** the vr-rig subtree's WORLD matrix chain, composed from the container
 * (PR #21 r5 n14/t3). NOT just the grouper TRS: gltf-transform's pipeline
 * keeps authored intermediate node TRS — some Sketchfab bakes carry real
 * translations on interior nodes (930), so decoding raw POSITION and
 * applying only the grouper measures a DIFFERENT space than what the GPU
 * and the pipeline's toWorld see. The tie-in probe caught this: r34's roof
 * read p99 0.874 against the report's true 1.29 under grouper-only bake.
 * world(node) = local(root)·…·local(node), vertex baked through it. */
function grouperWorld(j: GlbJson): Map<GlbNode, Float64Array> {
  const byName = new Map((j.nodes ?? []).map((n, i) => [n.name ?? `#${i}`, i]))
  const gi = byName.get('vr-rig')
  assert(gi != null, 'vr-rig node missing')
  const local = (i: number): Float64Array => {
    const n = j.nodes![i]
    const [tx, ty, tz] = n.translation ?? [0, 0, 0]
    const [sx, sy, sz] = n.scale ?? [1, 1, 1]
    const [qx, qy, qz, qw] = n.rotation ?? [0, 0, 0, 1]
    const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz
    const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2
    const wx = qw * x2, wy = qw * y2, wz = qw * z2
    const m = new Float64Array(16)
    m[0] = (1 - (yy + zz)) * sx; m[1] = (xy + wz) * sx; m[2] = (xz - wy) * sx
    m[4] = (xy - wz) * sy; m[5] = (1 - (xx + zz)) * sy; m[6] = (yz + wx) * sy
    m[8] = (xz + wy) * sz; m[9] = (yz - wx) * sz; m[10] = (1 - (xx + yy)) * sz
    m[12] = tx; m[13] = ty; m[14] = tz; m[15] = 1
    return m
  }
  const mul = (a: Float64Array, b: Float64Array): Float64Array => {
    const o = new Float64Array(16)
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 4; r++)
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]
    return o
  }
  // descend from vr-rig (its own TRS is the pose; it is a scene root): the
  // WORLD matrix of a mesh node = grouper · every descendant local TRS
  // above the mesh. Precompute once; ties decode through it per node.
  const world = new Map<GlbNode, Float64Array>()
  const seed = new Float64Array(16)
  seed[0] = seed[5] = seed[10] = seed[15] = 1 // the IDENTITY: ones on the
  // diagonal, not just m[15] — a half-filled seed zeroes the linear block
  // and every "world" vertex collapses to the grouper translation (r5
  // self-catch: the tie-in measured p99 0.000 across every car)
  const down = (i: number, acc: Float64Array): void => {
    const m = mul(acc, local(i))
    world.set(j.nodes![i], m)
    for (const c of j.nodes![i].children ?? []) down(c, m)
  }
  down(gi!, seed)
  return world
}

/** apply a composed world matrix to a decoded vertex */
function mv(m: Float64Array, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}

/** p99-style quantile over a numeric column — same interpolation the
 * pipeline's percentile() uses, so test and pipeline agree by construction. */
function p99(col: number[], q: number): number {
  const v = col.slice().sort((a, b) => a - b)
  if (!v.length) return NaN
  const i = (v.length - 1) * q
  const lo = Math.floor(i), hi = Math.ceil(i)
  return v[lo] + (v[hi] - v[lo]) * (i - lo)
}

const CORNERS = ['fl', 'fr', 'rl', 'rr'] as const
const GB = 1024 * 1024

for (const spec of CAR_SPECS) {
  const id = spec.id
  const path = `public/models/${id}.glb`

  test(`carassets/${id}: file within budget`, () => {
    assert(existsSync(path), `${path} must be committed`)
    const bytes = statSync(path).size
    assert(bytes > 100 * 1024, `${path} suspiciously tiny (${bytes} B)`)
    assert(bytes <= 4 * GB, `${path} over the 4 MB per-car budget (${(bytes / GB).toFixed(1)} MB)`)
  })

  test(`carassets/${id}: canonical wheel rig in the container`, () => {
    const j = glbJson(path)
    const names = (j.nodes ?? []).map((n) => n.name ?? '')
    for (const c of CORNERS) {
      assert(names.filter((n) => n === `wheel-${c}-lr`).length === 1, `${path}: exactly one wheel-${c}-lr node`)
      // the brake disc must hang UNDER its wheel pivot node — VehicleVisual
      // folds the spin group by name-walk, and an orphaned brake never spins.
      const wi = names.indexOf(`wheel-${c}-lr`)
      assert(wi >= 0, `${path}: wheel-${c}-lr node exists`)
      const stack = [...(j.nodes![wi].children ?? [])]
      let found = false
      while (stack.length) {
        const k = stack.pop()!
        if ((j.nodes![k].name ?? '') === `brake-${c}-lr`) { found = true; break }
        stack.push(...(j.nodes![k].children ?? []))
      }
      assert(found, `${path}: brake-${c}-lr must be a descendant of wheel-${c}-lr`)
    }
    assert(names.includes('vr-rig'), `${path}: pipeline grouper node vr-rig missing`)
  })

  test(`carassets/${id}: all tangents + normals are shader-safe`, () => {
    // PR #21 r4/r5/r6: Sketchfab bakes tire sidewalls with TANGENT ∥ NORMAL,
    // occasionally ships NaN tangent components, and the flat-shaded
    // majority ship NORMAL WITHOUT any TANGENT at all. The pipeline repairs
    // pairs and audits singles (sanitizeTangents); this gate mirrors that
    // function EXACTLY (r6): the NORMAL zero/NaN audit covers every prim
    // carrying a NORMAL, not only TANGENT pairs (t4 — the shader lights
    // with the normal whether or not the prim has a tangent frame); the
    // pair rule is judged on NORMALIZED normals (t5 — raw-dot judging let
    // t ∥ n through under |n| ≠ 1 while identical geometry at |n| = 2
    // tripped the wall, thresholds calibrated for unit vectors), and it
    // reads TANGENT.w (t3 — three.js' bitangent = cross(n,t)·t.w, so a
    // NaN/zero w is the same black-frame class as a NaN xyz; the pipeline
    // normalises w to ±1, so ±1 is what we demand). Same 0.995/0.05 pair
    // thresholds as the pipeline's post-scan — a stricter test would flag
    // geometry the shipped pipeline certifies, and a looser one blesses.
    const g = new Glb(path)
    let checked = 0
    const unit = (n: number[]): number[] | null => {
      const l = Math.hypot(n[0], n[1], n[2])
      return l > 1e-6 ? [n[0] / l, n[1] / l, n[2] / l] : null
    }
    for (const n of g.j.nodes ?? []) {
      if (n.mesh == null) continue
      for (const p of g.j.meshes![n.mesh].primitives) {
        if (p.attributes.NORMAL == null) continue
        assert(g.isFloat32(p.attributes.NORMAL),
          `${path}: ${n.name} NORMAL is not float32 — the pipeline contract bakes float32`)
        const nn = must(g.floatVecs(p.attributes.NORMAL), `${path}: ${n.name} NORMAL does not decode as a float32 VEC3`)
        let tt: Float32Array | null = null
        if (p.attributes.TANGENT != null) {
          assert(g.isFloat32(p.attributes.TANGENT),
            `${path}: ${n.name} TANGENT is not float32 — the pipeline contract bakes float32`)
          tt = must(g.floatVecs(p.attributes.TANGENT), `${path}: ${n.name} TANGENT does not decode as a float32 VEC4`)
          assert(nn.length / 3 === tt.length / 4,
            `${path}: ${n.name} NORMAL/TANGENT vertex mismatch — the pipeline fails the bake on desynced pairs (r6 t11), so a shipped file must never show one`)
        }
        for (let i = 0; i < nn.length / 3; i++) {
          const un = must(unit([nn[i * 3], nn[i * 3 + 1], nn[i * 3 + 2]]),
            `${path}: ${n.name} vertex ${i} has a zero/NaN NORMAL — the shader lights it with a NaN basis (r6 t4: NORMAL-only prims are audited too)`)
          if (!tt) continue
          const tx = tt[i * 4], ty = tt[i * 4 + 1], tz = tt[i * 4 + 2], tw = tt[i * 4 + 3]
          assert(tw === 1 || tw === -1,
            `${path}: ${n.name} vertex ${i} TANGENT.w is ${tw}, not ±1 — three.js scales the bitangent by it`)
          const tl = Math.hypot(tx, ty, tz)
          let bad = !(tl > 1e-6)
          if (!bad) {
            const u = [tx / tl, ty / tl, tz / tl]
            const dot = un[0] * u[0] + un[1] * u[1] + un[2] * u[2]
            const cx = un[1] * u[2] - un[2] * u[1]
            const cy = un[2] * u[0] - un[0] * u[2]
            const cz = un[0] * u[1] - un[1] * u[0]
            assert(Number.isFinite(dot) && Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz),
              `${path}: ${n.name} vertex ${i} carries NaN in NORMAL/TANGENT — shader bitangent would NaN`)
            bad = Math.abs(dot) > 0.995 && Math.hypot(cx, cy, cz) < 0.05
            assert(!bad,
              `${path}: ${n.name} vertex ${i} has degenerate TANGENT (|dot(n̂,t̂)|=${Math.abs(dot).toFixed(4)})`)
          }
          checked++
        }
      }
    }
    // NO `checked > 0` floor: three shipped cars (s15/centenario/terzo) have
    // zero TANGENT prims — flat-shaded bakes without normal maps — and are
    // legal. The per-prim gate above is what matters: IF a prim carries the
    // pair, both halves decode, match vertex counts and stay shader-safe.
    assert(checked > 0 || !(g.j.nodes ?? []).some((n) => n.mesh != null && g.j.meshes![n.mesh].primitives.some((p) => p.attributes.TANGENT != null)),
      `${path}: no TANGENT vertex decoded yet some prim declares TANGENT — the accessor is broken`)
    void checked
  })

  test(`carassets/${id}: paint + glass material naming`, () => {
    const mats = (glbJson(path).materials ?? []).map((m) => m.name ?? '')
    const rig = CAR_RIGS[id]
    assert(mats.some((n) => /^paint/.test(n)) || rig.bakedPaint,
      `${path}: no paint-* material and the rig does not declare bakedPaint`)
    assert(mats.filter((n) => /glass/i.test(n)).length >= 2,
      `${path}: ≥2 glass materials (tinted cabin + lights/roof) — got ${mats.filter((n) => /glass/i.test(n)).length}`)
  })

  test(`carassets/${id}: rig table is sane`, () => {
    const rig = CAR_RIGS[id]
    assert(rig.wheelRadius.length === 4, 'four wheel radii')
    for (const r of rig.wheelRadius) {
      // 0.20 floor (plan said 0.28): the s15's staggered 18×19 rear set measures 0.248
      assert(r >= RIG_BANDS.radius[0] && r <= RIG_BANDS.radius[1], `${id} wheelRadius ${r} outside the contract band`)
    }
    // −0.06 floor (plan said 0.08): the model sits ON its wheels, so a deep
    // splitter legitimately dips a few cm below the road plane (s15 −0.036).
    assert(rig.groundClearance >= RIG_BANDS.clearance[0] && rig.groundClearance <= RIG_BANDS.clearance[1],
      `${id} groundClearance ${rig.groundClearance} outside the contract band`)
    assert(Number.isFinite(rig.groundClearance), `${id} groundClearance finite`)
    // L/R convention (PR #21 review): with the nose at −z the car's LEFT hubs
    // (fl, rl) sit at world −x. Three models are 180°-flipped by the grouper;
    // when the bucketing forgot to mirror x, wheel-fl-lr landed on +x — and
    // node+hub pair out of the same bucket, so only this sign rule catches it.
    assert(rig.wheelPos[0][0] < 0 && rig.wheelPos[2][0] < 0, `${id} left hubs must sit at −x`)
    assert(rig.wheelPos[1][0] > 0 && rig.wheelPos[3][0] > 0, `${id} right hubs must sit at +x`)
    // caliper tint is catalog-sourced (MaterialSpecs), NOT a rig column anymore.
    for (const v of rig.lampZ) assert(Number.isFinite(v), `${id} lampZ finite`)
    assert(rig.lampZ[0] < -1.5 && rig.lampZ[1] > 1.5 && rig.lampZ[0] < rig.lampZ[1],
      `${id} lampZ [${rig.lampZ.join(', ')}] must bracket the body ends`)
    // the badge is the TAIL wordmark (mesh name logo-rear): anchored +z (PR #21:
    // the old fixed anchor planted it at the nose)
    assert(rig.logoAnchor[2] > 1.5, `${id} logoAnchor must be on the tail (+z), got ${rig.logoAnchor[2]}`)
    for (const v of rig.logoAnchor) assert(Number.isFinite(v), `${id} logoAnchor finite`)
    for (const a of rig.nitroAnchor) for (const v of a) assert(Number.isFinite(v), `${id} nitroAnchor finite`)
    // nose convention: the two FRONT hubs live at −z (procedural CarModel puts
    // the nose at −z; an inverted sign here once made every car drive backwards)
    assert(rig.wheelPos[0][2] < 0 && rig.wheelPos[1][2] < 0, `${id} front wheels must sit at −z`)
    assert(rig.wheelPos[2][2] > 0 && rig.wheelPos[3][2] > 0, `${id} rear wheels must sit at +z`)
    for (const p of rig.wheelPos) for (const v of p) assert(Number.isFinite(v), `${id} wheelPos finite`)
  })
}

test('carassets: RIG_BANDS stays the pinned contract values (widening a band is a silent gate removal)', () => {
  // the four numbers are the drift pin — car-contract.json is the source,
  // this test is the tripwire if either side is edited to "make CI pass"
  assert(RIG_BANDS.radius[0] === 0.2 && RIG_BANDS.radius[1] === 0.44, 'radius band is [0.2, 0.44]')
  assert(RIG_BANDS.clearance[0] === -0.06 && RIG_BANDS.clearance[1] === 0.25, 'clearance band is [-0.06, 0.25]')
  // the stride cap is pinned for the same reason (PR #21 r6 t12): the
  // tie-in's p99/end-face/ySpread slacks are calibrated for a cloud of
  // ≤512 samples/prim. Tuning the cap is legal — but it must be a
  // deliberate contract edit that also re-thinks every slack consuming it,
  // never a silent one-sided change to "fix" a red bake.
  assert(CAR_CONTRACT.pose.strideCap === 512, 'pose.strideCap is 512 — the striding both the pipeline cloud and the tie-in slacks are calibrated for')
})

test('carassets: total GLB payload within the 12 MB network budget', () => {
  // sum() accumulates during registration, but assert at RUN time against fs
  const bytes = CAR_SPECS.reduce((a, s) => a + (existsSync(`public/models/${s.id}.glb`) ? statSync(`public/models/${s.id}.glb`).size : 0), 0)
  assert(bytes <= 12 * GB, `total model payload ${(bytes / GB).toFixed(1)} MB > 12 MB`)
})

test('carassets/reports: the committed reports tie the GLBs to the generated table', () => {
  // rigs/reports/ is the regeneration SOURCE for CarRigs.ts (npm run
  // emit-rigs) and the CI evidence that public/models holds the VERY GLB
  // that was measured. r5 upgrade (t3): re-hashing and formula-replay
  // alone still trusted the report about its own measurements — POSITION
  // was decoded nowhere. This now decodes the shipped container and
  // RE-MEASURES the report's claims from the bytes: wheel hubs and
  // vertical radii, the p99 roof and tail roof (through the vr-rig TRS as
  // written in the file), the z-extremes against the spike window, the
  // triangle count from index accessors, and the scale band. A coordinated
  // report edit + emit-rigs rerun no longer survives.
  const P = CAR_CONTRACT.nodePrefixes
  const POSE = CAR_CONTRACT.pose
  const B = CAR_CONTRACT.badge
  for (const spec of CAR_SPECS) {
    const key = rigKeyOf(spec) // ONE formula for GLB file, report file and table row (PR #21 r4: the loop keyed the report by spec.id but the table by rigId ?? id)
    const p = `rigs/reports/${key}.report.json`
    assert(existsSync(p), `${p} must be committed`)
    const rep = JSON.parse(readFileSync(p, 'utf8')) as {
      id: string; tris: number; scale: number; ySpread: number; tangentSanitized: number; glbSha256: string; rig: Record<string, unknown>
      worldBox: { nearZ: number; farZ: number; topY: number; tailTopY: number }
      spikeClamped: { nose: boolean; tail: boolean }
    }
    assert(rep.id === key, `${p}: report id ${rep.id} is not the rig key ${key}`)
    // the sanitize count is durable evidence, not decoration (r5 t1: zero
    // readers): it must be a real count, and the per-car gate above must
    // then find NOTHING degenerate in the shipped file — "sanitized N" with
    // a still-broken container is the lie this pairs down
    assert(Number.isInteger(rep.tangentSanitized) && rep.tangentSanitized >= 0,
      `${key}: tangentSanitized ${rep.tangentSanitized} is not a non-negative integer`)
    assert(rep.tris <= 60000, `${key}: ${rep.tris} tris over the 60k budget (CI never reproduced the pipeline's own gate)`)
    assert(rep.scale >= POSE.scale[0] && rep.scale <= POSE.scale[1],
      `${key}: report scale ${rep.scale} outside [${POSE.scale}] — the pipeline band is not bake-time-only anymore`)
    const wb = rep.worldBox
    // spike-guard is honest evidence, not a wish: a clamped face is legal
    // (the guard exists for spires) but it MUST equal the percentile surface
    // exactly, and a reader must be able to tell clamped from measured.
    // r5 t11: bounds mirror the pipeline's `<=` (inclusive) with the
    // toFixed(3) slack, and HALF/tol read the CONTRACT — retuning TARGET_LEN
    // or SPIKE_TOL used to turn this wall into a red-no-rerun trap.
    const HALF = POSE.targetLen / 2 // the percentile surface by identity
    const EPS = 5e-4 // toFixed(3) rounding slack
    assert(rep.spikeClamped.nose ? Math.abs(wb.nearZ + HALF) <= 1e-3 : wb.nearZ >= -(HALF + POSE.spikeTol) - EPS,
      `${key}: nose ${wb.nearZ} disagrees with its spikeClamped flag ${rep.spikeClamped.nose}`)
    assert(rep.spikeClamped.tail ? Math.abs(wb.farZ - HALF) <= 1e-3 : wb.farZ <= HALF + POSE.spikeTol + EPS,
      `${key}: tail ${wb.farZ} disagrees with its spikeClamped flag ${rep.spikeClamped.tail}`)
    const hash = createHash('sha256').update(readFileSync(`public/models/${key}.glb`)).digest('hex')
    assert(hash === rep.glbSha256, `${key}: public/models/${key}.glb is NOT the GLB the committed report measured`)
    const rig = CAR_RIGS[key] as unknown as Record<string, unknown>
    for (const [k, v] of Object.entries(rep.rig))
      assert(JSON.stringify(rig[k]) === JSON.stringify(v), `${key}.${k}: CarRigs.ts diverged from the committed report`)
    // worldBox is LOAD-BEARING evidence now (r4: zero readers made it a
    // comment): the emitted anchors must sit exactly where the box says
    const la = rig.logoAnchor as number[], na = rig.nitroAnchor as number[][], lz = rig.lampZ as number[]
    assert(Math.abs(la[2] - (wb.farZ + 0.02)) <= 1e-3, `${key}: logoAnchor z must be the reported tail face + 20 mm`)
    for (const a of na) assert(Math.abs(a[2] - (wb.farZ - 0.15)) <= 1e-3, `${key}: nitroAnchor z must be the tail face − 150 mm`)
    assert(Math.abs(lz[0] - (wb.nearZ - 0.012)) <= 1e-3 && Math.abs(lz[1] - (wb.farZ + 0.012)) <= 1e-3,
      `${key}: lamp planes must bracket the reported body ends ± 12 mm`)
    assert(la[1] <= wb.topY + 1e-3, `${key}: the badge cannot float above the reported roof`)
    // badge height is MEASURED, not a constant (PR #21 r4 n02): y =
    // max(gc+minAboveGc, min(gc+maxAboveGc, tailTopY−tailUnder)) — constants
    // from the contract (r5: hand-typed here they could drift from the
    // pipeline's), tailTopY tied to geometry below, not just replayed.
    const gc = rep.rig.groundClearance as unknown as number
    const wantY = Math.max(gc + B.minAboveGc, Math.min(gc + B.maxAboveGc, wb.tailTopY - B.tailUnder))
    assert(Math.abs(la[1] - wantY) <= 2e-3,
      `${key}: logoAnchor y ${la[1]} is not the reported tail-roof formula (gc=${gc}, tailTopY=${wb.tailTopY})`)

    // ── TIE-IN: re-measure the report's self-declared claims from the
    // shipped GLB bytes (r5 t3/t4). Everything above compares artifacts to
    // each other; this compares them to the geometry. ─────────────────────
    const g = new Glb(`public/models/${key}.glb`)
    const world = grouperWorld(g.j)
    // a mesh node outside vr-rig is a pipeline bug, not a measurement: the
    // grouper wraps EVERYTHING the camera sees. The old bare `!` fed
    // undefined matrices to mv() and reported NaN coordinates instead of
    // the real fact (r6 t7).
    const bake = (n: GlbNode, x: number, y: number, z: number): [number, number, number] =>
      mv(must(world.get(n), `${key}: mesh node "${n.name ?? '(unnamed)'}" is not reachable from vr-rig — the pipeline groups every mesh node under it, so the tie-in cannot place it in world space`), x, y, z)
    const isSynth = (name: string) => name.startsWith(`${P.wheel}-`) || name.startsWith(`${P.brake}-`) || name.startsWith(`${P.caliper}-`)
    // tris is WHOLE-SCENE (the pipeline's trisOf counts every primitive,
    // baked rubber and synthesized brake hardware included) — measured
    // separately from the body-only cloud below (r5 self-catch: filtering
    // synth nodes out of both made this assert "fail" on correct data)
    let triCount = 0
    {
      // EXACT mirror of the pipeline's trisOf: scene-reachable meshes, each
      // definition counted ONCE (shared wheel rubbers render from one def);
      // indexed prims → indices/3, NON-indexed → verts/3, mirroring
      // primTris(). 930 made both mistakes observable: 1945 orphan tris on
      // the pipeline side, 1945 shared-def tris on this side (r5). Roots
      // are the DECLARED scenes (r6 t7): "every parentless node" only
      // agreed by luck — an orphan tree the exporter left in the JSON but
      // dropped from the scene renders NOTHING, and counting it would
      // diverge from the pipeline's scene-reachable rule on exactly the
      // files a reviewer mutates.
      const seen = new Set()
      const scenes = g.j.scenes ?? []
      assert(scenes.length > 0, `${key}: container declares no scene — nothing would render`)
      const roots = [...new Set(scenes.flatMap((s) => s.nodes ?? []))]
      assert(roots.length > 0, `${key}: every declared scene is empty`)
      const walk = (i: number): void => {
        const n = g.j.nodes![i]
        if (n.mesh != null && !seen.has(n.mesh)) {
          seen.add(n.mesh)
          for (const pr of g.j.meshes![n.mesh].primitives)
            triCount += pr.indices != null ? (g.uints(pr.indices)?.length ?? 0) / 3
              : (g.j.accessors?.[pr.attributes.POSITION]?.count ?? 0) / 3
        }
        for (const c of n.children ?? []) walk(c)
      }
      for (const r of roots) walk(r)
    }
    // One decode pass per mesh node → world bbox, mirroring the pipeline's
    // OWN body-node filters (optimize-cars step 6). The pipeline filters in
    // SOURCE space against wheelMid/wheelBottom/track derived from its wheel
    // fits; this measures WORLD space after the full pose chain, so every
    // allowance below is the pipeline's source-space rule carried through a
    // uniform positive scale — max[1] < wb − 0.02·scale ⟺ the source test
    // multiplied by scale, 1.2·max(track, 1)·scale = 1.2·max(track_w, scale),
    // and the z/maxSpan bounds ride inside wheelbase/wR themselves (PR #21
    // r6 t6: raw-metre constants and an origin-anchored z test were NOT the
    // pipeline's rule — a re-bake whose wheel-mid sits ~0.15 m from the body
    // centroid would keep a bumper node on one side and drop it on the
    // other, reddening p99/slack asserts on a correct GLB). The anchors are
    // the TABLE hub means: an affine image of the pipeline's source wheelMid,
    // in the same space the vertices are measured in. wheelbase/track/radii
    // come from the rig table, the SAME quantities the pipeline derived from
    // its wheel fits (tie-in validates wheel geometry below, so this is not
    // circular for the roof checks). Without the filters at all a tie-in
    // measures display spires the producer legitimately ignored — 930 parks
    // a 118 m light-display prim that no cloud may ever see.
    const wheelPos = rig.wheelPos as number[][]
    const wheelRadius = rig.wheelRadius as number[]
    const wheelbase = Math.abs(wheelPos[0][2] - wheelPos[2][2])
    const track = Math.abs(wheelPos[0][0] - wheelPos[1][0])
    const wR = Math.max(...wheelRadius)
    const wheelBottom = Math.min(...wheelPos.map((p, i) => p[1] - wheelRadius[i]))
    const maxSpan = 1.9 * Math.max(wheelbase, wR * 4)
    const poseScale = rep.scale // uniform vr-rig scale (rep.scale ∈ contract band, asserted above)
    const midX = wheelPos.reduce((a, p) => a + p[0], 0) / wheelPos.length
    const midZ = wheelPos.reduce((a, p) => a + p[2], 0) / wheelPos.length
    interface BodyNode { bb: { min: number[]; max: number[] }; verts: Array<[number, number, number]> }
    const bodyNodes: BodyNode[] = []
    for (const n of g.j.nodes ?? []) {
      if (n.mesh == null || isSynth(n.name ?? '')) continue
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
      const verts: Array<[number, number, number]> = []
      for (const pr of g.j.meshes![n.mesh].primitives) {
        if (pr.attributes.POSITION == null) continue
        // float32 asserted BEFORE decode (r6 t2): floatVecs returns null for
        // a quantized accessor and the old post-hoc assert sat behind an
        // unreachable `continue` — a Uint16 body prim simply vanished from
        // the cloud and every p99 quietly measured a smaller car.
        assert(g.isFloat32(pr.attributes.POSITION), `${key}: ${n.name} POSITION is not float32 — the tie-in cannot measure quantized vertices`)
        const pos = must(g.floatVecs(pr.attributes.POSITION), `${key}: ${n.name} POSITION does not decode as a float32 VEC3`)
        for (let i = 0; i < pos.length; i += 3) {
          if (!Number.isFinite(pos[i]) || !Number.isFinite(pos[i + 1]) || !Number.isFinite(pos[i + 2]))
            assert(false, `${key}: ${n.name} has a NaN POSITION vertex`)
          const w = bake(n, pos[i], pos[i + 1], pos[i + 2])
          verts.push(w)
          for (let k = 0; k < 3; k++) { if (w[k] < min[k]) min[k] = w[k]; if (w[k] > max[k]) max[k] = w[k] }
        }
      }
      if (!verts.length) continue
      if (max[1] < wheelBottom - 0.02 * poseScale) continue // sub-floor stray: producer drops it too
      const cx = (min[0] + max[0]) / 2, cz = (min[2] + max[2]) / 2
      if (Math.abs(cx - midX) > 1.2 * Math.max(track, poseScale) || Math.abs(cz - midZ) > wheelbase / 2 + 2 * wR) continue
      if (max[0] - min[0] > maxSpan || max[2] - min[2] > maxSpan) continue
      bodyNodes.push({ bb: { min, max }, verts })
    }
    assert(bodyNodes.length >= 3, `${key}: body cloud filtered to ${bodyNodes.length} nodes — the filters ate the car`)
    const bodyY: number[] = []

    let bodyMaxZ = -Infinity, bodyMinZ = Infinity, bodyMaxY = -Infinity
    const tailY: number[] = []
    for (const bn of bodyNodes)
      for (const [, wy, wz] of bn.verts) {
        bodyY.push(wy)
        if (wz > bodyMaxZ) bodyMaxZ = wz
        if (wz < bodyMinZ) bodyMinZ = wz
        if (wy > bodyMaxY) bodyMaxY = wy
        if (wz >= wb.farZ - B.tailWindow) tailY.push(wy)
      }
    assert(triCount > 0 && triCount === rep.tris,
      `${key}: report claims ${rep.tris} triangles, the index accessors sum to ${triCount}`)
    // p99-based claims measured on every kept vertex (the pipeline strides
    // its cloud ≤ POSE.strideCap samples/prim — a cap that lives in the
    // shared contract precisely because these tolerances consume its
    // consequences, r6 t12; sample mass can drift from AREA mass — r5
    // t12 — 0.1 m absorbs that while hand-edits of 0.25 m+ do not)
    assert(Math.abs(p99(bodyY, 0.99) - wb.topY) <= 0.1,
      `${key}: worldBox.topY ${wb.topY} is not the container's p99 body height ${p99(bodyY, 0.99).toFixed(3)}`)
    // ySpread = pipeline's strided raw-cloud max − topY. Bounded against
    // the CONTAINER on BOTH sides (r6 t8): the old floor was the constant
    // −1e-3, so editing ySpread to 0 in a committed report passed while the
    // file's raw top sat half a metre above the roof. The strided sample can
    // only MISS vertices, never invent them: ySpread ≤ full-set raw top −
    // topY, and down to that within striding slack (the apex vertex may sit
    // between samples). Same rule the end-face replay follows below.
    assert(Number.isFinite(rep.ySpread) && rep.ySpread >= -1e-3 &&
      Math.abs(rep.ySpread - (bodyMaxY - wb.topY)) <= 0.11,
      `${key}: ySpread ${rep.ySpread} does not match the container's raw top above topY (${(bodyMaxY - wb.topY).toFixed(3)}) within striding slack — either the report lies or the cloud filters diverged`)
    assert(tailY.length > 0, `${key}: tail cluster empty in the container — report tailTopY ${wb.tailTopY} measures nothing`)
    assert(Math.abs(p99(tailY, 0.99) - wb.tailTopY) <= 0.1,
      `${key}: worldBox.tailTopY ${wb.tailTopY} is not the container's p99 tail-cluster height ${p99(tailY, 0.99).toFixed(3)}`)
    // end faces: replay endFace() from the container. The pipeline reports
    // the RAW bbox extremum when it sits within SPIKE_TOL of the percentile
    // surface, else the percentile surface itself (±TARGET_LEN/2) with
    // spikeClamped set. Compared against the container's RAW extremes —
    // p01/p99 cannot anchor this: the producer strides ≤512 samples/prim,
    // and sample mass ≠ area mass moved centenario's full-set p01 0.15 m
    // from its strided one (r5 t12 again). Invariants: the face tracks the
    // raw extreme within striding slack; a clamped face sits EXACTLY on the
    // band edge while the raw extreme proves the spike was real.
    const STRIDE_SLACK = 0.15 // strided-cloud vs full-set drift allowance for a POSE.strideCap-capped sample
    if (rep.spikeClamped.nose) {
      assert(Math.abs(wb.nearZ + HALF) <= 1e-3, `${key}: clamped nose must sit ON the percentile surface (−TARGET_LEN/2)`)
      assert(bodyMinZ < -(HALF + POSE.spikeTol) + STRIDE_SLACK,
        `${key}: nose flagged clamped but the container's min z ${bodyMinZ.toFixed(3)} shows no spike beyond −(HALF+spikeTol) — the flag lies`)
    } else {
      assert(Math.abs(bodyMinZ - wb.nearZ) <= STRIDE_SLACK, `${key}: unclamped nose ${wb.nearZ} is not the container's min z ${bodyMinZ.toFixed(3)}`)
    }
    if (rep.spikeClamped.tail) {
      assert(Math.abs(wb.farZ - HALF) <= 1e-3, `${key}: clamped tail must sit ON the percentile surface (+TARGET_LEN/2)`)
      assert(bodyMaxZ > HALF + POSE.spikeTol - STRIDE_SLACK,
        `${key}: tail flagged clamped but the container's max z ${bodyMaxZ.toFixed(3)} shows no spike beyond +(HALF+spikeTol) — the flag lies`)
    } else {
      assert(Math.abs(bodyMaxZ - wb.farZ) <= STRIDE_SLACK, `${key}: unclamped tail ${wb.farZ} is not the container's max z ${bodyMaxZ.toFixed(3)}`)
    }
    // durable headroom evidence (r6 t12): every slack above absorbs the
    // pipeline's ≤POSE.strideCap-per-prim striding, and centenario already
    // measured 0.15 of the 0.15 budget once. Logging the ACTUAL deltas
    // every run turns "how close is the shipped bake to a wall" from
    // folklore into CI evidence — the next re-tessellation that eats the
    // remaining headroom shows up in the log before it reddens the suite.
    console.log(`[carassets] ${key}: stride headroom (cap ${POSE.strideCap}): ` +
      `topY d=${Math.abs(p99(bodyY, 0.99) - wb.topY).toFixed(3)}/0.100 ` +
      `tailTopY d=${Math.abs(p99(tailY, 0.99) - wb.tailTopY).toFixed(3)}/0.100 ` +
      `nearZ d=${Math.abs(bodyMinZ - wb.nearZ).toFixed(3)}/0.150${rep.spikeClamped.nose ? '(clamped: raw spike, not striding)' : ''} ` +
      `farZ d=${Math.abs(bodyMaxZ - wb.farZ).toFixed(3)}/0.150${rep.spikeClamped.tail ? '(clamped: raw spike, not striding)' : ''} ` +
      `ySpread d=${Math.abs(rep.ySpread - (bodyMaxY - wb.topY)).toFixed(3)}/0.110`)
    // wheel hubs: the table positions ARE where the baked wheel vertices
    // sit under the full vr-rig matrix chain, and the vertical extent is
    // the radius (±5 cm — bbox may hug tread details). TOLERANCE UNITS
    // (r6 t6): the wheel simplify moved vertices by 2 cm of SOURCE space,
    // so the world-space disagreement is 0.02·scale — at r34's 1.3957 that
    // is 2.8 cm, beyond the old raw 2 cm wall; the red-no-rerun class of
    // m11 again. +5 mm covers the table's toFixed(3) rounding.
    CORNERS.forEach((c, i) => {
      const node = (g.j.nodes ?? []).find((n) => n.name === `${P.wheel}-${c}-lr`)
      assert(node?.mesh != null, `${key}: ${P.wheel}-${c}-lr node/mesh missing`)
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity
      let seen = 0
      for (const pr of g.j.meshes![node!.mesh!].primitives) {
        if (pr.attributes.POSITION == null) continue
        assert(g.isFloat32(pr.attributes.POSITION), `${key}: ${P.wheel}-${c}-lr POSITION is not float32 — the tie-in cannot measure quantized vertices (r6 t2)`)
        const pos = must(g.floatVecs(pr.attributes.POSITION), `${key}: ${P.wheel}-${c}-lr POSITION does not decode as a float32 VEC3`)
        for (let k = 0; k < pos.length; k += 3) {
          const [wx, wy, wz] = bake(node!, pos[k], pos[k + 1], pos[k + 2])
          if (wx < minX) minX = wx; if (wx > maxX) maxX = wx
          if (wy < minY) minY = wy; if (wy > maxY) maxY = wy
          if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz
          seen++
        }
      }
      assert(seen > 0, `${key}: wheel ${c} decoded zero vertices`)
      const center = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]
      const hubTol = 0.02 * poseScale + 5e-3
      for (let a = 0; a < 3; a++)
        assert(Math.abs(center[a] - wheelPos[i][a]) <= hubTol,
          `${key}: ${c} hub ${JSON.stringify(wheelPos[i])} vs baked wheel center ${center.map((v) => v.toFixed(3)).join(', ')} (Δ${Math.abs(center[a] - wheelPos[i][a]).toFixed(3)} on ${'xyz'[a]} > ${(hubTol as number).toFixed(3)} = 2 cm source simplify × scale ${poseScale} + rounding)`)
      assert(Math.abs((maxY - minY) / 2 - wheelRadius[i]) <= 0.05,
        `${key}: ${c} baked wheel vertical extent ${(maxY - minY).toFixed(3)} m disagrees with rig radius ${wheelRadius[i]}`)
    })
  }
})
