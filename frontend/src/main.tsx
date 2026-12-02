import React from "react";
import ReactDOM from "react-dom/client";
import App from "./app/App";
import { uiConfig } from "./app/uiConfig";
import "./styles/themes/starseeker.css";
import "./styles/global.css";
import "./styles/app.css";
import "./styles/market.css";
import "./styles/detail.css";
import "./styles/moving-average.css";

document.documentElement.dataset.theme = uiConfig.theme;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
