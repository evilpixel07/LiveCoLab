import { APP_NAME } from "@livecolab/shared";
import { Link, Route, Routes } from "react-router";
import { RequireAuth } from "./auth/AuthContext";
import { RegisterPage, SignInPage } from "./auth/AuthScreens";
import { DemoPage } from "./auth/DemoPage";
import { InvitePage } from "./invites/InvitePage";
import { EmbedPage } from "./share/EmbedPage";
import { SharedChartPage } from "./share/SharedChartPage";
import { WorkspaceHome } from "./workspace/WorkspaceHome";
import { WorkspacePage } from "./workspace/WorkspacePage";

function NotFoundPage() {
  return (
    <main className="placeholder-page">
      <p>
        <Link to="/" reloadDocument>
          {APP_NAME}
        </Link>
      </p>
      <h1 className="page-title">Page not found</h1>
    </main>
  );
}

/** The app's pages. `/` is not one of them: the landing page is its own document (landing.html). */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/signin" element={<SignInPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/demo" element={<DemoPage />} />
      <Route
        path="/w"
        element={
          <RequireAuth>
            <WorkspaceHome />
          </RequireAuth>
        }
      />
      <Route
        path="/w/:workspaceId/*"
        element={
          <RequireAuth>
            <WorkspacePage />
          </RequireAuth>
        }
      />
      <Route path="/invite/:token" element={<InvitePage />} />
      <Route path="/s/:token" element={<SharedChartPage />} />
      <Route path="/embed/:token" element={<EmbedPage />} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
