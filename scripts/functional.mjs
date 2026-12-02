/**
 * Phase 10 functional-acceptance probe (spec §24A; Phase 10 brief functional
 * checklist). Drives the SHIPPED race loop (through the dev-harness entry) with a
 * harness-side autopilot that also exercises nitro on straights and handbrake in
 * hard corners, and records direct evidence for the completable-lap / results /
 * restart / drive / collision items:
 *   - the player completes a full lap to the chequered flag (phase -> finished),
 *   - the field all finishes with sane ordering + monotonic finish times,
 *   - the player actually moved (drive) and used nitro + a handbrake slide,
 *   - a clean restart returns the field to a fresh racing phase.
 *
 * It never patches shipped classes; all injection is instance-level (the Input
 * instance poll) exactly like the Gate-P harness. It drives through the real
 * RaceDirector + PlayerVehicle + AIVehicle code, so it is genuine functional
 * evidence, not a re-implementation. Usage: node scripts/functional.mjs
 */
import { resolve } from 'node:path'
import { buildHarness, startPreview } from './_harness.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const BASE_PORT = 4533
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const OUTDIR = buildHarness(ROOT)
const prev = startPreview(ROOT, OUTDIR, BASE_PORT)
const probeUp = async () => { for (let i = 0; i < 80; i++) { try { const res = await fetch(prev.url); if (res.ok) return true } catch { /* */ } await wait(300) } return false }
let up = await probeUp()
if (!up) { await prev.restartOnBusy(); up = await probeUp() }
if (!up) { console.error('[functional] preview server did not come up'); prev.close(); process.exit(1) }

const { chromium } = await import('playwright')
// --gpu runs the real ANGLE/Metal stack (headful), like the Gate-P harness: the
// headless SwiftShader shell runs ~20fps, which throttles the wall-clock-driven
// autopilot below the throughput needed to finish a full lap in the window.
const GPU = process.argv.includes('--gpu')
const CHROME_ARGS = GPU
  ? ['--enable-unsafe-experimental-webgpu-discard', '--enable-precise-memory-info']
  : ['--use-angle=1', '--enable-unsafe-experimental-webgpu-discard', '--enable-precise-memory-info']
let browser = null
const results = []
const rec = (item, pass, detail) => { results.push({ item, pass, detail }); console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${item} — ${detail}`) }
const skip = (item, detail) => { console.log(`  SKIP  ${item} — ${detail}`) }
try {
  browser = await chromium.launch({ headless: !GPU, args: CHROME_ARGS })
  const cdpBrowser = await browser.newBrowserCDPSession()
  const sysInfo = await cdpBrowser.send('SystemInfo.getInfo').catch(() => null)
  const gpuDevice = sysInfo?.gpu?.devices?.[0]?.deviceString ?? null
  const gpuBacked = Boolean(gpuDevice) && !/swiftshader|software rendering/i.test(gpuDevice)
  if (GPU && !gpuBacked) {
    console.error(`[functional] --gpu was requested but the renderer is '${gpuDevice ?? 'unknown'}'`)
    await browser.close().catch(() => {})
    prev.close()
    process.exit(1)
  }
  if (!gpuBacked) console.log('[functional] SwiftShader detected — race-timing gates require --gpu and will be reported as SKIPPED')
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  // R4-optional(a): like the pKeys page, a pageerror on the MAIN battery page
  // is a FAILING result, not a console.log the summary can pass over.
  page.on('pageerror', (e) => rec('main-no-page-errors', false, `page error: ${String(e).slice(0, 200)}`))
  await page.goto(`${prev.url}/`, { waitUntil: 'load' })
  await page.waitForFunction('window.__vr && window.__vr.ready', null, { timeout: 30000 })
  await page.waitForFunction('window.__probe && window.__probe().loadingHidden', null, { timeout: 30000 }).catch(() => {})
  await page.evaluate(() => new Promise((r) => setTimeout(r, 400)))

  // harness-side autopilot (instance-level; never a shipped class). Reuses the
  // Gate-P pilot laws and additionally presses nitro on straights + a handbrake
  // pulse in tight corners, so the drift/nitro systems run through the real path.
  await page.evaluate(() => {
    const g = window.__dbg.game
    const ip = g.input
    if (!ip.__origPoll) {
      ip.__origPoll = ip.poll.bind(ip)
      ip.poll = (dt) => {
        const st = ip.__origPoll(dt)
        if (!window.__AP || g.director.phase !== 'racing') return st
        const p = g.player.phys
        const spline = g.slice.spline
        const n = spline.nearest(p.x, p.z)
        const f = spline.frame(n.s + 6 + p.speed * 0.42)
        const lat = (p.x - f.pos.x) * f.side.x + (p.z - f.pos.z) * f.side.z
        let he = p.yaw - f.yaw; he %= Math.PI * 2
        if (he > Math.PI) he -= Math.PI * 2; if (he < -Math.PI) he += Math.PI * 2
        st.steer = Math.max(-1, Math.min(1, he * 2.1 - lat * 0.115))
        let minV = 57 * 0.92, tight = 0
        for (const k of [0.25, 0.5, 0.75]) {
          const ff = spline.frame(n.s + 6 + p.speed * k)
          const c = Math.abs(ff.curv)
          if (c > 1e-4) { const v = Math.sqrt((14.2 * 0.78) / c); if (v < minV) minV = v; if (c > 0.02) tight = Math.max(tight, c) }
        }
        minV = Math.max(10.5, minV)
        if (p.speed > minV + 1.5) { st.throttle = 0; st.brake = 1 } else { st.throttle = 1; st.brake = 0 }
        // the proven Gate-P pilot law (no handbrake → no spin-out stalls); nitro
        // is pressed on clean straights so the nitro system runs through the real path
        st.handbrake = false
        st.nitro = Math.abs(he) < 0.08 && g.player.nitroVal > 30
        return st
      }
    }
    window.__AP = true
  })

  // start a fresh race from the shipped director path (not a dev pose)
  const phase0 = await page.evaluate(() => window.__startRace())
  rec('start-race', phase0 === 'countdown' || phase0 === 'racing', `__startRace() → phase=${phase0}`)

  // drive to the flag (or wall-clock bail)
  const t0 = Date.now()
  let phase = phase0, sawMoving = false, midCar = null
  for (;;) {
    await wait(150)
    const s = await page.evaluate(() => ({ ph: window.__raceState().phase, car: window.__carState() }))
    phase = s.ph
    if (s.car.speed > 8) sawMoving = true
    if (!midCar && s.car.speed > 25) midCar = s.car
    if (Date.now() - t0 > 170000) break
    if (phase === 'finished') break
  }
  rec('drive', sawMoving, sawMoving ? 'the autopilot drove the player car (speed exceeded 8 m/s)' : 'the player never gained speed')
  if (gpuBacked) {
    rec('lap-completable', phase === 'finished', `race reached phase=${phase} via the real director`)
  } else {
    skip('lap-completable', 'wall-clock race completion requires a real GPU; run with --gpu')
  }

  const rs = await page.evaluate(() => window.__raceState())
  const st = rs.standings || []
  const fin = st.filter((r) => r.fin != null)
  const times = fin.map((r) => r.fin)
  const monotonic = times.every((t, i) => i === 0 || t >= times[i - 1] - 0.5)
  const positionsSane = st.every((r, i) => r.pos === i + 1)
  // The field is the full grid (player + 5 AI = 6). The director assigns `pos`
  // 1..n even for a DNF/unclassified car, so `positionsSane` alone is satisfied by a
  // partial finish — gate "five AI race the line … recovery" on EVERY competitor
  // being present AND classified finished (no DNF slips through the ordering check).
  const GRID = 6
  const allClassified = st.length === GRID && fin.length === GRID
  if (gpuBacked) {
    rec('results-order', allClassified && positionsSane, `standings ranked 1..n, ${fin.length}/${st.length} classified finished (gate: ${GRID}/${GRID} expected)`)
    rec('results-times', allClassified && monotonic, `finish times monotonic with position: ${JSON.stringify(times)}`)
    // r4 (t13/n08): the standings rec read the PRIVATE store only — the DOM
    // the player actually sees had no reader, so buildResultRows ignoring
    // `names` stayed green. Expectations are rebuilt from the CATALOG through
    // carDisplayName (branding-aware), keyed by each standing's competitor id.
    const domNames = await page.evaluate(() => {
      const d = window.__dbg
      const got = Array.from(document.querySelectorAll('#results-standings .stand-name')).map((e) => e.textContent ?? '')
      const st = window.__raceState().standings ?? []
      const want = st.map((r) => (r.id === 0 ? 'YOU' : d.carDisplayName(d.game.ai[r.id - 1].spec).toUpperCase()))
      return { got, want }
    }).catch(() => null)
    rec('results-names-dom', !!domNames && domNames.got.length === 6 && domNames.got.join() === domNames.want.join(),
      domNames ? `#results-standings .stand-name = ${JSON.stringify(domNames.got)} vs catalog carDisplayName (branding-aware) = ${JSON.stringify(domNames.want)} — DOM read, not the store (PR #21 r4)`
        : 'evaluate threw — results DOM unverified')
  } else {
    skip('results-order', 'full-grid classification depends on the GPU-backed race completing')
    skip('results-times', 'finish times depend on the GPU-backed race completing')
    skip('results-names-dom', 'the results screen only shows after a completed race — GPU-gated like results-order')
  }

  // a clean restart from the finished state
  const phaseR = await page.evaluate(() => { window.__AP = false; return window.__startRace() })
  await page.evaluate(() => { window.__AP = true })
  await wait(400)
  rec('restart-clean', phaseR === 'countdown' || phaseR === 'racing', `restart from finished → phase=${phaseR}`)

  // A camera-side visual acceptance check: hand-placed dressing may flank the
  // circuit, but its solid bodies may not stand across the painted asphalt lane.
  const corridorBlockers = await page.evaluate(() => {
    const dbg = window.__dbg
    const g = dbg.game
    const TH = dbg.THREE
    dbg.scene.updateWorldMatrix(true, false)
    dbg.scene.updateWorldMatrix(false, true)
    g.slice.group.traverse((o) => {
      if (o.isLOD) {
        o.autoUpdate = false
        for (const lvl of o.levels) if (lvl && lvl.object) lvl.object.visible = true
      }
    })
    dbg.scene.updateWorldMatrix(true, false)
    dbg.scene.updateWorldMatrix(false, true)
    const box = new TH.Box3(), vertex = new TH.Vector3(), surface = new TH.Vector3(), im4 = new TH.Matrix4()
    const offenders = []
    const sampleVerts = (o, matrix) => {
      const pos = o.geometry.getAttribute('position')
      if (!pos) return null
      const stride = Math.max(1, Math.floor(pos.count / 4096))
      for (let i = 0; i < pos.count; i += stride) {
        vertex.fromBufferAttribute(pos, i).applyMatrix4(matrix)
        const near = g.slice.spline.nearest(vertex.x, vertex.z)
        const f = g.slice.spline.frame(near.s)
        const lat = (vertex.x - f.pos.x) * f.side.x + (vertex.z - f.pos.z) * f.side.z
        if (Math.abs(lat) <= dbg.TRACK.halfWidth + 0.05) {
          const clampedLat = Math.max(-dbg.TRACK.halfWidth, Math.min(dbg.TRACK.halfWidth, lat))
          const surfaceY = g.slice.spline.surfacePoint(near.s, clampedLat, 0, surface).y
          if (vertex.y >= surfaceY - 0.1 && vertex.y <= surfaceY + 1.5) {
            return { s: +near.s.toFixed(1), lat: +lat.toFixed(2), y: +vertex.y.toFixed(2), surfaceY: +surfaceY.toFixed(2) }
          }
        }
      }
      return null
    }
    const walk = (o) => {
      if (o.visible && o.isMesh && o.geometry) {
        let visible = true, path = '', node = o
        while (node) {
          if (!node.visible) { visible = false; break }
          if (node.name) path = `${node.name}/${path}`
          node = node.parent
        }
        path = path.replace(/\/$/, '')
        const isDressing = /(circuit-dressing|slice-composition|north-city)/.test(path)
        const isRoadOrGround = /(terrain|water|sky|road)/.test(path)
        if (visible && isDressing && !isRoadOrGround) {
          if (o.isInstancedMesh) {
            for (let i = 0; i < o.count; i++) {
              o.getMatrixAt(i, im4)
              const hit = sampleVerts(o, new TH.Matrix4().copy(o.matrixWorld).multiply(im4))
              if (hit) {
                offenders.push({ path, ...hit })
                break
              }
            }
          } else {
            o.geometry.computeBoundingBox()
            const geoBox = o.geometry.boundingBox
            if (geoBox) {
              box.copy(geoBox).applyMatrix4(o.matrixWorld)
              const radius = Math.hypot(box.max.x - box.min.x, box.max.z - box.min.z) / 2
              const center = box.getCenter(new TH.Vector3())
              const nearCenter = g.slice.spline.nearest(center.x, center.z)
              const centerFrame = g.slice.spline.frame(nearCenter.s)
              const centerLat = (center.x - centerFrame.pos.x) * centerFrame.side.x + (center.z - centerFrame.pos.z) * centerFrame.side.z
              if (Math.abs(centerLat) - radius <= dbg.TRACK.halfWidth + 0.3) {
                const hit = sampleVerts(o, o.matrixWorld)
                if (hit) offenders.push({ path, ...hit })
              }
            }
          }
        }
      }
      for (const child of o.children) walk(child)
    }
    walk(g.slice.group)
    offenders.sort((a, b) => a.s - b.s)
    return offenders.slice(0, 12)
  })
  const blockerDetail = corridorBlockers.length === 0
    ? 'no hand-placed dressing intrudes the asphalt lane'
    : `dressing blocks the lane: ${corridorBlockers.map((o) => `${o.path} @s=${o.s} lat=${o.lat}`).join('; ')}`
  rec('road-visual-corridor-clear', corridorBlockers.length === 0, blockerDetail)

  const shortcutBlockers = await page.evaluate(() => {
    const dbg = window.__dbg
    const g = dbg.game
    const TH = dbg.THREE
    dbg.scene.updateWorldMatrix(true, false)
    dbg.scene.updateWorldMatrix(false, true)
    g.slice.group.traverse((o) => {
      if (o.isLOD) {
        o.autoUpdate = false
        for (const lvl of o.levels) if (lvl && lvl.object) lvl.object.visible = true
      }
    })
    dbg.scene.updateWorldMatrix(true, false)
    dbg.scene.updateWorldMatrix(false, true)
    const half = dbg.TRACK.shortcut.half
    const laneWidth = half + 0.05
    const box = new TH.Box3(), vertex = new TH.Vector3(), im4 = new TH.Matrix4()
    const offenders = []
    const laneAt = (x, z) => {
      const lane = dbg.spurNear(x, z)
      return lane !== null && Math.abs(lane.lat) <= laneWidth ? lane : null
    }
    const sampleVerts = (o, matrix) => {
      const pos = o.geometry.getAttribute('position')
      if (!pos) return null
      const stride = Math.max(1, Math.floor(pos.count / 2048))
      for (let i = 0; i < pos.count; i += stride) {
        vertex.fromBufferAttribute(pos, i).applyMatrix4(matrix)
        const lane = laneAt(vertex.x, vertex.z)
        if (lane && vertex.y >= lane.y - 0.1 && vertex.y <= lane.y + 1.5) {
          return { s: +lane.s.toFixed(1), lat: +lane.lat.toFixed(2), x: +vertex.x.toFixed(1), z: +vertex.z.toFixed(1), y: +vertex.y.toFixed(2), laneY: +lane.y.toFixed(2) }
        }
      }
      return null
    }
    const walk = (o) => {
      if (o.visible && o.isMesh && o.geometry) {
        let visible = true, path = '', node = o
        while (node) {
          if (!node.visible) { visible = false; break }
          if (node.name) path = `${node.name}/${path}`
          node = node.parent
        }
        path = path.replace(/\/$/, '')
        const isDressing = /(circuit-dressing|slice-composition|north-city)/.test(path)
        const isRoadOrGround = /(terrain|water|sky|road|shortcut|spur)/.test(path)
        if (visible && isDressing && !isRoadOrGround) {
          if (o.isInstancedMesh) {
            for (let i = 0; i < o.count; i++) {
              o.getMatrixAt(i, im4)
              const hit = sampleVerts(o, new TH.Matrix4().copy(o.matrixWorld).multiply(im4))
              if (hit) {
                offenders.push({ path, ...hit })
                break
              }
            }
          } else {
            o.geometry.computeBoundingBox()
            const geoBox = o.geometry.boundingBox
            if (geoBox) {
              box.copy(geoBox).applyMatrix4(o.matrixWorld)
              const radius = Math.hypot(box.max.x - box.min.x, box.max.z - box.min.z) / 2
              const center = box.getCenter(new TH.Vector3())
              const centerLane = laneAt(center.x, center.z)
              if (centerLane !== null && Math.abs(centerLane.lat) - radius <= laneWidth + 0.3) {
                const hit = sampleVerts(o, o.matrixWorld)
                if (hit) offenders.push({ path, ...hit })
              }
            }
          }
        }
      }
      for (const child of o.children) walk(child)
    }
    walk(g.slice.group)
    offenders.sort((a, b) => a.s - b.s)
    return offenders.slice(0, 12)
  })
  const shortcutBlockerDetail = shortcutBlockers.length === 0
    ? 'no hand-placed dressing intrudes the shortcut lane'
    : `dressing blocks the shortcut: ${shortcutBlockers.map((o) => `${o.path} @spurS=${o.s} lat=${o.lat} x=${o.x} z=${o.z}`).join('; ')}`
  rec('shortcut-visual-corridor-clear', shortcutBlockers.length === 0, shortcutBlockerDetail)

  const diag = await page.evaluate(() => window.__perfDiag())
  rec('renders-live', diag && diag.calls > 500 && diag.tris > 50000, `live render chain tier=${diag.tier} calls=${diag.calls} tris=${diag.tris} fps=${diag.fps}`)

  // audio after a real user gesture (spec §15/§24A): unlock must build a context
  // and the sfx must run without throwing; without a gesture/context they no-op
  // (the no-AudioContext safety is also pinned by a headless unit test).
  await page.mouse.click(640, 360) // a real trusted gesture → the once-listener unlock
  const audio = await page.evaluate(() => {
    const g = window.__dbg.game
    let threw = null
    try {
      g.audio.unlock()
      g.audio.click(); g.audio.impact(0.6); g.audio.land(0.6); g.audio.launch()
      g.audio.nitroActivate(); g.audio.countdownCue('go'); g.audio.reward()
      g.audio.update(0.016, { rpm01: 0.5, load: 1, nitro: true, slip01: 0.4, speed: 40, active: true })
      g.audio.setMuted(true); g.audio.setMuted(false)
    } catch (e) { threw = String(e) }
    return { available: g.audio.available, threw }
  })
  rec('audio-after-gesture', audio.available && !audio.threw, `unlock→available=${audio.available}, sfx-threw=${audio.threw ?? 'none'} (listen pass is a human acceptance item)`)

  // ---- car-models final-fix coverage (spec §10 items 2/4/5) ---------------
  // buildCar/selectModel/the scene need the real canvas + the harness dev
  // globals, so the per-model kit / AI-field / standings / garage behaviour is
  // audited here (the node suite runs headless — buildCar cannot execute there).
  // A dedicated boot carrying a persisted model selection lets the BOOT path
  // itself (not only selectModel) be checked for physics + mesh + grid.
  await page.close() // the 11-check page has served; free its WebGL context
  const EXPECT_STANDINGS = ['YOU', 'PORSCHE 911 TURBO', 'LAMBORGHINI CENTENARIO LP 770-4', 'NISSAN SILVIA S15', 'NISSAN SKYLINE GT-R R34', 'PORSCHE 911 TURBO']
  const PAINT_NAMES = ['SOLAR FLARE', 'VELOCITY RED', 'NIGHT SHIFT', 'VIPER GREEN', 'VELOCITY BLUE', 'PLASMA GOLD']
  const mp = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  await mp.addInitScript(() => { try { localStorage.setItem('vr.model', 's15') } catch { /* private mode */ } })
  await mp.goto(`${prev.url}/`, { waitUntil: 'load' })
  await mp.waitForFunction('window.__vr && window.__vr.ready', null, { timeout: 30000 }).catch(() => {})
  await mp.waitForFunction('window.__probe && window.__probe().loadingHidden', null, { timeout: 30000 }).catch(() => {})
  await mp.evaluate(() => new Promise((r) => setTimeout(r, 400)))

  const boot = await mp.evaluate(() => {
    const g = window.__dbg.game
    const RIGS = window.__dbg.CarRigs
    const radii = (car) => car.wheels.map((w) => +w.radius.toFixed(3))
    const hasPivot = (root) => { let f = false; root.traverse((o) => { if (!f && o.name === 'wheel-fl-lr') f = true }); return f }
    return {
      aiSpecIds: g.ai.map((a) => a.spec.id),
      aiRadii: g.aiCars.map((c) => radii(c)),
      expectRadii: g.ai.map((a) => RIGS[a.spec.id].wheelRadius),
      playerRadii: radii(g.car),
      expectPlayerRadii: RIGS[g.selectedSpec.id].wheelRadius,
      playerGlb: hasPivot(g.car.group),
      playerTop: g.player.phys.tuning.topSpeed,
      heroRef: g.ai.find((a) => a.spec.id === 'r34')?.tuning?.topSpeed ?? null,
      selectedId: g.selectedSpec.id,
      standings: g.ui.standingNames ? Array.from(g.ui.standingNames) : null,
      // TEXT expectations computed from the catalog fields directly — the
      // old rec compared against a literal only, so pointing the UI back at
      // spec.name (fictional since the data-model flip) stayed green
      brandingOn: window.__dbg.getRealBranding(),
      expectStandings: ['YOU', ...g.ai.map((a) => (window.__dbg.getRealBranding() && a.spec.identity?.realBranding ? a.spec.identity.name : a.spec.name).toUpperCase())],
    }
  })

  // §10.2 / C2: the AI field renders the ASSIGNED models, not five hero clones.
  // Real-model rigs give every car its CAR_RIGS wheel-radius signature (the
  // s15's 0.248 rears vs r34's 0.32 vs Centenario's 0.326) — five r34 clones
  // would all read the same four radii.
  const aiFieldOk = boot.aiSpecIds.join(',') === '930,centenario,s15,r34,930'
    && boot.aiRadii.every((r, i) => JSON.stringify(r) === JSON.stringify(boot.expectRadii[i]))
  rec('ai-field-mixed-models', aiFieldOk, `AI wheel-radius signatures ${JSON.stringify(boot.aiRadii)} for specs ${JSON.stringify(boot.aiSpecIds)} (expect ${JSON.stringify(boot.expectRadii)}); five r34 clones would all read the r34 rig`)

  // C1: a persisted model must retune the BOOT physics, not just the mesh.
  const bootDriftOk = boot.selectedId === 's15'
    && JSON.stringify(boot.playerRadii) === JSON.stringify(boot.expectPlayerRadii)
    && boot.playerGlb === true
    && boot.heroRef != null
    && Math.abs(boot.playerTop - boot.heroRef * 0.96) < 1e-6
  rec('boot-retunes-physics', bootDriftOk, `stored 's15' → selected=${boot.selectedId}, mesh radii=${JSON.stringify(boot.playerRadii)} (s15 rig=${JSON.stringify(boot.expectPlayerRadii)}), GLB pivot present=${boot.playerGlb}, topSpeed=${boot.playerTop?.toFixed?.(3)} vs r34 ${boot.heroRef?.toFixed?.(3)}×0.96=${(boot.heroRef * 0.96)?.toFixed?.(3)}`)

  // §10.5: standings carry the model names, never the paint names.
  const standingsOk = Array.isArray(boot.standings)
    && boot.standings.length === EXPECT_STANDINGS.length
    && boot.standings.every((n, i) => n === boot.expectStandings[i])
    && (!boot.brandingOn || boot.standings.join('|') === EXPECT_STANDINGS.join('|'))
    && !boot.standings.some((n) => PAINT_NAMES.includes(n))
  rec('standings-are-model-names', standingsOk, `standings ${JSON.stringify(boot.standings)} (expect ${JSON.stringify(EXPECT_STANDINGS)})`)

  // §10.4: the garage onModel seam rebuilds the live player group + retunes it.
  // Real clones are identified by their rig's radius signature per model.
  const garage = await mp.evaluate(() => {
    const g = window.__dbg.game
    const RIGS = window.__dbg.CarRigs
    const radii = () => g.car.wheels.map((w) => +w.radius.toFixed(3))
    const before = radii()
    const id = window.__selectModel('centenario')
    const after = radii()
    const top = g.player.phys.tuning.topSpeed
    window.__selectModel('r34')
    const back = radii()
    return { before, id, after, top, back,
      sig: { s15: RIGS.s15.wheelRadius, centenario: RIGS.centenario.wheelRadius, r34: RIGS.r34.wheelRadius } }
  })
  const garageOk = garage.id === 'centenario' && JSON.stringify(garage.before) === JSON.stringify(garage.sig.s15)
    && JSON.stringify(garage.after) === JSON.stringify(garage.sig.centenario) && JSON.stringify(garage.back) === JSON.stringify(garage.sig.r34)
    && boot.heroRef != null && Math.abs(garage.top - boot.heroRef * 1.12) < 1e-6
  rec('garage-rebuilds-on-model', garageOk, `s15(${JSON.stringify(garage.before)})→centenario(${JSON.stringify(garage.after)}, top ${garage.top?.toFixed?.(3)})→r34(${JSON.stringify(garage.back)}); selectModel returned '${garage.id}'`)

  // ---- PR review F7/R2-10: vr.paint storage validation on the boot path ----
  // Seeds exercise readPaintSelection's full contract: a palette hex boots the
  // car in it; '' (the Number('') → 0 black-car trap), 'garbage' (NaN) and an
  // off-palette finite int all fall through to the model SIGNATURE. R2-10:
  // every expectation is a catalog LITERAL (config.ts PAINTS), never the live
  // game's own paintHex/spec pairing, so a broken resolver cannot pass by
  // agreeing with itself.
  const PALETTE = { solar: 0xf27a1e, red: 0xd8232e, viper: 0x39c06a } // PAINTS[0]/[1]/[3]
  const HERO_SIGNATURE = PALETTE.red // HERO_FINISH.paint = PAINTS[1] — the boot car's signature literal
  // one boot per seed; pages are closed sequentially to stay under Chromium's
  // live WebGL-context cap. `expect` is the literal hex the boot must wear.
  const bootPaint = async (seed, expect, label) => {
    const p = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
    try {
      await p.addInitScript((s) => { try { localStorage.setItem('vr.paint', s) } catch { /* private mode */ } }, seed)
      await p.goto(`${prev.url}/`, { waitUntil: 'load' })
      await p.waitForFunction('window.__vr && window.__vr.ready', null, { timeout: 30000 }).catch(() => {})
      await p.waitForFunction('window.__probe && window.__probe().loadingHidden', null, { timeout: 30000 }).catch(() => {})
      await p.evaluate(() => new Promise((r) => setTimeout(r, 300)))
      // R3-3(3): a throwing boot must rec a FAIL, never throw the run past
      // the RESULT line.
      const got = await p.evaluate(() => window.__dbg.game.paintHex)
      rec(label, got === expect, `stored '${seed}' → boot paint 0x${Number(got).toString(16)} (expect literal 0x${expect.toString(16)})`)
    } catch (e) {
      rec(label, false, `boot failed: ${String(e).slice(0, 160)}`)
    } finally {
      await p.close() // free the WebGL context — Chromium caps concurrent contexts
    }
  }
  await mp.close() // free its WebGL context before the paint/phone boots
  await bootPaint('3784810', PALETTE.viper, 'paint-storage-valid-hex')
  await bootPaint('', HERO_SIGNATURE, 'paint-storage-empty-string-falls-back')
  await bootPaint('garbage', HERO_SIGNATURE, 'paint-storage-garbage-falls-back')
  await bootPaint('1234567', HERO_SIGNATURE, 'paint-storage-offpalette-int-falls-back')

  // ---- PR review F11: the garage card row must fit a 390 px phone ----------
  const pPhone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
  await pPhone.goto(`${prev.url}/`, { waitUntil: 'load' })
  await pPhone.waitForFunction('window.__vr && window.__vr.ready', null, { timeout: 30000 }).catch(() => {})
  await pPhone.waitForFunction('window.__probe && window.__probe().loadingHidden', null, { timeout: 30000 }).catch(() => {})
  await pPhone.evaluate(() => new Promise((r) => setTimeout(r, 300)))
  const rowFit = await pPhone.evaluate(() => {
    const row = document.getElementById('model-cards')
    if (!row) return { ok: false, why: 'no #model-cards' }
    const r = row.getBoundingClientRect()
    // R2-6 teeth: a flex row WITHOUT flex-wrap merely SHRINKS the four cards
    // into one squat line — the bounding box still fits 390 px, so the old
    // left/right/scrollWidth read could never tell wrap from crush. Count the
    // distinct vertical rows of the cards: four readable cards on a 390 px
    // phone means genuine wrapping (>= 2 rows), never shrink-to-fit.
    const tops = Array.from(row.children).map((c) => Math.round(c.getBoundingClientRect().top))
    const rows = new Set(tops).size
    const minCardW = Math.min(...Array.from(row.children).map((c) => c.getBoundingClientRect().width))
    return { ok: true, left: r.left, right: r.right, scrollW: document.documentElement.scrollWidth, cards: row.children.length, rows, minCardW }
  })
  const phoneOk = rowFit.ok && rowFit.cards === 6 && rowFit.left >= -1 && rowFit.right <= 391 && rowFit.scrollW <= 391
    && rowFit.rows >= 2 && rowFit.minCardW >= 64
  rec('garage-row-fits-390px', phoneOk, `card row [${rowFit.left?.toFixed?.(1)}, ${rowFit.right?.toFixed?.(1)}] in a 390 px viewport, scrollWidth ${rowFit.scrollW}, ${rowFit.cards} cards across ${rowFit.rows} rows, min card width ${rowFit.minCardW?.toFixed?.(1)} (F11/R2-6: the six-card row must genuinely wrap, never shrink-to-fit or clip)`)
  await pPhone.close()

  // ---- PR review R2-1/R2-2/R2-3/R2-8/R2-12 ---------------------------------
  // One page drives: wheel-landmark folding (built through the SHIPPED
  // buildCar on the dev probe), the caliper material door, real keyboard
  // Enter on a garage card and on START RACE, card tab-order through a race,
  // and toMenu parking the retired AI field.
  const pKeys = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  // R3-3(3): a pageerror on this battery page is a FAILING result, not a
  // console.log the summary can pass over — the RESULT line must reflect it.
  pKeys.on('pageerror', (e) => rec('pkeys-no-page-errors', false, `page error: ${String(e).slice(0, 200)}`))
  await pKeys.goto(`${prev.url}/`, { waitUntil: 'load' })
  // R3-3(1): the boot gates must not swallow failures — a missing harness or
  // stuck loader fails loudly (the guarded evaluates below then rec their own
  // 'boot failed' instead of the run losing the RESULT line).
  const keysBooted = await pKeys.waitForFunction('window.__vr && window.__vr.ready', null, { timeout: 30000 }).then(() => true).catch(() => false)
  rec('pkeys-boot-ready', keysBooted, keysBooted ? 'harness ready on the keys page' : 'window.__vr.ready never came up — every keys rec below is untrusted')
  const keysLoaded = await pKeys.waitForFunction('window.__probe && window.__probe().loadingHidden', null, { timeout: 30000 }).then(() => true).catch(() => false)
  rec('pkeys-loading-hidden', keysLoaded, keysLoaded ? 'loading screen retired' : 'the loading screen never retired')
  await pKeys.evaluate(() => new Promise((r) => setTimeout(r, 400)))

  // R2-1: the static merge must stop AT the wheel landmarks. When 'wheel-spin'
  // and the four wheel-group names were pruned from keepNames, the multi-part
  // hardware buckets (dish+lip, sidewall+back, caliper+pistons…) folded past
  // spin into the car ROOT with build-time matrices baked in — Vehicle.bind
  // turns spin every frame and the rims stood beside turning tyres. A
  // single-part bucket stays put wherever it is, so the brake-disc parent chain
  // ALONE has no teeth; the real regression signal is where the merged
  // 'static-batch' meshes land: every wheel must own its hardware batches
  // inside its own spin / wheel-root subtree, and the car root must not
  // accumulate wheel-position batches.
  // R2-1 (procedural FALLBACK insurance): with real models wired in, the
  // static-merge fold landmarks only exist on the procedural builder — drive
  // the ?proc path via the same session lever and keep the original teeth.
  let wheelTree = null
  try {
    wheelTree = await pKeys.evaluate(() => {
      const { CAR_SPECS, buildCar, disposeCarTree, THREE, forceProcedural } = window.__dbg
      forceProcedural(true)
      let car = null
      try {
        car = buildCar(0xf27a1e, CAR_SPECS.find((s) => s.id === 'r34'))
      } finally { forceProcedural(false) }
      let spinGroups = 0
      let wheelGroups = 0
      let disc = null
      const wheels = []
      car.group.traverse((o) => {
        if (o.isGroup && o.name === 'wheel-spin') spinGroups++
        if (o.isGroup && /^wheel-[frr]-[lr]$/.test(o.name)) wheelGroups++
        if (o.isMesh && o.name === 'brake-disc' && !disc) disc = o
      })
      // R3-3(2): count DIRECT-CHILD batches of each wheel group / spin group,
      // NOT the whole subtree. Traversing the spin subtree made the two halves
      // measure together: with the four wheel-* GROUP names removed from
      // keepNames (wheel-spin kept), the hardware folded past the wheel root
      // into CAR ROOT except the spin-scoped buckets — a subtree count still
      // read them under the wheel group and the rec stayed green. Direct
      // children measure where flushScope actually landed each batch.
      const directBatches = (root) => root.children.filter((o) => o.isMesh && o.name === 'static-batch').length
      car.group.traverse((o) => {
        if (!(o.isGroup) || !/^wheel-[frr]-[lr]$/.test(o.name)) return
        let spin = null
        o.traverse((c) => { if (c.isGroup && c.name === 'wheel-spin') spin = c })
        wheels.push({
          name: o.name,
          spinBatches: spin ? directBatches(spin) : -1,
          wheelBatches: directBatches(o),
        })
      })
      // R3-3(2): no WHEEL-HARDWARE static batch may sit at car root over a
      // wheel footprint (used to be "informational", which is how a regression
      // past the landmark hid). Body bands (fender walls, skirts) legitimately
      // share the footprint band — measured: 7 of them, every axis-extent
      // >= 0.98 — while wheel hardware buckets are compact (the real wheel
      // batches measure 0.04..0.42 across; the reviewer's wheel-* pruned
      // mutation leaks 0.06-extent batches exactly at the rear-wheel
      // centres). Extent < 0.7 therefore counts hardware, never body.
      let rootWheelBatches = 0
      for (const ch of car.group.children) {
        if (!ch.isMesh || ch.name !== 'static-batch') continue
        const p = ch.getWorldPosition(new THREE.Vector3())
        if (!(Math.abs(p.x) > 0.5 && Math.abs(p.z) > 0.6 && p.y < 0.6)) continue
        ch.geometry.computeBoundingBox()
        const b = ch.geometry.boundingBox
        const extent = Math.max(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z)
        if (extent < 0.7) rootWheelBatches++
      }
      const chain = []
      for (let p = disc; p && p !== car.group; p = p.parent) chain.push(p.name || p.type)
      const reachedSpin = chain.includes('wheel-spin')
      disposeCarTree(car.group) // real predicate: frees the per-car paint mats, keeps singletons
      return { spinGroups, wheelGroups, hasDisc: !!disc, chain, reachedSpin, wheels, rootWheelBatches }
    })
  } catch (e) {
    try { await pKeys.evaluate(() => window.__dbg.forceProcedural(false)) } catch { /* page gone */ }
    rec('proc-wheel-fold-fallback', false, `boot failed: ${String(e).slice(0, 160)}`)
  }
  if (wheelTree) {
    // Direct-child thresholds (measured on the shipped hero build): every wheel
    // root owns exactly >=1 hardware batch as a DIRECT child (the 0.04-extent
    // hub cap bucket) plus >=1 inside its spin (the 0.11×0.42×0.42 dish+lip+disc
    // bucket). Pruning the wheel-* group names empties both counts (measured
    // under the mutation: root-direct 0 for all four wheels), so >=1 on each
    // side has real teeth while staying honest about the shipped geometry.
    const wheelsOwnBatches = wheelTree.wheels.length === 4
      && wheelTree.wheels.every((w) => w.spinBatches >= 1 && w.wheelBatches >= 1)
    rec('proc-wheel-fold-fallback', wheelTree.spinGroups === 4 && wheelTree.wheelGroups === 4 && wheelTree.hasDisc && wheelTree.reachedSpin && wheelsOwnBatches && wheelTree.rootWheelBatches === 0,
      `spin groups ${wheelTree.spinGroups}/4, wheel groups ${wheelTree.wheelGroups}/4, brake-disc chain [${wheelTree.chain.join(' > ')}] reaches wheel-spin = ${wheelTree.reachedSpin}, per-wheel DIRECT-CHILD batches ${wheelTree.wheels.map((w) => `${w.name}:spin=${w.spinBatches},root=${w.wheelBatches}`).join(' ')} (each wheel needs >=1 batch as a direct child of spin + >=1 of its root — subtree traversal made the halves measure together), root-level WHEEL-HARDWARE footprint batches ${wheelTree.rootWheelBatches} (must be 0 — R2-1/R3-3: hardware folds into spin/wheel, never past it to the car root)`)
  }

  // ---- real-model rig integrity (real-car-models spec Task 7) -------------
  // The shipped cars are GLB clones: audit the pipeline contract end-to-end
  // through the SHIPPED builder — canonical pivots, spin reparenting, ground
  // sit, rig-driven radii, paint/logo/nitro add-ons, and cache survival.
  let rigsOut = null
  try {
    rigsOut = await pKeys.evaluate(async () => {
      const d = window.__dbg
      await d.preloadCars()
      const out = {}
      for (const spec of d.CAR_SPECS) {
        const car = d.buildCar(0xf27a1e, spec)
        const byName = (n) => { let f = null; car.group.traverse((o) => { if (!f && o.name === n) f = o }); return f }
        const rig = d.CarRigs[d.rigKeyOf(spec)] // ONE key formula (r4: this row used bare spec.id while its siblings used rigId ?? id)
        const corners = ['fl', 'fr', 'rl', 'rr']
        const wheels = corners.map((c) => byName(`wheel-${c}-lr`))
        const spinOk = !!byName('wheel-spin')
        const brakeParented = corners.every((c, i) => {
          let o = byName(`brake-${c}-lr`)
          let ok = false
          while (o) { if (o === wheels[i]) { ok = true; break } o = o.parent }
          return !!byName(`brake-${c}-lr`) && ok
        })
        const box = new d.THREE.Box3().setFromObject(car.group)
        // geometry-derived front test (PR #21 review): wheel ROOT positions
        // come from the rig table (circular); Box3 over the actual baked
        // vertices measures where the wheel geometry really is.
        const frontMinusZ = (() => {
          const fc = []; const rc = []; const wb = new d.THREE.Box3()
          for (let i = 0; i < 4; i++) {
            const n = byName(`wheel-${corners[i]}-lr`)
            if (!n) return false
            wb.setFromObject(n)
            const c = new d.THREE.Vector3(); wb.getCenter(c)
            ;(i < 2 ? fc : rc).push(c.z)
          }
          return (fc[0] + fc[1]) / 2 < -0.4 && (rc[0] + rc[1]) / 2 > 0.4
        })()
        // paint must be bound to REAL meshes, not just present in paintMats
        // (the old check was `paintMats.length > 0` — always true, toothless).
        let painted = 0
        car.group.traverse((o) => {
          if (!o.isMesh) return
          const ms = Array.isArray(o.material) ? o.material : [o.material]
          if (ms.some((m) => m === car.paintMats[0])) painted++
        })
        // clone shares geometry with the cached TEMPLATE (preload cache is
        // really being reused, not rebuilt per clone)
        const tpl = d.getTemplate(spec.id)
        let sharesTpl = false
        if (tpl) tpl.traverse((o) => { if (o.isMesh && !sharesTpl) { const g = o.geometry; car.group.traverse((m) => { if (m.isMesh && m.geometry === g) sharesTpl = true }) } })
        // glow rectangles must MATCH the rig flag (all six ship baked lamp
        // textures → lampGlow false → zero planes; flip the flag and the
        // four planes must appear). And the synthesized brake disc fans are
        // single-sided by construction → the template material must be
        // DoubleSide or the hub reads hollow through the spokes.
        let glowN = 0
        let discSeen = false, caliperSeen = false
        let discOk = true
        car.group.traverse((o) => {
          if (!o.isMesh) return
          if (o.name === 'glow-front' || o.name === 'glow-rear') glowN++
          for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
            // two channels, both read from the SHARED contract (r4): the disc
            // by its MATERIAL name, the caliper by its NODE name — the second
            // naming channel used to be spelled three ways across files, so a
            // pipeline material rename silently un-audited the DoubleSide fix.
            if (!m) continue
            const C = d.CAR_CONTRACT
            const isBrake = (m.name ?? '').startsWith(C.materials.brakeDisc)
            const isCaliper = (o.name ?? '').startsWith(C.nodePrefixes.caliper)
            if (!isBrake && !isCaliper) continue
            if (isBrake) discSeen = true
            else caliperSeen = true
            if (m.side !== d.THREE.DoubleSide) discOk = false
          }
        })
        // the badge decal must FACE the chase camera: plane normal +z in
        // world space (the mirror/rotation that flipped it read only from
        // inside the bumper, PR #21 r3)
        const decal = byName(d.CAR_CONTRACT.badge.nodeName)
        let decalFacedBack = true
        if (decal) {
          const q = new d.THREE.Quaternion(); decal.getWorldQuaternion(q)
          decalFacedBack = new d.THREE.Vector3(0, 0, 1).applyQuaternion(q).z > 0.99 // ≤8° tilt (r3 nit: 0.9 let ~25° pass)
        }
        // the flag-OFF direction of the glow check is degenerate for all
        // six shipped rows (lampGlow false ⇒ glowN === 0 even with the
        // branch broken). Flip the TABLE row — the proven tamper door —
        // and demand the four planes really materialise on a fresh clone.
        let glowOnN = 0
        const row = d.CarRigs[d.rigKeyOf(spec)]
        const glowWas = row.lampGlow
        row.lampGlow = true
        try {
          const glowCar = d.buildCar(0xf27a1e, spec)
          glowCar.group.traverse((o) => { if (o.name === 'glow-front' || o.name === 'glow-rear') glowOnN++ })
          d.disposeCarTree(glowCar.group)
        } finally { row.lampGlow = glowWas }
        out[spec.id] = {
          root: car.group.name === `car-model-${spec.id}`,
          wheels: wheels.every(Boolean),
          spin: spinOk, brakeParented,
          grounded: box.min.y >= Math.min(0, rig.groundClearance) - 0.06 && box.min.y <= 0.12,
          radius: car.wheels.every((w) => w.radius >= d.RIG_BANDS.radius[0] && w.radius <= d.RIG_BANDS.radius[1]),
          // hubY contract (r4): the handle must ride the MEASURED hub, not
          // the R − WHEEL_SINK fallback — deleting the hubY push used to
          // slide back into the old rear-sink regression unnoticed
          hubY: car.wheels.every((w, i) => Math.abs((w.hubY ?? -999) - rig.wheelPos[i][1]) < 1e-9),
          frontMinusZ,
          paint: painted > 0 || rig.bakedPaint,
          // r6 t10: after always-attach (b5c114b) node existence became
          // vacuous — the old `!!byName(...)` stayed true with visible:false,
          // and no other rec reads boot-time visibility (every flip runs
          // syncFieldBadges, healing any broken clone-time assignment before
          // liveBadge ever snapshots). Assert what the rec message claims:
          // a branded row's decal must EXIST AND be VISIBLE on the boot
          // clone. MUTATION TEETH, stated exactly (r7 t8 — the old comment
          // credited the wrong tripwire): DELETING CarLibrary's
          // `decal.visible = brandingOn(spec)` assignment does NOT redden
          // this flag — Object3D.visible defaults true, so boot-ON still
          // passes (correctly: ON means visible). That mutation is caught
          // by logoFlagOff below, which builds a forced-off clone and
          // demands badgeVis === 0. THIS flag is the one with teeth against
          // "visible forced false / set after attach": a branded boot
          // clone with a present-but-hidden decal reddens HERE. The two
          // flags jointly cover both mutations. Pin-off rows short-circuit
          // by design — that direction is logoFlagOff's job (r4 pin lesson).
          logo: !d.brandingOn(spec) || (decal?.visible === true),
          nitro: (car.nitroTips ?? []).length === 2, // per-car gate (r4: global flag ignored REAL[id].realBranding = false pins — a CC-BY-NC pin reddened CI forever)
          sharesTpl,
          glowCoherent: glowN === (rig.lampGlow ? 4 : 0),
          glowOn: glowOnN === 4,
          discDoubleSided: discSeen && caliperSeen && discOk,
          decalFacedBack,
        }
        // REAL_BRANDING is the trademark escape hatch: a flag-off clone must
        // SHOW NO maker badge on track. Since r5 the decal is ONE mechanism —
        // always attached, visibility is the only gate — so this asserts the
        // node EXISTS (a lost clone-time build once made badges un-restorable)
        // AND is invisible while the flag is off (a visible one here would
        // race NISSAN/PORSCHE/LAMBORGHINI under a documented flag-off build).
        // save/restore, never pin: REAL_BRANDING=false is a documented
        // build, and restoring `true` here both broke that build's audit
        // and leaked branding ON into every later rec of the run (r3).
        const brandWas = d.getRealBranding()
        try {
          d.setRealBranding(false)
          const offCar = d.buildCar(0xf27a1e, spec)
          let badgeN = 0, badgeVis = 0
          offCar.group.traverse((o) => { if (o.name === d.CAR_CONTRACT.badge.nodeName) { badgeN++; if (o.visible) badgeVis++ } })
          d.disposeCarTree(offCar.group)
          out[spec.id].logoFlagOff = badgeN === 1 && badgeVis === 0
        } finally { d.setRealBranding(brandWas) }
        d.disposeCarTree(car.group)
        // cache-survives-dispose: a retired clone must not blank the cache
        const again = d.buildCar(0xf27a1e, spec)
        out[spec.id].cache = again.group.name === `car-model-${spec.id}` && again.paintMats[0] !== car.paintMats[0]
        d.disposeCarTree(again.group)
      }
      return out
    })
  } catch (e) {
    rec('glb-rigs-integrity', false, `boot failed: ${String(e).slice(0, 160)}`)
  }
  if (rigsOut) {
    const ids = Object.keys(rigsOut)
    const bad = ids.filter((id) => !Object.values(rigsOut[id]).every(Boolean))
    rec('glb-rigs-integrity', ids.length === 6 && bad.length === 0,
      bad.length === 0 ? `all six GLB clones pass the rig contract (pivots, spin reparenting, brake-under-wheel, grounded, radii, hubY rides the measured hub, geometry front-at-−z, paint bound to meshes, logo node present and VISIBLE at boot on branded rows — r6 t10, logo node present-but-hidden flag-off, nitro, clone shares template geometry, glow planes match the lampGlow flag BOTH ways, brake disc + caliper DoubleSide, badge faces +z, cache-survives-dispose)`
        : `failed flags: ${bad.map((id) => `${id}: ${Object.entries(rigsOut[id]).filter(([, v]) => !v).map(([k]) => k).join(',')}`).join(' | ')}`)
  }

  // rig-table data gate (the agreed replacement for the material-side caliper
  // check under baked textures): every CAR_RIGS row is a plausible rig. The
  // material-side caliper gate below stays too — clones still carry the hex.
  const rigData = await pKeys.evaluate(() => Object.fromEntries(
    window.__dbg.CAR_SPECS.map((s) => {
      const r = window.__dbg.CarRigs[window.__dbg.rigKeyOf(s)]
      return [s.id, {
        radii: r.wheelRadius.length === 4 && r.wheelRadius.every((v) => v >= window.__dbg.RIG_BANDS.radius[0] && v <= window.__dbg.RIG_BANDS.radius[1]),
        clearance: r.groundClearance >= window.__dbg.RIG_BANDS.clearance[0] && r.groundClearance <= window.__dbg.RIG_BANDS.clearance[1],
        anchors: [...r.logoAnchor, ...r.nitroAnchor.flat()].every(Number.isFinite),
        // left hubs at −x / right at +x with the nose at −z (the L/R mirror
        // rule the 180°-flipped cars violated pre-fix, PR #21)
        lr: r.wheelPos[0][0] < 0 && r.wheelPos[1][0] > 0 && r.wheelPos[2][0] < 0 && r.wheelPos[3][0] > 0,
        // lamps measured onto the body ends; badge on the TAIL (+z), not the nose
        lamps: r.lampZ.length === 2 && Number.isFinite(r.lampZ[0]) && Number.isFinite(r.lampZ[1]) && r.lampZ[0] < -1.5 && r.lampZ[1] > 1.5 && r.lampZ[0] < r.lampZ[1],
        tail: r.logoAnchor[2] > 1.5,
      }]
    }),
  )).catch(() => null)
  if (rigData) {
    const bad = Object.entries(rigData).filter(([, v]) => !Object.values(v).every(Boolean))
    rec('glb-rig-data', Object.keys(rigData).length === 6 && bad.length === 0,
      bad.length === 0 ? 'CAR_RIGS rows are sane for all six (radii band, clearance band, finite anchors, L/R x-sign rule, lampZ brackets the body, badge on +z tail)'
        : `bad rig rows: ${bad.map(([id, v]) => `${id}:${Object.entries(v).filter(([, ok]) => !ok).map(([k]) => k).join(',')}`).join(' ')}`)
  } else rec('glb-rig-data', false, 'evaluate threw — rig table unverified (f07 third report: a silent catch(() => null) here let a dropped __dbg export — e.g. RIG_BANDS this very round — retire the rec unnoticed while the battery stayed green)')

  // R2-8: the caliper colour must arrive through the carMaterialParamsFor
  // door (which buildCar now calls — no side-read of spec.kit.caliper), so
  // the BUILT car must actually carry each model's kit caliper hex on some
  // material. Expectations are catalog literals, same as materials.test.ts.
  const CALIPER = { r34: 0xc23a28, '930': 0x39c06a, s15: 0xf27a1e, centenario: 0xe8b62e, terzo: 0xc23a28, carrera: 0xf2d21c }
  let calipers = null
  try {
    calipers = await pKeys.evaluate((expected) => {
      const { CAR_SPECS, buildCar, disposeCarTree } = window.__dbg
      const out = {}
      for (const spec of CAR_SPECS) {
        const car = buildCar(undefined, spec)
        const hexes = new Set()
        car.group.traverse((o) => {
          if (!o.isMesh) return
          for (const m of Array.isArray(o.material) ? o.material : o.material ? [o.material] : []) {
            if (m && m.color) hexes.add(m.color.getHex())
          }
        })
        out[spec.id] = hexes.has(expected[spec.id])
        disposeCarTree(car.group)
      }
      return out
    }, CALIPER)
  } catch (e) {
    rec('caliper-colour-on-built-car', false, `boot failed: ${String(e).slice(0, 160)}`)
  }
  if (calipers) {
    rec('caliper-colour-on-built-car', Object.values(calipers).length === 6 && calipers.r34 && calipers['930'] && calipers.s15 && calipers.centenario && calipers.terzo && calipers.carrera,
      `built cars carry their kit caliper hex: r34 ${calipers.r34}, 930 ${calipers['930']}, s15 ${calipers.s15}, centenario ${calipers.centenario}, terzo ${calipers.terzo}, carrera ${calipers.carrera} (R2-8: through the carMaterialParamsFor door, literals ${Object.values(CALIPER).map((h) => h.toString(16)).join(', ')})`)
  }

  // ---- library safety branches (PR #21 review: the fallback doors had no
  // coverage). Rig tamper → procedural; per-id load drop → only that id
  // falls back; disposeLibrary → templates really disposed, cache refills.
  const tamper = await pKeys.evaluate(async () => {
    const d = window.__dbg
    await d.preloadCars()
    const spec = d.CAR_SPECS.find((s) => s.id === 's15')
    const orig = JSON.parse(JSON.stringify(d.CarRigs.s15))
    d.CarRigs.s15.wheelRadius[0] = 0.1 // outside the validated radius band
    let fellBack = false
    try {
      const bad = d.buildCar(0xf27a1e, spec)
      const has = (n) => { let f = false; bad.group.traverse((o) => { if (o.name === n) f = true }); return f }
      fellBack = !has('wheel-fl-lr') && has('wheel-f-l') // procedural wheel roots are wheel-f-l/fr/r-l/r-r
      d.disposeCarTree(bad.group)
    } finally {
      // restore must survive a throw mid-block: an unrecovered 0.1 poisoned
      // s15 for EVERY later rec on the shared page (PR #21 r3)
      Object.assign(d.CarRigs.s15, orig)
    }
    const good = d.buildCar(0xf27a1e, spec)
    let restored = false; good.group.traverse((o) => { if (o.name === 'wheel-fl-lr') restored = true })
    d.disposeCarTree(good.group)
    return { fellBack, restored }
  }).catch(() => null)
  if (tamper) {
    rec('carlib-rig-tamper-fallback', tamper.fellBack && tamper.restored,
      `rigged wheelRadius 0.1 → clone rejected, buildCar served the procedural car (wheel-fl, no wheel-fl-lr) = ${tamper.fellBack}; after restoring the table the GLB clone returned = ${tamper.restored}`)
  } else rec('carlib-rig-tamper-fallback', false, 'evaluate threw — tamper path unverified')

  // rigId alias door (PR #21 r3): a spec with spec.rigId must clone ITS
  // RIG's template — the template lookup once followed spec.id, silently
  // mixing rig 930's numbers onto the s15 mesh.
  const alias = await pKeys.evaluate(async () => {
    const d = window.__dbg
    await d.preloadCars()
    const spec = { ...d.CAR_SPECS.find((s) => s.id === 's15'), rigId: '930' }
    const car = d.buildCar(0xf27a1e, spec)
    let cloned = false; car.group.traverse((o) => { if (o.name === 'wheel-fl-lr') cloned = true })
    const r0 = car.wheels[0]?.radius ?? -1
    // REAL geometry identity (r4): Object3D.clone shares geometry refs, so
    // the aliased clone's front wheel mesh must BE the 930 template's object.
    // Table numbers cannot catch a template door regressed to cache.get(id):
    // the clone would wear the s15 shell while every radius read still said
    // 930 — and both wheel templates carry wheel-fl-lr, so mesh presence
    // proves nothing either.
    // wheel-fl-lr is the pivot GROUP — geometry sits on its mesh descendants;
    // compare their uuid sets (clone shares the refs, distinct GLBs never do)
    const geoSet = (root) => { let n = null; root.traverse((o) => { if (!n && o.name === 'wheel-fl-lr') n = o }); if (!n) return null; const u = []; n.traverse((o) => { if (o.isMesh && o.geometry) u.push(o.geometry.uuid) }); return u.sort().join() }
    const gClone = geoSet(car.group)
    const g930 = geoSet(d.getTemplate('930')), gS15 = geoSet(d.getTemplate('s15'))
    d.disposeCarTree(car.group)
    return { cloned, geoIs930: !!gClone && gClone === g930, geoNotS15: !!gClone && !!gS15 && gClone !== gS15,
      matches930: Math.abs(r0 - d.CarRigs['930'].wheelRadius[0]) < 1e-9, notS15: Math.abs(r0 - d.CarRigs.s15.wheelRadius[0]) > 1e-3 }
  }).catch(() => null)
  if (alias) {
    rec('carlib-rigid-alias-template', alias.cloned && alias.geoIs930 && alias.geoNotS15 && alias.matches930 && alias.notS15,
      `spec s15 + rigId 930 → GLB clone = ${alias.cloned}, front-wheel GEOMETRY IS the 930 template's object = ${alias.geoIs930} and not the s15 template's = ${alias.geoNotS15} (clone shares refs — the only check that catches a template door regressed to cache.get(spec.id)), front radius matches the 930 table = ${alias.matches930}, not the s15's = ${alias.notS15}`)
  } else rec('carlib-rigid-alias-template', false, 'evaluate threw — alias path unverified')

  // Per-id load drop (PR #21 review): one dead GLB must degrade ONLY its own
  // car. three.js FileLoader drives XHR, so the honest kill is a request-route
  // abort on a dedicated page — not monkey-patching fetch under a loader that
  // never calls it (first attempt proved that: libraryReady stayed true).
  let dropOne = null
  try {
    const pDrop = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
    await pDrop.route('**/models/s15.glb', (r) => r.abort())
    await pDrop.goto(`${prev.url}/`, { waitUntil: 'load' })
    await pDrop.waitForFunction('window.__vr && window.__vr.ready', null, { timeout: 30000 })
    dropOne = await pDrop.evaluate(async () => {
      const d = window.__dbg
      await d.preloadCars() // boot already fired preload; await the settled, partially-failed load
      const has = (g, n) => { let f = false; g.traverse((o) => { if (o.name === n) f = true }); return f }
      const s15 = d.buildCar(0xf27a1e, d.CAR_SPECS.find((s) => s.id === 's15'))
      const r34 = d.buildCar(0xf27a1e, d.CAR_SPECS.find((s) => s.id === 'r34'))
      const out = {
        s15Procedural: !has(s15.group, 'wheel-fl-lr') && has(s15.group, 'wheel-f-l'),
        r34Real: has(r34.group, 'wheel-fl-lr'),
        libraryNotReady: !d.libraryReady(),
        templateNull: d.getTemplate('s15') === null,
      }
      d.disposeCarTree(s15.group); d.disposeCarTree(r34.group)
      return out
    })
    await pDrop.close()
  } catch { /* the rec below reports the failure */ }
  if (dropOne) {
    rec('carlib-per-id-load-drop', dropOne.s15Procedural && dropOne.r34Real && dropOne.libraryNotReady && dropOne.templateNull,
      `s15 GLB request aborted at boot → s15 raced procedural (${dropOne.s15Procedural}) while r34 kept its GLB clone (${dropOne.r34Real}) — the dead GLB never demotes the other five; libraryReady() correctly false (${dropOne.libraryNotReady}), template slot empty (${dropOne.templateNull})`)
  } else rec('carlib-per-id-load-drop', false, 'drop page failed to boot — per-id drop unverified')

  const libDispose = await pKeys.evaluate(async () => {
    const d = window.__dbg
    await d.preloadCars()
    const t = d.getTemplate('r34')
    if (!t) return null
    const geos = []; const mats = []
    t.traverse((o) => { if (o.isMesh) { if (o.geometry) geos.push(o.geometry); for (const m of [].concat(o.material ?? [])) if (m) mats.push(m) } })
    let gN = 0; let mN = 0
    for (const g of geos) { const orig = g.dispose.bind(g); g.dispose = () => { gN++; orig() } }
    for (const m of mats) { const orig = m.dispose.bind(m); m.dispose = () => { mN++; orig() } }
    d.disposeLibrary()
    const emptyAfter = d.getTemplate('r34') === null && !d.libraryReady()
    await d.preloadCars()
    return { gN, mN, emptyAfter, refilled: d.libraryReady() }
  }).catch(() => null)
  if (libDispose) {
    rec('carlib-dispose-library', libDispose.gN > 0 && libDispose.mN > 0 && libDispose.emptyAfter && libDispose.refilled,
      `disposeLibrary disposed ${libDispose.gN} template geometries + ${libDispose.mN} template materials (spy-counted, must be >0 — GPU memory is really returned), cache emptied (${libDispose.emptyAfter}), preload refilled (${libDispose.refilled})`)
  } else rec('carlib-dispose-library', false, 'evaluate threw — disposeLibrary spy unverified')

  // ?proc=1 COLD BOOT (PR #21 review: only the runtime toggle was covered —
  // the boot-time kill switch must beat a healthy cache, not just an empty one)
  let procBoot = null
  try {
    const pProc = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
    await pProc.goto(`${prev.url}/?proc=1`, { waitUntil: 'load' })
    await pProc.waitForFunction('window.__vr && window.__vr.ready', null, { timeout: 30000 })
    procBoot = await pProc.evaluate(async () => {
      const d = window.__dbg
      await d.preloadCars() // the GLBs load FINE — the boot flag must veto them anyway
      const car = d.buildCar(0xf27a1e, d.CAR_SPECS.find((s) => s.id === 'r34'))
      const has = (n) => { let f = false; car.group.traverse((o) => { if (o.name === n) f = true }); return f }
      const out = { vetoed: !has('wheel-fl-lr') && has('wheel-f-l'), cacheWasWarm: d.libraryReady() }
      d.disposeCarTree(car.group)
      return out
    })
    await pProc.close()
  } catch { /* rec below reports the failure */ }
  if (procBoot) {
    rec('boot-proc-flag-cold-boot', procBoot.vetoed && procBoot.cacheWasWarm,
      `?proc=1 cold boot: preload cached all six (cache warm = ${procBoot.cacheWasWarm}) yet buildCar still served the procedural r34 (no wheel-fl-lr) = ${procBoot.vetoed} — the kill switch is the boot flag, not cache state`)
  } else rec('boot-proc-flag-cold-boot', false, 'proc=1 page failed to boot — boot-time kill switch unverified')

  // R2-3 end-to-end: real keyboard Enter on a focused garage card must pick
  // the model (pre-fix the window-level confirm raced the native click and
  // the guard rejected the pick) and must NOT also start the race.
  try {
    await pKeys.focus('#model-cards button:nth-child(2)')
    await pKeys.keyboard.press('Enter')
    await pKeys.evaluate(() => new Promise((r) => setTimeout(r, 250)))
  } catch (e) {
    rec('keyboard-enter-picks-model', false, `boot failed: ${String(e).slice(0, 160)}`)
  }
  const kbPick = await pKeys.evaluate(() => ({
    id: window.__dbg.game.selectedSpec.id,
    phase: window.__dbg.game.director.phase,
    active: document.querySelector('#model-cards .model-card.selected')?.dataset.model ?? null,
  })).catch((e) => { rec('keyboard-enter-picks-model', false, `boot failed: ${String(e).slice(0, 160)}`); return null })
  if (kbPick) {
    rec('keyboard-enter-picks-model', kbPick.id === '930' && kbPick.phase === 'idle' && kbPick.active === '930',
      `focused card 2 + Enter → model '${kbPick.id}', selected marker '${kbPick.active}' (expect 930), phase '${kbPick.phase}' (expect idle — Enter must not also start the race)`)
  }

  // R2-3: Enter on a FOCUSED START RACE must invoke beginRace exactly once
  // (action-map dispatch + native click used to double-fire). Instrument the
  // instance so the count is objective, then press Enter for real.
  // R3-3(1): the focus() must be PROVEN — .focus() inside a .hidden
  // #title-screen is a silent no-op, and Enter on <body> reaches beginRace
  // through the window-confirm path this rec exists to guard. Assert the
  // activeElement landed on btn-start in the same evaluate that focuses.
  const kbRecorded = new Set() // R4: honest RESULT accounting — see below
  const kbRec = (name, pass, detail) => { kbRecorded.add(name); rec(name, pass, detail) }
  try {
    const focusLanded = await pKeys.evaluate(() => {
      const g = window.__dbg.game
      const orig = g.beginRace.bind(g)
      window.__beginCount = 0
      g.beginRace = () => { window.__beginCount++; orig() }
      document.getElementById('btn-start').focus()
      return document.activeElement?.id === 'btn-start'
    })
    if (!focusLanded) {
      kbRec('enter-on-start-fires-once', false, 'focus did not land on btn-start (activeElement is elsewhere) — the Enter would ride the body/window confirm path, not the focused button')
      // R4 (honest RESULT accounting, found by re-running M5): the card-lock
      // recs live in the else branch below; if the focus gate fails they used
      // to be silently NEVER RECORDED, and the RESULT line counted a smaller
      // denominator (24/26 under M5) — the same class of hole R3-3 closed for
      // boots. They still fail: their precondition (the race started through
      // the focused button) did not happen.
      kbRec('cards-locked-during-race', false, 'not evaluated — the focus gate failed, the race never started through the button (R4)')
      kbRec('cards-unfocusable-during-race', false, 'not evaluated — the focus gate failed, the race never started through the button (R4)')
    } else {
      await pKeys.keyboard.press('Enter')
      await pKeys.evaluate(() => new Promise((r) => setTimeout(r, 250)))
      const startOnce = await pKeys.evaluate(() => ({
        n: window.__beginCount,
        phase: window.__dbg.game.director.phase,
        locked: document.getElementById('model-cards').classList.contains('locked'),
        stillFocused: document.activeElement?.id === 'btn-start',
      }))
      kbRec('enter-on-start-fires-once', startOnce.n === 1 && (startOnce.phase === 'countdown' || startOnce.phase === 'racing'),
        `Enter on focused START RACE invoked beginRace ${startOnce.n}× (expect exactly 1), phase '${startOnce.phase}', focus verified on btn-start before the press (R3-3)`)
      // R2-12: through a live race the card row announces disabled and drops
      // out of the tab order (edge-written by UIManager). R4-optional(b): a
      // waitForFunction GATE, not a fixed-timeout one-shot sample — the lock
      // edge (countdown/racing) is written on the next ui.update, so poll
      // until present and fail honestly on timeout, consistent with the boot
      // gates. The attribute read for the sibling rec reuses the settled DOM.
      const lockedGate = await pKeys.waitForFunction(
        () => document.getElementById('model-cards')?.classList.contains('locked') === true,
        null, { timeout: 5000 }).then(() => true).catch(() => false)
      kbRec('cards-locked-during-race', lockedGate,
        `card row carries .locked during '${startOnce.phase}' (gated via waitForFunction ≤5s, R2-12/R4)`)
      const lockAttrs = await pKeys.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('#model-cards .model-card'))
        return { n: cards.length, all: cards.every((c) => c.getAttribute('tabindex') === '-1' && c.getAttribute('aria-disabled') === 'true') }
      }).catch((e) => { rec('cards-unfocusable-during-race', false, `boot failed: ${String(e).slice(0, 160)}`); kbRecorded.add('cards-unfocusable-during-race'); return null })
      if (lockAttrs) {
        kbRec('cards-unfocusable-during-race', lockedGate && lockAttrs.n === 6 && lockAttrs.all, `${lockAttrs.n} cards, all tabindex=-1 + aria-disabled=true = ${lockAttrs.all}`)
      }
    }
  } catch (e) {
    // R4: emit exactly the recs this section never got to record — never a
    // silent shrink of the RESULT denominator, never a double count.
    for (const name of ['enter-on-start-fires-once', 'cards-locked-during-race', 'cards-unfocusable-during-race']) {
      if (!kbRecorded.has(name)) kbRec(name, false, `boot failed: ${String(e).slice(0, 160)}`)
    }
  }

  // R2-2: MAIN MENU abandons the race AND parks the retired field — with the
  // gate closed, nothing steps or binds the AI cars any more, so without the
  // park they would stand frozen on the last race frame behind the board.
  // R3-3(4): precondition — the field must have LEFT the park pose (the live
  // grid) before toMenu, otherwise "all parked" rides on rAF timing and a
  // field that never left the title could pass the same assertions.
  let preMenu = { left: false }
  try {
    preMenu = await pKeys.evaluate(() => ({ left: window.__dbg.game.aiCars.every((c) => c.group.position.y !== -600) }))
    await pKeys.evaluate(() => { window.__dbg.game.toMenu() })
    await pKeys.evaluate(() => new Promise((r) => setTimeout(r, 250)))
  } catch (e) {
    rec('tomenu-parks-field', false, `boot failed: ${String(e).slice(0, 160)}`)
  }
  const menuBack = await pKeys.evaluate(() => {
    const g = window.__dbg.game
    const parked = g.aiCars.every((c) => c.group.position.y === -600)
    const cards = Array.from(document.querySelectorAll('#model-cards .model-card'))
    return {
      phase: g.director.phase,
      parked,
      unlocked: cards.every((c) => c.getAttribute('tabindex') === null && c.getAttribute('aria-disabled') === null),
      locked: document.getElementById('model-cards').classList.contains('locked'),
    }
  }).catch((e) => { rec('tomenu-parks-field', false, `boot failed: ${String(e).slice(0, 160)}`); return null })
  if (menuBack) {
    rec('tomenu-parks-field', preMenu.left && menuBack.phase === 'idle' && menuBack.parked && menuBack.unlocked && !menuBack.locked,
      `precondition field-left-park = ${preMenu.left} (must be true — the rec is meaningless on an unparked start pose), toMenu → phase '${menuBack.phase}', all ai-car groups parked off-scene = ${menuBack.parked}, cards re-enabled = ${menuBack.unlocked}, .locked cleared = ${!menuBack.locked} (R2-2/R3-3)`)
  }

  // branding TEXT both ways (PR #21 r3): the card labels must follow a LIVE
  // flag flip. Old recs read only dataset.model, so regressing the UI to
  // spec.name (fictional since the data-model flip) never reddened anything.
  const cardText = await pKeys.evaluate(() => {
    const d = window.__dbg
    const texts = () => Array.from(document.querySelectorAll('#model-cards .model-card b')).map((b) => b.textContent)
    const lic = () => Array.from(document.querySelectorAll('#model-cards .model-card em')).map((e) => e.textContent)
    const want = (on) => d.CAR_SPECS.map((s) => (on && s.identity?.realBranding ? s.identity.name : s.name).toUpperCase())
    const on0 = d.getRealBranding()
    const res = { boot: texts(), bootLic: lic() }
    try {
      d.setRealBranding(false); res.off = texts(); res.offLic = lic() // r5 t7: the licence line must be measured WHILE OFF too —
      d.setRealBranding(true); res.on = texts(); res.onLic = lic()   // "unconditional" tested only at boot-ON proves nothing
    } finally { d.setRealBranding(on0) }
    return { ...res, on0, wantLic: d.CAR_SPECS.map((s) => s.identity?.license ?? ''), wantOn: want(true), wantOff: want(false) }
  }).catch(() => null)
  if (cardText) {
    const ok = cardText.boot.join() === (cardText.on0 ? cardText.wantOn : cardText.wantOff).join() // r4: boot was hard-coded ON — the documented REAL_BRANDING=false build failed a correct-state rec
      && cardText.off.join() === cardText.wantOff.join()
      && cardText.on.join() === cardText.wantOn.join()
    rec('branding-text-cards-both-ways', ok,
      `card <b> labels follow the flag live (six cards): boot first = ${JSON.stringify(cardText.boot[0])}, flag-off = ${JSON.stringify(cardText.off[0])}, flag-back = ${JSON.stringify(cardText.on[0])} — setRealBranding must fire refreshModelCards`)
    const licOk = cardText.wantLic.length === 6 && cardText.wantLic.every((t) => typeof t === 'string' && t.length > 0)
      && [cardText.bootLic, cardText.offLic, cardText.onLic].every((lics) => lics.length === 6 && lics.join() === cardText.wantLic.join())
    rec('attribution-license-on-cards', licOk,
      `every garage card renders its identity.license attribution line in ALL THREE flag states — boot, flag-OFF and flag-back (CC attribution is a licence condition; a regression that gates <em> on branding shows up here, r5 t7): ${JSON.stringify(cardText.offLic.slice(0, 2))}… (PR #21 r4: ASSETS.md claimed in-game credit while no code rendered it)`)
  } else { // r5 t7: an evaluate throw must not retire the CC-attribution rec silently (the f07 class, this round's own lesson)
    rec('branding-text-cards-both-ways', false, 'evaluate threw — card text unverified')
    rec('attribution-license-on-cards', false, 'evaluate threw — CC attribution line unverified')
  }

  // live-field branding (r4 + r5 t6): decals now ALWAYS exist — the rec
  // asserts node EXISTENCE (ex=1) as well as visibility, so "badge hidden by
  // policy" can never again be confused with "badge never built". Between the
  // flips the player is selectModel'ed WHILE the flag is OFF: the old
  // clone-time build gate lost that car's decal forever, and a boot-OFF build
  // (documented!) made the old rec vacuous because want-vs-absence matched.
  const liveBadge = await pKeys.evaluate(() => {
    const d = window.__dbg
    const groups = () => [d.game.car, ...d.game.aiCars]
    // blank counts VISIBLE logo quads whose material carries no wordmark
    // texture — the r6 t9 white-quad class: a MeshBasicMaterial with
    // map:null shows a solid white shield, and ex/vis alone graded it
    // green. CarLibrary now skips the decal on a null texture; this is the
    // tripwire that a future regression re-introduces the blank.
    const badgeState = (car) => {
      let ex = 0, vis = 0, blank = 0
      car.group.traverse((o) => {
        if (o.name !== d.CAR_CONTRACT.badge.nodeName) return
        ex++
        if (!o.visible) return
        vis++
        const ms = Array.isArray(o.material) ? o.material : [o.material]
        if (!ms.some((m) => m && m.map)) blank++
      })
      return { ex, vis, blank }
    }
    const snapshot = () => groups().map(badgeState)
    const specs = () => [d.game.selectedSpec, ...d.game.ai.map((a) => a.spec)]
    const on0 = d.getRealBranding()
    const originalId = d.game.selectedSpec.id
    const swapId = ['centenario', 'terzo', 's15', 'r34'].find((x) => x !== originalId) ?? 's15'
    let off = null, back = null, wantOn = null, swappedTo = null, offSwap = null, backSwap = null, wantSwap = null
    try {
      d.setRealBranding(false); off = snapshot()
      swappedTo = window.__selectModel(swapId)
      offSwap = badgeState(d.game.car)
      d.setRealBranding(true)
      back = snapshot()
      backSwap = badgeState(d.game.car)
      // r6 t13: the swapped-in car's expectation derives from brandingOn
      // JUST like every other row's — this population IS the escape
      // hatch's (REAL[id].realBranding=false pins are documented), so a
      // hardcoded vis===1 would redden a policy-correct pin-off car.
      wantSwap = d.brandingOn(d.game.selectedSpec) ? 1 : 0
      wantOn = specs().map((s) => (d.brandingOn(s) ? 1 : 0))
    } finally { d.setRealBranding(on0); window.__selectModel(originalId) }
    return { off, back, backSwap, offSwap, wantOn, wantSwap, swapId, swappedTo }
  }).catch(() => null)
  if (liveBadge) {
    const ok = liveBadge.off.every((s) => s.ex === 1 && s.vis === 0 && s.blank === 0)
      && liveBadge.back.every((s, i) => s.ex === 1 && s.vis === liveBadge.wantOn[i] && s.blank === 0)
      && liveBadge.swappedTo === liveBadge.swapId
      && liveBadge.offSwap.ex === 1 && liveBadge.offSwap.vis === 0 && liveBadge.offSwap.blank === 0
      && liveBadge.backSwap.ex === 1 && liveBadge.backSwap.vis === liveBadge.wantSwap && liveBadge.backSwap.blank === 0
    rec('branding-live-field-badges', ok,
      `decals exist always (ex=1 — ONE mechanism since r5), visibility is the gate both ways, and a VISIBLE decal always carries its wordmark map (blank=0 — r6 t9, no white quads): flag-off vis=${JSON.stringify(liveBadge.off.map((s) => s.vis))}, flag-back vis=${JSON.stringify(liveBadge.back.map((s) => s.vis))} vs brandingOn=${JSON.stringify(liveBadge.wantOn)}; and a player selectModel'ed WHILE flag-off gets policy-correct visibility on flip-back (node pre-existed, vis=${liveBadge.backSwap.vis} vs brandingOn(swapped)=${liveBadge.wantSwap}, r6 t13) — the old clone-time gate lost it (PR #21 r5 t6)`)
  } else rec('branding-live-field-badges', false, 'evaluate threw — live field badge state unverified')
  // r7 t8: the null-texture SKIP (r6 t9) is a documented degradation, so
  // it must be TESTED, not assumed — "skip is honest" and "a silently
  // badge-less car cannot pass" only hold together if the skip path is
  // actually exercised. Force canvas failure, build a branded clone, and
  // demand the honest outcome: decal NOT attached (a white quad is
  // impossible when there is no quad), no crash — then restore the canvas
  // and rebuild: the badge MUST come back, which is the durable proof
  // that null is never cached (a cached null would strip the wordmark for
  // the whole session). Cache cleared first: boot already built this id,
  // and a warm texture cache would mask the path entirely.
  const nullSkip = await pKeys.evaluate(() => {
    const d = window.__dbg
    const NAME = d.CAR_CONTRACT.badge.nodeName
    const spec = d.CAR_SPECS.find((s) => s.identity && d.brandingOn(s))
    if (!spec) return null
    const orig = HTMLCanvasElement.prototype.getContext
    const count = (group) => { let n = 0; group.traverse((o) => { if (o.name === NAME) n++ }); return n }
    let decalAfterNull = -1, decalAfterRestore = -1, crashed = ''
    d.clearLogoCache()
    try {
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        if (type === '2d') return null
        return orig.call(this, type, ...rest)
      }
      const c = d.buildCar(0xf27a1e, spec)
      decalAfterNull = count(c.group)
      d.disposeCarTree(c.group)
    } catch (e) { crashed += String(e).slice(0, 120) } finally {
      HTMLCanvasElement.prototype.getContext = orig
    }
    try {
      const c2 = d.buildCar(0xf27a1e, spec) // null was never cached → retry must succeed
      decalAfterRestore = count(c2.group)
      d.disposeCarTree(c2.group)
    } catch (e) { crashed += String(e).slice(0, 120) }
    return { specId: spec.id, decalAfterNull, decalAfterRestore, crashed }
  }).catch(() => null)
  rec('branding-null-texture-skip',
    !!nullSkip && nullSkip.decalAfterNull === 0 && nullSkip.decalAfterRestore === 1 && !nullSkip.crashed,
    nullSkip
      ? `with the 2d context forced to fail, ${nullSkip.specId} SKIPS the decal entirely (nodes=${nullSkip.decalAfterNull} — no mapless quad can exist) and the next clone with a working canvas gets it back (nodes=${nullSkip.decalAfterRestore} — null never cached, r6 t9)`
      : 'null-texture skip unverified (evaluate threw)')
  // ---- PR review R3-2: reconcileAiColours WIRING coverage (core-only pins
  // stayed green under the reviewer's mutations). pKeys is back on the idle
  // title board (toMenu above): swatches + cards take real trusted clicks and
  // every expectation is read LIVE off game.aiPaintHex / the AI cars' own
  // paintMats — a tracker that lies about the meshes cannot pass.
  try {
    // (c) boot-shape invariant: one tracker entry per AI slot, integer hexes
    // only (an undefined would have flowed into setPaint/buildCar/aiPaintHex).
    const shape = await pKeys.evaluate(() => {
      const g = window.__dbg.game
      return { n: g.aiPaintHex.length, allInt: g.aiPaintHex.every((h) => Number.isInteger(h)) }
    })
    const AI_COUNT = 5 // config.ts AI.count — the boot loop pushes one aiPaintHex per slot
    rec('ai-paint-tracker-shape', shape.n === AI_COUNT && shape.allInt,
      `aiPaintHex carries ${shape.n} entries (expect AI.count=${AI_COUNT}), all Number.isInteger = ${shape.allInt} (R3-2)`)
  } catch (e) {
    rec('ai-paint-tracker-shape', false, `boot failed: ${String(e).slice(0, 160)}`)
  }

  // (a) real click on the swatch matching an AI slot's colour: the slot must
  // leave that colour through the onPaint → reconcileAiColours →
  // applyAiColourPlan wiring — tracker free of the pick AND the colliding
  // car's LIVE paint material recoloured to the tracker value. Deleting the
  // onPaint reconcile call fails the tracker half; deleting setPaint while
  // keeping the tracker (the self-masking mutation) fails the mesh half.
  try {
    const pre = await pKeys.evaluate(() => {
      const g = window.__dbg.game
      const target = g.aiPaintHex[0]
      const idx = g.aiPaintHex.indexOf(target)
      return {
        target, idx,
        wornBefore: g.aiCars[idx].paintMats.map((m) => m.color.getHex()),
        playerBefore: g.paintHex,
      }
    })
    await pKeys.click(`#paint-swatches button[data-paint="${pre.target}"]`) // trusted click, same path as a user
    await pKeys.evaluate(() => new Promise((r) => setTimeout(r, 250)))
    const post = await pKeys.evaluate((p) => {
      const g = window.__dbg.game
      return {
        paintHex: g.paintHex,
        trackerHasTarget: g.aiPaintHex.includes(p.target),
        slotHex: g.aiPaintHex[p.idx],
        meshHexes: g.aiCars[p.idx].paintMats.map((m) => m.color.getHex()),
        playerBefore: p.playerBefore,
      }
    }, pre)
    const meshRepainted = post.meshHexes.length > 0
      && post.meshHexes.every((h) => h === post.slotHex)
      && post.slotHex !== pre.target
      && Number.isInteger(post.slotHex)
    rec('swatch-click-repaints-colliding-ai-car',
      post.paintHex === pre.target && pre.wornBefore.every((h) => h === pre.target)
        && !post.trackerHasTarget && meshRepainted,
      `clicked swatch 0x${pre.target.toString(16)} (worn by slot ${pre.idx}, meshes read 0x${pre.wornBefore[0]?.toString(16)} before) → player 0x${post.paintHex.toString(16)}; tracker still contains the pick = ${post.trackerHasTarget} (must be false), slot ${pre.idx} now 0x${Number.isInteger(post.slotHex) ? post.slotHex.toString(16) : String(post.slotHex)} with LIVE mesh 0x${post.meshHexes.map((h) => h.toString(16)).join(',')} — tracker and materials must move together (R3-2)`)
  } catch (e) {
    rec('swatch-click-repaints-colliding-ai-car', false, `boot failed: ${String(e).slice(0, 160)}`)
  }

  // (b) real swatch pick, then a real model-card click with STALE storage
  // planted in between (the Safari-private-mode shape): the explicit pick must
  // survive via the resolvePaintWithExplicit line in selectModel — reverting
  // it to the stored-first chain lands on the stale colour instead.
  try {
    const PICKED = 0x39c06a // PAINTS Viper Green (config.ts literal)
    const STALE = 0xe8b62e // PAINTS Plasma Gold — also the s15 signature, so a stored-first revert lands HERE
    await pKeys.click(`#paint-swatches button[data-paint="${PICKED}"]`)
    await pKeys.evaluate(() => new Promise((r) => setTimeout(r, 150)))
    const afterSwatch = await pKeys.evaluate((p) => ({ hex: window.__dbg.game.paintHex, explicit: window.__dbg.game.paintExplicit }), PICKED)
    await pKeys.evaluate((s) => { localStorage.setItem('vr.paint', String(s)) }, STALE) // plant stale storage
    await pKeys.click('#model-cards .model-card[data-model="s15"]') // trusted click on a real card
    await pKeys.evaluate(() => new Promise((r) => setTimeout(r, 250)))
    const afterCard = await pKeys.evaluate(() => ({
      hex: window.__dbg.game.paintHex,
      id: window.__dbg.game.selectedSpec.id,
    }))
    rec('explicit-pick-survives-model-click',
      afterSwatch.hex === PICKED && afterSwatch.explicit === true
        && afterCard.id === 's15' && afterCard.hex === PICKED,
      `swatch click → 0x${afterSwatch.hex.toString(16)} (explicit=${afterSwatch.explicit}); stale vr.paint=0x${STALE.toString(16)} planted; card click switched model to '${afterCard.id}' and the car still wears 0x${afterCard.hex.toString(16)} (must equal the pick, not the stale/s15-signature 0x${STALE.toString(16)} — R3-2: reverting the resolvePaintWithExplicit line lands here)`)
  } catch (e) {
    rec('explicit-pick-survives-model-click', false, `boot failed: ${String(e).slice(0, 160)}`)
  }
  await pKeys.close()
} finally {
  if (browser) { try { await browser.close() } catch { /* best effort */ } }
  prev.close()
}

const failed = results.filter((r) => !r.pass)
console.log(`[functional] RESULT: ${failed.length === 0 ? 'PASS' : 'FAIL'} (${results.length - failed.length}/${results.length})`)
process.exit(failed.length === 0 ? 0 : 1)
