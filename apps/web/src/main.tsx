import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { AuthProvider } from "./auth/AuthContext";
import { AppRoutes } from "./routes";
import "./styles/index.css";

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Missing #root element");
}

const pages = (
  <BrowserRouter>
    <AppRoutes />
  </BrowserRouter>
);

// An embed is the same for everyone, so inside another site it never asks who is signed in.
const embedded = window.location.pathname.startsWith("/embed/");

createRoot(container).render(
  <StrictMode>{embedded ? pages : <AuthProvider>{pages}</AuthProvider>}</StrictMode>,
);
