// The terminal UI: the song at the top, the conversation in the middle, the
// prompt at the bottom. It renders the Studio's view and sends it commands;
// it holds no state that matters, so a restart shows the same screen.

import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import type { EntryRecord, LiveState, UsageState } from '@earendil-works/pi-durable';
import {
  CombinedAutocompleteProvider,
  type Component,
  Container,
  Editor,
  type Focusable,
  fuzzyFilter,
  getKeybindings,
  Input,
  type EditorTheme,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  type SelectItem,
  SelectList,
  type SelectListTheme,
  type SlashCommand,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  Spacer,
  Text,
  TruncatedText,
  TuiAltScreen,
  truncateToWidth,
  VStack,
  visibleWidth,
} from '@earendil-works/pi-tui';
import { Deferred, Effect, Stream, SubscriptionRef } from 'effect';
import { soundName } from './gm.ts';
import { barWindow, clipLabel, columnOf, layout, ruler, runs } from './arrangement.ts';
import { metronome } from './metronome.ts';
import { patternSummary, roll } from './patternview.ts';
import { beatsPerBar, isDrumPattern, type SongDraft, songBars } from './song.ts';
import { AppConfig } from './config.ts';
import { PromptHistory } from './history.ts';
import { portUsers } from './ports.ts';
import { agentOf, Studio, type StudioView } from './studio.ts';
import { SONG_OPEN } from './tools.ts';

// ---------------------------------------------------------------- style

const sgr = (open: string, close = '0') => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;
const bold = sgr('1', '22');
const dim = sgr('2', '22');
const italic = sgr('3', '23');
const underline = sgr('4', '24');
const red = sgr('31', '39');
const green = sgr('32', '39');
const yellow = sgr('33', '39');
const cyan = sgr('36', '39');
const magenta = sgr('35', '39');
const gray = sgr('90', '39');
/** One colour per pattern, by its number. */
const PATTERN_COLOURS = ['41', '42', '43', '44', '45', '46', '101', '102', '103', '104', '105', '106'].map((bg) => sgr(`30;${bg}`, '39;49'));

const SELECT_THEME: SelectListTheme = {
  selectedPrefix: cyan,
  selectedText: cyan,
  description: gray,
  scrollInfo: dim,
  noMatch: yellow,
};
const EDITOR_THEME: EditorTheme = { borderColor: gray, selectList: SELECT_THEME };
const MARKDOWN_THEME: MarkdownTheme = {
  heading: bold,
  link: underline,
  linkUrl: gray,
  code: cyan,
  codeBlock: (s) => s,
  codeBlockBorder: gray,
  quote: italic,
  quoteBorder: gray,
  hr: gray,
  listBullet: cyan,
  bold,
  italic,
  strikethrough: (s) => s,
  underline,
};

// ---------------------------------------------------------------- the song panel

function soundOf(song: SongDraft, number: number): string {
  const track = song.tracks.find((t) => t.number === number);
  return track ? soundName(track) : '';
}

/** The arrangement as a grid: one row per track, one cell per bar. */
class SongPanel implements Component {
  song: SongDraft | undefined;
  /** Where each track plays, when that is worth showing: more than one output, or one not connected. */
  outputs: Map<number, { name: string; connected: boolean }> = new Map();
  /** The bar playing now, from 1, or undefined when stopped. */
  playingBar: number | undefined;
  /** Bars zoomed into with /view; the whole song (or a window of it) when absent. */
  view: { from: number; to: number } | undefined;
  /** The terminal's height; the panel takes at most 40% of it, and more tracks scroll. */
  terminalRows: () => number = () => Infinity;
  /** Called when scrolling changed what to show. */
  onScroll: () => void = () => {};

  /** First track row shown, and first bar shown when the song is too long to fit. */
  #trackOffset = 0;
  #barStart = 1;
  /** From the last render, to keep scrolling in range. */
  #maxTrackOffset = 0;
  #panStep = 4;
  #lines = 0;

  /** Rows the panel took in the last render. */
  get height(): number {
    return this.#lines;
  }

  /** Scroll tracks by `rows` (positive: down). */
  scrollTracks(rows: number): void {
    const next = Math.min(this.#maxTrackOffset, Math.max(0, this.#trackOffset + rows));
    if (next === this.#trackOffset) return;
    this.#trackOffset = next;
    this.onScroll();
  }

  /** Move the bars shown by `steps` (positive: later in the song). */
  panBars(steps: number): void {
    const by = steps * this.#panStep;
    if (this.view) {
      const len = this.view.to - this.view.from + 1;
      const from = Math.max(1, this.view.from + by);
      this.view = { from, to: from + len - 1 };
    } else this.#barStart = Math.max(1, this.#barStart + by);
    this.onScroll();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== 'wheel' || !event.wheelDelta) return undefined;
    const steps = Math.sign(event.wheelDelta);
    if (event.shift) this.panBars(steps);
    else this.scrollTracks(steps);
    return { handled: true };
  }

  /** The bars shown: the zoomed view or a window of a long song, paged along to keep the playhead in sight. */
  #bars(song: SongDraft, width: number): { from: number; to: number; scrolls: boolean } {
    const total = Math.max(8, songBars(song), this.playingBar ?? 0);
    const playing = this.playingBar;
    if (this.view) {
      const len = this.view.to - this.view.from + 1;
      if (playing !== undefined && (playing < this.view.from || playing > this.view.to)) {
        const from = Math.max(1, this.view.from + Math.floor((playing - this.view.from) / len) * len);
        this.view = { from, to: from + len - 1 };
      }
      return { ...this.view, scrolls: false };
    }
    let window = barWindow(total, width, this.#barStart);
    if (window.scrolls && playing !== undefined && (playing < window.from || playing > window.to)) {
      const len = window.to - window.from + 1;
      this.#barStart = window.from + Math.floor((playing - window.from) / len) * len;
      window = barWindow(total, width, this.#barStart);
    }
    this.#barStart = window.from;
    return window;
  }

  render(width: number): string[] {
    const song = this.song;
    if (!song) return [];
    const labelWidth = Math.min(22, Math.max(10, ...song.tracks.map((t) => visibleWidth(`${t.number} ${t.name}`) + 1)));
    const outputWidth = this.outputs.size ? Math.min(28, Math.max(...[...this.outputs.values()].map((o) => o.name.length + (o.connected ? 3 : 19)))) : 0;
    const gridWidth = width - labelWidth - 1 - outputWidth;
    const bars = this.#bars(song, gridWidth);
    const l = layout(bars.from, bars.to, gridWidth);
    this.#panStep = Math.max(1, l.barsPerCol * 4);
    const total = Math.max(8, songBars(song));

    const where = this.view
      ? `bars ${bars.from}-${bars.to} of ${total} · /view for all`
      : bars.scrolls
        ? `bars ${bars.from}-${bars.to} of ${total} · shift+scroll to move · /view 1-16 to zoom`
        : l.barsPerCol > 1
          ? `${l.barsPerCol} bars per column · /view 1-16 to zoom in`
          : '';
    const header = `${bold(song.name)} ${gray(`· ${song.bpm} bpm · ${song.timeSignature.beats}/${song.timeSignature.unit}${song.key ? ` · ${song.key}` : ''}`)}`;
    const lines = [`${header}${where ? gray(`   ${where}`) : ''}`];

    const marks = ruler(l);
    const playCol = this.playingBar === undefined ? undefined : columnOf(l, this.playingBar);
    let rulerText = gray(marks);
    if (playCol !== undefined) {
      const at = playCol * l.colWidth;
      // The playhead and the bar it is in, over that column's bar number; just the arrow when bars are narrow.
      const number = String(this.playingBar);
      const tag = l.colWidth > number.length ? `▶${number}` : '▶';
      // Clear what is left of a bar number the arrow lands on, so "41" doesn't read as "▶1".
      let end = at + tag.length;
      while (end < marks.length && marks[end] !== ' ' && marks[end - 1] !== ' ') end++;
      rulerText = gray(marks.slice(0, at)) + green(bold(tag)) + ' '.repeat(end - at - tag.length) + gray(marks.slice(end));
    }
    lines.push(`${gray('bar'.padEnd(labelWidth))} ${rulerText}`);

    if (!song.tracks.length) lines.push(gray('no tracks yet: try "assign track 1 to a synth pad"'));
    // Tracks beyond the room the panel has scroll; one row says where you are.
    // Header, ruler, patterns and the rule below take 4 rows of the panel's share.
    const maxTrackRows = Math.max(3, Math.floor(this.terminalRows() * 0.4) - 4);
    const room = song.tracks.length > maxTrackRows ? Math.max(1, maxTrackRows - 1) : song.tracks.length;
    this.#maxTrackOffset = song.tracks.length - room;
    this.#trackOffset = Math.min(this.#trackOffset, this.#maxTrackOffset);
    const shown = song.tracks.slice(this.#trackOffset, this.#trackOffset + room);
    const names = new Map(song.patterns.map((p) => [p.id, p.name]));
    for (const track of shown) {
      const cells = runs(l, track.clips).map((run) => {
        const chars = run.cols * l.colWidth;
        if (!run.clip) {
          // A dot at the start of each empty column.
          return gray(Array.from({ length: run.cols }, () => '·'.padEnd(l.colWidth)).join(''));
        }
        const colour = PATTERN_COLOURS[(Number(run.clip.pattern.slice(1)) - 1) % PATTERN_COLOURS.length] ?? ((x: string) => x);
        // "p2~": this clip carries automation.
        const id = run.clip.automation?.length ? `${run.clip.pattern}~` : run.clip.pattern;
        const label = clipLabel(chars, id, names.get(run.clip.pattern) ?? '');
        // Keep the gap before the next clip uncoloured, so neighbouring clips read as two.
        return chars >= 3 ? colour(label.slice(0, -1)) + ' ' : colour(label);
      });
      const label = truncateToWidth(`${track.number} ${track.name}`, labelWidth - 1).padEnd(labelWidth);
      const out = this.outputs.get(track.number);
      const dest = out ? (out.connected ? gray(` → ${out.name}`) : red(` → ${out.name} (not connected)`)) : '';
      lines.push(`${label} ${cells.join('')}${dest}`);
    }
    if (room < song.tracks.length) {
      const first = this.#trackOffset + 1;
      const above = this.#trackOffset > 0 ? '↑' : ' ';
      const below = this.#trackOffset < this.#maxTrackOffset ? '↓' : ' ';
      lines.push(gray(`${above}${below} tracks ${first}-${first + room - 1} of ${song.tracks.length} · scroll here for more`));
    }
    if (song.patterns.length) {
      const list = song.patterns.map((p) => `${p.id} ${p.name} ${gray(`(${p.lengthBeats / beatsPerBar(song)} bar${p.track ? `, ${soundOf(song, p.track)}` : ''})`)}`);
      const line = gray('patterns: ') + list.join(gray(' · '));
      // Too many to fit on the line: say how many, and where to see them.
      if (visibleWidth(line) <= width) lines.push(line);
      else {
        const hint = ' · /patterns to see them';
        const ids = `${song.patterns.length} patterns: ${song.patterns.map((p) => p.id).join(' ')}`;
        lines.push(gray(ids.length + hint.length <= width ? ids + hint : `${ids.slice(0, Math.max(0, width - hint.length - 2))} …${hint}`));
      }
    }
    const out = [...lines.map((x) => truncateToWidth(x, width)), gray('─'.repeat(width))];
    this.#lines = out.length;
    return out;
  }

  invalidate(): void {}
}

/**
 * The process terminal, with horizontal wheel events (which many terminals
 * send for shift+wheel) taken out before the TUI sees them: it understands
 * only vertical ones and would drop them.
 */
class SongTerminal extends ProcessTerminal {
  /** Gets each horizontal wheel notch (-1 left, 1 right) and its row; true when it was used. */
  onHorizontalWheel: (direction: -1 | 1, row: number) => boolean = () => false;

  override start(onInput: (data: string) => void, onResize: () => void): void {
    super.start((data) => {
      const wheel = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(data);
      const button = wheel ? Number(wheel[1]) : 0;
      if (wheel && (button & 64) && (button & 3) >= 2 && this.onHorizontalWheel((button & 3) === 3 ? 1 : -1, Number(wheel[3]) - 1)) return;
      onInput(data);
    }, onResize);
  }
}

/** While playing: the tempo, a swinging pendulum and a light per beat of the bar. Nothing when stopped. */
class MetronomeLine implements Component {
  view: StudioView | undefined;

  render(width: number): string[] {
    const t = this.view?.transport;
    const song = this.view?.song;
    if (!t?.playing || !song) return [];
    const bpb = song.timeSignature.beats;
    // Beats of the song's time signature: in 6/8 the metronome counts eighths.
    const beat = (t.beat * song.timeSignature.unit) / 4;
    const m = metronome(beat, bpb);
    const downbeat = m.beat === 0;
    const bobColour = m.tick ? (downbeat ? (x: string) => bold(yellow(x)) : (x: string) => bold(green(x))) : green;
    const pendulum = [...m.pendulum].map((c) => (c === '●' ? bobColour(c) : gray(c))).join('');
    const lights = Array.from({ length: bpb }, (_, i) => (i === m.beat ? (i === 0 ? yellow('■') : green('■')) : gray('□'))).join(' ');
    const where = t.pattern ? `${t.pattern} · ${m.position.replace('bar', 'loop bar')}` : m.position;
    return [truncateToWidth(` ${bold(`♩ ${song.bpm}`)}  ${pendulum}  ${lights}  ${gray(where)}`, width)];
  }

  invalidate(): void {}
}

/** One line that changes, cut to the width. */
class Line implements Component {
  text = '';

  render(width: number): string[] {
    return this.text ? [truncateToWidth(` ${this.text}`, width)] : [];
  }

  invalidate(): void {}
}

// ---------------------------------------------------------------- the transcript

/** What the user typed, without the song context the message carries for the model. */
function userText(content: UserMessage['content']): string {
  if (typeof content === 'string') return content;
  return content.flatMap((b) => (b.type === 'text' && !b.text.startsWith(SONG_OPEN) ? [b.text] : [])).join('');
}

function argsSummary(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  return Object.entries(args as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(', ');
}

/** The components of one committed entry, or of the streaming answer. */
function renderAssistant(message: AssistantMessage, out: Container) {
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim()) out.addChild(new Markdown(block.text.trim(), 1, 0, MARKDOWN_THEME));
    else if (block.type === 'thinking' && block.thinking.trim()) out.addChild(new Text(dim(italic(block.thinking.trim())), 1, 0));
    else if (block.type === 'toolCall') out.addChild(new TruncatedText(`${magenta('◆')} ${block.name} ${gray(argsSummary(block.arguments))}`, 1, 0));
  }
  if (message.stopReason === 'error' && message.errorMessage) out.addChild(new Text(red(message.errorMessage), 1, 0));
  if (message.stopReason === 'aborted') out.addChild(new Text(gray('(stopped)'), 1, 0));
}

function renderEntry(entry: EntryRecord, out: Container) {
  const message = entry.model?.[0];
  if (entry.kind === 'pi.user' && message?.role === 'user') {
    out.addChild(new Spacer(1));
    out.addChild(new Text(`${cyan('›')} ${bold(userText(message.content))}`, 1, 0));
    out.addChild(new Spacer(1));
  } else if (entry.kind === 'pi.assistant' && message?.role === 'assistant') {
    renderAssistant(message, out);
  } else if (entry.kind === 'pi.tool-result' && message?.role === 'toolResult') {
    const result = message as ToolResultMessage;
    const text = result.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('').split('\n')[0] ?? '';
    out.addChild(new TruncatedText(`  ${result.isError ? red('✗') : green('✓')} ${result.isError ? red(text) : gray(text)}`, 1, 0));
  } else if (entry.kind === 'pi.compaction') {
    out.addChild(new Text(gray('[earlier conversation summarized]'), 1, 0));
  }
}

/** Each track's output, when tracks play to more than one or one is not connected. */
function trackOutputs(view: StudioView): Map<number, { name: string; connected: boolean }> {
  const { song, transport } = view;
  const all = song.tracks.map((t) => {
    const want = t.port ?? transport.defaultPort;
    const port = transport.connected[want];
    return [t.number, { name: port ?? want, connected: !!port }] as const;
  });
  const several = new Set(all.map(([, o]) => o.name)).size > 1;
  return new Map(several || all.some(([, o]) => !o.connected) ? all : []);
}

/** "FluidSynth virtual port", or "FluidSynth virtual port +2" with more outputs in use. */
function outputsSummary(view: StudioView): string {
  const { transport } = view;
  const main = transport.connected[transport.defaultPort] ?? `no output matching "${transport.defaultPort}"`;
  const others = new Set(view.song.tracks.flatMap((t) => (t.port && t.port !== transport.defaultPort ? [t.port] : []))).size;
  return others ? `${main} +${others}` : main;
}

/**
 * Spending so far, e.g. "$0.042". Router models are priced at -1 per token in
 * the catalog (their price varies), which makes their recorded cost negative
 * nonsense: those are left out and shown as "+?".
 */
export function totalCost(usage: UsageState): string {
  let known = 0;
  let unknown = false;
  for (const u of [...Object.values(usage.models), ...Object.values(usage.tools)]) {
    if (u.cost.total < 0 || !Number.isFinite(u.cost.total)) unknown = true;
    else known += u.cost.total;
  }
  return `$${known.toFixed(3)}${unknown ? '+?' : ''}`;
}

// ---------------------------------------------------------------- lists and patterns

/** A list you can narrow by typing; enter picks, esc goes back. */
export class FilterList extends Container implements Focusable {
  readonly #input = new Input();
  readonly #listContainer = new Container();
  readonly #items: SelectItem[];
  readonly #onSelect: (value: string) => void;
  readonly #onCancel: () => void;
  #list: SelectList;
  #focused = false;

  constructor(title: string, items: SelectItem[], filter: string, onSelect: (value: string) => void, onCancel: () => void) {
    super();
    this.#items = items;
    this.#onSelect = onSelect;
    this.#onCancel = onCancel;
    this.addChild(new Text(bold(title), 1, 0));
    this.addChild(this.#input);
    this.addChild(this.#listContainer);
    this.#input.setValue(filter);
    this.#list = this.#build(this.#filtered());
  }

  get focused(): boolean {
    return this.#focused;
  }
  set focused(value: boolean) {
    this.#focused = value;
    this.#input.focused = value;
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    if ((['tui.select.up', 'tui.select.down', 'tui.select.confirm', 'tui.select.cancel'] as const).some((k) => keys.matches(data, k))) {
      this.#list.handleInput(data);
      return;
    }
    this.#input.handleInput(data);
    this.#list = this.#build(this.#filtered());
  }

  #filtered(): SelectItem[] {
    const query = this.#input.getValue();
    return query ? fuzzyFilter(this.#items, query, (item) => `${item.label} ${item.description ?? ''}`) : this.#items;
  }

  #build(items: SelectItem[]): SelectList {
    const list = new SelectList(items, 12, SELECT_THEME);
    list.onSelect = (item) => this.#onSelect(item.value);
    list.onCancel = this.#onCancel;
    this.#listContainer.clear();
    this.#listContainer.addChild(list);
    return list;
  }
}

interface PatternKeys {
  play(id: string): void;
  stop(): void;
  /** Show the pattern `by` places before or after `id`. */
  step(id: string, by: 1 | -1): void;
  close(): void;
}

/** One pattern's notes, drawn from the latest song so edits show as they happen. */
class PatternPanel implements Component, Focusable {
  focused = false;
  id: string;
  readonly #view: () => StudioView | undefined;
  readonly #keys: PatternKeys;
  /** The terminal's height: a pitch range taller than 40% of it shows only the pitches used. */
  terminalRows: () => number = () => 40;

  constructor(id: string, view: () => StudioView | undefined, keys: PatternKeys) {
    this.id = id;
    this.#view = view;
    this.#keys = keys;
  }

  handleInput(data: string): void {
    const view = this.#view();
    if (matchesKey(data, 'escape')) return this.#keys.close();
    if (matchesKey(data, 'enter') || data === ' ') {
      const looping = view?.transport.playing && view.transport.pattern === this.id;
      return looping ? this.#keys.stop() : this.#keys.play(this.id);
    }
    if (matchesKey(data, 'up')) return this.#keys.step(this.id, -1);
    if (matchesKey(data, 'down')) return this.#keys.step(this.id, 1);
  }

  render(width: number): string[] {
    const view = this.#view();
    const pattern = view?.song.patterns.find((p) => p.id === this.id);
    if (!view || !pattern) return [gray(`${this.id} is gone. esc closes.`)];
    const drums = isDrumPattern(view.song, pattern);
    const looping = view.transport.playing && view.transport.pattern === pattern.id;
    const r = roll(pattern, drums, width - 2, beatsPerBar(view.song), Math.max(6, Math.floor(this.terminalRows() * 0.4)));
    const labelWidth = Math.max(4, ...r.labels.map((l) => l.length)) + 1;
    const step = r.stepBeats === 0.25 ? '16ths' : r.stepBeats === 0.5 ? '8ths' : r.stepBeats === 1 ? 'beats' : `${r.stepBeats} beats`;
    const lines = [
      gray('─'.repeat(width)),
      `${bold(`${pattern.id} ${pattern.name}`)} ${gray(`· ${patternSummary(view.song, pattern)} · one character = ${step}`)}`,
    ];
    if (!r.rows.length) lines.push(gray('  no notes yet'));
    r.rows.forEach((row, i) => {
      const cells = [...row].map((c) => (c === '·' || c === '|' ? gray(c) : c === '─' ? cyan(c) : green(c))).join('');
      lines.push(` ${gray(r.labels[i].padEnd(labelWidth))}${cells}`);
    });
    lines.push(gray(`enter ${looping ? 'stops' : 'plays it on its own'} · ↑↓ other patterns · esc closes`));
    return lines.map((l) => truncateToWidth(l, width));
  }

  invalidate(): void {}
}

// ---------------------------------------------------------------- the screen

interface Handlers {
  submit(text: string): void;
  abort(): void;
  model(query: string): void;
  play(range: { fromBar: number; toBar?: number; loop: boolean }): void;
  stop(): void;
  /** "/port", "/port microfreak", "/port 2 microfreak", "/port 2 default". */
  port(arg: string): void;
  ports(): void;
  mcp(): void;
  undo(): void;
  redo(): void;
  fork(name: string): void;
  versions(): void;
  patterns(filter: string): void;
  rename(title: string): void;
  playPattern(ref: string): void;
  error(text: string): void;
  exit(): void;
}

/** "/play", "/play 5", "/play 5-8", "/loop 5-8": the bars to play. */
export function parseRange(arg: string, loop: boolean): { fromBar: number; toBar?: number; loop: boolean } | string {
  if (!arg) return { fromBar: 1, loop };
  const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(arg);
  if (!m || Number(m[1]) < 1 || (m[2] !== undefined && Number(m[2]) < Number(m[1]))) {
    return `Give bars like 5 or 5-8, not "${arg}".`;
  }
  return m[2] === undefined ? { fromBar: Number(m[1]), loop } : { fromBar: Number(m[1]), toBar: Number(m[2]), loop };
}

class ComposerTui {
  readonly #terminal = new SongTerminal();
  readonly ui = new TuiAltScreen(this.#terminal, false);
  readonly #metronome = new MetronomeLine();
  readonly #song = new SongPanel();
  readonly #history = new Container();
  readonly #live = new Container();
  readonly #notices = new Container();
  readonly #status = new Line();
  readonly #dock = new Container();
  readonly #footer = new Line();
  readonly editor = new Editor(this.ui, EDITOR_THEME, { paddingX: 1 });
  readonly #transcript: ScrollView;
  #rendered: number[] = [];
  #selecting = false;
  /** Saved prompt history, so up recalls what you typed in earlier runs. */
  history: PromptHistory | undefined;
  /** The last view shown, for argument completions. */
  #latest: StudioView | undefined;

  constructor(handlers: Handlers) {
    this.editor.setAutocompleteProvider(new CombinedAutocompleteProvider(this.#commands(), process.cwd()));
    this.editor.onSubmit = (text) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      this.editor.addToHistory(trimmed);
      this.history?.add(trimmed);
      this.editor.setText('');
      if (trimmed === '/quit' || trimmed === '/exit') return handlers.exit();
      const [command = '', ...rest] = trimmed.split(/\s+/);
      const arg = rest.join(' ');
      if (command === '/model') return handlers.model(arg);
      // "/play p3" or "/play bass groove": loop that pattern on its own.
      if (command === '/play' && arg && !/^\d/.test(arg)) return handlers.playPattern(arg);
      if (command === '/patterns') return handlers.patterns(arg);
      if (command === '/name') return handlers.rename(arg);
      if (command === '/play' || command === '/loop') {
        const range = parseRange(arg, command === '/loop');
        return typeof range === 'string' ? handlers.error(range) : handlers.play(range);
      }
      if (command === '/stop') return handlers.stop();
      if (command === '/view') {
        if (!arg) this.#song.view = undefined;
        else {
          const range = parseRange(arg, false);
          if (typeof range === 'string') return handlers.error(range);
          // "/view 17" shows 16 bars from 17.
          this.#song.view = { from: range.fromBar, to: range.toBar ?? range.fromBar + 15 };
        }
        this.ui.requestRender();
        return;
      }
      if (command === '/port') return handlers.port(arg);
      if (command === '/ports') return handlers.ports();
      if (command === '/mcp') return handlers.mcp();
      if (command === '/undo') return handlers.undo();
      if (command === '/redo') return handlers.redo();
      if (command === '/fork') return handlers.fork(arg);
      if (command === '/versions') return handlers.versions();
      handlers.submit(trimmed);
    };
    this.#song.terminalRows = () => this.ui.terminal.rows;
    // Over the song, a horizontal wheel pans its bars.
    this.#terminal.onHorizontalWheel = (direction, row) => {
      if (row >= this.#song.height) return false;
      this.#song.panBars(direction);
      return true;
    };
    this.#song.onScroll = () => this.ui.requestRender();
    this.ui.addInputListener((data) => {
      if (matchesKey(data, 'ctrl+c') || matchesKey(data, 'ctrl+d')) {
        handlers.exit();
        return { consume: true };
      }
      if (matchesKey(data, 'escape') && !this.#selecting) handlers.abort();
      return undefined;
    });

    const content = new Container();
    content.addChild(this.#history);
    content.addChild(this.#live);
    content.addChild(new Spacer(1));
    this.#transcript = new ScrollView(content, { follow: 'end', primary: true, overscroll: 'chain' });
    this.#dock.addChild(this.editor);
    for (const c of [this.#metronome, this.#song, this.#history, this.#live, this.#notices, this.#status, this.#dock, this.#footer]) this.ui.addChild(c);
    this.ui.setLayoutRoot(
      new VStack([
        { component: this.#metronome, basis: 'auto', grow: 0, shrink: 0, minSize: 0 },
        { component: this.#song, basis: 'auto', grow: 0, shrink: 1, minSize: 0 },
        { component: this.#transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
        { component: this.#notices, basis: 'auto', grow: 0, shrink: 1, minSize: 0 },
        { component: this.#status, basis: 'auto', grow: 0, shrink: 0, minSize: 0 },
        { component: this.#dock, basis: 'auto', grow: 0, shrink: 1, minSize: 3 },
        { component: this.#footer, basis: 'auto', grow: 0, shrink: 0, minSize: 1 },
      ]),
    );
    this.ui.setFocus(this.editor);
  }

  /** What typing "/" offers. */
  #commands(): SlashCommand[] {
    const complete = (values: readonly { value: string; label?: string; description?: string }[], prefix: string) => {
      const p = prefix.toLowerCase();
      // Fully typed: no list, so Enter runs the command instead of only filling in the suggestion.
      if (values.some((v) => v.value.trim().toLowerCase() === p.trim())) return null;
      const hits = values.filter((v) => v.value.toLowerCase().includes(p)).slice(0, 30);
      return hits.length ? hits.map((v) => ({ value: v.value, label: v.label ?? v.value, ...(v.description ? { description: v.description } : {}) })) : null;
    };
    return [
      { name: 'play', description: 'Play the song, from a bar or a range of bars, or loop one pattern', argumentHint: '[5 | 5-8 | p3]' },
      { name: 'patterns', description: 'See every pattern: where it plays, its notes; play one on its own', argumentHint: '[filter]' },
      { name: 'loop', description: 'Play bars over and over until /stop', argumentHint: '[5-8]' },
      { name: 'stop', description: 'Stop playing' },
      { name: 'view', description: 'Zoom the song into some bars; /view alone shows the whole song', argumentHint: '[17-32]' },
      { name: 'ports', description: 'Look for MIDI outputs and pick the default one' },
      {
        name: 'port',
        description: 'Send every track, or one track, to a MIDI output',
        argumentHint: '[track] [output | default]',
        getArgumentCompletions: (prefix) => {
          const view = this.#latest;
          if (!view) return null;
          const [first = '', ...rest] = prefix.split(/\s+/);
          // After a track number, complete the output.
          if (/^\d+$/.test(first) && rest.length) {
            return complete(
              [...view.transport.ports.map((p) => ({ value: `${first} ${p}`, label: p })), { value: `${first} default`, label: 'default', description: 'the default output' }],
              prefix,
            );
          }
          return complete(
            [
              ...view.transport.ports.map((p) => ({ value: p, description: 'default output' })),
              ...view.song.tracks.map((t) => ({ value: `${t.number} `, label: `${t.number} ${t.name}`, description: 'this track only' })),
            ],
            prefix,
          );
        },
      },
      {
        name: 'model',
        description: 'Pick the model the agent uses',
        argumentHint: '[name]',
        getArgumentCompletions: (prefix) => complete(this.#latest?.models.map((m) => ({ value: m.modelId, description: m.name })) ?? [], prefix),
      },
      { name: 'undo', description: 'Go back to before your last message; the undone turn is kept as a version' },
      { name: 'redo', description: 'Bring back what /undo took away' },
      { name: 'fork', description: 'Try something in a copy of this version', argumentHint: '[name]' },
      { name: 'versions', description: 'See every version and switch between them' },
      { name: 'mcp', description: "Reconnect the apps in mcp.json (e.g. a synth) whose tools the agent uses" },
      { name: 'name', description: 'Name this session, for --resume and --session', argumentHint: '<name>' },
      { name: 'quit', description: 'Quit; your session is saved' },
    ];
  }

  /** Load earlier runs' prompt history; up then recalls them, newest first. */
  restoreHistory(history: PromptHistory) {
    this.history = history;
    for (const text of history.load()) this.editor.addToHistory(text);
  }

  start() {
    this.ui.start();
  }

  stop() {
    this.ui.stop();
  }

  apply(view: StudioView) {
    this.#latest = view;
    this.#metronome.view = view;
    this.#song.song = view.song;
    const transport = view.transport;
    this.#song.outputs = trackOutputs(view);
    this.#song.playingBar = transport.playing && !transport.pattern ? Math.floor(transport.beat / beatsPerBar(view.song)) + 1 : undefined;
    const entries = view.conversation.entries;
    // Compaction replaces the head of the transcript: render it again from the start.
    if (this.#rendered.some((id, i) => entries[i]?.id !== id)) {
      this.#history.clear();
      this.#rendered = [];
    }
    for (const entry of entries.slice(this.#rendered.length)) {
      renderEntry(entry, this.#history);
      this.#rendered.push(entry.id);
    }

    const live = (view.conversation.docs['pi.live'] ?? {}) as LiveState;
    this.#live.clear();
    const partial = live.generation?.message as AssistantMessage | undefined;
    if (partial) renderAssistant(partial, this.#live);

    this.#notices.clear();
    for (const n of view.notices.slice(-3)) {
      const colour = n.level === 'error' ? red : n.level === 'warning' ? yellow : gray;
      this.#notices.addChild(new TruncatedText(colour(n.text), 1, 0));
    }

    const running = live.tools?.find((t) => t.status === 'running');
    const status = live.generation?.retry
      ? `Retrying: ${live.generation.retry.error}`
      : running
        ? `Running ${running.name}…`
        : live.run
          ? 'Composing…'
          : '';
    const playing = transport.playing && transport.pattern
      ? green(`▶ ${transport.pattern} on its own ${gray('· /stop')}`)
      : transport.playing
      ? green(`▶ bar ${this.#song.playingBar}${transport.range?.loop ? ' (looping)' : ''} ${gray(`→ ${outputsSummary(view)} · /stop`)}`)
      : '';
    this.#status.text = [status ? yellow(`${status} ${gray('(esc to stop)')}`) : '', playing].filter(Boolean).join('   ');

    const model = agentOf(view.conversation).model;
    const usage = (view.conversation.docs['pi.usage'] ?? { models: {}, tools: {} }) as UsageState;
    const cost = totalCost(usage);
    this.#footer.text = gray(`${view.session.title ?? view.session.name} ${view.version.label} · ${model ? model.modelId : 'no model'} · ${cost} · enter send · esc stop agent · /play [5-8] · /loop · /stop · /ports · /model · ctrl+c quit`);
    this.ui.requestRender();
  }

  /** A component in place of the prompt, taking the keys until `back()`. */
  mount(component: Component): () => void {
    const back = () => {
      this.#selecting = false;
      this.#dock.clear();
      this.#dock.addChild(this.editor);
      this.ui.setFocus(this.editor);
      this.ui.requestRender();
    };
    this.#selecting = true;
    this.#dock.clear();
    this.#dock.addChild(component);
    this.ui.setFocus(component);
    this.ui.requestRender();
    return back;
  }

  /** The latest view, for components that draw from it. */
  get latest(): StudioView | undefined {
    return this.#latest;
  }

  /** A list in place of the prompt; enter picks, esc goes back. */
  choose(items: SelectItem[], onPick: (value: string) => void) {
    const list = new SelectList(items, 10, SELECT_THEME);
    const back = () => {
      this.#selecting = false;
      this.#dock.clear();
      this.#dock.addChild(this.editor);
      this.ui.setFocus(this.editor);
      this.ui.requestRender();
    };
    list.onSelect = (item) => {
      back();
      onPick(item.value);
    };
    list.onCancel = back;
    this.#selecting = true;
    this.#dock.clear();
    this.#dock.addChild(list);
    this.ui.setFocus(list);
    this.ui.requestRender();
  }
}

/** Run the TUI until the user quits. Work in flight keeps going in the session and resumes on the next open. */
export const runTui = Effect.gen(function* () {
  const studio = yield* Studio;
  const { dataDir } = yield* AppConfig;
  const quit = yield* Deferred.make<void>();
  const run = Effect.runForkWith(yield* Effect.context<never>());
  let tui!: ComposerTui;

  // "/model sonnet" picks from the models whose names have every word; an exact id switches at once.
  const pickModel = (query: string) =>
    Effect.gen(function* () {
      const { models } = yield* SubscriptionRef.get(studio.view);
      const exact = models.find((m) => m.modelId === query);
      if (exact) return yield* studio.setModel(exact);
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      // Ids that contain the words as one phrase ("sonnet-5") rank first.
      const phrase = words.join('-');
      const matches = models
        .filter((m) => words.every((w) => `${m.modelId} ${m.name}`.toLowerCase().includes(w)))
        .sort((a, b) => Number(b.modelId.includes(phrase)) - Number(a.modelId.includes(phrase)));
      yield* Effect.sync(() =>
        tui.choose(
          (matches.length ? matches : models).map((m) => ({
            value: m.modelId,
            label: m.modelId,
            description: m.variablePrice ? `${m.name} · price varies, cost not counted` : m.name,
          })),
          (modelId) => run(studio.setModel({ provider: 'openrouter', modelId })),
        ),
      );
    });

  // Look for outputs now, then list them with what plays to each; picking one sends `track` (or the default) there.
  const pickPort = (track?: number) =>
    Effect.gen(function* () {
      yield* studio.ports;
      const { song, transport } = yield* SubscriptionRef.get(studio.view);
      if (!transport.ports.length) {
        return yield* studio.notify('warning', 'There are no MIDI outputs. Start a synth (e.g. fluidsynth) or connect a device; /ports looks again.');
      }
      const users = portUsers(song, transport.defaultPort, transport);
      const items = transport.ports.map((p) => ({ value: p, label: p, description: users.get(p) ?? '' }));
      if (track !== undefined) items.push({ value: '', label: '(default output)', description: `play track ${track} to the default` });
      yield* Effect.sync(() => tui.choose(items, (p) => run(studio.setPort(p, track))));
    });

  const port = (arg: string) => {
    const m = /^(\d+)(?:\s+(.+))?$/.exec(arg);
    if (!arg) return pickPort();
    if (!m) return studio.setPort(arg);
    const track = Number(m[1]);
    if (m[2] === undefined) return pickPort(track);
    return studio.setPort(m[2] === 'default' ? '' : m[2], track);
  };

  // Every pattern, narrowed by typing; picking one shows its notes.
  const showPattern = (id: string) => {
    let back = () => {};
    const panel: PatternPanel = new PatternPanel(id, () => tui.latest, {
      play: (p) => run(studio.playPattern(p)),
      stop: () => run(studio.stop),
      step: (p, by) => {
        const patterns = tui.latest?.song.patterns ?? [];
        const at = patterns.findIndex((x) => x.id === p);
        const next = patterns[(at + by + patterns.length) % patterns.length];
        if (next) panel.id = next.id;
        tui.ui.requestRender();
      },
      close: () => back(),
    });
    panel.terminalRows = () => tui.ui.terminal.rows;
    back = tui.mount(panel);
  };
  const pickPattern = (filter: string) =>
    Effect.gen(function* () {
      const { song } = yield* SubscriptionRef.get(studio.view);
      if (!song.patterns.length) return yield* studio.notify('info', 'No patterns yet.');
      const exact = song.patterns.find((p) => p.id === filter.trim());
      if (exact) return yield* Effect.sync(() => showPattern(exact.id));
      yield* Effect.sync(() => {
        let back = () => {};
        const list = new FilterList(
          `Patterns (${song.patterns.length}) · type to narrow`,
          song.patterns.map((p) => ({ value: p.id, label: `${p.id} ${p.name}`, description: patternSummary(song, p) })),
          filter,
          (id) => {
            back();
            showPattern(id);
          },
          () => back(),
        );
        back = tui.mount(list);
      });
    });

  // Every version as a tree; picking one switches to it.
  const pickVersion = Effect.gen(function* () {
    const versions = yield* studio.versions;
    yield* Effect.sync(() =>
      tui.choose(
        versions.map((v) => ({
          value: String(v.id),
          label: `${'  '.repeat(v.depth)}${v.current ? '● ' : '  '}${v.label}`,
          description: v.description,
        })),
        (id) => run(studio.switchVersion(Number(id))),
      ),
    );
  });

  tui = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const t = new ComposerTui({
        submit: (text) => run(studio.submit(text, 'steer')),
        abort: () => run(studio.abort),
        model: (query) => run(pickModel(query)),
        play: (range) => run(studio.play(range)),
        stop: () => run(studio.stop),
        port: (arg) => run(port(arg)),
        ports: () => run(pickPort()),
        mcp: () => run(studio.mcp),
        undo: () => run(studio.undo),
        redo: () => run(studio.redo),
        fork: (name) => run(studio.fork(name)),
        versions: () => run(pickVersion),
        patterns: (filter) => run(pickPattern(filter)),
        rename: (title) => run(studio.rename(title)),
        playPattern: (ref) => run(studio.playPattern(ref)),
        error: (text) => run(studio.notify('warning', text)),
        exit: () => run(Deferred.succeed(quit, undefined)),
      });
      t.restoreHistory(new PromptHistory(dataDir));
      t.start();
      return t;
    }),
    (t) => Effect.sync(() => t.stop()),
  );
  yield* studio.changes.pipe(
    Stream.runForEach((view) => Effect.sync(() => tui.apply(view))),
    Effect.forkScoped,
  );
  yield* Deferred.await(quit);
});
