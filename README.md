# bve-web

A clean-room, browser-based **BVE Trainsim 5 / 6** compatible runtime built with TypeScript, Three.js, and Web Audio API.

Users load their own locally stored BVE 5 / 6 scenarios directly in the browser (via File System Access API / folder selection / ZIP) without uploading or redistributing third-party route or vehicle data.

## Core Design Principles

- **BVE 5 / 6 Focus**: Targets `BveTs Map 2.02`, `BveTs Vehicle 2.00`, `BveTs Instrument Panel 2.01`, `MotorNoise`, and DirectX `.x` models.
- **Zero-Install Static Hosting**: Runs entirely client-side on GitHub Pages (no `SharedArrayBuffer` / COOP-COEP header requirement; uses transferable `Float32Array` snapshots between Web Worker and main thread).
- **Clean-Room & No Redistribution**: Contains no BVE Trainsim binaries and no third-party route/vehicle assets. Private test data belongs in `.local-scenarios/` (gitignored), while `fixtures/` holds a minimal 100% original synthetic scenario for CI and first-time demos.
- **Pluggable Safety Systems (`IPlugin`)**: Decouples the simulation core via an `atsplugin.h`-compatible TypeScript interface (`elapse(state) -> handles, panel[256], sound[256]`), shipping standard TypeScript ATS-SN / ATS-P / ATC implementations by default while keeping the door open for an optional local WebSocket bridge for native Windows `.dll` plugins.

## Roadmap

See [docs/roadmap.md](docs/roadmap.md) for detailed milestones (MS0–MS4), Definition of Done (DoD), and anti-stall governance rules, and [docs/compatibility.md](docs/compatibility.md) for the live feature support matrix.

- **MS0**: Local VFS (Shift-JIS / case-insensitive paths) + Scenario Auditor + minimal `.x` viewer spike
- **MS1**: Walking Skeleton (`Map 2.02` evaluator, curve/cant/gradient geometry, `InstancedMesh` chunk renderer)
- **MS2**: Vehicle physics (60Hz Web Worker), `Panel 2.01` cab overlay, station stops
- **MS3**: Web Audio (`MotorNoise`, `Rolling`/`Flange`/`Joint`, `Sound3D` LRU cache), signals & other trains
- **MS4**: Standard TS ATS-SN / ATS-P plugins, binary/compressed `.x`, `PutBetween`, multi-route hardening

## Legal / Attribution Notice

This is an independent open-source project and is not affiliated with or endorsed by mackoy / BVE Trainsim (`https://bvets.net/`).
