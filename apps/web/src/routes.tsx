import { APP_NAME } from "@livecolab/shared";
import { Link, Route, Routes, useParams } from "react-router";

// Placeholder pages for the planned routes. Later tasks replace each one.

function Placeholder({ title, detail }: { title: string; detail?: string }) {
  return (
    <main>
      <p>
        <Link to="/">{APP_NAME}</Link>
      </p>
      <h1>{title}</h1>
      {detail === undefined ? null : <p>{detail}</p>}
    </main>
  );
}

function WorkspacePage() {
  const { workspaceId } = useParams();
  return <Placeholder title="Workspace" detail={`Workspace ${workspaceId ?? ""}`} />;
}

function SharedChartPage() {
  const { token } = useParams();
  return <Placeholder title="Shared chart" detail={`Link ${token ?? ""}`} />;
}

function EmbedPage() {
  const { token } = useParams();
  return <Placeholder title="Embedded chart" detail={`Link ${token ?? ""}`} />;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Placeholder title={APP_NAME} />} />
      <Route path="/signin" element={<Placeholder title="Sign in" />} />
      <Route path="/register" element={<Placeholder title="Create account" />} />
      <Route path="/w/:workspaceId/*" element={<WorkspacePage />} />
      <Route path="/s/:token" element={<SharedChartPage />} />
      <Route path="/embed/:token" element={<EmbedPage />} />
      <Route path="*" element={<Placeholder title="Page not found" />} />
    </Routes>
  );
}
