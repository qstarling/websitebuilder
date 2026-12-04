/**
 * Keys held for continuous camera actions. The crate moves the camera at a rate while an action is held; a quick tap
 * still counts as held for {@link MIN_HOLD_MS}, so it moves a step a visitor can see. Under reduced motion there is
 * no gliding at all, and each press is one fixed step instead ({@link reducedMotionStep}).
 */
import type { SceneAction, StepInput } from '../interaction.js';

export const MIN_HOLD_MS = 150;

/** The actions that move the camera while held; the others (reset, toggling auto-rotation) happen once. */
const CONTINUOUS = new Set<SceneAction>(['orbitLeft', 'orbitRight', 'orbitUp', 'orbitDown', 'panLeft', 'panRight', 'panUp', 'panDown', 'zoomIn', 'zoomOut']);

export const isContinuous = (action: SceneAction): boolean => CONTINUOUS.has(action);

interface Hold {
  action: SceneAction;
  since: number;
  released: boolean;
}

export class HeldKeys {
  readonly #holds = new Map<string, Hold>();

  /** A key went down. Auto-repeat presses of a key already held change nothing. */
  press(code: string, action: SceneAction, now: number): void {
    const hold = this.#holds.get(code);
    if (hold && !hold.released) return;
    this.#holds.set(code, { action, since: now, released: false });
  }

  release(code: string): void {
    const hold = this.#holds.get(code);
    if (hold) hold.released = true;
  }

  /** The actions held at `now`, dropping released keys once their minimum hold is over. */
  active(now: number): SceneAction[] {
    const actions: SceneAction[] = [];
    for (const [code, hold] of this.#holds) {
      if (hold.released && now - hold.since >= MIN_HOLD_MS) this.#holds.delete(code);
      else actions.push(hold.action);
    }
    return actions;
  }

  clear(): void {
    this.#holds.clear();
  }
}

/** Under reduced motion, a press moves one fixed step: 15° of orbit, a tenth of the view's height, or ×1.25 zoom. */
export function reducedMotionStep(action: SceneAction): StepInput | null {
  const zoom = Math.log(1.25);
  switch (action) {
    case 'orbitLeft': return { orbit: [-15, 0] };
    case 'orbitRight': return { orbit: [15, 0] };
    case 'orbitUp': return { orbit: [0, -15] };
    case 'orbitDown': return { orbit: [0, 15] };
    case 'panLeft': return { pan: [-0.1, 0] };
    case 'panRight': return { pan: [0.1, 0] };
    case 'panUp': return { pan: [0, 0.1] };
    case 'panDown': return { pan: [0, -0.1] };
    case 'zoomIn': return { zoom };
    case 'zoomOut': return { zoom: -zoom };
    default: return null;
  }
}
