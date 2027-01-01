# BVE-Web Round-2 Audit Remediation Plan (`docs/AUDIT_R2_PLAN.md`)

Baseline: `main` @ `4cba7e7` (post PR #22/#23/#24, 21 test files / 114 tests PASS).
Total tracked items: **97** (Critical: 0, High: 13, Medium: 42, Low: 42).

## Phase 1 (PR #25) — High 13 + PR #24 Regressions 2 (15 items)
- [x] `R2-H01` `src/parsers/map/parser.ts`: Cap include recursion depth (`MAX_INCLUDE_DEPTH = 32`) & total include calls (`MAX_INCLUDE_CALLS = 10000`) to prevent diamond-include blowup.
- [x] `R2-H02` `src/render/xPreviewViewport.ts`: Dispose active model before disposing `activeTextureLoader` on VFS switch.
- [x] `R2-H03` `src/render/textureLoader.ts`: Improve cutout vs blend alpha classification (higher sample resolution & proportional semi-transparent pixel ratio).
- [x] `R2-H04` `src/render/cabPanelRenderer.ts`: Clamp `minOffsetX`/`minOffsetY` using `effRight`/`effBottom` instead of raw `base.right`/`base.bottom`.
- [x] `R2-H05` `src/render/cabPanelRenderer.ts`: Add `loadGeneration` guard in `CabPanelRenderer.loadPanel()` to prevent stale image cache overwrite.
- [x] `R2-H06` `src/sim/safety/standardPlugin.ts`: Do not clear `atspBeaconStopTargetM` on arbitrary intermediate `setSignal(signal > 0)`.
- [x] `R2-H07` `src/sim/safety/standardPlugin.ts`: Enforce unconditional power cut + EB hold for ATC `effectiveLimitKmh === 0` (and ATS-P `pLimit === 0`) even at `<= 1.0 km/h`.
- [x] `R2-H08` `src/sim/safety/inputMapper.ts` + `src/main.ts`: Allow `keyup` mapping when modifier keys are held (`ignoreModifiers = false`) so ATS keys / horns never stick.
- [x] `R2-H09` `src/sim/stationController.ts` + `src/sim/aiTrainManager.ts`: Handle midnight wrap-around (`23:58 -> 00:02`) consistently for station schedule & AI `enableTimeSec`.
- [x] `R2-H10` `src/sim/aiTrainManager.ts`: Ensure forward AI despawn distance strictly exceeds `PROXIMITY_ACTIVATION_M` to prevent same-frame spawn/despawn.
- [x] `R2-H11` `src/sim/aiTrainManager.ts`: Do not decelerate to `0` at pass-through waypoints when `maxSpeedKmh === 0`.
- [x] `R2-H12` `src/audio/trainAudioEngine.ts`: Add `{ immediate, playRelease }` options to `stopHorn`, skip release clip on teardown/vehicle switch, and clear `fadeOutTimers` after stopping loops in `dispose()`.
- [x] `R2-H13` `src/audio/trainAudioEngine.ts`: Decode horn `attack` and `loop` buffers concurrently via `Promise.all` to eliminate uncached gaps.
- [x] `R2-M25` `src/sim/safety/panelMappers.ts`: Require `matchCount >= 2` in `detectSafetyPanelMapper` so a single `ats101`/`ats108`/`ats113` does not false-positive as Tokyu CS-ATC.
- [x] `R2-M34` `src/sim/stationController.ts`: Allow `ready_to_depart` to advance past overrun clear threshold even if `doorsClosed` is false.

## Phase 2 (PR #26) — VFS, Audit, Map Parser & Alignment (M:9, L:6 = 15 items)
- [x] `R2-M01` `src/vfs/vfs.ts`: Streaming `fflate.Unzip` size-cap enforcement during inflation.
- [x] `R2-M02` `src/vfs/path.ts` + `src/vfs/vfs.ts`: Clamp/strip leading `..` path traversal segments.
- [x] `R2-M03` `src/vfs/encoding.ts`: Prioritize UTF-8 BOM over stale `:shift_jis` header.
- [x] `R2-M04` `src/parsers/map/expression.ts`: Handle escaped backslash `\\` before closing quote.
- [x] `R2-M05` `src/parsers/map/parser.ts`: Unescape quoted literals in `evalStringOrRaw` and avoid corrupting unquoted filenames containing `+`.
- [x] `R2-M06` `src/parsers/map/parser.ts`: Update `lastCurveRadius`/`lastCurveCant`/`lastGradient` in `Legacy.Curve`/`Legacy.Pitch`.
- [x] `R2-M07` `src/parsers/map/parser.ts`: Mark `PutBetween` placements with auto-span sentinel (`span: 0`) for mesh-derived length in renderer.
- [x] `R2-M08` `src/audit/auditor.ts`: Sync with `parser.ts` (use `getDataStartLineIndex`, Unicode `$var`, skip concatenated `+` paths cleanly).
- [x] `R2-M09` `src/route/alignment.ts`: Snap RK2 alignment integration to curvature/gradient event knots.
- [x] `R2-L01` `src/vfs/vfs.ts`: Record case-insensitive/NFC key collision warnings on `MemoryVfs`.
- [x] `R2-L02` `src/route/alignment.ts`: Use one-sided difference at secondary track endpoints in `sampleTrackPose`.
- [x] `R2-L03` `src/parsers/map/parser.ts`: Resolve omitted `Fog.Interpolate`/`CabIlluminance.Interpolate` args consistently.
- [x] `R2-L04` `src/parsers/map/types.ts` + `parser.ts`: Wire up or remove unused `skippedPutBetweenCount`.
- [x] `R2-L05` `src/audit/xHeader.ts`: Strip comments before scanning text `.x` templates.
- [x] `R2-L06` `src/parsers/map/lists.ts`: Unescape RFC-4180 doubled quotes `""` in `splitCsvRow`.

## Phase 3A (PR #27) — Vehicle Parsers, Physics & Safety Systems (M:11, L:11 = 22 items)
- [x] `R2-M16` `src/sim/trainPhysics.ts` + `cabVibration.ts`: Guard `dt`, `gradientPermille`, `curvature`, `irregularity` with `Number.isFinite`.
- [x] `R2-M17` `src/parsers/vehicle/performance.ts` + `trainPhysics.ts`: Add `'clamp'` extrapolation mode to `sampleForceCurve` for `ForceMax`/`CurrentMax`/`Current0`.
- [x] `R2-M18` `src/parsers/vehicle/parameters.ts`: Regenerate default `brakeLabels`/`powerLabels` when notch count differs from default without explicit labels.
- [x] `R2-M19` `src/sim/trainPhysics.ts`: Gate `holdingBrakeActive` on `reverser !== 0 && doorsClosed`; apply `brakeCurrentCircuits` and `brakeParams.currentmax`; expose `compressorRunning` in telemetry.
- [x] `R2-M26` `src/sim/safety/standardPlugin.ts` + `routeViewer.ts`: Update `lastLocationM` before dispatching beacons so Type 3 uses current location.
- [x] `R2-M27` `src/sim/safety/standardPlugin.ts`: Escalate ATS-P pattern overshoot / zero-distance overrun to emergency brake.
- [x] `R2-M28` `src/sim/safety/standardPlugin.ts`: Prevent second ATS-SN Type 0 red beacon from resetting active 5s alarm timer.
- [x] `R2-M29` `src/sim/safety/wsPlugin.ts`: Apply `bufferedAmount` backpressure gate only to `elapse`, not discrete safety events.
- [x] `R2-M30` `src/sim/safety/wsPlugin.ts`: Keep fallback state synchronized while WS is connected for clean timeout/disconnect handover.
- [x] `R2-M31` `src/sim/safety/wsPlugin.ts`: Validate `Number.isFinite` on incoming WS `msg.handles`.
- [x] `R2-M32` `src/main.ts`: Guard `ats_key` `keydown` with `!e.repeat`.
- [x] `R2-L14` `src/parsers/vehicle/parameters.ts`: Parse `BrakePriority = 0` as `false`.
- [x] `R2-L15` `src/parsers/vehicle/loader.ts`: Pass `warnings` to `loadOptionalForceCsv` for `brakeForcePath`.
- [x] `R2-L16` `src/sim/trainPhysics.ts`: Reset `airSupplementDelayRemainingSec` and `wasAirSupplementActive` in `reset()`.
- [x] `R2-L17` `src/parsers/vehicle/panel.ts`: Clamp `[This] Resolution >= 1`.
- [x] `R2-L18` `src/sim/trainPhysics.ts`: Avoid transiently lowering `effectiveBrakeNotch` during plugin override in `setBrakeNotch()`.
- [x] `R2-L19` `src/sim/trainPhysics.ts`: Sync `lastBreakdown` with jerk-limited forces.
- [x] `R2-L27` `src/sim/safety/signalManager.ts`: Trigger crossed beacons in reverse travel order when moving backward.
- [x] `R2-L28` `src/sim/safety/signalManager.ts`: Return clear aspect (`18`/`4`) for out-of-range positive `targetSecIdx`.
- [x] `R2-L29` `src/sim/safety/standardPlugin.ts`: Reset stale external/door/limit fields in `initialize()`.
- [x] `R2-L30` `src/sim/safety/wsPlugin.ts`: Avoid redundant `'disconnected'` status emit in `disconnect()`.
- [x] `R2-L31` `src/sim/safety/signalManager.ts`: Return `isAtcRoute() ? 18 : 4` on empty section aspects fallback.

## Phase 3B (PR #28) — Station Controller & AI Train Manager (M:4, L:7 = 11 items)
- [ ] `R2-M33` `src/sim/stationController.ts`: Apply door incident delay as a real remaining countdown from current dwell time.
- [ ] `R2-M35` `src/sim/aiTrainManager.ts`: Use target stop's `decelKmhPerSec` when braking into that stop.
- [ ] `R2-M36` `src/render/routeViewer.ts`: Advance world `simTimeSec` cleanly during flythrough playback.
- [ ] `R2-M37` `src/render/routeViewer.ts`: Rotate AI 3D sound world offset into own-track local frame (`-pOwn.yaw`).
- [ ] `R2-L32` `src/render/routeViewer.ts` + `src/main.ts`: Surface `doorEvent` and `holdingForSignal` to audio/HUD.
- [ ] `R2-L33` `src/sim/stationController.ts`: Make door reopen / stuck probabilities independent and replay departure melody after reopen.
- [ ] `R2-L34` `src/sim/stationController.ts`: Use `target.marginMax` (not hardcoded 5m) in `resetToDistance`.
- [ ] `R2-L35` `src/sim/aiTrainManager.ts`: Unify empty-stops default position and sanitize `accelMs2`.
- [ ] `R2-L36` `src/sim/stationController.ts`: Gate `holdingForSignal` on dwell/departure readiness and avoid rewriting `lastStopRecord` every overrun tick.
- [ ] `R2-L37` `src/render/routeViewer.ts`: Preserve clean `activeDoorSide` fallback after route completion.
- [ ] `R2-L38` `src/sim/aiTrainManager.ts`: Avoid backward snap on high-speed pass-through waypoints.

## Phase 4 (PR #29) — DirectX, 3D Renderer, Cab Panel & UI (M:11, L:12 = 23 items)
- [ ] `R2-M10` `src/render/xMeshBuilder.ts`: Convert `.x` diffuse/specular/emissive colors from sRGB to linear.
- [ ] `R2-M11` `src/render/routeViewer.ts`: Preserve `alphaTest` on background dome `MeshBasicMaterial`.
- [ ] `R2-M12` `src/render/routeViewer.ts`: Clear active background mesh when switching to a missing/failed background key.
- [ ] `R2-M13` `src/render/routeViewer.ts`: Prevent large sky domes from clipping against `camera.far`.
- [ ] `R2-M14` `src/render/routeViewer.ts` + `routeTransform.ts`: Use mesh-derived `PutBetween` span, preserve smooth normals, guard negative `ratioX` winding, and account for cant.
- [ ] `R2-M15` `src/render/routeViewer.ts`: Log `.x` parse/load errors instead of silently swallowing.
- [ ] `R2-M20` `src/main.ts`: Release held gamepad inputs in `releaseAllHeldInputs()` and non-drive `pollGamepad()`.
- [ ] `R2-M21` `src/main.ts`: Reset stale route station select, slider, and summary on failed route load.
- [ ] `R2-M22` `src/main.ts`: Catch `runAudit` errors from `scenarioSelect` and commit `currentVfs` only on success.
- [ ] `R2-M23` `src/main.ts`: Disable `inputWebkitDir` and `inputZip` in `setAuditControlsDisabled(true)`.
- [ ] `R2-M24` `src/main.ts`: Guard toggle keyboard actions (`O`, `F3`, `F4`, const speed, holding brake) with `!e.repeat`.
- [ ] `R2-L07` `src/render/textureLoader.ts`: Guard `this.disposed` in `loadRelative` and after `await vfs.readBytes`.
- [ ] `R2-L09` `src/render/routeViewer.ts`: Reset fog, clearColor, and lights in `clearRoute()`.
- [ ] `R2-L10` `src/render/xPreviewViewport.ts`: Only set `m.needsUpdate = true` when `m.side` changes.
- [ ] `R2-L11` `src/render/xMeshBuilder.ts`: Pre-fetch unique model textures in parallel (`Promise.all`).
- [ ] `R2-L12` `src/parsers/directx/binaryTokenizer.ts`: Warn/abort cleanly on unknown binary `.x` token IDs.
- [ ] `R2-L20` `src/render/cabPanelRenderer.ts`: Allow `safeDt = 0` while paused so needles do not creep.
- [ ] `R2-L21` `src/render/cabPanelRenderer.ts`: Right-align timetable departure text and clip station name on narrow widths.
- [ ] `R2-L22` `src/styles.css`: Prevent `.route-hud` and `.timetable-hud` overlap on narrow viewports.
- [ ] `R2-L23` `src/main.ts`: Keep `#timetable-hud` hidden when timetable is empty even if `#chk-timetable` is toggled.
- [ ] `R2-L24` `src/main.ts`: Track playback state in a boolean instead of parsing `btnRoutePlay.textContent`.
- [ ] `R2-L25` `src/ui/demoLoader.ts`: Encode fixture relative path segments with `encodeURIComponent`.
- [ ] `R2-L26` `src/main.ts`: Only fire `releaseAtsKey`/`stopHorn` on `keyup` when key/horn was actually held.

## Phase 5 (PR #30) — Audio Engine & Test Suite Hardening (M:5, L:3 = 8 items)
- [ ] `R2-M38` `src/audio/trainAudioEngine.ts`: Split `this.vfs` into `routeVfs` and `vehicleVfs` to avoid cross-VFS cache wipes and broken route audio.
- [ ] `R2-M39` `src/audio/trainAudioEngine.ts`: Add post-`await` generation and `ctx.state === 'running'` guards to `playOneShot()`.
- [ ] `R2-M40` `src/audio/trainAudioEngine.ts`: Drive compressor audio from `t.compressorRunning` instead of `mrKpa` frame delta.
- [ ] `R2-M41` `src/audio/trainAudioEngine.ts`: Guard `finally` set deletions in `ensureMotorVoice`, `startSound3DVoice`, and `startAiSound3DVoice` with generation checks.
- [ ] `R2-M42` `tests/pr22AuditHardening.test.ts` + `tests/pr30AuditR2Audio.test.ts`: Fix false-green compressor stop assertion and add runtime tests for horn, 3D/AI audio, motor pitch-snap, and cache errors.
- [ ] `R2-L39` `src/audio/trainAudioEngine.ts`: Add `loadingHorns` guard and avoid starting horn while `ctx.state !== 'running'`.
- [ ] `R2-L40` `src/audio/trainAudioEngine.ts`: Guard `computeDopplerPitchRatio()` against `NaN`/`Infinity`.
- [ ] `R2-L41` `src/audio/trainAudioEngine.ts`: Reset `lastAirSpringTimeSec` in `setVehicle()`.

## Phase 6 (PR #31, Optional) — Feature Extensions & Design Trade-offs (L:3)
- [ ] `R2-L08` `src/render/xMeshBuilder.ts`: Split opaque and translucent sub-groups into separate child meshes.
- [ ] `R2-L13` `src/render/routeViewer.ts`: Optional train headlight (`SpotLight`) for dark/tunnel routes.
- [ ] `R2-L42` `src/render/routeTransform.ts`: Optional linear `u` extrapolation for `PutBetween` overhangs when `flag === 0`.
