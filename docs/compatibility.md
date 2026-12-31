# BVE 5 / 6 Compatibility Matrix & Defer Log

Tracks supported specifications and intentionally deferred features so scope stays controlled during MS0–MS4.

## Format Support Matrix

| Area | Feature / Format | Target MS | Status | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **VFS** | `showDirectoryPicker` / `webkitdirectory` / ZIP | MS0 | Implemented (PR #1) | Case-insensitive `/` path map + async `fflate` size cap |
| **VFS** | UTF-8 & Shift-JIS (CP932) auto-decoding | MS0 | Implemented (PR #1) | Header encoding first, then fatal UTF-8 -> Shift-JIS |
| **Scenario** | `BveTs Scenario 2.00` (weighted random) | MS0 | Implemented (PR #1) | Parsed & audited in MS0 Scenario Auditor |
| **Audit** | Map syntax / `.x` header / asset / DLL / BveEX auditor | MS0 | Implemented (PR #1) | Exports JSON report + readiness tier |
| **Map** | `BveTs Map 2.02` (`Curve`, `Gradient`, `Track`, `Structure`, `Repeater`) | MS1 | Planned | |
| **Map** | `Structure.PutBetween` vertex deformation | MS4 | Deferred | Placeholder/skip until MS4 |
| **3D Model** | DirectX `.x` (`txt`) | MS0 | Planned (PR #2) | Core BVE template subset |
| **3D Model** | DirectX `.x` (`bin`, `tzip`, `bzip`) | MS4 | Deferred | Prioritized earlier if MS0 audit shows high usage |
| **Texture** | `.png`, `.bmp` | MS0 | Planned (PR #2) | Color-key transparency for cab panels |
| **Texture** | `.dds` | MS4 | Deferred | |
| **Vehicle** | `Vehicle 2.00`, `Parameters 2.01`, `Performance Table 2.01` | MS2 | Planned | |
| **Cab** | `Instrument Panel 2.01` (`Needle`, `PilotLamp`, `DigitalGauge`, `DigitalNumber`) | MS2 | Planned | Includes 5.8/6.0 `Tilt` & spring physics |
| **Audio** | `MotorNoise`, `Vehicle Sound 3.01`, `Sound3D` | MS3 | Planned | LRU lazy decode to avoid PCM OOM |
| **Plugins** | `IPlugin` TS API + built-in ATS-SN / ATS-P | MS4 | Planned | |
| **Plugins** | Native Windows `Ats32`/`Ats64` `.dll` (Local WS Bridge) | MS5+ | Deferred | Out of scope for browser-only MVP |
| **Plugins** | `BveEX` / `AtsEX` (`.NET 4.8` / DirectX hook) | Out of scope | Unsupported | Requires dedicated web extension API |
