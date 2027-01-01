import { render } from "preact";
import { Artists } from "./Artists";
import { Favorites } from "./Favorites";
import { Library } from "./Library";
import { LyricsPage } from "./LyricsPage";
import { Play } from "./Play";
import { SearchResults } from "./SearchResults";
import { Songs } from "./Songs";
import { TopBar } from "./TopBar";
import { VideoMenu } from "./VideoMenu";
import { loadArtists, loadVideos, useReloadAfterSync, useStore } from "./data";
import { installKeys } from "./keys";
import { matchRoute, useLocation } from "./router";
import { applyThemeFromUrl } from "./theme";
import { startSession } from "./session";
import { EndedBanner } from "./Account";
import { SchemaBanner } from "./SchemaBanner";
import { ConflictNotice, DeletedMatchNotice } from "./ConflictNotice";
import { ShareQuestion } from "./ShareQuestion";
import { RowPromptHost } from "./ProposedRows";
import { EditsView, ShelvedDrawer, UndoToastView } from "./History";
import { DownloadDialogHost } from "./downloader/DownloadDialog";
import { ResumeBar } from "./downloader/ResumeBar";
import { TvToast } from "./sendToTv";

function App() {
  const loc = useLocation();
  const route = matchRoute(loc);
  const { error } = useStore();
  useReloadAfterSync();
  return (
    <>
      <TopBar route={route} />
      <VideoMenu />
      <main>
        <EndedBanner />
        <ResumeBar />
        <SchemaBanner />
        <ConflictNotice />
        <DeletedMatchNotice />
        <ShareQuestion />
        <RowPromptHost />
        {error && <div class="empty-state">Server problem: {error}</div>}
        {route.name === "library" && <Library search={loc.search} />}
        {route.name === "favorites" && <Favorites search={loc.search} />}
        {route.name === "artists" && <Artists search={loc.search} />}
        {route.name === "songs" && <Songs search={loc.search} />}
        {route.name === "edits" && <EditsView />}
        {route.name === "search" && <SearchResults q={route.q} sort={route.sort} />}
        {route.name === "play" && <Play videoId={route.videoId} t={route.t} lyrics={route.lyrics} lyricsVersion={route.lyricsVersion} entry={route.entry} />}
        {route.name === "lyrics" && <LyricsPage key={route.songId} songId={route.songId} />}
        {route.name === "notfound" && <div class="empty-state">No such page.</div>}
      </main>
      <ShelvedDrawer />
      <UndoToastView />
      <TvToast />
      <DownloadDialogHost />
    </>
  );
}

applyThemeFromUrl();
installKeys();
void loadVideos();
void loadArtists();
// The session layer (sharing-spec §5.3): the record at once, then supabase-js; the chip and dialog (#131) use useSession().
void startSession();
render(<App />, document.getElementById("app")!);
