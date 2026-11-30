/**
 * The DOM around a live scene: the stage's roles and help text, the status line, the hotspot overlay, and going back
 * to the static markup. The static markup is what the renderer wrote and works without JavaScript: a poster, and the
 * hotspots as an ordered list of links, disclosures and (hidden) buttons.
 */

let helpCount = 0;

export const HELP_TEXT =
  'Drag, or use the arrow keys, to turn the model. Shift and the arrow keys move it, plus and minus zoom, and Home '
  + 'goes back to the first view. Tab moves through the hotspots.';

/** The parts of a scene's markup the viewer works with. */
export interface StageParts {
  figure: HTMLElement;
  stage: HTMLElement;
  list: HTMLElement | null;
  /** Each hotspot's `<li>`, by id. */
  items: Map<string, HTMLElement>;
}

export function stageParts(figure: HTMLElement): StageParts | undefined {
  const stage = figure.querySelector<HTMLElement>('.pb-scene-stage');
  if (!stage) return undefined;
  const list = figure.querySelector<HTMLElement>('.pb-scene-hotspots');
  const items = new Map<string, HTMLElement>();
  for (const item of list?.querySelectorAll<HTMLElement>('[data-pb-hotspot-id]') ?? []) {
    items.set(item.dataset.pbHotspotId!, item);
  }
  return { figure, stage, list, items };
}

/** The status line (a polite live region), made on first use. */
export function statusLine(parts: StageParts): HTMLElement {
  let status = parts.figure.querySelector<HTMLElement>('.pb-scene-status');
  if (!status) {
    status = document.createElement('p');
    status.className = 'pb-scene-status';
    status.setAttribute('role', 'status');
    parts.stage.after(status);
  }
  return status;
}

/** Makes the stage a focusable 3D viewer with its help text, and the hotspots live controls. Safe to repeat. */
export function enhanceStage(parts: StageParts): void {
  const { stage } = parts;
  let help = stage.querySelector<HTMLElement>('.pb-scene-help');
  if (!help) {
    helpCount += 1;
    help = document.createElement('span');
    help.id = `pb-scene-help-${helpCount}`;
    help.className = 'pb-scene-help';
    help.textContent = HELP_TEXT;
    stage.append(help);
  }
  stage.tabIndex = 0;
  stage.setAttribute('role', 'group');
  stage.setAttribute('aria-roledescription', '3D viewer');
  stage.setAttribute('aria-describedby', help.id);
  stage.setAttribute('aria-label', parts.figure.getAttribute('aria-label') ?? '3D model');
  for (const item of parts.items.values()) {
    if (item.hidden) {
      item.hidden = false;
      item.dataset.pbRevealed = '';
    }
  }
  parts.figure.classList.add('pb-scene-live');
}

/**
 * Shows the markup as the renderer wrote it, the poster and the list of hotspots in the page's flow, while keeping
 * the canvas and help text for a context that may come back.
 */
export function showStatic(parts: StageParts): void {
  const { stage, figure } = parts;
  figure.classList.remove('pb-scene-live', 'pb-scene-ready');
  figure.removeAttribute('aria-busy');
  for (const name of ['tabindex', 'role', 'aria-roledescription', 'aria-describedby', 'aria-label']) stage.removeAttribute(name);
  figure.querySelector('.pb-scene-pause')?.remove();
  for (const item of parts.items.values()) {
    item.style.transform = '';
    delete item.dataset.pbDim;
    if (item.dataset.pbRevealed !== undefined) {
      item.hidden = true;
      delete item.dataset.pbRevealed;
    }
  }
}

/** Puts the markup back as the renderer wrote it, removing everything the viewer added. */
export function restoreStatic(parts: StageParts): void {
  showStatic(parts);
  parts.stage.querySelector('.pb-scene-help')?.remove();
  parts.stage.querySelector('.pb-scene-canvas')?.remove();
}

