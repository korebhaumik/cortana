import { hubUrl } from "../network.ts";
import type { Hub } from "./hub.ts";
import { Lease, type Board, type Claim } from "./lease.ts";
import { follow } from "./standbys.ts";
import { applyCopy, forbid, rolesIn } from "./state.ts";

export interface Times {
  /** How often the active hub shows that it's alive. */
  renewMs: number;
  /** How often a standby hub looks. */
  lookMs: number;
  /** Without Discord for this long, the active hub stops. Must be well under `takeOverMs`. */
  giveUpMs: number;
  /** After this long without a sign of life, a standby hub takes over. */
  takeOverMs: number;
  /** The same, once the active hub has said that it stops. */
  releasedMs: number;
  settleMs: number;
  /** How long the main Mac must be back before it gets the hub again. */
  steadyMs: number;
  /** Before trying again after a handover or a start that failed. */
  pauseMs: number;
}

export const TIMES: Times = {
  renewMs: 30_000,
  lookMs: 10_000,
  giveUpMs: 90_000,
  takeOverMs: 180_000,
  releasedMs: 60_000,
  settleMs: 3000,
  steadyMs: 15_000,
  pauseMs: 10 * 60_000,
};

export interface KeeperOptions {
  board: Board;
  host: string;
  key: string;
  port: number;
  /** Where other hubs and workers reach this one. */
  address(): string | undefined;
  /** The hub this Mac's worker joined. Then this one is only ever a standby, until it has a copy. */
  joined?: string | undefined;
  database: string;
  memory: string;
  startHub(controls: { term: number; mayAct(): boolean; onRoles(): void }): Promise<Hub>;
  times?: Partial<Times>;
  log?(line: string): void;
}

/** Runs the hub while it is this Mac's turn, and otherwise keeps a copy ready. */
export class Keeper {
  readonly #options: KeeperOptions;
  readonly #times: Times;
  readonly #lease: Lease;
  readonly #watch: NodeJS.Timeout;
  #hub: Hub | undefined;
  /** When Discord last confirmed that this hub is the active one. */
  #confirmed = 0;
  #stopping: Promise<void> | undefined;
  /** This hub runs on a claim. Losing the claim must never look like being the only hub. */
  #shared = false;
  #seen: { key: string; since: number; looked: number } = { key: "", since: 0, looked: 0 };
  #following: { url: string; stop(): void } | undefined;
  /** After a handover that failed. */
  #keepUntil = 0;
  /** After a start that failed. */
  #restUntil = 0;
  #said = "";
  #wake = () => {};
  #closed = false;
  #loop: Promise<void> = Promise.resolve();

  private constructor(options: KeeperOptions) {
    this.#options = options;
    this.#times = { ...TIMES, ...options.times };
    this.#lease = new Lease({ board: options.board, host: options.host, address: () => this.#address(), settleMs: this.#times.settleMs });
    // Also catches a Mac that wakes up from sleep, or a request to Discord that hangs.
    this.#watch = setInterval(() => {
      if (this.#hub && !this.#mayAct()) void this.#stepDown("I couldn't reach Discord, so another Mac may take over");
    }, Math.min(1000, this.#times.giveUpMs / 5));
  }

  /** Starts the hub at once if this is the only Mac that runs one. */
  static async start(options: KeeperOptions): Promise<Keeper> {
    const keeper = new Keeper(options);
    try {
      if (!options.joined && !rolesIn(options.database).standbys.length) await keeper.#activate(rolesIn(options.database).term);
    } catch (error) {
      clearInterval(keeper.#watch);
      throw error;
    }
    keeper.#loop = keeper.#run();
    return keeper;
  }

  get active(): boolean {
    return !!this.#hub;
  }

  get hub(): Hub | undefined {
    return this.#hub;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#wake();
    clearInterval(this.#watch);
    await this.#loop;
    this.#following?.stop();
    await this.#stopping;
    const hub = this.#hub;
    this.#hub = undefined;
    await hub?.close();
    await this.#lease.release();
  }

  #address = () => {
    const own = this.#options.address() ?? "127.0.0.1";
    return own.includes(":") ? own : `${own}:${this.#hub?.port ?? this.#options.port}`;
  };

  /** Says something once, not at every look. */
  #say(line: string): void {
    if (line !== this.#said) this.#options.log?.(line);
    this.#said = line;
  }

  /** Checked before every order, so a hub that was cut off can't act on old knowledge. */
  #mayAct = () => !this.#stopping && (!this.#shared || (this.#lease.held && Date.now() - this.#confirmed < this.#times.giveUpMs));

  async #run(): Promise<void> {
    while (!this.#closed) {
      try {
        await this.#stopping;
        await (this.#hub ? this.#lead(this.#hub) : this.#standBy());
      } catch (error) {
        this.#say(`Discord didn't answer: ${error instanceof Error ? error.message : "unknown error"}`);
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#hub ? this.#times.renewMs : this.#times.lookMs);
        this.#wake = () => (clearTimeout(timer), resolve());
      });
    }
  }

  async #lead(hub: Hub): Promise<void> {
    if (!hub.paired) return;
    if (!this.#lease.held) {
      if (this.#shared) return this.#stepDown("it lost its claim");
      this.#confirmed = Date.now();
      const term = await this.#lease.claim(hub.term);
      if (!term) return this.#stepDown("another Mac runs the hub");
      hub.setTerm(term);
      this.#shared = true;
    } else {
      const asked = Date.now();
      if (!(await this.#lease.renew())) return this.#stepDown("another Mac has taken over");
      // Counted from before the sign of life, since another Mac counts from when it saw that.
      this.#confirmed = asked;
    }
    if (this.#hub !== hub || this.#stopping || !this.#mayAct()) return;
    const { main } = hub;
    if (!main || main === this.#options.host || Date.now() < this.#keepUntil) return;
    if (hub.standbys.isReady(main, this.#times.steadyMs) && !hub.busy) await this.#handOver(hub, main);
    // Look again soon, rather than after a full round.
    else if (hub.standbys.isConnected(main)) setTimeout(() => this.#wake(), Math.min(this.#times.steadyMs, 5000)).unref();
  }

  async #handOver(hub: Hub, next: string): Promise<void> {
    this.#options.log?.(`handing over to ${next}`);
    this.#keepUntil = Date.now() + this.#times.pauseMs; // In case it doesn't work out.
    this.#stopping = (async () => {
      const complete = await hub.handOver(next);
      await hub.close();
      this.#hub = undefined;
      // Without the final copy, it is better to carry on here. Nobody else claims a fresh lease.
      await this.#lease.release(complete ? next : this.#options.host);
    })().finally(() => (this.#stopping = undefined));
    await this.#stopping;
    this.#forget();
  }

  #stepDown(why: string): Promise<void> {
    if (this.#stopping) return this.#stopping;
    const hub = this.#hub;
    if (!hub) return Promise.resolve();
    this.#options.log?.(`stopping the hub here: ${why}`);
    this.#lease.abandon();
    this.#stopping = hub.close().finally(() => {
      this.#hub = undefined;
      this.#stopping = undefined;
      this.#forget();
    });
    return this.#stopping;
  }

  #forget(): void {
    this.#seen = { key: "", since: 0, looked: 0 };
  }

  async #standBy(): Promise<void> {
    const { host, database, joined } = this.#options;
    const leader = await this.#lease.look();
    const now = Date.now();
    // Only counts time in which this Mac was really watching.
    const key = leader ? `${leader.id} ${leader.beat}` : "none";
    const watching = now - this.#seen.looked < this.#times.takeOverMs / 2;
    this.#seen = { key, since: watching && key === this.#seen.key ? this.#seen.since : now, looked: now };
    const quiet = now - this.#seen.since;

    const { standbys, term, ledBy } = rolesIn(database);
    if (standbys.includes(host) && now >= this.#restUntil) {
      const mine = leader?.host === host;
      const wait = leader && (mine || leader.next === host) ? 0 : leader?.released ? this.#times.releasedMs : this.#times.takeOverMs;
      if (quiet >= wait) return this.#takeOver(leader, term);
    }
    if (!standbys.includes(host) && !joined && ledBy) this.#say("this Mac may no longer run the hub. To change that, use /hub add in Discord");
    const at = leader && leader.host !== host && !leader.released ? leader.address : leader ? undefined : joined;
    if (at) this.#follow(hubUrl(at, this.#options.port));
  }

  async #takeOver(leader: Claim | undefined, term: number): Promise<void> {
    this.#following?.stop();
    this.#following = undefined;
    this.#confirmed = Date.now(); // Counted from before the claim, in case this Mac sleeps during it.
    const won = await this.#lease.claim(term, leader);
    if (!won) return this.#forget();
    const { host } = this.#options;
    this.#shared = true;
    this.#options.log?.(`this Mac now runs the hub${leader && leader.host !== host ? `, after ${leader.host}` : ""}`);
    try {
      await this.#activate(won);
    } catch (error) {
      this.#options.log?.(`could not start the hub: ${error instanceof Error ? error.message : "unknown error"}`);
      this.#restUntil = Date.now() + Math.min(this.#times.pauseMs, 100_000);
      return this.#lease.release();
    }
    if (this.#hub) await this.#lead(this.#hub);
    if (!leader || leader.host === host) return;
    this.#hub?.announce(
      leader.released
        ? `🔁 I now run on **${host}**. If you wrote something in the last few seconds, send it again.`
        : `🔁 I've taken over on **${host}**, because **${leader.host}** stopped responding. The last few seconds there may be missing. If I didn't answer something, send it again.`,
    );
  }

  async #activate(term: number): Promise<void> {
    this.#hub = await this.#options.startHub({ term, mayAct: this.#mayAct, onRoles: () => this.#wake() });
    this.#said = "";
  }

  #follow(url: string): void {
    if (this.#following?.url === url) return;
    this.#following?.stop();
    const { key, host, database, memory } = this.#options;
    let first = true;
    const following = {
      url,
      stop: follow({
        url,
        key,
        address: this.#address(),
        apply: (copy) => {
          if (this.#hub || this.#stopping) throw new Error("a hub is running here");
          applyCopy(copy, database, memory, host);
          if (first) this.#say("standing by, with a copy of the active hub's state");
          first = false;
        },
        onClose: (reason, detail) => {
          if (this.#following === following) this.#following = undefined;
          if (reason === "refused") {
            if (!this.#hub && !this.#stopping) forbid(database, host);
            this.#say(`waiting to be let in. In Discord, use: /hub add ${host}`);
          }
          else this.#say(`lost the active hub${detail ? `: ${detail}` : ""}`);
        },
      }),
    };
    this.#following = following;
  }
}
