# TuvaVideos

A single-user local player for a personal library of Tuvan music videos, browsed in the browser and enriched with artists, chapters, studio tracks and lyrics from the Tuvan Lyrics Archive, whose link data it shares with other Members. This glossary fixes the words the project uses for its own concepts; it is not a spec.

## Language

### The library

**Video**:
One piece of footage the library knows about, identified by its YouTube id when it has one and by a content hash otherwise. A Video downloaded from Instagram or Rutube also records the post's shortcode or the Rutube id: not its identity, but a new file carrying one the library already knows becomes another Copy of that Video. Carries a title, a Type, Artists, Chapters, Links and a Favorite flag. Never identified by its path.
_Avoid_: file, clip, media, item

**Copy**:
One file on disk holding a Video, inside exactly one Root. A Video has one or more Copies; two Copies of the same Video may differ in quality.
_Avoid_: file, path, location, duplicate

**Root**:
A directory the library scans for Copies, chosen in the app on first launch (a path field; the control center edits it later) and optional for a Member, who may browse the Shared grid with none. A Root is either **local** (always present, on the laptop) or **external** (on a drive that may be unmounted). No Root is built into the app.
_Avoid_: folder, source, library path, mount

**Available (a Video)**:
Having at least one Copy whose Root is currently mounted. An unavailable Video can be browsed, its Thumbnails viewed and its metadata edited, but not played.
_Avoid_: online, playable, present, offline (for the negative use "unavailable")

**Thumbnail**:
The locally cached poster frame and scrub strip for a Video, generated once and kept so the library can be browsed while every Copy is unavailable.
_Avoid_: preview, poster (when the pair is meant), sprite

**Type (of a Video)**:
One of a fixed set — song, concert, interview, other — describing what the footage is. A concert is footage that holds several songs worth of Chapters.
_Avoid_: category, kind, genre, tag

**Favorite**:
A Video or a Chapter the user has starred. Filterable and searchable; listed in the order they were starred. Follows the user across their own machines through the Home Server, like the Resume position; never Shared with other Members.
_Avoid_: star (the gesture), like, bookmark, pin

**Missing (a Copy)**:
A Copy whose Root is mounted but whose file is no longer there. Kept, not deleted, so it revives if the file returns. A Copy on an unmounted Root is not missing, only unavailable.
_Avoid_: deleted, gone, orphaned, stale

**Resume position**:
The timestamp the user last left a Video at; playback reopens there without asking. One per Video, shared by every player (the browser and the TV app) and, through the Home Server, by every machine of the user's own, the newest one winning. A position within the last 30 seconds counts as finished and reopens at the start.
_Avoid_: progress, watch position, bookmark

**Preferred Copy**:
The Copy the selection rule picks when a Video is played: local Root first, then one that plays as-is under the Playback profile of the player in use, then larger resolution, then smaller size. The user may switch Copies for one play; the choice is never remembered.
_Avoid_: best copy, default copy, pinned copy, copy to play

**Fallback (of a Copy)**:
The one-time cached remux or audio transcode played instead of the Copy's own file when the player's Playback profile cannot play it as-is. Made for the browser only, at scan time when possible, otherwise on first play while the Player shows it preparing. At most one per Copy; the TV app plays it when its own Playback profile allows.
_Avoid_: remux (the act), transcode (the act), converted file, pipe

**Playback profile**:
The containers, codecs and limits one player (the browser, or the TV app) plays as-is. Each Copy is judged against each Playback profile once, at scan time, and judged again when the profile changes.
_Avoid_: device profile, client profile, capabilities, codec support

**Live stream**:
A stream the server makes on the fly while a player plays a Copy at a quality the user picked below Original, or a Copy that neither the Copy itself nor its Fallback suits: the video copied untouched or re-encoded, the audio copied or converted. Leaves nothing cached; at most two at a time on one server.
_Avoid_: Live remux (the former name, before it could re-encode), transcode, pipe, live Fallback, on-the-fly conversion

### Enrichment

**Chapter**:
A start time and a title inside a Video, optionally pointing at a Song and a Version (and through the Song, its Studio tracks). The unit the player jumps between in a concert.
_Avoid_: marker, segment, timestamp, cue

**Suggested (a chapter, song, type or Studio track)**:
Created by an automatic source (a YouTube comment or description, an archive Performance, the Song matcher, the Studio matcher) rather than the user, and not yet confirmed. Behaves like a confirmed one until rejected. Every Suggested thing remembers its source.
_Avoid_: auto, pending, unverified, draft

**YouTube info**:
The description, top comments and metadata fetched once for a Video's YouTube id by the offline-breaking script and kept as a file, so Chapters can be suggested and re-suggested without the network.
_Avoid_: info json, metadata dump, scrape

**Song matcher**:
The step that attaches a Song (an archive Song or a Proposed one) to a Chapter or Video from its title, preferring the Songs the Video's id already links to through Performances, and tolerating spelling and script differences. Its result is always Suggested.
_Avoid_: title matcher, fuzzy match, auto-link

**Latin title**:
The Latin-script form of a Cyrillic title on a Video, Chapter or Local Artist, used so the library can be searched from a Latin keyboard. Generated once, editable afterwards, empty when the title is already Latin. Uses the archive's spelling where the archive has one, otherwise the project's transliteration table.
_Avoid_: transliteration (the act), romanized title, english title (the archive's English name is a translation, not a transliteration)

### Playback

**Player**:
The in-browser video surface and its mpv-style keyboard bindings. Captures keys only while focused.
_Avoid_: viewer, video element, mpv (which is the reference, not the thing)

**Playback session**:
What keeps a Video playing in a Player, the same on the desktop and the TV: which Copy plays and from where, moving on to the next Copy when one is lost or will not play, retrying while a server cannot be reached, a Live stream and its quality, the playing Copy's Keyframe index, and writing the Resume position. The Player is what is seen and pressed; the Playback session is what plays. A Playlist is not part of it: the Playlist decides which Video or Entry comes next, the Playback session plays it.
_Avoid_: engine, controller, playback controller, session (bare: that is a Member's sign-in)

**Keyframe seek**:
A seek that lands on the playing Copy's nearest keyframe (from its Keyframe index) so the browser decodes one frame; what the timeline bar and the plain arrow keys do. The opposite is an exact seek (Shift-arrows, frame step, Chapters, Resume).
_Avoid_: fast seek, coarse seek, snap (as the noun)

**Keyframe index**:
The list of a Copy's keyframe timestamps, read once from the file's packets and stored on the Copy; made when the Copy first plays or ahead of time by the index command.
_Avoid_: seek table, cue index, GOP map

**Playing from**:
The ordered list of Videos the Player steps through with previous/next: the list the Video was opened from (grid as filtered and sorted, Favorites, search results), or library order when opened by URL. A Video opened this way loops itself when it ends. Not a Playlist until a shuffle starts one.
_Avoid_: queue, playlist (for the plain list), context

**Playlist**:
The list of Entries the Player plays through on its own, started by a shuffle button on a list page (the grid as filtered, Favorites, search results) or by the shuffle control on a playing Video (then it is the whole library). Has a Play order and a Repeat mode, shown in the Playlist panel. Ends when a Video outside it is opened or another shuffle starts; hiding the panel does not end it. Survives a reload in the same tab. Playing inside a Playlist never writes a Resume position.
_Avoid_: queue, shuffle (as the noun), session, Playing from (which it is built from)

**Entry (of a Playlist)**:
One item in a Playlist: a Video, or a Chapter of a Video (from a Favorite Chapter), which plays from the Chapter's start to the next Chapter's start. Seeking past that end turns the Entry into a Video Entry for the rest of the Video. An Entry whose Video is unavailable stays in the Playlist, greyed, and is skipped.
_Avoid_: item, track, row

**Play order**:
Whether a Playlist's upcoming Entries run **shuffled** (a random permutation, reshuffled when turned on again or when Repeat wraps the list) or **sequential** (the source list's order from the current Entry on). Played Entries keep the order they were played in.
_Avoid_: shuffle mode, random mode, order (bare)

**Repeat**:
What a Playlist does when an Entry ends: **off** (advance; stop at the end of the list), **list** (advance; wrap at the end), or **one** (play the same Entry again). Starts off for a Playlist; a Video that is only Playing from behaves as repeat one.
_Avoid_: loop (that is the A-B loop), cycle, replay

**Played (an Entry)**:
An Entry the current Playlist has already finished or skipped past; hidden in the panel unless shown.
_Avoid_: history, watched, done

**Studio track**:
A Music.app track, held by its persistent id, that the Player can play for a Song. Either the match found for one of the Song's archive Tracks (at most one per archive Track; Suggested when found automatically, confirmed when picked by hand) or a Local Studio track. Every Video and Chapter of the Song shows all of them.
_Avoid_: match, Music.app link, linked track, studio recording

**Local Studio track**:
A Studio track attached to a Song directly, without an archive Track behind it, because the archive lists no such Track. Never Shared; absorbed into a match if a later Sync brings an archive Track with the same recording.
_Avoid_: custom track, manual track, extra track

**Audio settings**:
What the Player does to a Video's sound: channel routing, balance, per-channel volume, clean up (cutoffs, notches, denoise), equalizer, preamp and leveler. Per Video, persisted, applied whenever the Video plays. Edited in the Audio panel.
_Avoid_: audio fix, effects, filters, mix (the recording's own mix is what these correct)

**Clean up**:
The Audio settings that remove what the recording picked up rather than shape what it kept: the Rumble and Hiss cutoffs, up to three Notches, and the Denoise.
_Avoid_: filters, restoration, repair

**Notch**:
A narrow cut at one frequency, for a tone that sits over a recording (hum, a whine, a feedback ring). Placed on the spectrum, by Find tone, or by Auto. With harmonics, it also cuts twice and three times its frequency.
_Avoid_: band-stop, EQ cut, hum filter

**Auto (Audio)**:
The wand in the Audio panel: measures the Copy (decoded whole, or sampled at five places) and sets the Audio settings to suit it, with a report of what it heard and did.
_Avoid_: auto-EQ, normalize, magic, analysis mode

**Audio preset**:
A named set of the seven equalizer band gains, shared across Videos. Built-in ones ship with the app; custom ones are the user's and can be overwritten or deleted.
_Avoid_: EQ profile, curve, setting

**Studio playback**:
Playing a Studio track in Music.app, driven from the browser (play, pause, seek, loop), with the Video paused meanwhile.
_Avoid_: Apple Music mode, audio mode, track preview

### TV

**TV app**:
The app installed on the Samsung TV for browsing and watching the library with the remote. Read-only: no editing, Studio playback, Rescan or screenshots.
_Avoid_: TV client, Tizen app, TV version

**Library Server**:
The network listener of the app on any Mac, serving that Mac's library and Copies to Approved devices, at home or over Tailscale. Runs alongside the localhost app over the same library; the localhost app is unchanged. Off at launch unless the Mac is set to serve on launch.
_Avoid_: TV Server (the former name, before Macs could connect), LAN mode, remote server, second server

**Send to TV**:
Playing a Video right now on a Connected TV, asked for from a Mac's browser. It starts at the Resume position, or at a given start, and takes over whatever the TV was showing.
_Avoid_: cast, AirPlay, push, remote play

**Connected TV**:
An Approved device that is a TV, with the TV app open in front and its library loaded, on this Mac's Library Server or the Home Server's. Only a Connected TV can be sent a Video.
_Avoid_: online TV, active TV, paired TV

**Home Server**:
The one Mac whose Library Server the user's other machines stream from (the Mac mini with the library's drive), and the place their Resume positions and Favorites are kept. A TV may use any Library Server; the user's other Macs use only the Home Server. Reached by its Tailscale name, set once on each machine.
_Avoid_: NAS, main Mac, primary, the server (ambiguous with any Library Server)

**Approved device**:
A TV or Mac allowed to use a Library Server: a device signed in to the user's own Tailscale account is approved on sight, and any other (a TV on the home network) once the user clicks Allow on any machine already approved. Remembered across launches until removed; only Approved devices get anything beyond the health check.
_Avoid_: Approved TV (the former name), paired device, trusted client, whitelisted IP

### Sharing

Terms settled while charting the sharing map (2026-10-16), in force since the cutover (#121). They replace the retired Mirror (ADR-0009). Local Song, Local Version and Local Artist survive with a narrower meaning, defined below.

**Shared (data)**:
The link data every Member sees and Video Editors maintain in the archive's database: a Video's identity, title, Type, Song and Version pointers, Artists and Chapters, plus the Proposed Songs, Versions and Artists added from here, and a Video's Reference size. Never the files, Copies, Roots, Thumbnails, Audio settings, Resume positions, Favorites or Studio tracks, which stay on each machine.
_Avoid_: synced, cloud, remote, mirror (which is the retired read-only copy)

**Standalone**:
Using the app with no Member session on this machine (no session at all, or an account without the grant). Everything is local and nothing leaves the machine; the Shared data it holds is whatever the last Sync left, read-only, and nothing at all on a machine that never signed in.
_Avoid_: offline (which is a Member without a connection), signed out (as the noun), guest, anonymous mode, local mode

**Member**:
A person signed in with a Tuvan Lyrics Archive account that has been granted access to the video library, set only in the archive's database console and never from either app. Reads the Shared data and browses it with their own Copies, Favorites and Resume positions; cannot change it. The grant is independent of the archive's own roles: an archive moderator with no grant is not a Member, and a Member need hold no archive role at all.
_Avoid_: user, viewer, reader, standard account, authenticated user (an archive account alone)

**Video Editor**:
A Member whose grant also allows changing the Shared data, set only in the archive's database console and never from either app. A scan by a Video Editor adds unknown Videos to the Shared data for everyone. Holds no permission on the lyrics website by virtue of the grant.
_Avoid_: editor (ambiguous with the archive's roles), admin, moderator, maintainer

**Unshared (a Video)**:
A Video a Member who is not a Video Editor scanned in that the Shared data does not know. Playable and taggable on that machine only; invisible to everyone else.
_Avoid_: private, local video, pending, draft

**Proposed (a Song, Version or Artist)**:
A Song, Version or Artist a Video Editor added to the Shared data that the archive does not yet hold. Marked as Proposed wherever its name appears in the app, pointable by Videos and Chapters like any archive row, editable by every Video Editor, and never visible on the lyrics website. Becomes an archive row only when someone who is both an archive moderator and a Video Editor elevates it.
_Avoid_: unverified (the retired name), local, draft, pending, staged

**Local (a Song, Version or Artist)**:
A Song, Version or Artist created on this machine (from a "local" create row, the Songs tab or the Lyrics drawer) that is neither an archive row nor Proposed. Never Shared and never sent: only Unshared Videos and their Chapters may point at it, and it stays editable by whoever uses the machine. Marked "local" wherever its name appears. When a Video Editor shares a Video pointing at it, it becomes a Proposed row (or the matching archive or Proposed row, when one already exists) in the same step; a Shared Video is never pointed at it, and such a write is refused.
_Avoid_: private, custom, unverified, mirror

**Elevate (a Proposed row)**:
Move a Proposed Song, Version or Artist into the archive's own tables, keeping its id and repointing every Video and Chapter in the same step. Done by an archive moderator who is also a Video Editor; the new archive row starts hidden and Exposed.
_Avoid_: promote (the retired name), publish, verify, approve

**Exposed (a hidden Song)**:
A hidden archive Song that the archive's admin has made readable to Members inside the video library, lyrics included, without changing who may read it on the lyrics website. The only hidden content a Member ever sees.
_Avoid_: shared song, unlocked, published, synced

**Repoint (Artist links)**:
Move every Video's link from one Artist to another across the Shared data, logged per Video and undoable. Deletes nothing in the archive; replaces what the app used to call merging.
_Avoid_: merge (which deleted the source), alias, redirect

**Sync**:
Refreshing this machine's local copy of the Shared data from the archive. Runs when a sign-in completes, at launch while signed in, after a Video Editor's own write, from a button, and on window focus when the last Sync is older than ten minutes; never on a timer. The local copy outlives sign-out, read-only.
_Avoid_: refresh, pull, download, cache (the copy, not the act)

**Session record**:
The companion's token-free note of who this machine is signed in as and what they may do: user id, email, display name, avatar, grant level, archive role and when it was last verified. Written at each Sync, read by the chip, every tab and the Library Server, and cleared only by Sign out, a dead session or a cancelled sign-in. The machine fact behind the modes; it grants nothing on its own, since the browser's session is what carries the token.
_Avoid_: profile, login, account cache, token, session (the browser's, which it is not)

**Local copy**:
Every Shared table as it sits in this machine's `library.db`: the archive's Songs, Versions, Artists, performances, tracks and albums, and the video-side tables, filled by Sync and by a Video Editor's own writes. Outlives sign-out, read-only.
_Avoid_: cache, mirror, snapshot, replica

**Unmounted (a Video)**:
A Video whose Copies all sit on a Root that is not mounted right now. Shown greyed with the drive mark; the Player waits and resumes when the Root returns.
_Avoid_: offline, disconnected, unavailable (which also covered the next term)

**Not on this machine (a Video)**:
A Video with no Copy here at all, or only Copies that have vanished or were trashed, and none on the Home Server either (or the Home Server cannot be reached). Shown greyed with the download mark; opening it gives the source link and says the content must be downloaded to play. Playable again as soon as a scan finds a Copy.
_Avoid_: missing, remote, unavailable, no copy

**On the Home Server (a Video)**:
A Video with no usable Copy on this machine but at least one on the Home Server, while it can be reached. Shown with the server mark, not greyed; plays by streaming from the Home Server, and can be Downloaded to this machine from it. A Video only the Home Server knows (never Shared) shows the Home Server's titles and tags, read-only here.
_Avoid_: remote, streamed, cloud, online

**Shelved (edits)**:
The title, Type, Song and Version pointers, Artists and Chapters a Video carried on this machine before sign-in reconciliation replaced them with the Shared row. Kept locally, read-only, never synced; shown in a drawer on the Video, copyable back into the Shared data by a Video Editor as an ordinary edit, and clearable by hand. Made only by reconciliation.
_Avoid_: backup, history, old tags, overlay, local edits

### Downloading

**Download (a Video)**:
Fetching a Video's file from its source (YouTube, Instagram or Rutube), or from the Home Server, onto this machine, named so a scan makes it a Copy. From a source, only a Video with a source id can be downloaded; from the Home Server, any Video On the Home Server can, kept at the path it has there. Never the act of Sync, which moves link data and posters, not Video files.
_Avoid_: sync, import, fetch, pull, install

**Download queue**:
This machine's one ordered list of Videos waiting to be Downloaded or being Downloaded, fed by Download jobs and by a card's download button (which goes to the front). Run by the app, not the tab: closing the tab loses nothing, and what a quit or crash left is offered for resuming at the next launch.
_Avoid_: download list, backlog, batch

**Download job**:
The Videos one Confirm in the download dialog put on the Download queue, with the destination and quality chosen for them. Its progress, live yt-dlp log and Failure report belong to it; a single card's download is a job of one.
_Avoid_: batch, run, task, bulk install

**Reference size (of a Video)**:
The file size, duration and height of one Video Editor's Copy of a Video (the one closest to 1080p without going over, else the largest), kept in the Shared data only so a Download can be estimated. Filled once by the first Video Editor's scan that holds a Copy, never overwritten; not a claim about what a Download will weigh.
_Avoid_: file size, video size, copy size, download size

**Failure report**:
The list of a Download job's Videos that did not Download, one line each with title, source link and reason, savable as a text file and retryable.
_Avoid_: error log, failed list
