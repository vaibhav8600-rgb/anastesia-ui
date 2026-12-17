import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import { ripples } from "./ripple.js";
import { boot } from "./boot.js";
import "./styles.css";

ripples();
boot();

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
