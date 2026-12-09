import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import "./sales-chart.css";
import { SalesChart } from "./SalesChart";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
