/* TANGENT.w census over the SHIPPED models (PR #21 r7 t6).
 *
 * Why this exists in the repo: commit 05d96bf changed the sanitizer's w
 * rule AFTER the last full bake (non-±1 w used to collapse to +1, now it
 * collapses onto its own sign). A claim like "the shipped GLBs are the
 * current pipeline's output" must not live in a commit message or a chat
 * log — CONTRIBUTING wants deliverable evidence inside the tree. This
 * script decodes public/models/*.glb (no assets-src needed, so CI and
 * maintainers can rerun it) and records, per car, the TANGENT.w
 * histogram plus the GLB sha256:
 *
 *   - every w ∈ {+1, −1} ⇒ BOTH the old and the new rule preserve the
 *     bytes exactly (the sanitize step only touches w when it is outside
 *     ±1), so no future bake can silently rewrite the model and desync
 *     glbSha256 from its report;
 *   - any "other" > 0 ⇒ the artifact goes stale the moment the pipeline
 *     re-runs — carassets' gate reddens on the mismatch, and the fix is
 *     "re-bake + regenerate together", never "edit the JSON".
 *
 * carassets.test.ts re-decodes and demands the committed artifact agree
 * with public/models byte-for-byte, so this file cannot drift silently.
 * Usage: node scripts/w-distribution.mjs   (rewrites the artifact)
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
export const CAR_IDS = ['r34', '930', 's15', 'centenario', 'terzo', 'carrera']

/** Decode the TANGENT.w histogram straight from the GLB container. */
export function tangentWHistogram(buf) {
  const magic = buf.readUInt32LE(0)
  if (magic !== 0x46546c67) throw new Error('not a GLB')
  if (buf.readUInt32LE(16) !== 0x4e4f534a) throw new Error('JSON chunk must be first')
  const len = buf.readUInt32LE(12)
  const j = JSON.parse(buf.subarray(20, 20 + len).toString('utf8'))
  const binStart = 28 + len
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let plusOne = 0, minusOne = 0, other = 0
  for (const mesh of j.meshes ?? [])
    for (const p of mesh.primitives ?? []) {
      const ti = p.attributes?.TANGENT
      if (ti == null) continue
      const a = j.accessors?.[ti]
      if (!a || a.componentType !== 5126 || a.type !== 'VEC4' || a.normalized) continue
      const v = j.bufferViews?.[a.bufferView] ?? {}
      const stride = (v.byteStride ?? 16) / 4
      const base = binStart + (v.byteOffset ?? 0) + (a.byteOffset ?? 0)
      for (let i = 0; i < a.count; i++) {
        const w = dv.getFloat32(base + (i * stride + 3) * 4, true)
        if (w === 1) plusOne++
        else if (w === -1) minusOne++
        else other++
      }
    }
  return { plusOne, minusOne, other }
}

function main() {
  const cars = {}
  for (const id of CAR_IDS) {
    const path = join(root, 'public', 'models', `${id}.glb`)
    const buf = readFileSync(path)
    cars[id] = { ...tangentWHistogram(buf), glbSha256: createHash('sha256').update(buf).digest('hex') }
    console.log(`[w-dist] ${id}: +1=${cars[id].plusOne} −1=${cars[id].minusOne} other=${cars[id].other}`)
  }
  const out = join(root, 'rigs', 'reports', 'w-distribution.json')
  writeFileSync(out, JSON.stringify({ note: 'node scripts/w-distribution.mjs — regenerate with any GLB re-bake; carassets gates this', cars }, null, 2))
  console.log(`[w-dist] wrote ${out}`)
}
if (process.argv[1] && process.argv[1].endsWith('w-distribution.mjs')) main()
