/**
 * The Timeline dock, below the canvas: the plays of the page (or of the component being edited) grouped by cue, one
 * row per play on a time axis, each with its keyframe lanes, and a playhead that shows the canvas at any moment of
 * the cue. Loaded the first time it opens (`timeline-dock-state.ts`).
 *
 * Every handle is a slider: arrows nudge it (grouped into one undo step, see `nudgeKey`), and a pointer drag is a
 * draft shown on the canvas and the rows, saved once on release or dropped with Escape. The model is
 * `timeline-model.ts`; the canvas shows the cue paused at the playhead (`scrubAnimationCss`).
 */

import { Index, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from 'solid-js';
import { getTimeline, type SiteDocument } from '@portfolio-blog/document';
import { MAX_ANIMATION_TIME, scrubAnimationCss } from '@portfolio-blog/renderer';
import { setPreviewCss, stopAnimation } from './animation-preview';
import type { ContentEditorApi } from './ContentEditor';
import { MAX_STAGGER_STEP } from './animation-editing';
import { KeyframeFields, commitField, type SaveEdit } from './KeyframeFields';
import { closeTimeline, timelineAsks } from './timeline-dock-state';
import {
  ZOOMS,
  addKeyframeAt,
  axisOf,
  barText,
  cueLength,
  cuesOf,
  diamondText,
  frameAt,
  durationText,
  formatValue,
  lanesOf,
  moveKeyframe,
  moveKeyframeProperty,
  nudgeKey,
  playheadText,
  pxPerUnit,
  removeFromLane,
  setDuration,
  setPlayStart,
  setStepFrom,
  snap,
  stepOf,
  stepValue,
  timeOnTrack,
  toPx,
  toValue,
  tracksOf,
  within,
  type Axis,
  type Cue,
  type Diamond,
  type Lane,
  type SliderRange,
  type Track,
} from './timeline-model';
import './timeline.css';

export interface TimelineDockProps {
  api: ContentEditorApi;
  /** The page shown on the canvas, or the component being edited. */
  rootId: string;
  /** The selected element, whose cue the dock opens on. */
  selectedId: string | null;
  select(nodeId: string): void;
}

/** Where the dock's height is remembered. */
const HEIGHT_KEY = 'portfolio-builder-timeline-height';
const HEIGHT: SliderRange = { min: 160, max: 640, small: 10, big: 50 };
/** Space, in px, before a lane's start. */
const GUTTER = 12;
/** How near, in px, a dragged handle snaps to a bar edge or the playhead. */
const SNAP_PX = 6;

function storedHeight(): number {
  try {
    const stored = Number(localStorage.getItem(HEIGHT_KEY));
    return stored >= HEIGHT.min && stored <= HEIGHT.max ? stored : 260;
  } catch {
    return 260;
  }
}

function storeHeight(height: number): void {
  try {
    localStorage.setItem(HEIGHT_KEY, String(height));
  } catch {
    // Not remembered: the dock still resizes.
  }
}

/** The selected keyframe diamond: a frame of the timeline of one row. */
interface Selected {
  nodeId: string;
  index: number;
  frame: number;
}

export function TimelineDock(props: TimelineDockProps): JSX.Element {
  const dock = createDock(props);
  const [height, setHeight] = createSignal(storedHeight());
  let cueSelect: HTMLSelectElement | undefined;
  let region: HTMLElement | undefined;
  createEffect(on(timelineAsks, () => (cueSelect ?? region)?.focus()));
  return (
    <section ref={region} class="timeline-dock" role="region" aria-label="Motion timeline" aria-describedby="timeline-help-keys" tabIndex={-1} style={{ height: `${height()}px` }} onKeyDown={dock.onKey}>
      <DockHeader dock={dock} cueRef={(element) => (cueSelect = element)} />
      <Show when={dock.cue()} fallback={<p class="layout-note timeline-empty">Nothing here animates yet. Add an animation in the Animation panel, then open the timeline again.</p>}>
        <div class="timeline-body">
          <Ruler dock={dock} />
          <Index each={dock.tracks()}>{(track) => <TrackRow dock={dock} track={track()} />}</Index>
          <div class="timeline-playline" aria-hidden="true" style={{ left: `calc(var(--timeline-labels) + ${dock.px(dock.time())}px)` }} />
        </div>
      </Show>
      <KeyboardHelp />
      <div class="visually-hidden" role="status" aria-live="polite">{dock.message()}</div>
      <Slider
        class="timeline-resize" label="Timeline height" vertical value={height()} range={HEIGHT} scale={1} text={`${height()} px`}
        set={(value) => { setHeight(value); storeHeight(value); }}
      />
    </section>
  );
}

type Dock = ReturnType<typeof createDock>;
/** An edit a slider makes: the document with the slider at `value`. */
type Apply = (doc: SiteDocument, value: number) => SiteDocument;
/** A slider's `prepare` for an edit of the track it shows when the edit starts. */
const onTrack = (track: () => Track, edit: (doc: SiteDocument, track: Track, value: number) => SiteDocument) => (): Apply => {
  const at = track();
  return (doc, value) => edit(doc, at, value);
};

/** The dock's state: the cue shown, its rows and axis, the draft of a drag, the playhead and what it announces. */
function createDock(props: TimelineDockProps) {
  const [draft, setDraft] = createSignal<SiteDocument | null>(null);
  const shown = () => draft() ?? props.api.document();
  const cues = createMemo(() => cuesOf(shown(), props.rootId));
  const first = cuesOf(props.api.document(), props.rootId).find((cue) => cue.plays.some((play) => play.nodeId === props.selectedId));
  const [cueKey, setCueKey] = createSignal(first?.key ?? null);
  const cue = createMemo(() => cues().find((each) => each.key === cueKey()) ?? cues()[0]);
  const tracks = createMemo(() => { const current = cue(); return current ? tracksOf(shown(), current) : []; });
  const axis = createMemo<Axis>(() => { const current = cue(); return current ? axisOf(current, tracks()) : { min: 0, max: 1000, unit: 'ms' }; });
  const length = () => (axis().unit === '%' ? 100 : cueLength(tracks()));
  const [zoom, setZoom] = createSignal(1);
  const [message, setMessage] = createSignal('');
  /** Says `text` in the live region: cleared first, so the same words twice are said twice. */
  const announce = (text: string) => {
    setMessage('');
    setTimeout(() => setMessage(text));
  };
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = createSignal<Selected | null>(null);
  const playback = createPlayback({ shown, cue, axis, length, announce });
  createEffect(on(cueKey, () => playback.stop(false), { defer: true }));

  /**
   * The handlers of a slider that edits the document: nudges grouped under `key`, drags as a draft saved on release.
   * `prepare` gives the edit for what the slider shows now; a drag keeps the one it started with, as the draft may
   * renumber what it moves (a property split from its keyframe).
   */
  const edits = (key: () => string, prepare: () => Apply, done?: (value: number) => void) => {
    let dragging: Apply | null = null;
    let last = 0;
    return {
      set(value: number, drag: boolean) {
        last = value;
        if (!drag) {
          if (props.api.editField(key(), prepare()(props.api.document(), value))) done?.(value);
          return;
        }
        dragging ??= prepare();
        setDraft(dragging(props.api.document(), value));
      },
      end(commit: boolean) {
        const next = draft();
        dragging = null;
        setDraft(null);
        if (commit && next && props.api.commit(next)) done?.(last);
      },
    };
  };

  const rowKey = (track: Track) => `${track.nodeId}:${track.index}`;
  /** Where `value` is drawn in a lane, past a gutter that keeps a diamond at the start clear of the labels. */
  const px = (value: number) => GUTTER + toPx(value, axis(), zoom());
  return {
    props,
    shown,
    cues,
    cue,
    setCueKey,
    tracks,
    axis,
    length,
    zoom,
    setZoom,
    message,
    announce,
    edits,
    ...playback,
    px,
    /** The value drawn at `px` in a lane. */
    at: (px: number) => toValue(px - GUTTER, axis(), zoom()),
    laneStyle: (): JSX.CSSProperties => ({ width: `${px(axis().max) + 24}px` }),
    /** The keys' steps on the axis: 10 and 100 ms (1 and 10 %), Page Up and Page Down a tenth of it. */
    steps: () => (axis().unit === '%' ? { small: 1, big: 10, page: 10 } : { small: 10, big: 100, page: Math.max(10, Math.round((axis().max - axis().min) / 100) * 10) }),
    scale: () => pxPerUnit(axis(), zoom()),
    /** Bar edges of the other rows and the playhead: where a dragged handle snaps. */
    snapTargets: (except?: Track) => [playback.time(), ...tracks().filter((track) => track !== except).flatMap((track) => [track.start, track.start + track.duration])],
    isExpanded: (track: Track) => expanded().has(rowKey(track)),
    toggleLanes(track: Track) {
      const next = new Set(expanded());
      if (!next.delete(rowKey(track))) next.add(rowKey(track));
      setExpanded(next);
    },
    selected,
    setSelected,
    onKey: (event: KeyboardEvent) => dockKey(event, playback.toggle),
  };
}

const close = () => {
  stopAnimation();
  closeTimeline();
};

/** Keys anywhere in the dock: Space or K plays or pauses, Escape closes it; its keys stay out of the editor's shortcuts. */
function dockKey(event: KeyboardEvent, toggle: () => void): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  // Delete, Escape and arrows mean something else to the editor (remove or deselect the element, nudge a shape).
  event.stopPropagation();
  const target = event.target instanceof Element ? event.target : null;
  const inField = Boolean(target?.closest('input, textarea, select'));
  const onButton = Boolean(target?.closest('button, summary'));
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
  } else if (!inField && (event.key.toLowerCase() === 'k' || (event.key === ' ' && !onButton))) {
    event.preventDefault();
    toggle();
  }
}

/** The playhead: where it is, playing it through the cue with requestAnimationFrame, and the canvas shown at it. */
function createPlayback(deps: { shown(): SiteDocument; cue(): Cue | undefined; axis(): Axis; length(): number; announce(text: string): void }) {
  const [time, setTime] = createSignal(0);
  const [playing, setPlaying] = createSignal(false);
  const [scrubbing, setScrubbing] = createSignal(false);
  let frame = 0;
  const unit = () => deps.axis().unit;
  createEffect(() => {
    const cue = deps.cue();
    if (!scrubbing() || !cue) return;
    setPreviewCss(scrubAnimationCss(deps.shown(), cue.plays, unit() === '%' ? { progress: time() } : { time: time() }));
  });
  function halt() {
    cancelAnimationFrame(frame);
    setPlaying(false);
  }
  function play() {
    const cue = deps.cue();
    if (!cue) return;
    const end = deps.length();
    const rate = unit() === '%' ? 0.1 : 1;
    const started = performance.now() - (time() >= end ? 0 : time()) / rate;
    const tick = (now: number) => {
      const at = Math.min(end, Math.max(0, (now - started) * rate));
      setTime(at);
      if (at < end) frame = requestAnimationFrame(tick);
      else setPlaying(false);
    };
    setPlaying(true);
    setScrubbing(true);
    deps.announce(`Playing ${cue.label}, ${formatValue(end, unit())}`);
    frame = requestAnimationFrame(tick);
  }
  function stop(announce = true) {
    halt();
    if (announce) deps.announce(`Stopped at ${formatValue(time(), unit())}`);
    setScrubbing(false);
    setTime(0);
    stopAnimation();
  }
  onCleanup(() => stop(false));
  return {
    time,
    playing,
    /** Shows the canvas at `value` on the axis. */
    seek(value: number) {
      halt();
      setTime(value);
      setScrubbing(true);
    },
    stop,
    toggle() {
      if (!playing()) return play();
      halt();
      deps.announce(`Paused at ${formatValue(time(), unit())}`);
    },
  };
}

function DockHeader(props: { dock: Dock; cueRef(element: HTMLSelectElement): void }): JSX.Element {
  const dock = props.dock;
  return (
    <div class="timeline-header">
      <label>Cue
        <select ref={props.cueRef} name="timeline-cue" value={dock.cue()?.key ?? ''} disabled={!dock.cue()} onChange={(event) => dock.setCueKey(event.currentTarget.value)}>
          <Index each={dock.cues()}>{(cue) => <option value={cue().key}>{cue().label}</option>}</Index>
        </select>
      </label>
      <button class="button small" disabled={!dock.cue()} onClick={dock.toggle}>{dock.playing() ? 'Pause' : 'Play'}</button>
      <button class="button small ghost" disabled={!dock.cue()} onClick={() => dock.stop()}>Stop</button>
      <span class="timeline-readout">{playheadText(dock.time(), dock.length(), dock.axis().unit)}</span>
      <label>Zoom
        <select name="timeline-zoom" value={String(dock.zoom())} onChange={(event) => dock.setZoom(Number(event.currentTarget.value))}>
          <Index each={ZOOMS}>{(zoom) => <option value={String(zoom())}>{zoom() * 100} %</option>}</Index>
        </select>
      </label>
      <button class="button small ghost timeline-close" onClick={close}>Close</button>
    </div>
  );
}

/** The ruler's tick every so many units: the first of these at least 60 px apart. */
const TICKS = [10, 20, 50, 100, 250, 500, 1000, 2000, 5000, 10_000, 60_000];

function Ruler(props: { dock: Dock }): JSX.Element {
  const dock = props.dock;
  const step = () => TICKS.find((each) => each * dock.scale() >= 60) ?? 60_000;
  const ticks = () => {
    const { min, max } = dock.axis();
    const found: number[] = [];
    for (let at = Math.ceil(min / step()) * step(); at <= max; at += step()) found.push(at);
    return found;
  };
  const range = (): SliderRange => ({ ...dock.steps(), min: 0, max: dock.length() });
  return (
    <div class="timeline-row timeline-ruler">
      <span class="timeline-labels">Playhead</span>
      <div class="timeline-lane" style={dock.laneStyle()} onPointerDown={(event) => {
        if (event.target !== event.currentTarget) return;
        dock.seek(within(dock.at(event.offsetX), range()));
      }}>
        <Index each={ticks()}>{(at) => <span class="timeline-tick" aria-hidden="true" style={{ left: `${dock.px(at())}px` }}>{formatValue(at(), dock.axis().unit)}</span>}</Index>
        <Slider
          class="timeline-playhead" label="Playhead" value={dock.time()} range={range()} scale={dock.scale()}
          text={playheadText(dock.time(), dock.length(), dock.axis().unit)} style={{ left: `${dock.px(dock.time())}px` }}
          snap={(value) => snap(value, dock.snapTargets().slice(1), dock.axis().unit === '%' ? 1 : 10, SNAP_PX / dock.scale())}
          set={(value) => dock.seek(value)}
        />
      </div>
    </div>
  );
}

/** One play: its element (a button that selects it), a disclosure for its lanes, its bar and duration handle. */
function TrackRow(props: { dock: Dock; track: Track }): JSX.Element {
  const dock = props.dock;
  const track = () => props.track;
  const scroll = () => dock.axis().unit === '%';
  const lanesId = () => lanesElementId(track());
  return (
    <>
      <div class="timeline-row">
        <div class="timeline-labels">
          <button class="timeline-name" title={`Select ${track().name}`} onClick={() => dock.props.select(track().nodeId)}>{track().name}</button>
          <button id={`${lanesId()}-toggle`} class="timeline-disclosure" aria-expanded={dock.isExpanded(track())} aria-controls={lanesId()} aria-label={`Keyframes of ${track().name}, ${track().timeline.id}`} onClick={() => dock.toggleLanes(track())}>
            {dock.isExpanded(track()) ? '▾' : '▸'}
          </button>
        </div>
        <div class="timeline-lane" style={dock.laneStyle()}>
          <Show when={!scroll()} fallback={<div class="timeline-bar" style={barStyle(dock, track())} />}>
            <BarSliders dock={dock} track={track()} />
          </Show>
        </div>
      </div>
      <Show when={dock.isExpanded(track())}>
        <div id={lanesId()} role="group" aria-label={`Keyframes of ${track().name}`}>
          {/* From the saved document, not a drag's draft: a keyframe dragged onto another must not take its diamond away mid-drag. */}
          <Index each={lanesOf(getTimeline(dock.props.api.document(), track().timeline.id) ?? track().timeline)}>{(lane) => <LaneRow dock={dock} track={track()} lane={lane()} />}</Index>
          <SelectedKeyframe dock={dock} track={track()} />
        </div>
      </Show>
    </>
  );
}

/** The id of a row's lanes; its disclosure's is this plus `-toggle`. */
const lanesElementId = (track: Track) => `timeline-lanes-${track.nodeId}-${track.index}`.replace(/[^\w-]/g, '_');

const barStyle = (dock: Dock, track: Track, offset = 0): JSX.CSSProperties => ({
  left: `${dock.px(track.start + offset)}px`,
  width: `${Math.max(4, track.duration * track.repeats * dock.scale())}px`,
});

/** A time row's bar (drags the play's delay), its duration handle and, for a stagger, its children's sub-bars. */
function BarSliders(props: { dock: Dock; track: Track }): JSX.Element {
  const dock = props.dock;
  const track = () => props.track;
  // Home and End go to the ends of the axis, or as far as the play already is beyond them.
  const range = (): SliderRange => ({ ...dock.steps(), min: Math.min(dock.axis().min, track().start), max: Math.max(dock.axis().max, track().start) });
  const snapMs = (value: number) => snap(value, dock.snapTargets(track()), 10, SNAP_PX / dock.scale());
  const start = dock.edits(() => nudgeKey.delay(track()), onTrack(track, setPlayStart));
  const duration = dock.edits(() => nudgeKey.duration(track()), onTrack(track, setDuration));
  return (
    <>
      <Slider class="timeline-bar" label={`Start of ${track().name}`} value={track().start} range={range()} scale={dock.scale()} text={barText(track(), 'ms')} style={barStyle(dock, track())} snap={snapMs} {...start} />
      <Slider
        class="timeline-handle" label={`Duration of ${track().timeline.id}`} value={track().duration} range={{ ...dock.steps(), min: 0, max: MAX_ANIMATION_TIME }}
        scale={dock.scale()} text={durationText(track())} style={{ left: `${dock.px(track().start + track().duration) - 12}px` }}
        snap={(value) => snapMs(track().start + value) - track().start} {...duration}
      />
      {/* The step handle stays at a step of 0, where it starts with the first child, so the step can be raised again. */}
      <Index each={track().children.filter((child) => child.offset > 0 || child.nodeId === track().step?.nodeId)}>
        {(child) => (
          <Show when={child().nodeId === track().step?.nodeId} fallback={<div class="timeline-sub-bar" aria-hidden="true" style={barStyle(dock, track(), child().offset)} />}>
            <StepSlider dock={dock} track={track()} offset={child().offset} />
          </Show>
        )}
      </Index>
    </>
  );
}

/** The stagger child nearest the first: dragging it sets the step. */
function StepSlider(props: { dock: Dock; track: Track; offset: number }): JSX.Element {
  const dock = props.dock;
  const factor = () => props.track.step!.factor;
  const step = dock.edits(() => nudgeKey.step(props.track), onTrack(() => props.track, setStepFrom), (value) => dock.announce(`Stagger step ${Math.round(value)} ms`));
  return (
    <Slider
      class="timeline-sub-bar timeline-step" label={`Stagger step of ${props.track.name}`} value={stepOf(dock.shown(), props.track)}
      range={{ ...dock.steps(), min: 0, max: MAX_STAGGER_STEP }} scale={dock.scale() * factor()} text={`Stagger step ${stepOf(dock.shown(), props.track)} ms`}
      style={barStyle(dock, props.track, props.offset)} snap={(value) => snap(value, [], 10)} {...step}
    />
  );
}

/** One lane of a row's timeline: every frame, or one property's; its diamonds are sliders over the play's length. */
function LaneRow(props: { dock: Dock; track: Track; lane: Lane }): JSX.Element {
  const dock = props.dock;
  const name = () => props.lane.property ?? 'All properties';
  return (
    <div class="timeline-row timeline-keyframes">
      <span class="timeline-labels timeline-lane-name">{name()}</span>
      <div class="timeline-lane" role="group" data-property={props.lane.property ?? ''} aria-label={`${name()} of ${props.track.name}`} style={dock.laneStyle()}>
        <Index each={props.lane.diamonds}>{(diamond) => <DiamondSlider dock={dock} track={props.track} lane={props.lane} diamond={diamond()} />}</Index>
      </div>
    </div>
  );
}

function DiamondSlider(props: { dock: Dock; track: Track; lane: Lane; diamond: Diamond }): JSX.Element {
  const dock = props.dock;
  const id = () => props.track.timeline.id;
  const property = () => props.lane.property;
  const key = () => (property() === null ? nudgeKey.frame(id(), props.diamond.index) : nudgeKey.property(id(), property()!));
  let element: HTMLElement | undefined;
  /** Where a drag has the diamond: its lane shows the saved frames, so the dragged one is drawn here. */
  const [dragAt, setDragAt] = createSignal<number | null>(null);
  const move = dock.edits(key, (): Apply => {
    const [timeline, index, moved] = [id(), props.diamond.index, property()];
    return (doc, value) => (moved === null ? moveKeyframe(doc, timeline, index, value / 100) : moveKeyframeProperty(doc, timeline, index, moved, value / 100));
  }, (value) => followFrame(dock, props.track, property(), value / 100, element?.parentElement ?? null));
  const at = () => dragAt() ?? props.diamond.time * 100;
  const isSelected = () => {
    const current = dock.selected();
    return current?.nodeId === props.track.nodeId && current.index === props.track.index && current.frame === props.diamond.index;
  };
  const select = () => dock.setSelected({ nodeId: props.track.nodeId, index: props.track.index, frame: props.diamond.index });
  const playheadPercent = () => timeOnTrack(props.track, dock.time()) * 100;
  /** Pixels per percent of the play. */
  const scale = () => (props.track.duration * dock.scale()) / 100;
  return (
    <Slider
      ref={(el) => (element = el)} frame={props.diamond.index}
      class="timeline-diamond" selected={isSelected()} label={`${property() ?? 'Keyframe'} of ${props.track.name}`} value={at()}
      range={{ min: 0, max: 100, small: 1, big: 10, page: 10 }} scale={scale()}
      text={`${diamondText(property(), at() / 100, props.track.duration, dock.axis().unit)}${isSelected() ? ', selected' : ''}`}
      style={{ left: `${dock.px(props.track.start + (at() / 100) * props.track.duration) - 6}px` }}
      snap={(value) => snap(value, [playheadPercent()], 1, SNAP_PX / scale())}
      onFocus={select}
      onKeyDown={(event) => diamondKey(event, dock, props.track, property(), props.diamond, select)}
      set={(value, drag) => { if (drag) setDragAt(value); move.set(value, drag); }}
      end={(commit) => { setDragAt(null); move.end(commit); }}
    />
  );
}

/**
 * After a keyframe moved to `time` (merged into another frame, or split off into a new one), selects the frame it is
 * now and puts focus on its diamond in `lane`, so the next key moves the same keyframe.
 */
function followFrame(dock: Dock, track: Track, property: string | null, time: number, lane: Element | null): void {
  const timeline = getTimeline(dock.props.api.document(), track.timeline.id);
  const frame = timeline ? frameAt(timeline, time, property) : -1;
  if (frame < 0) return;
  dock.setSelected({ nodeId: track.nodeId, index: track.index, frame });
  lane?.querySelector<HTMLElement>(`[data-frame="${frame}"]`)?.focus();
}

/** After a diamond of `lane` was removed: focus on the one now at its place (or the one before), else on the row's disclosure. */
function focusAfterRemoval(lane: Element | null, position: number, property: string | null, track: Track): void {
  const diamonds = lane?.isConnected && lane.getAttribute('data-property') === (property ?? '') ? [...lane.querySelectorAll<HTMLElement>('[role="slider"]')] : [];
  (diamonds[Math.min(position, diamonds.length - 1)] ?? document.getElementById(`${lanesElementId(track)}-toggle`))?.focus();
}

/** Delete or Backspace removes the diamond, Enter goes to its values, N adds a keyframe at the playhead. */
function diamondKey(event: KeyboardEvent, dock: Dock, track: Track, property: string | null, diamond: Diamond, select: () => void): void {
  const api = dock.props.api;
  const id = track.timeline.id;
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    const next = removeFromLane(api.document(), id, diamond.index, property);
    const lane = (event.currentTarget as Element).parentElement;
    const position = lane ? [...lane.children].indexOf(event.currentTarget as Element) : 0;
    if (next !== api.document() && api.commit(next)) {
      dock.setSelected(null);
      focusAfterRemoval(lane, position, property, track);
      dock.announce('Keyframe removed');
      api.removed('Keyframe removed');
    }
  } else if (event.key === 'Enter') {
    event.preventDefault();
    select();
    document.querySelector<HTMLElement>('.timeline-keyframe input')?.focus();
  } else if (event.key.toLowerCase() === 'n') {
    event.preventDefault();
    const time = timeOnTrack(track, dock.time());
    if (api.commit(addKeyframeAt(api.document(), id, time, property))) dock.announce(`Keyframe added at ${Math.round(time * 100)} %`);
  }
}

/** The values of the selected diamond's keyframe, when it is in this row. */
function SelectedKeyframe(props: { dock: Dock; track: Track }): JSX.Element {
  const api = props.dock.props.api;
  const frame = () => {
    const current = props.dock.selected();
    const timeline = getTimeline(api.document(), props.track.timeline.id);
    if (!current || !timeline || current.nodeId !== props.track.nodeId || current.index !== props.track.index) return null;
    return timeline.keyframes[current.frame] ? { timeline, index: current.frame } : null;
  };
  const save: SaveEdit = (name, next) => commitField(api, `timeline:${props.track.timeline.id}:${name}`, next);
  return (
    <Show when={frame()}>
      {(found) => (
        <div class="timeline-keyframe property-section">
          <KeyframeFields api={api} timeline={found().timeline} index={found().index} save={save} />
          <api.FieldError field={`timeline:${props.track.timeline.id}:`} prefix />
        </div>
      )}
    </Show>
  );
}

function KeyboardHelp(): JSX.Element {
  return (
    <details class="timeline-help">
      <summary>Keyboard help</summary>
      <ul id="timeline-help-keys">
        <li>Space or K plays or pauses; Escape closes the timeline.</li>
        <li>On the playhead, a bar, a duration or a keyframe: Left and Right move it 10 ms (1 %), with Shift 100 ms (10 %); Page Up and Page Down a tenth of the way; Home and End to the ends.</li>
        <li>Dragging snaps to 10 ms, bar edges and the playhead; hold Alt not to snap. Escape while dragging puts it back.</li>
        <li>On a keyframe: Delete removes it, Enter edits its values, N adds a keyframe at the playhead on its lane.</li>
      </ul>
    </details>
  );
}

interface SliderProps {
  class: string;
  label: string;
  value: number;
  range: SliderRange;
  text: string;
  /** Pixels per unit of value, for a pointer drag. */
  scale: number;
  vertical?: boolean;
  selected?: boolean;
  style?: JSX.CSSProperties;
  snap?(value: number): number;
  /** A key (`dragging` false) or a pointer drag moved it to `value`. */
  set(value: number, dragging: boolean): void;
  /** A drag ended: kept (`commit`), or dropped with Escape. */
  end?(commit: boolean): void;
  onKeyDown?(event: KeyboardEvent): void;
  onFocus?(): void;
  ref?(element: HTMLDivElement): void;
  /** A keyframe diamond's frame index, as `data-frame`, for focus to find it after a move. */
  frame?: number;
}

/** A handle with slider semantics: keys step it, a pointer drags it (Alt: no snapping), Escape drops a drag. */
function Slider(props: SliderProps): JSX.Element {
  let drag: { pointer: number; from: number; value: number; moved?: number } | null = null;
  const position = (event: PointerEvent) => (props.vertical ? -event.clientY : event.clientX);
  /** Ends a drag: saved when `commit` and it ended somewhere else than it started, dropped otherwise. */
  function finish(element: Element | null, commit: boolean) {
    if (!drag) return;
    if (element?.hasPointerCapture(drag.pointer)) element.releasePointerCapture(drag.pointer);
    const changed = drag.moved !== undefined && drag.moved !== drag.value;
    drag = null;
    props.end?.(commit && changed);
  }
  // A handle taken away mid-drag drops its draft.
  onCleanup(() => finish(null, false));
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && drag) {
      event.preventDefault();
      event.stopPropagation();
      return finish(event.currentTarget as Element, false);
    }
    const next = stepValue(event.key, event.shiftKey, props.value, props.range);
    if (next === null) return props.onKeyDown?.(event);
    event.preventDefault();
    if (next !== props.value) props.set(next, false);
  }
  return (
    <div
      ref={props.ref} data-frame={props.frame}
      role="slider" tabIndex={0} class={props.class} classList={{ selected: props.selected === true }} style={props.style}
      aria-label={props.label} aria-orientation={props.vertical ? 'vertical' : 'horizontal'}
      aria-valuemin={props.range.min} aria-valuemax={props.range.max} aria-valuenow={Math.round(props.value)} aria-valuetext={props.text}
      onKeyDown={onKeyDown}
      onFocus={() => props.onFocus?.()}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag = { pointer: event.pointerId, from: position(event), value: props.value };
      }}
      onPointerMove={(event) => {
        if (!drag || event.pointerId !== drag.pointer) return;
        const value = within(drag.value + (position(event) - drag.from) / props.scale, props.range);
        drag.moved = event.altKey || !props.snap ? value : within(props.snap(value), props.range);
        props.set(drag.moved, true);
      }}
      onPointerUp={(event) => finish(event.currentTarget, true)}
      onPointerCancel={(event) => finish(event.currentTarget, false)}
    />
  );
}
