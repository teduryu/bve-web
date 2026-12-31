# BVE 5 / 6 Compatibility Matrix & Defer Log

Tracks supported specifications and intentionally deferred features so scope stays controlled during MS0–MS4.

## Format Support Matrix

| Area | Feature / Format | Target MS | Status | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **VFS** | `showDirectoryPicker` / `webkitdirectory` / ZIP | MS0 | Implemented (PR #1) | Case-insensitive `/` path map + async `fflate` size cap + WeakMap scan cache (PR #2) |
| **VFS** | UTF-8 & Shift-JIS (CP932) auto-decoding | MS0 | Implemented (PR #1 / #2) | Header encoding (with optional spaces around `:`), then fatal UTF-8 -> Shift-JIS |
| **Scenario** | `BveTs Scenario 1.00 / 2.00` (weighted random) | MS0 | Implemented (PR #1 / #2) | Parsed & audited in MS0 Scenario Auditor; supports legacy `Bvets Vehicle 0.03` `Ats = ...` |
| **Audit** | Map syntax / `.x` header / asset / DLL / BveEX auditor | MS0 | Implemented (PR #1 / #2) | Exports JSON report + readiness tier; skips `[[BveEx::NOMPI]]` dummy includes cleanly |
| **3D Model** | DirectX `.x` (`txt`) | MS0 | Implemented (PR #2) | Pure TS parser (7 BVE templates + `Frame` / `FrameTransformMatrix`) + Three.js LH→RH builder + MS0 3D Preview |
| **3D Model** | DirectX `.x` (`bin`, `tzip`, `bzip`) | MS4 | Deferred | Real-world audit showed 98.1% `txt`, 1.9% `bin`, 0% `tzip`/`bzip` |
| **Texture** | `.png`, `.bmp`, `.jpg`, `.gif`, `.webp` | MS0 | Implemented (PR #2) | VFS-backed loader (`flipY = false`, sRGB); color-key cab transparency in MS2 |
| **Texture** | `.dds` (DXT1/DXT3/DXT5) | MS0 | Implemented (PR #2) | Promoted from MS4 after real-world audit showed ~43% `.dds` share; uses Three.js `DDSLoader` |
| **Map** | `BveTs Map 2.02` + BVE5 legacy syntax (`Curve`, `Gradient`, `Legacy.Curve`, `Legacy.Pitch`, `Track.Position`, `Structure.Put`/`Put0`, `Repeater.Begin`/`Begin0`/`End`) | MS1 | Implemented (PR #3) | Recursive `include`, `$variables`/math expr, RK2 alignment, sliding-window 3D Route Viewer with station jump & flythrough |
| **Map** | `Structure.PutBetween` vertex deformation | MS4 | Deferred | Counted & skipped cleanly until MS4 |
| **Vehicle** | `Vehicle 0.03 / 2.00`, `Parameters 2.01`, `Performance Table 2.01` | MS2 | Planned | |
| **Cab** | `Instrument Panel 2.01` (`Needle`, `PilotLamp`, `DigitalGauge`, `DigitalNumber`) | MS2 | Planned | Includes 5.8/6.0 `Tilt` & spring physics |
| **Audio** | `MotorNoise`, `Vehicle Sound 3.01`, `Sound3D` | MS3 | Planned | LRU lazy decode mandatory (real-world folders exceed multi-GB PCM) |
| **Plugins** | `IPlugin` TS API + built-in ATS-SN / ATS-P | MS4 | Planned | |
| **Plugins** | Native Windows `Ats32`/`Ats64` `.dll` (Local WS Bridge) | MS5+ | Deferred | Out of scope for browser-only MVP |
| **Plugins** | `BveEX` / `AtsEX` (`.NET 4.8` / DirectX hook) | Out of scope | Unsupported | Requires dedicated web extension API |
