// General MIDI programs, for naming a track's sound and finding one by
// description ("synth pad", "strings").

export const GM_PROGRAMS: readonly string[] = [
  'Acoustic Grand Piano', 'Bright Acoustic Piano', 'Electric Grand Piano', 'Honky-tonk Piano', 'Electric Piano 1', 'Electric Piano 2', 'Harpsichord', 'Clavinet',
  'Celesta', 'Glockenspiel', 'Music Box', 'Vibraphone', 'Marimba', 'Xylophone', 'Tubular Bells', 'Dulcimer',
  'Drawbar Organ', 'Percussive Organ', 'Rock Organ', 'Church Organ', 'Reed Organ', 'Accordion', 'Harmonica', 'Tango Accordion',
  'Acoustic Guitar (nylon)', 'Acoustic Guitar (steel)', 'Electric Guitar (jazz)', 'Electric Guitar (clean)', 'Electric Guitar (muted)', 'Overdriven Guitar', 'Distortion Guitar', 'Guitar Harmonics',
  'Acoustic Bass', 'Electric Bass (finger)', 'Electric Bass (pick)', 'Fretless Bass', 'Slap Bass 1', 'Slap Bass 2', 'Synth Bass 1', 'Synth Bass 2',
  'Violin', 'Viola', 'Cello', 'Contrabass', 'Tremolo Strings', 'Pizzicato Strings', 'Orchestral Harp', 'Timpani',
  'String Ensemble 1', 'String Ensemble 2', 'Synth Strings 1', 'Synth Strings 2', 'Choir Aahs', 'Voice Oohs', 'Synth Voice', 'Orchestra Hit',
  'Trumpet', 'Trombone', 'Tuba', 'Muted Trumpet', 'French Horn', 'Brass Section', 'Synth Brass 1', 'Synth Brass 2',
  'Soprano Sax', 'Alto Sax', 'Tenor Sax', 'Baritone Sax', 'Oboe', 'English Horn', 'Bassoon', 'Clarinet',
  'Piccolo', 'Flute', 'Recorder', 'Pan Flute', 'Blown Bottle', 'Shakuhachi', 'Whistle', 'Ocarina',
  'Lead 1 (square)', 'Lead 2 (sawtooth)', 'Lead 3 (calliope)', 'Lead 4 (chiff)', 'Lead 5 (charang)', 'Lead 6 (voice)', 'Lead 7 (fifths)', 'Lead 8 (bass + lead)',
  'Pad 1 (new age)', 'Pad 2 (warm)', 'Pad 3 (polysynth)', 'Pad 4 (choir)', 'Pad 5 (bowed)', 'Pad 6 (metallic)', 'Pad 7 (halo)', 'Pad 8 (sweep)',
  'FX 1 (rain)', 'FX 2 (soundtrack)', 'FX 3 (crystal)', 'FX 4 (atmosphere)', 'FX 5 (brightness)', 'FX 6 (goblins)', 'FX 7 (echoes)', 'FX 8 (sci-fi)',
  'Sitar', 'Banjo', 'Shamisen', 'Koto', 'Kalimba', 'Bagpipe', 'Fiddle', 'Shanai',
  'Tinkle Bell', 'Agogo', 'Steel Drums', 'Woodblock', 'Taiko Drum', 'Melodic Tom', 'Synth Drum', 'Reverse Cymbal',
  'Guitar Fret Noise', 'Breath Noise', 'Seashore', 'Bird Tweet', 'Telephone Ring', 'Helicopter', 'Applause', 'Gunshot',
];

export const GM_FAMILIES: readonly string[] = [
  'Piano', 'Chromatic Percussion', 'Organ', 'Guitar', 'Bass', 'Strings', 'Ensemble', 'Brass',
  'Reed', 'Pipe', 'Synth Lead', 'Synth Pad', 'Synth Effects', 'Ethnic', 'Percussive', 'Sound Effects',
];

export function gmProgramName(program: number): string {
  return GM_PROGRAMS[program] ?? `Program ${program}`;
}

/** Programs whose name or family matches every word of `query`, e.g. "synth pad" → the eight pads. */
export function findSounds(query: string): { program: number; name: string; family: string }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return GM_PROGRAMS.flatMap((name, program) => {
    const family = GM_FAMILIES[Math.floor(program / 8)];
    const haystack = `${name} ${family}`.toLowerCase();
    return words.every((w) => haystack.includes(w)) ? [{ program, name, family }] : [];
  });
}

// ---------------------------------------------------------------- drums
//
// MIDI channel 10 is the drum channel: each note is a drum, and the program
// picks a kit.

export const DRUM_CHANNEL = 10;

export const GM_DRUM_KITS: Readonly<Record<number, string>> = {
  0: 'Standard Kit',
  8: 'Room Kit',
  16: 'Power Kit',
  24: 'Electronic Kit',
  25: 'TR-808 Kit',
  32: 'Jazz Kit',
  40: 'Brush Kit',
  48: 'Orchestra Kit',
  56: 'SFX Kit',
};

export const GM_DRUMS: Readonly<Record<number, string>> = {
  35: 'Acoustic Bass Drum', 36: 'Bass Drum 1', 37: 'Side Stick', 38: 'Acoustic Snare', 39: 'Hand Clap', 40: 'Electric Snare',
  41: 'Low Floor Tom', 42: 'Closed Hi-Hat', 43: 'High Floor Tom', 44: 'Pedal Hi-Hat', 45: 'Low Tom', 46: 'Open Hi-Hat',
  47: 'Low-Mid Tom', 48: 'Hi-Mid Tom', 49: 'Crash Cymbal 1', 50: 'High Tom', 51: 'Ride Cymbal 1', 52: 'Chinese Cymbal',
  53: 'Ride Bell', 54: 'Tambourine', 55: 'Splash Cymbal', 56: 'Cowbell', 57: 'Crash Cymbal 2', 58: 'Vibraslap',
  59: 'Ride Cymbal 2', 60: 'Hi Bongo', 61: 'Low Bongo', 62: 'Mute Hi Conga', 63: 'Open Hi Conga', 64: 'Low Conga',
  65: 'High Timbale', 66: 'Low Timbale', 67: 'High Agogo', 68: 'Low Agogo', 69: 'Cabasa', 70: 'Maracas',
  71: 'Short Whistle', 72: 'Long Whistle', 73: 'Short Guiro', 74: 'Long Guiro', 75: 'Claves', 76: 'Hi Wood Block',
  77: 'Low Wood Block', 78: 'Mute Cuica', 79: 'Open Cuica', 80: 'Mute Triangle', 81: 'Open Triangle',
};

/** The short names drummers use; each drum is shown by the first name here that maps to it. */
const DRUM_ALIASES: Readonly<Record<string, number>> = {
  kick: 36, 'side-stick': 37, rim: 37, snare: 38, clap: 39, 'electric-snare': 40,
  'floor-tom': 41, 'closed-hat': 42, 'pedal-hat': 44, 'low-tom': 45, 'open-hat': 46, 'mid-tom': 47,
  'high-tom': 50, crash: 49, ride: 51, china: 52, 'ride-bell': 53, tambourine: 54, splash: 55,
  cowbell: 56, shaker: 70, bd: 36, sd: 38, hh: 42, hihat: 42, 'hi-hat': 42, hat: 42, oh: 46,
};

const normal = (name: string) => name.trim().toLowerCase().replace(/[\s_]+/g, '-');
const BY_NAME = new Map<string, number>([
  ...Object.entries(GM_DRUMS).map(([n, name]) => [normal(name), Number(n)] as [string, number]),
  ...Object.entries(DRUM_ALIASES),
]);
const SHORT = new Map<number, string>();
for (const [name, n] of Object.entries(DRUM_ALIASES)) if (!SHORT.has(n)) SHORT.set(n, name);

/** "kick", "closed-hat", "Acoustic Snare" → its note; undefined for anything else. */
export function drumNote(name: string): number | undefined {
  return BY_NAME.get(normal(name));
}

/** A drum note's short name: 36 → "kick", 63 → "open-hi-conga". */
export function drumName(note: number): string {
  return SHORT.get(note) ?? (GM_DRUMS[note] ? normal(GM_DRUMS[note]) : `note ${note}`);
}

export function drumKitName(program: number): string {
  return GM_DRUM_KITS[program] ?? `Drum kit ${program}`;
}

/** The sound a track plays: a kit on the drum channel, otherwise a program; without one, the device's own. */
export function soundName(track: { readonly program?: number | undefined; readonly channel: number }): string {
  if (track.program === undefined) return 'own sound';
  return track.channel === DRUM_CHANNEL ? drumKitName(track.program) : gmProgramName(track.program);
}

/** The short drum names, for the model. */
export const DRUM_NAMES = [...new Set(SHORT.values())];
