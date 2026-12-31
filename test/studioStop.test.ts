// Studio playback always stops with the bar (spec 7.4, issue #352): a stop against a play still in flight, a stop
// Music.app did not take, and what the Studio bar sends when it closes or unloads. Fake bridge; nothing touches Music.app.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/server/db";
import { BridgeRefused, type Bridge, type PlayerState, type PlayResult } from "../src/server/studio/bridge";
import { DumpCache } from "../src/server/studio/dump";
import { Studio, type StudioOptions } from "../src/server/studio/service";
import { StudioLink } from "../src/web/studioLink";
import type { Config } from "../src/server/config";

const STOPPED: PlayerState = { state: "stopped", position: null, duration: null, persistentId: null };
const playing = (persistentId: string): PlayerState => ({ state: "playing", position: 0, duration: 100, persistentId });

/** Music.app that can be slow to play (`hold`) or stop answering (`refuse`). Commands run one at a time, as the child's do. */
class SlowBridge implements Bridge {
  s: PlayerState = STOPPED;
  refuse = false;
  log: string[] = [];
  private gate: Promise<void> = Promise.resolve();
  /** The next commands wait until the returned function is called. */
  hold(): () => void {
    let open!: () => void;
    this.gate = new Promise((r) => (open = r));
    return open;
  }
  private async run(cmd: string, f: () => void): Promise<PlayerState> {
    await this.gate;
    if (this.refuse) throw new BridgeRefused("no answer");
    if (cmd) this.log.push(cmd);
    f();
    return { ...this.s };
  }
  state() {
    return this.run("", () => {});
  }
  async play(id: string): Promise<PlayResult> {
    return { found: true, ...(await this.run(`play ${id}`, () => (this.s = playing(id)))) };
  }
  pause() {
    return this.run("pause", () => {});
  }
  resume() {
    return this.run("resume", () => {});
  }
  seek() {
    return this.run("seek", () => {});
  }
  stop() {
    return this.run("stop", () => (this.s = STOPPED));
  }
  close() {}
}

const dir = mkdtempSync(join(tmpdir(), "tuva-studio-stop-"));
const made: Studio[] = [];
function make(opts: StudioOptions = {}) {
  const db = openDb(":memory:", join(import.meta.dir, "..", "migrations"));
  db.exec("INSERT INTO archive_song (id, name, slug) VALUES ('s', 'One', 'one')");
  db.exec("INSERT INTO studio_track (id, song_id, persistent_id, suggested, added_at) VALUES (1, 's', 'A', 0, 'x'), (2, 's', 'B', 0, 'x')");
  const bridge = new SlowBridge();
  const studio = new Studio(db, {} as Config, { bridge, dump: new DumpCache(join(dir, "dump.json"), async () => []), autoPoll: false, graceMs: 0, ...opts });
  made.push(studio);
  return { studio, bridge };
}
afterEach(() => {
  for (const s of made.splice(0)) s.shutdown();
});
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

describe("a stop wins over a play in flight", () => {
  test("stop before the first play has answered", async () => {
    const { studio, bridge } = make();
    const open = bridge.hold();
    const play = studio.play(1, "bar");
    await Bun.sleep(1);
    const stop = studio.stop();
    open();
    await Promise.all([play, stop]);
    expect(bridge.s.state).toBe("stopped");
    expect(studio.state().active).toBe(false);
  });

  test("stop during a change of track", async () => {
    const { studio, bridge } = make();
    await studio.play(1, "bar");
    const open = bridge.hold();
    const play = studio.play(2, "bar");
    await Bun.sleep(1);
    const stop = studio.stop();
    open();
    await Promise.all([play, stop]);
    expect(bridge.s.state).toBe("stopped");
    expect(studio.state().active).toBe(false);
  });

  test("Studio opened again at once: the old stop does not kill the new play", async () => {
    const { studio, bridge } = make();
    const open = bridge.hold();
    const all = [studio.play(1, "old"), studio.stop(), studio.play(2, "new")];
    open();
    await Promise.all(all);
    expect(bridge.s).toEqual(playing("B"));
    expect(studio.state()).toMatchObject({ active: true, persistentId: "B" });
  });
});

describe("a page unloading", () => {
  test("stops its own bar's track, in flight or playing", async () => {
    const { studio, bridge } = make();
    const open = bridge.hold();
    const all = [studio.play(1, "tab1"), studio.stop("tab1")];
    open();
    await Promise.all(all);
    expect(bridge.s.state).toBe("stopped");
  });

  test("leaves another tab's session alone", async () => {
    const { studio, bridge } = make();
    await studio.play(1, "tab1");
    await studio.stop("tab2");
    expect(bridge.s).toEqual(playing("A"));
    expect(studio.state().active).toBe(true);
  });
});

describe("a stop Music.app did not take", () => {
  test("is retried until Music.app answers, then stops the track", async () => {
    const { studio, bridge } = make();
    await studio.play(1);
    bridge.refuse = true;
    expect((await studio.stop()).ok).toBe(false);
    await studio.retryStop();
    bridge.refuse = false;
    await studio.retryStop();
    expect(bridge.s.state).toBe("stopped");
  });

  test("a play that got no answer and starts later is stopped", async () => {
    const { studio, bridge } = make({ graceMs: 60_000 });
    bridge.refuse = true;
    await studio.play(1);
    bridge.refuse = false;
    await studio.retryStop(); // nothing yet: within the grace the stop stays owed
    bridge.s = playing("A");
    await studio.retryStop();
    expect(bridge.s.state).toBe("stopped");
  });

  test("never stops the user's own music, and is then dropped", async () => {
    const { studio, bridge } = make();
    await studio.play(1);
    bridge.refuse = true;
    await studio.stop();
    bridge.refuse = false;
    bridge.s = playing("MINE");
    await studio.retryStop();
    bridge.s = playing("A"); // later, by the user's own hand
    await studio.retryStop();
    expect(bridge.log).not.toContain("stop");
  });

  test("is given up after retryForMs", async () => {
    const { studio, bridge } = make({ retryForMs: 0 });
    await studio.play(1);
    bridge.refuse = true;
    await studio.stop();
    await studio.retryStop();
    bridge.refuse = false;
    await studio.retryStop();
    expect(bridge.s).toEqual(playing("A"));
  });

  test("a new play takes its place", async () => {
    const { studio, bridge } = make();
    await studio.play(1);
    bridge.refuse = true;
    await studio.stop();
    bridge.refuse = false;
    await studio.play(2);
    await studio.retryStop();
    expect(bridge.s).toEqual(playing("B"));
  });

  test("retries on its own timer", async () => {
    const { studio, bridge } = make({ autoPoll: true, pollMs: 60_000, retryMs: 5 });
    await studio.play(1);
    bridge.refuse = true;
    await studio.stop();
    bridge.refuse = false;
    for (let i = 0; i < 200 && bridge.s.state !== "stopped"; i++) await Bun.sleep(5);
    expect(bridge.s.state).toBe("stopped");
  });
});

describe("what the Studio bar sends", () => {
  const link = () => {
    const sent: (string | undefined)[] = [];
    return { sent, l: new StudioLink(async (owner) => void sent.push(owner)) };
  };

  test("closing stops as soon as a play was asked for, answered or not, and only once", () => {
    const { l, sent } = link();
    l.playing();
    l.close();
    l.leave(); // the unmount that follows
    expect(sent).toEqual([undefined]);
    expect(l.playing()).toBe(false);
  });

  test("an unload or unmount names its own bar", () => {
    const { l, sent } = link();
    l.playing();
    l.leave();
    expect(sent).toEqual([l.owner]);
  });

  test("a bar that never played sends nothing", () => {
    const { l, sent } = link();
    l.close();
    expect(sent).toEqual([]);
  });
});
