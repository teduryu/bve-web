# Development Roadmap & Architecture Decisions

## Locked-in Decisions

1. **Golden Scenario Strategy**:
   - **Private benchmark**: External BVE 5/6 route & vehicle stored locally under `.local-scenarios/` (gitignored).
   - **Public fixture**: Minimal synthetic BVE 5/6 scenario under `fixtures/` (1 km, curve + cant, gradient, 2 stations, minimal `.x` & synthesized `.wav`) for CI and GitHub Pages demos.
2. **Target Generation**: BVE Trainsim 5 / 6 (`Map 2.02` + DirectX `.x`) exclusively.
3. **Safety Systems (`IPlugin`)**: TypeScript standard ATS-SN / ATS-P / ATC as the zero-install baseline behind an `atsplugin.h`-compatible interface; native Windows `.dll` local bridge deferred to MS5+.
4. **Distribution**: Public OSS static web app hosted on GitHub Pages; users load local files client-side.
5. **Tech Stack**: TypeScript + Vite + Three.js + `fflate` + Vitest. Worker-to-main-thread sync uses Transferable `Float32Array` snapshots (zero COOP/COEP dependency).

## Anti-Stall Rules

- **Graceful degradation from Day 1**: Never crash on unsupported map statements, malformed `.x` templates, or missing textures; log structured warnings to the in-app console and render placeholders.
- **Pure IR boundary**: `src/parsers/` and `src/track/` must have zero Three.js/DOM dependencies so they can be tested headlessly in Vitest.
- **Gate by DoD**: Do not start the next milestone until the current milestone's Definition of Done is met on both `fixtures/` and the local Golden Scenario.

## Milestones

### MS0: Technical Spike & Scenario Audit (Weeks 1–2)
- **Scope**: Local VFS (`showDirectoryPicker`, `webkitdirectory`, ZIP, Shift-JIS/UTF-8 fallback, case-insensitive path map), Scenario Auditor (inventory of map statements, `.x` sub-formats, texture/audio footprint, ATS DLL / BveEX dependencies), and rendering 1 `.x` structure in Three.js.
- **DoD**: Golden Scenario audited with full JSON report; 1 real `.x` model rendered with correct handedness and textures.

### MS1: Walking Skeleton (Weeks 2–5)
- **Scope**: `Map 2.02` evaluator, `Curve`/`Gradient`/`Track` arc-length integration, `Structure.Put`/`Put0` and `Repeater` via spatially chunked `InstancedMesh`, simple keyboard movement.
- **DoD**: Drive end-to-end along the Golden Scenario at >= 30 fps without crashes.

### MS2: Vehicle Physics & Cab Panel (Weeks 5–9)
- **Scope**: `Vehicle.txt`, `Parameters 2.01`, `PerformanceCurve 2.01`, 60Hz Web Worker physics loop, `Instrument Panel 2.01` overlay (needles with spring dynamics, digital gauges/numbers, day/night fade), `Station` stopping & timetable HUD.
- **DoD**: Complete station-to-station run with realistic acceleration/braking, working gauges, and door operations.

### MS3: Audio, Signaling & Other Trains (Weeks 9–13)
- **Scope**: Web Audio `MotorNoise` speed interpolation, `RollingNoise`/`FlangeNoise`/`JointNoise`, distance-cached `Sound3D`, `Signal`/`Section`/`PreTrain`/`Train`.
- **DoD**: Full audio-visual run with speed-linked motor sound, working signals, and oncoming/parallel trains.

### MS4: Safety Systems & Compatibility Hardening (Weeks 13–17)
- **Scope**: `Beacon`-linked TS ATS-SN / ATS-P, binary/MSZIP `.x`, `PutBetween` mesh deformation, multi-route testing.
- **DoD**: Standard safety systems active on Golden Scenario; secondary community routes load and run without fatal errors.
