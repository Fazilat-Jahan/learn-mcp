import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import "./order-form.css";
import { OrderForm } from "./OrderForm";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
