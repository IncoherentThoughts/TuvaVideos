import { createHandler, type Services } from "./api";
import { TvServer } from "./tv";
import { cliRunner, TailscaleCheck, tailscaleCli } from "./tailscale";
import { HomeServer } from "./homeServer";
import { localIdentities } from "./homeVideos";
import { LiveStreams } from "./live/streams";
import { defaultLoginAgent, ServeOnLaunch } from "./serveOnLaunch";
import { judgeStaleCopies } from "./tvJudge";
import { judgeBrowserCopies } from "./browserJudge";
import { DEFAULT_TV_PORT, type Config } from "./config";
import { checkpoint, openDb } from "./db";
import { FallbackQueue } from "./fallback";
import { KeyframeIndex } from "./keyframes";
import { initLog, log } from "./log";
import { dropNoopShelved } from "./reconcile";
import { Roots } from "./roots";
import { Studio, type StudioOptions } from "./studio/service";
import { Scanner } from "./scan";
import { rebuildSearchIndex } from "./search";
import { Thumbnails } from "./thumbs";
import { TvBundle, WebBundle } from "./web";

export interface App extends Services {
  server: ReturnType<typeof Bun.serve>;
  live: LiveStreams;
  stop(): Promise<void>;
  /** The second Ctrl-C: kill every ffmpeg/ffprobe child at once, without waiting (audit PLAY-6). */
  kill(): void;
}

/**
 * Startup order (spec 9): migrations -> Root availability -> Music.app playerState() read (launch.ts, via
 * `app.studio.probe()`) -> caller opens the tab. No scan and no Thumbnail pass at startup (they cost ffmpeg CPU while
 * the first Video plays): the Rescan button starts them, and a Root mounted later is scanned when it appears.
 */
export async function startApp(cfg: Config, opts: { studio?: StudioOptions; quit?: () => void } = {}): Promise<App> {
  initLog(cfg.logPath);
  log(`TuvaVideos starting, data dir ${cfg.dataDir}${cfg.passive ? " (passive: no remount scan)" : ""}`);
  const db = openDb(cfg.dbPath, cfg.migrationsDir);

  const roots = new Roots(db, cfg);
  roots.seed();
  const fallback = new FallbackQueue(db, cfg, (id) => roots.isAvailable(id));
  // the browser profile's verdicts first (audit PLAY-8): a Fallback made under an older rule is then swept
  const browser = judgeBrowserCopies(db);
  if (browser.changed) log(`browser profile: ${browser.changed} of ${browser.judged} Copies judged differently`);
  await fallback.verifyFiles();
  const thumbs = new Thumbnails(db, cfg, roots, () => fallback.playJobRunning());
  const scanner = new Scanner(db, cfg, roots, () => {
    fallback.enqueueScanJobs();
    thumbs.adoptSeed();
    thumbs.kick(true);
    keyframes.indexAhead(); // a scan may have added Copies (spec 4.1)
  });
  const live = new LiveStreams({ db, roots, ffmpeg: cfg.ffmpeg }); // home-server-spec 7: off with the Library Server, gone at exit
  // background indexing waits while a Live stream encodes (spec 4.1)
  const keyframes: KeyframeIndex = new KeyframeIndex(db, cfg, (id) => roots.isAvailable(id), () => live.streams().length > 0);
  // remount only: the Roots found at startup are not scanned (spec 3.2, 9); a passive server (a test preview on
  // the real library) scans only on an explicit Rescan
  let started = false;
  roots.onBecameAvailable((r) => {
    if (started && !cfg.passive) scanner.request(r.id);
  });

  // The TV Playback profile result per Copy, from the stored ffprobe facts (no re-probe): fills the column after its
  // migration and re-judges rows made under an older profile version (tv-spec 3.1).
  const judged = judgeStaleCopies(db);
  if (judged) log(`TV profile: judged ${judged} Copies`);
  // #218: Shelved Artists rows shelved by id alone whose names match the Video's Artists now tell the person nothing
  const noop = dropNoopShelved(db);
  if (noop) log(`Shelved edits: dropped ${noop} Artists rows that match the Shared Artists`);

  const web = new WebBundle(cfg);
  await web.build();
  const tvBundle = new TvBundle(cfg);
  await tvBundle.build();
  const idx = rebuildSearchIndex(db); // the index is also rebuilt after every scan
  log(`search index: ${idx.total} rows (${idx.video} video, ${idx.chapter} chapter, ${idx.artist} artist, ${idx.song} song, ${idx.lyric} lyric) in ${idx.ms} ms`);

  const studio = new Studio(db, cfg, opts.studio); // the osascript child starts on first use, never here
  // off at every launch: only POST /api/tv/on binds the port; Tailscale devices of this Mac's own user are approved on sight
  // (`TUVA_TAILSCALE`, a stub CLI, with TUVA_TV_LOOPBACK=1 also checks this Mac's own addresses: smoke runs only)
  // home-server-spec §4.1: the stored Home Server setting (`TUVA_HOME_SERVER` overrides it, for tests and smoke runs)
  const home = new HomeServer({ db, defaultPort: DEFAULT_TV_PORT, localIdentities: () => localIdentities(db) });
  const tv = new TvServer({ cfg, db, roots, home: () => home.self, tailscale: new TailscaleCheck(cliRunner(tailscaleCli())), tailscaleOwn: !!process.env.TUVA_TAILSCALE });
  const services: Services = { cfg, db, roots, scanner, fallback, thumbs, keyframes, studio, web, tv, startedAt: Date.now(), quit: opts.quit, homeServer: home.target, home };
  const handler = createHandler(services);
  tv.setHandler(handler);
  tv.setBundle(tvBundle);
  tv.setLive(live);
  services.live = live; // the desktop Player's quality pick (home-server-spec §7.1), the same two slots
  tv.onStop(() => live.stopAll());
  services.serveOnLaunch = new ServeOnLaunch({ db, tv, agent: defaultLoginAgent(cfg.dataDir), passive: cfg.passive });
  const server = Bun.serve({ port: cfg.port, hostname: "127.0.0.1", idleTimeout: 120, fetch: handler });
  log(`listening on http://localhost:${server.port}`);

  // Thumbnails already adopted from the seed cache are browsable before any Root answers.
  thumbs.adoptSeed();
  await roots.pollAll(); // availability only: nothing is scanned at startup
  started = true;
  if (!cfg.passive) keyframes.indexAhead(); // spec 4.1: every Copy on an Available Root, in the background, after the Roots answered
  roots.start(10_000);
  services.serveOnLaunch?.applyAtLaunch(); // Serve on launch: the Library Server is up before the first tab

  // The same object the handler reads (`quit` may be set later, e.g. by tests), not a copy.
  return Object.assign(services, {
    server,
    live,
    async stop() {
      // The jobs in flight are killed, not waited for: a Fallback, a keyframe index and a Thumbnail are all rebuilt
      // later. The port stays bound until they have stopped (audit PLAY-2).
      log("shutting down: stopping the ffmpeg jobs in flight");
      roots.stop();
      await services.downloads?.shutdown(); // yt-dlp killed, partials kept; the items wait for the next launch
      tv.stop();
      live.close(); // this Mac's own Player can still ask until the port closes
      services.serveOnLaunch?.stopAwake();
      studio.shutdown(); // kills the osascript child
      keyframes.shutdown();
      await Promise.race([Promise.all([fallback.shutdown(), thumbs.shutdown()]), new Promise((r) => setTimeout(r, 10_000))]);
      void server.stop();
      checkpoint(db);
      db.close();
      log("bye");
    },
    kill() {
      void services.downloads?.shutdown();
      fallback.kill();
      keyframes.shutdown();
      void thumbs.shutdown(); // kills its children synchronously
      studio.shutdown();
      live.close();
    },
  });
}
