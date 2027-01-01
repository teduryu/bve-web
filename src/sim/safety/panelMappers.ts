import type { PanelConfig } from '../../parsers/vehicle/types.ts';
import type { SafetyIntervention, SafetyMode } from './types.ts';

export interface SafetyPanelRenderContext {
  mode: SafetyMode;
  intervention: SafetyIntervention;
  effectiveLimitKmh: number | null;
  outBrake: number;
  ebNotch: number;
  driverReverser: number;
  absSpeedKmh: number;
  stationInRange: boolean;
}

/**
 * Strategy interface for mapping generic safety plugin state into vehicle-specific `ats0..ats255` panel indices.
 */
export interface SafetyPanelMapper {
  readonly id: string;
  writePanel(panel: Int32Array, ctx: SafetyPanelRenderContext): void;
}

/**
 * Standard generic BVE safety panel mapper (`ats0..ats9`):
 * - `ats0`: Power / Normal lamp
 * - `ats1`: ATS-SN / ATS active alarm or intervention
 * - `ats2`: ATS-P / ATC power lamp
 * - `ats3`: Pattern approach / service brake
 * - `ats4`: Brake intervention active
 * - `ats5`: Emergency brake intervention
 * - `ats6`: ATC mode active
 * - `ats7`: Train stopped (< 0.5 km/h)
 * - `ats8`: Stopped within station margin
 * - `ats9`: Effective speed limit in km/h (0 = stop, 999 = unrestricted)
 */
export class GenericSafetyPanelMapper implements SafetyPanelMapper {
  readonly id = 'generic';

  writePanel(panel: Int32Array, ctx: SafetyPanelRenderContext): void {
    panel.fill(0);
    panel[0] = 1;
    panel[1] = ctx.mode === 'ATS-SN' && ctx.intervention !== 'none' ? 1 : 0;
    panel[2] = ctx.mode !== 'ATS-SN' ? 1 : 0;
    panel[3] = ctx.intervention === 'service' ? 1 : 0;
    panel[4] = ctx.intervention === 'service' || ctx.intervention === 'emergency' ? 1 : 0;
    panel[5] = ctx.intervention === 'emergency' ? 1 : 0;
    panel[6] = ctx.mode === 'ATC' ? 1 : 0;
    panel[7] = ctx.absSpeedKmh < 0.5 ? 1 : 0;
    panel[8] = ctx.stationInRange && ctx.absSpeedKmh < 0.5 ? 1 : 0;
    panel[9] = ctx.effectiveLimitKmh !== null ? Math.round(ctx.effectiveLimitKmh) : 999;
  }
}

function atcLimitToTokyuLampIndex(limitKmh: number | null): number {
  if (limitKmh === null) return 113; // 110 km/h (clear)
  if (limitKmh <= 0) return 101;
  if (limitKmh <= 15) return 102;
  if (limitKmh <= 25) return 104;
  if (limitKmh <= 35) return 105;
  if (limitKmh <= 45) return 106;
  if (limitKmh <= 55) return 107;
  if (limitKmh <= 65) return 108;
  if (limitKmh <= 75) return 109;
  if (limitKmh <= 85) return 110;
  if (limitKmh <= 95) return 111;
  if (limitKmh <= 105) return 112;
  return 113;
}

/**
 * Tokyu 9000 / CS-ATC panel lamp mapper (decoupled from `StandardSafetyPlugin` per A-17).
 * Populates generic `ats0..ats9` plus Tokyu CS-ATC indices (`ats11..12`, `ats19`, `ats21..23`,
 * `ats51`, `ats72`, `ats81`, `ats92`, `ats101..113`, `ats251`, `ats254`).
 */
export class TokyuCsAtcPanelMapper implements SafetyPanelMapper {
  readonly id = 'tokyu-cs-atc';
  private readonly generic = new GenericSafetyPanelMapper();

  writePanel(panel: Int32Array, ctx: SafetyPanelRenderContext): void {
    this.generic.writePanel(panel, ctx);
    // ats51: Brake command needle (0 = release, 1..7 = service notches, 8..10 = EB)
    panel[51] = ctx.outBrake >= ctx.ebNotch ? Math.max(8, ctx.ebNotch) : ctx.outBrake;
    // ATS lamps
    panel[11] = ctx.mode !== 'ATC' ? 1 : 0;
    panel[12] = ctx.mode !== 'ATC' && ctx.intervention !== 'none' ? 1 : 0;
    // CS-ATC lamps
    panel[19] = ctx.mode === 'ATC' ? 1 : 0;
    panel[21] = ctx.mode === 'ATC' ? 1 : 0;
    panel[22] = ctx.mode === 'ATC' && ctx.intervention === 'emergency' ? 1 : 0;
    panel[23] = ctx.mode === 'ATC' && ctx.intervention === 'service' ? 1 : 0;
    // Stopped / station stop lamps
    panel[251] = ctx.absSpeedKmh < 0.5 ? 1 : 0;
    panel[254] = ctx.stationInRange && ctx.absSpeedKmh < 0.5 ? 1 : 0;
    // ATC speed aspect lamp (ats101..ats113)
    if (ctx.mode === 'ATC') {
      panel[atcLimitToTokyuLampIndex(ctx.effectiveLimitKmh)] = 1;
    }
    // Master controller key & reverser switch
    panel[92] = 1;
    panel[72] = ctx.mode === 'ATC' ? 1 : 0;
    panel[81] = ctx.driverReverser + 1;
  }
}

/**
 * Inspects a loaded `PanelConfig` to detect whether it uses Tokyu CS-ATC lamp indices
 * (`ats51`, `ats101..113`, `ats251`, `ats254`).
 */
export function detectSafetyPanelMapper(panel: PanelConfig | null | undefined): SafetyPanelMapper {
  if (!panel) return new GenericSafetyPanelMapper();
  let matchCount = 0;
  let hasCsAtcSpeedLamp = false;
  for (const el of panel.elements) {
    if (!('subject' in el)) continue;
    const s = el.subject.toLowerCase();
    if (s === 'ats101' || s === 'ats108' || s === 'ats113') {
      hasCsAtcSpeedLamp = true;
      matchCount += 1;
    } else if (s === 'ats51' || s === 'ats251' || s === 'ats254') {
      matchCount += 1;
    }
  }
  // Require at least 2 Tokyu CS-ATC markers (or a CS-ATC speed lamp + indicator) to avoid false positives on generic panels
  if (matchCount >= 2 || (hasCsAtcSpeedLamp && matchCount >= 1)) {
    return new TokyuCsAtcPanelMapper();
  }
  return new GenericSafetyPanelMapper();
}
