import { APP_NAME } from "@livecolab/shared";
import { Link, Route, Routes } from "react-router";
import { RequireAuth } from "./auth/AuthContext";
import { RegisterPage, SignInPage } from "./auth/AuthScreens";
import { InvitePage } from "./invites/InvitePage";
import { EmbedPage } from "./share/EmbedPage";
import { SharedChartPage } from "./share/SharedChartPage";
import { WorkspaceHome } from "./workspace/WorkspaceHome";
import { WorkspacePage } from "./workspace/WorkspacePage";

// Placeholder pages for the planned routes. Later tasks replace each one.
function Placeholder({ title }: { title: string }) {
  return (
    <main className="placeholder-page">
      <p>
        <Link to="/">{APP_NAME}</Link>
      </p>
      <h1 className="page-title">{title}</h1>
    </main>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Placeholder title={APP_NAME} />} />
      <Route path="/signin" element={<SignInPage />} />
      <Route path="/register" element={<RegisterPage />} />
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
      <Route path="*" element={<Placeholder title="Page not found" />} />
    </Routes>
  );
}
