/** What Discord sends when someone stops talking: 20 ms of silence. */
export const SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);
/** Discord's apps send one packet for each 20 ms. */
const PACKET_MS = 20;
/** Samples in a packet. Ogg counts at 48 kHz. */
const SAMPLES = 960;
/** The longest packet that Opus allows. */
const MAX_PACKET = 1275;
/** An Ogg page has room for 255 pieces, and the longest packet takes 6. */
const PER_PAGE = 40;

export interface SentenceOptions {
  /** Gets the packets of each sentence. */
  done(packets: Buffer[]): void;
  /** How long a pause ends a sentence. */
  pauseMs?: number;
  /** Shorter sounds are a click or a cough. */
  minMs?: number;
  /** Something that never pauses, such as music, is cut here. */
  maxMs?: number;
}

/** Cuts what someone says in a call into sentences, at the pauses. */
export class Sentences {
  readonly #options: Required<SentenceOptions>;
  #packets: Buffer[] = [];
  #voiced = 0;
  #last = 0;
  #pause: NodeJS.Timeout | undefined;

  constructor(options: SentenceOptions) {
    this.#options = { pauseMs: 1200, minMs: 200, maxMs: 120_000, ...options };
  }

  add(packet: Buffer): void {
    if (!packet.length || packet.length > MAX_PACKET) return;
    const silent = packet.equals(SILENCE);
    if (silent && !this.#packets.length) return;
    const now = performance.now();
    // Nothing is sent during a pause, and without it the words would run together.
    const missing = this.#packets.length ? Math.round((now - this.#last) / PACKET_MS) - 1 : 0;
    for (let n = 0; n < Math.min(missing, this.#options.pauseMs / PACKET_MS); n++) this.#packets.push(SILENCE);
    this.#last = now;
    this.#packets.push(packet);
    if (silent) return;
    this.#voiced++;
    clearTimeout(this.#pause);
    this.#pause = setTimeout(() => this.finish(), this.#options.pauseMs);
    if (this.#packets.length * PACKET_MS >= this.#options.maxMs) this.finish();
  }

  /** Ends the current sentence without waiting for a pause. */
  finish(): void {
    clearTimeout(this.#pause);
    const packets = this.#packets;
    const long = this.#voiced * PACKET_MS >= this.#options.minMs;
    this.#packets = [];
    this.#voiced = 0;
    if (long) this.#options.done(packets);
  }
}

/** Puts Opus packets in an Ogg file, as in Discord's voice messages, so that macOS can read them. */
export function oggFile(packets: Buffer[]): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead");
  head[8] = 1; // Version
  head[9] = 2; // Channels
  head.writeUInt32LE(48_000, 12);
  const tags = Buffer.alloc(16); // No vendor and no comments.
  tags.write("OpusTags");
  const pages = [page([head], 0, 0, FIRST), page([tags], 1, 0)];
  for (let from = 0; from < packets.length; from += PER_PAGE) {
    const some = packets.slice(from, from + PER_PAGE);
    const end = from + some.length;
    pages.push(page(some, pages.length, end * SAMPLES, end === packets.length ? LAST : 0));
  }
  return Buffer.concat(pages);
}

const FIRST = 2;
const LAST = 4;

function page(packets: Buffer[], number: number, samples: number, flags = 0): Buffer {
  // A packet's length is written as 255s and a rest, which is there even if it is 0.
  const lengths = packets.flatMap(({ length }) => [...Array<number>(Math.floor(length / 255)).fill(255), length % 255]);
  const header = Buffer.alloc(27);
  header.write("OggS");
  header[5] = flags;
  header.writeBigUInt64LE(BigInt(samples), 6);
  header.writeUInt32LE(1, 14); // Which stream it belongs to. There is only one.
  header.writeUInt32LE(number, 18);
  header[26] = lengths.length;
  const all = Buffer.concat([header, Buffer.from(lengths), ...packets]);
  all.writeUInt32LE(checksum(all), 22);
  return all;
}

/** Ogg's own CRC-32, which differs from the one in zlib. */
function checksum(bytes: Buffer): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}
