// The OrderForm widget, shown with open_order_form. The user picks a customer
// and products from their company's own lists, reviews the order, and only
// then the form calls create_order through the host:
//
//   app.callServerTool({ name: "create_order", arguments: { customer_email, lines, ... } })
//
// The host sends that call to this server with the signed-in user's token, so
// the server resolves the company from the token, exactly as for the model's
// own calls. The form never sends a company or user ID, and create_order
// checks the customer and products again inside the company's transaction.
//
// create_order is NOT idempotent (a second call makes a second order), so the
// form has a review step, disables its button while saving, and after success
// offers "Start another order" instead of sending the same order again.
import { useEffect, useId, useState } from "react";
import { createOrderOutput, type CreateOrderOutput, orderFormOutput, type OrderFormOutput } from "../../src/schemas/sales";
import { formatAmount, formatCount } from "../shared/format";
import { ErrorNote, Waiting } from "../shared/Status";
import { useToolResult } from "../shared/useToolResult";
import { checkDraft, type Draft, estimate, initialDraft } from "./form";

type Step =
  | { name: "edit"; errors: string[] }
  | { name: "review" }
  | { name: "saving" }
  | { name: "done"; order: CreateOrderOutput }
  | { name: "failed"; message: string };

export function OrderForm() {
  const { app, state, callTool, connectError } = useToolResult("Stockroom order form", orderFormOutput);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [unmatched, setUnmatched] = useState<string[]>([]);
  const [step, setStep] = useState<Step>({ name: "edit", errors: [] });

  // A new open_order_form result starts a fresh form.
  useEffect(() => {
    if (state.status !== "ready") return;
    const start = initialDraft(state.data);
    setDraft(start.draft);
    setUnmatched(start.unmatched);
    setStep({ name: "edit", errors: [] });
  }, [state]);

  if (connectError !== null) return <ErrorNote message={connectError} />;
  if (state.status === "waiting") return <Waiting what="the order form" />;
  if (state.status === "error") return <ErrorNote message={state.message} />;
  if (draft === null) return <Waiting what="the order form" />;
  const form = state.data;

  if (form.customers.length === 0 || form.products.length === 0) {
    return <ErrorNote message="Your company needs at least one customer and one product before an order can be entered." />;
  }

  function review() {
    if (draft === null) return;
    const checked = checkDraft(draft, form);
    setStep(checked.ok ? { name: "review" } : { name: "edit", errors: checked.errors });
  }

  async function submit() {
    if (draft === null || step.name !== "review") return;
    const checked = checkDraft(draft, form);
    if (!checked.ok) {
      setStep({ name: "edit", errors: checked.errors });
      return;
    }
    setStep({ name: "saving" });
    const outcome = await callTool("create_order", checked.input, createOrderOutput);
    if (!outcome.ok) {
      // Nothing was saved (create_order is one transaction): the user can fix
      // the form and try again.
      setStep({ name: "failed", message: outcome.message });
      return;
    }
    setStep({ name: "done", order: outcome.data });
    // Tell the model, without a chat message, that the order now exists, so
    // it doesn't create it again and can answer questions about it.
    app?.updateModelContext({ content: [{ type: "text", text: `The user created this order with the order form (don't create it again):\n${outcome.text}` }] }).catch(() => {});
  }

  if (step.name === "done") {
    const order = step.order;
    return (
      <main className="widget">
        <h1>Order {order.order_ref} created</h1>
        <p className="status ok" role="status">
          {order.customer}, {order.ordered_on}: {formatCount(order.lines.length)} line{order.lines.length === 1 ? "" : "s"}, total {formatAmount(order.total)}.
        </p>
        <LinesTable lines={order.lines} total={order.total} />
        <div className="actions">
          <button
            type="button"
            onClick={() => {
              setDraft(initialDraft({ ...form, prefill: {} }).draft);
              setUnmatched([]);
              setStep({ name: "edit", errors: [] });
            }}
          >
            Start another order
          </button>
        </div>
      </main>
    );
  }

  if (step.name === "review" || step.name === "saving") {
    const customer = form.customers.find((c) => c.email === draft.customerEmail);
    const priced = estimate(draft, form.products);
    const saving = step.name === "saving";
    return (
      <main className="widget">
        <h1>Check the order</h1>
        <p className="sub">
          {customer?.name} ({customer?.city}), {draft.orderedOn || `today, ${form.today}`}. Prices are today's list prices; the server confirms the final total.
        </p>
        <LinesTable lines={priced.lines} total={priced.total} />
        <div className="actions">
          <button type="button" className="primary" onClick={submit} disabled={saving} aria-busy={saving}>
            {saving ? "Creating…" : "Create order"}
          </button>
          <button type="button" onClick={() => setStep({ name: "edit", errors: [] })} disabled={saving}>
            Back to edit
          </button>
        </div>
      </main>
    );
  }

  return (
    <EditForm
      form={form}
      draft={draft}
      setDraft={setDraft}
      unmatched={unmatched}
      errors={step.name === "edit" ? step.errors : []}
      failure={step.name === "failed" ? step.message : null}
      onReview={review}
    />
  );
}

function EditForm(props: {
  form: OrderFormOutput;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  unmatched: string[];
  errors: string[];
  failure: string | null;
  onReview: () => void;
}) {
  const { form, draft, setDraft } = props;
  const id = useId();
  const priced = estimate(draft, form.products);
  const chosen = new Set(draft.lines.map((l) => l.product));
  const setLine = (index: number, change: Partial<Draft["lines"][number]>) =>
    setDraft({ ...draft, lines: draft.lines.map((l, i) => (i === index ? { ...l, ...change } : l)) });

  return (
    <main className="widget">
      <h1>New order</h1>
      <p className="sub">Choose a customer and products. You'll check the order before it is created.</p>
      {props.unmatched.length > 0 && (
        <p className="status" role="status">
          Not found in your company, so left out: {props.unmatched.join(", ")}.
        </p>
      )}
      {form.truncated && <p className="status">Your lists are long, so only the first {form.customers.length} customers and products are shown.</p>}
      {props.failure !== null && <ErrorNote message={props.failure} />}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          props.onReview();
        }}
        noValidate
      >
        <div className="row">
          <label htmlFor={`${id}-customer`}>Customer</label>
          <select id={`${id}-customer`} value={draft.customerEmail} onChange={(e) => setDraft({ ...draft, customerEmail: e.target.value })}>
            <option value="">Choose a customer…</option>
            {form.customers.map((c) => (
              <option key={c.email} value={c.email}>
                {c.name} ({c.city})
              </option>
            ))}
          </select>
        </div>

        <div className="row">
          <label htmlFor={`${id}-date`}>Order date</label>
          <input id={`${id}-date`} type="date" max={form.today} value={draft.orderedOn} onChange={(e) => setDraft({ ...draft, orderedOn: e.target.value })} />
          <span className="hint">Leave empty for today.</span>
        </div>

        <fieldset>
          <legend>Products</legend>
          {draft.lines.map((line, index) => (
            <div className="line" key={index}>
              <label className="visually-hidden" htmlFor={`${id}-product-${index}`}>
                Product, line {index + 1}
              </label>
              <select id={`${id}-product-${index}`} value={line.product} onChange={(e) => setLine(index, { product: e.target.value })}>
                <option value="">Choose a product…</option>
                {form.products.map((p) => (
                  <option key={p.name} value={p.name} disabled={p.name !== line.product && chosen.has(p.name)}>
                    {p.name}: {formatAmount(p.list_price)}
                  </option>
                ))}
              </select>
              <label className="visually-hidden" htmlFor={`${id}-qty-${index}`}>
                Quantity, line {index + 1}
              </label>
              <input
                id={`${id}-qty-${index}`}
                className="qty"
                type="number"
                inputMode="numeric"
                min={1}
                max={10000}
                step={1}
                value={line.quantity}
                onChange={(e) => setLine(index, { quantity: e.target.value })}
              />
              <button
                type="button"
                aria-label={`Remove line ${index + 1}`}
                disabled={draft.lines.length === 1}
                onClick={() => setDraft({ ...draft, lines: draft.lines.filter((_, i) => i !== index) })}
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            disabled={draft.lines.length >= form.maxLines}
            onClick={() => setDraft({ ...draft, lines: [...draft.lines, { product: "", quantity: "1" }] })}
          >
            Add a product
          </button>
        </fieldset>

        {props.errors.length > 0 && (
          <ul className="errors" role="alert">
            {props.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}

        <div className="actions">
          <button type="submit" className="primary">
            Review order
          </button>
          <span className="sub total">About {formatAmount(priced.total)} at today's prices</span>
        </div>
      </form>
    </main>
  );
}

function LinesTable({ lines, total }: { lines: { product: string; quantity: number; unit_price: number; amount: number }[]; total: number }) {
  return (
    <table className="lines">
      <thead>
        <tr>
          <th scope="col">Product</th>
          <th scope="col" className="num">
            Qty
          </th>
          <th scope="col" className="num">
            Price
          </th>
          <th scope="col" className="num">
            Amount
          </th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.product}>
            <td>{l.product}</td>
            <td className="num">{formatCount(l.quantity)}</td>
            <td className="num">{formatAmount(l.unit_price)}</td>
            <td className="num">{formatAmount(l.amount)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row" colSpan={3}>
            Total
          </th>
          <td className="num">{formatAmount(total)}</td>
        </tr>
      </tfoot>
    </table>
  );
}
