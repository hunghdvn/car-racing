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

// the ONE pair-predicate (PR #21 r7 t11): the pipeline's sanitizeTangents
// imports the same car-contract.json keys — thresholds that used to be
// hand-copied per side, so a "tighten the gate" commit drifting only one
// file (the m12/red-no-rerun class strideCap closed last round) is now a
// single edit. Values pinned in the tripwire test beside RIG_BANDS.
const TANGENT = CAR_CONTRACT.tangent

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
  accessors?: Array<{ bufferView: number; byteOffset?: number; componentType: number; count: number; type: string; normalized?: boolean }>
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
  constructor(path: string, buf?: Buffer) {
    buf ??= readFileSync(path)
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
  /** Corruption gate shared by both decoders (PR #21 r7 t3): a count of
   * -1 turns the inBin horizon NEGATIVE (passes, then RangeError "Invalid
   * typed array length" with no path), a byteStride of 0 makes the horizon
   * CONSTANT (every count passes, then a 4.8 GB allocation kills the node
   * process), and a fractional stride reads unaligned garbage. All three
   * are corruption, so all three name the file. */
  private saneCount(count: number, what: string): void {
    assert(Number.isInteger(count) && count >= 0, `${this.path}: ${what} declares count ${count} — corrupt accessor`)
  }
  private saneStride(byteStride: number | undefined, elemBytes: number, what: string): void {
    if (byteStride == null) return
    assert(byteStride % 4 === 0 && byteStride >= elemBytes,
      `${this.path}: ${what} byteStride ${byteStride} is not a multiple of 4 or smaller than a ${elemBytes}B element — corrupt bufferView`)
  }
  private base(view: { byteOffset?: number }, acc: { byteOffset?: number }): number {
    return this.binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  }
  /** Decode one float32 VEC3/VEC4 accessor of the EXPECTED arity, honouring
   * interleave (byteStride). Null means "absent / not float32" — callers
   * that REQUIRE vertices assert isFloat32 first (r6 t2) so null never
   * doubles as a skip. Wrong arity and normalized-on-float32 THROW naming
   * the file (r7 t3): a VEC2 "POSITION" decoded by a stride-3/4 reader is
   * finite garbage that certifies a cloud that is not geometry, and
   * normalized float32 is what the pipeline's own float32/normalized gate
   * bake-FAILS on — the mirror must reject it identically. */
  floatVecs(accIndex: number, expectedComps: 2 | 3 | 4): Float32Array | null {
    const acc = this.j.accessors?.[accIndex]
    if (!acc) return null
    const view = this.j.bufferViews?.[acc.bufferView]
    if (!view) return null
    if (acc.componentType !== 5126 || acc.normalized) return null
    const expected = expectedComps === 4 ? 'VEC4' : expectedComps === 3 ? 'VEC3' : 'VEC2'
    assert(acc.type === expected,
      `${this.path}: accessor #${accIndex} declares ${acc.type} where the attribute requires ${expected} — arity lie would decode a misaligned cloud`)
    const comps = expectedComps
    this.saneCount(acc.count, `accessor #${accIndex}`)
    if (acc.count === 0) return new Float32Array(0)
    this.saneStride(view.byteStride, comps * 4, `bufferView #${acc.bufferView} (accessor #${accIndex})`)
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
    // normalized float32 is invalid glTF and the pipeline bake-FAILS on it
    // (optimize-cars float32/normalized gate) — accept-here/reject-there
    // is the mirror drift r7 t3 closes.
    return !!acc && acc.componentType === 5126 && !acc.normalized
  }
  /** Decode an index accessor (SCALAR, any unsigned component type). */
  uints(accIndex: number): ArrayLike<number> | null {
    const acc = this.j.accessors?.[accIndex]
    if (!acc) return null
    const view = this.j.bufferViews?.[acc.bufferView]
    if (!view || acc.type !== 'SCALAR') return null
    this.saneCount(acc.count, `index accessor #${accIndex}`)
    if (acc.count === 0) return new Uint32Array(0)
    const elem = acc.componentType === 5125 ? 4 : acc.componentType === 5123 ? 2 : 1
    this.saneStride(view.byteStride, elem, `bufferView #${acc.bufferView} (index accessor #${accIndex})`)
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
  const down = (i: number, acc: Float64Array, inPath: Set<number>): void => {
    assert(!inPath.has(i), `node #${i} (${j.nodes?.[i]?.name ?? '?'}) appears inside its own children subtree — cycle in the container`)
    inPath.add(i)
    const m = mul(acc, local(i))
    world.set(j.nodes![i], m)
    for (const c of j.nodes![i].children ?? []) down(c, m, inPath)
    inPath.delete(i)
  }
  down(gi!, seed, new Set())
  return world
}

/** The roots the renderer is CONTRACTUALLY given: the declared scene's
 * nodes — never "nodes without parents" (r6 t7: parentlessness agreed with
 * scene reachability only by luck, so an exporter-orphaned tree counted
 * even though it renders NOTHING). tris AND the body cloud must start from
 * this one source (r7 t4): the pipeline's sceneNodes walk ignores orphans
 * entirely, so an orphan must not be able to redden the tie-in — and no
 * re-bake would ever clear it, because nothing prunes them from the
 * source (red-no-rerun through a different door). */
function sceneRootIndices(j: GlbJson, key: string): number[] {
  const scenes = j.scenes ?? []
  assert(scenes.length > 0, `${key}: container declares no scene — nothing would render`)
  const roots = [...new Set(scenes.flatMap((s) => s.nodes ?? []))]
  assert(roots.length > 0, `${key}: every declared scene is empty`)
  return roots
}

/** Depth-first over scene-reachable node indices, with a PATH guard
 * (r7 t2): a children cycle is container corruption and must stop HERE
 * with the car in the message, not in a stack overflow that takes the
 * whole node process down without naming a file. Legit DAG revisits (two
 * parents sharing a node) are legal glTF and still descend — only
 * re-entry from a node's own ancestor path is fatal to rendering. */
function walkScene(j: GlbJson, roots: number[], key: string, visit: (i: number) => void): void {
  const inPath = new Set<number>()
  const step = (i: number): void => {
    const n = j.nodes?.[i]
    assert(n != null, `${key}: node index #${i} referenced by a scene/children but absent from nodes[] — corrupt container`)
    assert(!inPath.has(i), `${key}: node #${i} (${n!.name ?? 'unnamed'}) appears inside its own children subtree — cycle in the container`)
    inPath.add(i)
    visit(i)
    for (const c of n!.children ?? []) step(c)
    inPath.delete(i)
  }
  for (const r of roots) step(r)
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
    // normalises w to ±1, so ±1 is what we demand). Same pair thresholds
    // as the pipeline's post-scan, imported from ONE car-contract.json
    // `tangent` block (r7 t11) — a stricter gate would flag geometry the
    // shipped pipeline certifies, a looser one blesses.
    const g = new Glb(path)
    let checked = 0
    const unit = (n: number[]): number[] | null => {
      const l = Math.hypot(n[0], n[1], n[2])
      return l > TANGENT.unitFloor ? [n[0] / l, n[1] / l, n[2] / l] : null
    }
    for (const n of g.j.nodes ?? []) {
      if (n.mesh == null) continue
      for (const p of g.j.meshes![n.mesh].primitives) {
        // r7 t5 mirror: the pipeline bake-FAILS on a tangent frame with no
        // normal to be tangent to, so a shipped file carrying one is either
        // corruption or a hand-edit — reject it HERE, where the old
        // `NORMAL == null → continue` let it sail past every check.
        assert(!(p.attributes.TANGENT != null && p.attributes.NORMAL == null),
          `${path}: ${n.name} prim carries TANGENT without NORMAL — the pipeline refuses to bake such a pairless frame; clean it or fix the source`)
        if (p.attributes.NORMAL == null) continue
        assert(g.isFloat32(p.attributes.NORMAL),
          `${path}: ${n.name} NORMAL is not float32 — the pipeline contract bakes float32`)
        const nn = must(g.floatVecs(p.attributes.NORMAL, 3), `${path}: ${n.name} NORMAL does not decode as a float32 VEC3`)
        let tt: Float32Array | null = null
        if (p.attributes.TANGENT != null) {
          assert(g.isFloat32(p.attributes.TANGENT),
            `${path}: ${n.name} TANGENT is not float32 — the pipeline contract bakes float32`)
          tt = must(g.floatVecs(p.attributes.TANGENT, 4), `${path}: ${n.name} TANGENT does not decode as a float32 VEC4`)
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
          // r7 t1: this used to be `let bad = !(tl > floor); if (!bad) {…}`
          // — a zero/NaN tl skipped the ENTIRE block, including the NaN
          // product asserts written to catch bad tangents, and checked++
          // still counted the vertex as audited. The gate then ACCEPTED
          // exactly what the pipeline's badPair + post-scan bake-FAIL (a
          // regression against r5's unconditional raw dot/cross). The
          // pipeline ships neither zero, NaN, INF nor oversized magnitudes
          // (fp32 dot(t,t)=1e40 overflows to INF inside the shader's own
          // normalize — the r4 black-bitangent class), so the bounds run
          // FIRST and UNCONDITIONALLY.
          assert(tl > TANGENT.unitFloor && tl < TANGENT.magMax,
            `${path}: ${n.name} vertex ${i} has a zero/NaN/INF/oversized TANGENT xyz (|t|=${tl}) — the pipeline repairs or fails these, a shipped file must never carry one`)
          const u = [tx / tl, ty / tl, tz / tl]
          const dot = un[0] * u[0] + un[1] * u[1] + un[2] * u[2]
          const cx = un[1] * u[2] - un[2] * u[1]
          const cy = un[2] * u[0] - un[0] * u[2]
          const cz = un[0] * u[1] - un[1] * u[0]
          assert(Number.isFinite(dot) && Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz),
            `${path}: ${n.name} vertex ${i} carries NaN in NORMAL/TANGENT — shader bitangent would NaN`)
          assert(!(Math.abs(dot) > TANGENT.pairDot && Math.hypot(cx, cy, cz) < TANGENT.pairCross),
            `${path}: ${n.name} vertex ${i} has degenerate TANGENT (|dot(n̂,t̂)|=${Math.abs(dot).toFixed(4)})`)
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
  // the stride cap is pinned for the same reason (PR #21 r6 t12, wording
  // corrected r7 t12): the sampler caps the STRIDE (max(1, floor(n/cap))),
  // so a prim contributes ≤ min(n, 2·cap−1) samples — the tie-in's p99/
  // end-face/ySpread slacks are calibrated for THAT cloud (they replay it,
  // r7 t13). Tuning the cap is legal — but it must be a deliberate
  // contract edit that also re-thinks every slack consuming it,
  // never a silent one-sided change to "fix" a red bake.
  assert(CAR_CONTRACT.pose.strideCap === 512, 'pose.strideCap is 512 — the striding both the pipeline cloud and the tie-in slacks are calibrated for')
  // r7 t11/t14: every predicate/threshold the pipeline and this gate must
  // share lives in car-contract.json and is read through the SAME object —
  // these pins are the tripwire against someone "fixing" one side by
  // editing the contract's meaning (change the value HERE plus the
  // matching pipeline calibration, or the two files disagree loudly).
  assert(TANGENT.unitFloor === 0.000001 && TANGENT.magMax === 1000000, 'tangent unit floor / fp32-overflow magnitude ceiling')
  assert(TANGENT.pairDot === 0.995 && TANGENT.pairCross === 0.05, 'pairDot/pairCross are the ONE degenerate-pair predicate (pipeline badPair mirrors them)')
  assert(CAR_CONTRACT.pose.wheelSimplifyError === 0.02, 'wheel simplify error — the hub tolerance is this × node scale + rounding')
  assert(CAR_CONTRACT.pose.subFloorDrop === 0.02, 'sub-floor drop — the pipeline deletes what this gate also filters')
  assert(CAR_CONTRACT.badge.nodeName === 'logo-rear', 'the decal node name — producer (CarLibrary), syncFieldBadges (Game) and every functional consumer read THIS key (r7 t15)')
})

/* Adversarial decoder fixtures (PR #21 r7 t2/t3): r6 shipped the
 * "adversarial decoder" but every byte it ever consumed was clean —
 * flipping inBin's `<=` to `<` or dropping the binEnd assert left the
 * suite green, and no test touched count=-1, byteStride=0, normalized
 * float32 or the VEC2-arity lie. These build mutated GLB bytes IN MEMORY
 * (JSON edit + concat), one per guard, and demand the FAILURE NAMES THE
 * FILE — the same contract every real guard made about reviewer-mutated
 * input. */
function glbBytes(j: GlbJson, bin = new Uint8Array(0)): Buffer {
  const pad = (b: Buffer): Buffer => (b.length % 4 === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - (b.length % 4), 0x20)]))
  const jB = pad(Buffer.from(JSON.stringify(j), 'utf8'))
  const bB = pad(Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength))
  const total = 12 + 8 + jB.length + 8 + bB.length
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(total, 8)
  const jc = Buffer.alloc(8)
  jc.writeUInt32LE(jB.length, 0); jc.writeUInt32LE(0x4e4f534a, 4)
  const bc = Buffer.alloc(8)
  bc.writeUInt32LE(bB.length, 0); bc.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([head, jc, jB, bc, bB])
}
function probeJson(mut?: (j: GlbJson) => void): GlbJson {
  const j: GlbJson = {
    nodes: [{ name: 'vr-rig', mesh: 0 }, { name: 'orphan', mesh: 1 }],
    meshes: [
      { name: 'M', primitives: [{ attributes: { POSITION: 0 } }] },
      { name: 'O', primitives: [{ attributes: { POSITION: 1 } }] },
    ],
    materials: [{ name: 'paint_a' }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 100, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 100, type: 'VEC3' },
      { bufferView: 1, componentType: 5123, count: 100, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 1200 },
      { buffer: 0, byteOffset: 1200, byteLength: 600 },
    ],
    scenes: [{ nodes: [0] }],
  }
  mut?.(j)
  return j
}
const probeBytes = (mut?: (j: GlbJson) => void): Buffer =>
  glbBytes(probeJson(mut), new Uint8Array(new Float32Array(450).fill(0.5).buffer))
function throwsNaming(label: string, bytes: Buffer, re: RegExp, run: (g: Glb) => void): void {
  let msg = ''
  try { run(new Glb(label, bytes)) } catch (e) { msg = String(e) }
  assert(msg.includes(label) && re.test(msg), `${label}: expected a throw naming the file and matching ${re}, got "${msg || 'NO THROW'}"`)
}
test('carassets/Glb: adversarial decoder — every r6/r7 guard trips and names the file', () => {
  // control: the unmutated fixture must decode — the guards are not
  // always-fire tripwires
  const ok = new Glb('probe://clean', probeBytes())
  assert(must(ok.floatVecs(0, 3), 'probe POSITION').length === 300, 'clean probe container decodes')
  throwsNaming('probe://oversize', probeBytes((j) => { j.accessors![0].count = 2_600_000_000 }),
    /outside the BIN chunk/, (g) => { g.floatVecs(0, 3) })
  throwsNaming('probe://negative-count', probeBytes((j) => { j.accessors![0].count = -1 }),
    /count -1/, (g) => { g.floatVecs(0, 3) })
  throwsNaming('probe://zero-stride', probeBytes((j) => { j.bufferViews![0].byteStride = 0 }),
    /byteStride 0/, (g) => { g.floatVecs(0, 3) })
  throwsNaming('probe://stride-frac', probeBytes((j) => { j.bufferViews![0].byteStride = 6 }),
    /byteStride 6/, (g) => { g.floatVecs(0, 3) })
  throwsNaming('probe://idx-negative', probeBytes((j) => { j.accessors![2].count = -3 }),
    /count -3/, (g) => { g.uints(2) })
  throwsNaming('probe://vec2-position', probeBytes((j) => { j.accessors![0].type = 'VEC2' }),
    /requires VEC3/, (g) => { g.floatVecs(0, 3) })
  // BIN chunk header lying about its length: mutate the bytes after build
  const lying = probeBytes()
  lying.writeUInt32LE(lying.length + 9999, 20 + lying.readUInt32LE(12))
  throwsNaming('probe://bin-lies', lying, /BIN chunk length exceeds the file/, () => { /* ctor throws */ })
  // normalized float32: invalid glTF, and the pipeline bake-FAILS on it —
  // the gate must reject identically (no throw; null + !isFloat32)
  const gz = new Glb('probe://normalized', probeBytes((j) => { j.accessors![0].normalized = true }))
  assert(!gz.isFloat32(0), 'probe://normalized: isFloat32 must reject normalized float32 (mirror of the pipeline float32/normalized gate)')
  assert(gz.floatVecs(0, 3) == null, 'probe://normalized: a normalized accessor does not decode')
  // walk/roots guards (r7 t2): OOB index, children cycle, empty scenes —
  // all named; legal DAG revisits still descend
  let wmsg = ''
  try { walkScene({ nodes: [{ name: 'a' }], scenes: [{ nodes: [7] }] }, [7], 'probe://oob', () => {}) } catch (e) { wmsg = String(e) }
  assert(wmsg.includes('probe://oob') && /absent from nodes/.test(wmsg), `probe://oob: ${wmsg || 'NO THROW'}`)
  wmsg = ''
  try { walkScene({ nodes: [{ name: 'a', children: [1] }, { name: 'b', children: [0] }] }, [0], 'probe://cycle', () => {}) } catch (e) { wmsg = String(e) }
  assert(wmsg.includes('probe://cycle') && /cycle/.test(wmsg), `probe://cycle: ${wmsg || 'NO THROW'}`)
  wmsg = ''
  try { sceneRootIndices({}, 'probe://no-scene') } catch (e) { wmsg = String(e) }
  assert(/no scene/.test(wmsg), `probe://no-scene: ${wmsg || 'NO THROW'}`)
  wmsg = ''
  try { sceneRootIndices({ scenes: [{ nodes: [] }] }, 'probe://empty-scene') } catch (e) { wmsg = String(e) }
  assert(/scene is empty/.test(wmsg), `probe://empty-scene: ${wmsg || 'NO THROW'}`)
  const visits: number[] = []
  walkScene({ nodes: [{ name: 'r1', children: [2] }, { name: 'r2', children: [2] }, { name: 'c' }] }, [0, 1], 'probe://dag', (i) => visits.push(i))
  assert(visits.filter((v) => v === 2).length === 2, 'probe://dag: two parents sharing a node is legal glTF, not a cycle')
})

test('carassets: the committed TANGENT.w distribution artifact matches the shipped GLBs', () => {
  // r7 t6: durable, in-repo, REPRODUCIBLE evidence that the current w rule
  // (05d96bf: non-±1 w collapses onto its own sign) is output-invariant on
  // the shipped bytes: every w must already be ±1 (then both the old and
  // the new rule preserve it byte-for-byte), so no future full bake can
  // silently rewrite the GLB and desync glbSha256 from the report. The
  // artifact is produced by scripts/w-distribution.mjs; this gate re-
  // decodes public/models and demands agreement — a stale artifact is red.
  const artifact = JSON.parse(readFileSync('rigs/reports/w-distribution.json', 'utf8')) as
    { cars: Record<string, { plusOne: number; minusOne: number; other: number; glbSha256: string }> }
  for (const s of CAR_SPECS) {
    const path = `public/models/${s.id}.glb`
    const g = new Glb(path)
    let plus = 0, minus = 0, other = 0
    for (const n of g.j.nodes ?? [])
      if (n.mesh != null)
        for (const p of g.j.meshes![n.mesh].primitives)
          if (p.attributes.TANGENT != null) {
            const t = must(g.floatVecs(p.attributes.TANGENT, 4), `${path}: TANGENT does not decode as float32 VEC4`)
            for (let i = 3; i < t.length; i += 4) {
              if (t[i] === 1) plus++
              else if (t[i] === -1) minus++
              else other++
            }
          }
    const a = artifact.cars[s.id]
    const sha = createHash('sha256').update(readFileSync(path)).digest('hex')
    assert(a != null && a.plusOne === plus && a.minusOne === minus && a.other === other && a.glbSha256 === sha,
      `${path}: committed w-distribution ${JSON.stringify(a)} diverged from the shipped bytes (+1:${plus} −1:${minus} other:${other} sha:${sha.slice(0, 12)}…) — regenerate scripts/w-distribution.mjs in the SAME commit as the model`)
    assert(other === 0, `${path}: ${other} TANGENT.w values outside ±1 — the next full bake would rewrite them (glbSha256 drift); re-bake and regenerate the artifact together`)
  }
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
    // Named, because 0.02 carries THREE meanings in this file (here: the
    // pipeline's logo anchor offset past the tail face; POSE.subFloorDrop
    // below; POSE.wheelSimplifyError in the hub tolerance). The producer
    // knobs are contract keys (r7 t14); this one is an anchor rule, and
    // spelling it out keeps a retune from hitting the wrong literal (r7 note).
    const LOGO_TAIL_OFFSET = 0.02 // pipeline: logoAnchor = tail face + 20 mm
    assert(Math.abs(la[2] - (wb.farZ + LOGO_TAIL_OFFSET)) <= 1e-3, `${key}: logoAnchor z must be the reported tail face + 20 mm`)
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
    // One set of scene roots, computed ONCE (r7 t4): tris, the body cloud
    // and every tie-in walk start here, so "only count what renders" is
    // one policy with one source — the pipeline's sceneNodes walk ignores
    // exporter-orphaned trees, and so does every consumer below (an orphan
    // used to hard-fail bake() from the all-nodes loop: red-no-rerun,
    // because nothing prunes orphans from the source).
    const roots = sceneRootIndices(g.j, key)
    let triCount = 0
    {
      // EXACT mirror of the pipeline's trisOf: scene-reachable meshes, each
      // definition counted ONCE (shared wheel rubbers render from one def);
      // indexed prims → indices/3, NON-indexed → verts/3, mirroring
      // primTris(). 930 made both mistakes observable: 1945 orphan tris on
      // the pipeline side, 1945 shared-def tris on this side (r5). Roots
      // are the DECLARED scenes (r6 t7, via the shared sceneRootIndices —
      // which also cycle-guards, r7 t2).
      const seen = new Set()
      walkScene(g.j, roots, key, (i) => {
        const n = g.j.nodes![i]
        if (n.mesh != null && !seen.has(n.mesh)) {
          seen.add(n.mesh)
          for (const pr of g.j.meshes![n.mesh].primitives)
            triCount += pr.indices != null ? (g.uints(pr.indices)?.length ?? 0) / 3
              : (g.j.accessors?.[pr.attributes.POSITION]?.count ?? 0) / 3
        }
      })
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
    // poseScale is the vr-rig NODE's uniform scale, read from the container
    // that every measurement below already trusts — NEVER the self-declared
    // rep.scale (r7 t10). It used to BE rep.scale, so a coordinated report
    // edit (scale 1.3957→2.5 stays in the contract band; wheelPos shifted
    // +0.04; GLB untouched ⇒ glbSha256 matches byte-for-byte; emit-rigs
    // happily re-derives CarRigs from the edited report) widened hubTol
    // from 0.033 to 0.055 and shipped a table lying ~5 cm per wheel axis —
    // the self-declared class the whole tie-in exists to kill. The node is
    // the single scale authority (the pose is ONE grouper TRS, r5; scales
    // deeper down like 930's Sketchfab_model belong to the mesh chain
    // grouperWorld already composes into every measurement), and the
    // report must AGREE with it.
    const vr = must((g.j.nodes ?? []).find((x) => x.name === 'vr-rig'), `${key}: vr-rig node vanished between grouperWorld and the pose read`)
    const nsc = vr.scale ?? [1, 1, 1]
    assert(Math.abs(nsc[0] - nsc[1]) <= 1e-9 && Math.abs(nsc[1] - nsc[2]) <= 1e-9,
      `${key}: vr-rig scale ${JSON.stringify(nsc)} is not uniform — the pose contract is a UNIFORM grouper scale`)
    assert(Math.abs(nsc[0] - rep.scale) <= 1e-4,
      `${key}: report scale ${rep.scale} disagrees with the vr-rig node scale ${nsc[0]} beyond the pipeline's toFixed(4) report rounding — tolerances size from the NODE, and the report must match the bytes`)
    const poseScale = nsc[0]
    const midX = wheelPos.reduce((a, p) => a + p[0], 0) / wheelPos.length
    const midZ = wheelPos.reduce((a, p) => a + p[2], 0) / wheelPos.length
    interface BodyNode { bb: { min: number[]; max: number[] }; verts: Array<[number, number, number]> }
    const bodyNodes: BodyNode[] = []
    // The strided-cloud max replayed per prim (r7 t13, formula mirrors
    // optimize-cars' sampler exactly): the ySpread comparison below becomes
    // max-vs-max over IDENTICALLY strided clouds, so the one drift the
    // band must absorb is the keepNodes-vs-mine filter boundary, not the
    // sampler skipping the roof apex "between samples" of a future
    // re-tessellation (red-no-rerun from the reverse, m08 class).
    let stridedMaxY = -Infinity
    // walkScene, not the JSON node dump (r7 t4): the tris block above and
    // this share the same scene-root policy, so an exporter-orphaned tree
    // — invisible, ignored by the pipeline, never pruned by re-bakes —
    // can no longer hard-fail bake() forever.
    walkScene(g.j, roots, key, (idx) => {
      const n = g.j.nodes![idx]
      if (n.mesh == null || isSynth(n.name ?? '')) return
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
      const verts: Array<[number, number, number]> = []
      for (const pr of g.j.meshes![n.mesh].primitives) {
        if (pr.attributes.POSITION == null) continue
        // float32 asserted BEFORE decode (r6 t2): floatVecs returns null for
        // a quantized accessor and the old post-hoc assert sat behind an
        // unreachable `continue` — a Uint16 body prim simply vanished from
        // the cloud and every p99 quietly measured a smaller car.
        assert(g.isFloat32(pr.attributes.POSITION), `${key}: ${n.name} POSITION is not float32 — the tie-in cannot measure quantized vertices`)
        const pos = must(g.floatVecs(pr.attributes.POSITION, 3), `${key}: ${n.name} POSITION does not decode as a float32 VEC3`)
        const vcount = pos.length / 3
        const pstride = Math.max(1, Math.floor(vcount / POSE.strideCap)) // exact pipeline sampler formula (r7 t13)
        for (let i = 0; i < pos.length; i += 3) {
          if (!Number.isFinite(pos[i]) || !Number.isFinite(pos[i + 1]) || !Number.isFinite(pos[i + 2]))
            assert(false, `${key}: ${n.name} has a NaN POSITION vertex`)
          const w = bake(n, pos[i], pos[i + 1], pos[i + 2])
          verts.push(w)
          if ((i / 3) % pstride === 0 && w[1] > stridedMaxY) stridedMaxY = w[1]
          for (let k = 0; k < 3; k++) { if (w[k] < min[k]) min[k] = w[k]; if (w[k] > max[k]) max[k] = w[k] }
        }
      }
      if (!verts.length) return
      // r7 t14: the pipeline's sub-floor DROP threshold is a contract key
      // the pipeline itself reads (optimize-cars step 6) — retuning it
      // there moves this filter identically instead of reddening a correct
      // GLB forever (m11 class, strideCap pattern).
      if (max[1] < wheelBottom - POSE.subFloorDrop * poseScale) return // sub-floor stray: producer drops it too
      const cx = (min[0] + max[0]) / 2, cz = (min[2] + max[2]) / 2
      if (Math.abs(cx - midX) > 1.2 * Math.max(track, poseScale) || Math.abs(cz - midZ) > wheelbase / 2 + 2 * wR) return
      if (max[0] - min[0] > maxSpan || max[2] - min[2] > maxSpan) return
      bodyNodes.push({ bb: { min, max }, verts })
    })
    assert(bodyNodes.length >= 3, `${key}: body cloud filtered to ${bodyNodes.length} nodes — the filters ate the car`)
    const bodyY: number[] = []

    let bodyMaxZ = -Infinity, bodyMinZ = Infinity
    const tailY: number[] = []
    for (const bn of bodyNodes)
      for (const [, wy, wz] of bn.verts) {
        bodyY.push(wy)
        if (wz > bodyMaxZ) bodyMaxZ = wz
        if (wz < bodyMinZ) bodyMinZ = wz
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
    // ySpread = pipeline's STRIDED raw-cloud max − topY. Compared against
    // the CONTAINER's own REPLAY of that stride (r7 t13), max-vs-max: the
    // old bound compared the strided report against the FULL vertex set
    // with an ad-hoc 0.11 — one striding mechanism, two constants (the z
    // side already used STRIDE_SLACK 0.15 for exactly this drift), and a
    // stride ≥ 2 can miss the whole apex cluster on a future
    // re-tessellation, reddening a correct file with no re-bake cure
    // (m08, from the reverse). Replaying the pipeline's per-prim stride
    // here removes the sampler drift entirely; what remains — the
    // keepNodes-vs-tie-in filter boundary — rides the ONE slack constant.
    // The hand-edit lie still dies: ySpread:0 against a 0.45 m strided top
    // (930) reddens immediately, the r6 t8 property is preserved.
    //
    // ONE constant for the strided-vs-full drift mechanism (r7 t13): this
    // comparison and the z-side end-face replay below both consume it — a
    // POSE.strideCap-capped sample cannot drift twice under two numbers.
    const STRIDE_SLACK = 0.15
    assert(Number.isFinite(rep.ySpread) && rep.ySpread >= -1e-3 &&
      Math.abs(rep.ySpread - (stridedMaxY - wb.topY)) <= STRIDE_SLACK,
      `${key}: ySpread ${rep.ySpread} does not match the container's replayed strided top above topY (${(stridedMaxY - wb.topY).toFixed(3)}) within ${STRIDE_SLACK} — either the report lies or the cloud filters diverged`)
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
    // (STRIDE_SLACK declared with the ySpread comparison above — one
    // constant, both sides of the striding mechanism.)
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
      `ySpread d=${Math.abs(rep.ySpread - (stridedMaxY - wb.topY)).toFixed(3)}/${STRIDE_SLACK}`)
    // wheel hubs: the table positions ARE where the baked wheel vertices
    // sit under the full vr-rig matrix chain, and the vertical extent is
    // the radius (±5 cm — bbox may hug tread details). TOLERANCE UNITS
    // (r6 t6 + r7 t14): the wheel simplify moved vertices by
    // POSE.wheelSimplifyError of SOURCE space — a CONTRACT KEY the
    // pipeline's simplifyPrimitive call reads, so retuning it there moves
    // this tolerance identically instead of reddening a correct GLB
    // forever (m11 class). world-space disagreement = error·scale — at
    // r34's 1.3957 that is 2.8 cm, beyond the old raw 2 cm wall; the
    // +5 mm covers the table's toFixed(3) rounding.
    CORNERS.forEach((c, i) => {
      const node = (g.j.nodes ?? []).find((n) => n.name === `${P.wheel}-${c}-lr`)
      assert(node?.mesh != null, `${key}: ${P.wheel}-${c}-lr node/mesh missing`)
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity
      let seen = 0
      for (const pr of g.j.meshes![node!.mesh!].primitives) {
        if (pr.attributes.POSITION == null) continue
        assert(g.isFloat32(pr.attributes.POSITION), `${key}: ${P.wheel}-${c}-lr POSITION is not float32 — the tie-in cannot measure quantized vertices (r6 t2)`)
        const pos = must(g.floatVecs(pr.attributes.POSITION, 3), `${key}: ${P.wheel}-${c}-lr POSITION does not decode as a float32 VEC3`)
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
      const hubTol = POSE.wheelSimplifyError * poseScale + 5e-3
      for (let a = 0; a < 3; a++)
        assert(Math.abs(center[a] - wheelPos[i][a]) <= hubTol,
          `${key}: ${c} hub ${JSON.stringify(wheelPos[i])} vs baked wheel center ${center.map((v) => v.toFixed(3)).join(', ')} (Δ${Math.abs(center[a] - wheelPos[i][a]).toFixed(3)} on ${'xyz'[a]} > ${hubTol.toFixed(3)} = ${POSE.wheelSimplifyError} contract simplify error × node scale ${poseScale} + rounding)`)
      assert(Math.abs((maxY - minY) / 2 - wheelRadius[i]) <= 0.05,
        `${key}: ${c} baked wheel vertical extent ${(maxY - minY).toFixed(3)} m disagrees with rig radius ${wheelRadius[i]}`)
    })
  }
})
