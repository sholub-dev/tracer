import { type ComponentType, type CSSProperties, Suspense, useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Shell } from "./components/layout/Shell";
import { AppSidebar, type Page } from "./components/layout/Sidebar";
import { AlertToaster } from "./components/layout/AlertBanner";
import { FiringConfirms } from "./components/layout/FiringConfirm";
import { Toaster } from "@/components/ui/sonner";
import { CopyFromComputerDialog } from "@/components/settings/CopyFromComputerDialog";
import { AppUpdateOffer } from "./components/layout/AppUpdateOffer";
import { IS_IOS } from "./lib/platform";
import { useRpc } from "./lib/trpc";
import { preloadMarkdown } from "./lib/markdown";
import { navigate } from "./lib/hooks";
import { TooltipProvider } from "@/components/ui/tooltip";

// Showing a Suspense fallback for a route import can hold a ready page for another 300 ms.
function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>) {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  const fetchPage = () => pending ??= load().then(page => loaded = page).finally(() => { pending = undefined; });
  function LoadedPage(props: P) {
    const [Component, setComponent] = useState(() => loaded);
    useEffect(() => {
      if (Component) return;
      let active = true;
      void fetchPage().then(page => {
        if (active) setComponent(() => page);
      }, error => {
        if (active) setComponent(() => { throw error; });
      });
      return () => { active = false; };
    }, [Component]);
    return Component ? <Component {...props} /> : <PageFallback />;
  }
  return Object.assign(LoadedPage, { preload: () => { if (!loaded) void fetchPage().catch(() => {}); } });
}

const Debug = lazyPage(() => import("./pages/Debug").then((m) => m.Debug));
const Settings = lazyPage(() => import("./pages/Settings").then((m) => m.Settings));
const Monitors = lazyPage(() => import("./pages/Monitors").then((m) => m.Monitors));

const validPages = new Set<string>(["debug", "settings", "monitors"]);

interface RouteState {
  page: Page;
  sessionId: string | null;
  builderSessionId: string | null;
}

function getRouteFromPath(): RouteState {
  const segments = window.location.pathname.replace(/^\/+/, "").split("/");
  const page = segments[0] && validPages.has(segments[0]) ? (segments[0] as Page) : "debug";
  const sessionId = page === "debug" && segments[1] ? segments[1] : null;
  const builderSessionId = page === "monitors" && segments[1] === "chat" && segments[2] ? segments[2] : null;
  return { page, sessionId, builderSessionId };
}

// useSyncExternalStore needs the same object for the same URL, or it re-renders forever.
let cachedPath = "";
let cachedRoute: RouteState = getRouteFromPath();

function getRouteSnapshot(): RouteState {
  const path = window.location.pathname;
  if (path !== cachedPath) {
    cachedPath = path;
    cachedRoute = getRouteFromPath();
  }
  return cachedRoute;
}

const routes = { debug: Debug, settings: Settings, monitors: Monitors };
routes[cachedRoute.page].preload();
if (cachedRoute.sessionId || cachedRoute.builderSessionId) void preloadMarkdown();

function subscribe(cb: () => void) {
  window.addEventListener("popstate", cb);
  return () => window.removeEventListener("popstate", cb);
}

const PageFallback = () => (
  <div role="status" aria-label="Loading" className="flex h-full items-center justify-center">
    <Loader2 className="size-5 animate-spin text-muted-foreground" />
  </div>
);

export function App() {
  const {
    page: currentPage,
    sessionId: currentSessionId,
    builderSessionId: currentBuilderSessionId,
  } = useSyncExternalStore(subscribe, getRouteSnapshot);

  const [newSessionId, setNewSessionId] = useState<string | null>(null);
  const utils = useRpc();
  useEffect(() => {
    const id = currentBuilderSessionId ?? currentSessionId;
    if (!id || id === newSessionId) return;
    void preloadMarkdown();
    void utils.cache.fetchQuery(utils.trpc.sessions.get.queryOptions({ id, latest: true })).then((data) => {
      if (data?.messagesJson.includes('"beginTimeSeconds"')) void import("./components/charts/ChartView");
    }).catch(() => {});
  }, [currentBuilderSessionId, currentSessionId, utils, newSessionId]);

  const goToPage = useCallback((page: Page) => {
    routes[page].preload();
    navigate(page === "debug" ? "/" : `/${page}`);
  }, []);

  const selectSession = useCallback((id: string) => {
    Debug.preload();
    navigate(`/debug/${id}`);
  }, []);

  // A brand-new chat skips loading a session that doesn't exist yet; any later visit loads it.
  const startNewSession = useCallback((replace = false) => {
    const id = crypto.randomUUID();
    setNewSessionId(id);
    navigate(`/debug/${id}`, replace);
  }, []);
  useEffect(() => {
    if (newSessionId && currentSessionId !== newSessionId) setNewSessionId(null);
  }, [currentSessionId, newSessionId]);

  // A bare /debug (or /) visit gets its id before paint, so Debug mounts once.
  const needsSessionId = currentPage === "debug" && !currentSessionId;
  useLayoutEffect(() => {
    if (needsSessionId) startNewSession(true);
  }, [needsSessionId, startNewSession]);

  const closeBuilderChat = useCallback(() => {
    navigate("/monitors");
  }, []);

  const openBuilderChat = useCallback((sessionId: string) => {
    navigate(`/monitors/chat/${sessionId}`);
  }, []);

  return (
    <TooltipProvider delayDuration={400}>
      <Shell
        sidebar={
          <AppSidebar
            currentPage={currentPage}
            onNavigate={goToPage}
            currentSessionId={currentSessionId}
            onSelectSession={selectSession}
            onNewSession={startNewSession}
          />
        }
      >
        <ErrorBoundary resetKey={window.location.pathname}>
          <Suspense fallback={<PageFallback />}>
            {currentPage === "debug" && currentSessionId && (
              <Debug key={currentSessionId} sessionId={currentSessionId} isNew={currentSessionId === newSessionId} onDeleted={() => startNewSession(true)} />
            )}
            {currentPage === "monitors" && (
              <Monitors
                builderSessionId={currentBuilderSessionId ?? undefined}
                onNavigate={selectSession}
                onOpenBuilder={openBuilderChat}
                onCloseBuilder={closeBuilderChat}
              />
            )}
            {currentPage === "settings" && <Settings />}
          </Suspense>
        </ErrorBoundary>
      </Shell>
      {IS_IOS && <CopyFromComputerDialog />}
      {IS_IOS && <AppUpdateOffer />}
      <AlertToaster />
      <FiringConfirms />
      <Toaster
        position="bottom-center"
        theme="dark"
        style={
          {
            "--normal-bg": "var(--foreground)",
            "--normal-text": "var(--background)",
            "--normal-border": "var(--foreground)",
            "--border-radius": "var(--radius)",
          } as CSSProperties
        }
      />
    </TooltipProvider>
  );
}
