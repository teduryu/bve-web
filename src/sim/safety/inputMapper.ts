import { AtsKey, type AtsVehicleSpec } from './types.ts';

export type BveInputAction =
  | { kind: 'master_step'; delta: 1 | -1 }
  | { kind: 'neutral' }
  | { kind: 'brake_step'; delta: 1 | -1 }
  | { kind: 'emergency_brake' }
  | { kind: 'reverser_step'; delta: 1 | -1 }
  | { kind: 'toggle_doors' }
  | { kind: 'horn'; hornType: 'primary' | 'secondary' }
  | { kind: 'ats_key'; key: AtsKey }
  | { kind: 'toggle_timetable' }
  | { kind: 'toggle_cab_panel' }
  | { kind: 'toggle_const_speed' }
  | { kind: 'toggle_holding_brake' };

export interface KeyboardEventLike {
  key: string;
  code: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

/**
 * Maps a keyboard event to a BVE5-compliant driving/ATS action (`A-10`).
 * - `Space` is strictly mapped to `AtsKey.S` (ATS confirm).
 * - `Insert`/`Delete`/`Home`/`End`/`PageUp`/`PageDown` -> `A1`/`A2`/`B1`/`B2`/`C1`/`C2`.
 * - `2`..`9`, `0` -> `AtsKey.D`..`AtsKey.L`.
 * - `F1`..`F4` -> timetable, cab panel, constant-speed, holding-brake toggles.
 */
export function mapKeyboardEventToBveAction(
  e: KeyboardEventLike,
  ignoreModifiers = true,
): BveInputAction | null {
  if (ignoreModifiers && (e.ctrlKey || e.altKey || e.metaKey)) return null;
  if (e.code === 'Space') return { kind: 'ats_key', key: AtsKey.S };
  if (e.key === 'Insert') return { kind: 'ats_key', key: AtsKey.A1 };
  if (e.key === 'Delete') return { kind: 'ats_key', key: AtsKey.A2 };
  if (e.key === 'Home') return { kind: 'ats_key', key: AtsKey.B1 };
  if (e.key === 'End') return { kind: 'ats_key', key: AtsKey.B2 };
  if (e.key === 'PageUp') return { kind: 'ats_key', key: AtsKey.C1 };
  if (e.key === 'PageDown') return { kind: 'ats_key', key: AtsKey.C2 };

  // BVE5 numeric ATS keys: 2..9, 0 -> D..L
  if (e.code === 'Digit2' || e.key === '2') return { kind: 'ats_key', key: AtsKey.D };
  if (e.code === 'Digit3' || e.key === '3') return { kind: 'ats_key', key: AtsKey.E };
  if (e.code === 'Digit4' || e.key === '4') return { kind: 'ats_key', key: AtsKey.F };
  if (e.code === 'Digit5' || e.key === '5') return { kind: 'ats_key', key: AtsKey.G };
  if (e.code === 'Digit6' || e.key === '6') return { kind: 'ats_key', key: AtsKey.H };
  if (e.code === 'Digit7' || e.key === '7') return { kind: 'ats_key', key: AtsKey.I };
  if (e.code === 'Digit8' || e.key === '8') return { kind: 'ats_key', key: AtsKey.J };
  if (e.code === 'Digit9' || e.key === '9') return { kind: 'ats_key', key: AtsKey.K };
  if (e.code === 'Digit0' || e.key === '0') return { kind: 'ats_key', key: AtsKey.L };

  // Function keys F1..F4
  if (e.key === 'F1') return { kind: 'toggle_timetable' };
  if (e.key === 'F2') return { kind: 'toggle_cab_panel' };
  if (e.key === 'F3') return { kind: 'toggle_const_speed' };
  if (e.key === 'F4') return { kind: 'toggle_holding_brake' };

  if (e.key === 'ArrowUp') return { kind: 'reverser_step', delta: 1 };
  if (e.key === 'ArrowDown') return { kind: 'reverser_step', delta: -1 };
  if (e.key === 'Enter') return { kind: 'horn', hornType: 'primary' };

  const key = e.key.toLowerCase();
  if (key === 'z') return { kind: 'master_step', delta: 1 };
  if (key === 'a') return { kind: 'master_step', delta: -1 };
  if (key === 's') return { kind: 'neutral' };
  if (key === 'q' || key === ',') return { kind: 'brake_step', delta: -1 };
  if (key === '.') return { kind: 'brake_step', delta: 1 };
  if (key === '/' || key === '1') return { kind: 'emergency_brake' };
  if (key === 'o') return { kind: 'toggle_doors' };
  if (key === 'h') return { kind: 'horn', hornType: 'secondary' };

  return null;
}

export interface GamepadNotchResult {
  powerNotch: number;
  brakeNotch: number;
  atsConfirmPressed: boolean;
  atsResetPressed: boolean;
  hornPressed: boolean;
  doorTogglePressed: boolean;
}

/**
 * Maps a standard Gamepad / USB master controller state to BVE power/brake notches and buttons.
 * Axis 1 (left stick Y): pushed down (`+1`) = max power, pulled up (`-1`) = EB (matches real mascon pull/push),
 * with a ±0.12 center deadzone for Neutral.
 */
export function mapGamepadToNotches(
  axes: readonly number[],
  buttons: ReadonlyArray<{ pressed: boolean }>,
  spec: Pick<AtsVehicleSpec, 'powerNotches' | 'brakeNotches'>,
  deadzone = 0.12,
): GamepadNotchResult {
  const safeDeadzone = Number.isFinite(deadzone) ? Math.max(0, Math.min(0.95, deadzone)) : 0.12;
  const rawAxis = Number.isFinite(axes[1]) ? axes[1]! : 0;
  let powerNotch = 0;
  let brakeNotch = 0;

  if (rawAxis > safeDeadzone) {
    const norm = Math.min(1, (rawAxis - safeDeadzone) / (1 - safeDeadzone));
    powerNotch = Math.max(1, Math.min(spec.powerNotches, Math.round(norm * spec.powerNotches)));
  } else if (rawAxis < -safeDeadzone) {
    const norm = Math.min(1, (-rawAxis - safeDeadzone) / (1 - safeDeadzone));
    const maxB = spec.brakeNotches + 1; // Includes EB
    brakeNotch = Math.max(1, Math.min(maxB, Math.round(norm * maxB)));
  }

  return {
    powerNotch,
    brakeNotch,
    atsConfirmPressed: Boolean(buttons[0]?.pressed), // A / Cross
    atsResetPressed: Boolean(buttons[1]?.pressed), // B / Circle
    hornPressed: Boolean(buttons[2]?.pressed), // X / Square
    doorTogglePressed: Boolean(buttons[3]?.pressed), // Y / Triangle
  };
}
