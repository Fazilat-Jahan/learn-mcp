// The order form's logic, apart from React so the tests can check it.
//
// The form is checked with create_order's OWN input schema (createOrderInput)
// before anything is sent, so the user sees the same rules the server
// enforces. The server still checks everything again: the form is a
// convenience, never the gate.
import { createOrderInput, type CreateOrderInput, type FormProduct, type OrderFormOutput } from "../../src/schemas/sales";

export interface DraftLine {
  product: string; // a product name from the list, or "" while not chosen
  quantity: string; // what is typed in the box
}

export interface Draft {
  customerEmail: string; // a customer's email from the list, or ""
  orderedOn: string; // YYYY-MM-DD, or "" for today
  lines: DraftLine[];
}

// Starts the form from what the model passed to open_order_form, matched
// case-insensitively against the company's real customers and products.
// Anything that doesn't match is left out and reported, never guessed.
export function initialDraft(form: OrderFormOutput): { draft: Draft; unmatched: string[] } {
  const unmatched: string[] = [];
  const email = form.prefill.customer_email?.toLowerCase();
  const customer = email === undefined ? undefined : form.customers.find((c) => c.email.toLowerCase() === email);
  if (email !== undefined && customer === undefined) unmatched.push(`customer ${form.prefill.customer_email}`);

  const byName = new Map(form.products.map((p) => [p.name.toLowerCase(), p.name]));
  const lines: DraftLine[] = [];
  for (const line of form.prefill.lines ?? []) {
    const name = byName.get(line.product.toLowerCase());
    if (name === undefined) unmatched.push(`product ${line.product}`);
    else if (!lines.some((l) => l.product === name)) lines.push({ product: name, quantity: String(line.quantity) });
  }
  if (lines.length === 0) lines.push({ product: "", quantity: "1" });

  const orderedOn = form.prefill.ordered_on !== undefined && form.prefill.ordered_on <= form.today ? form.prefill.ordered_on : "";
  return { draft: { customerEmail: customer?.email ?? "", orderedOn, lines }, unmatched };
}

export type Checked = { ok: true; input: CreateOrderInput } | { ok: false; errors: string[] };

// Turns the draft into create_order's arguments, or the reasons it can't be
// sent yet, in plain words.
export function checkDraft(draft: Draft, form: OrderFormOutput): Checked {
  const errors: string[] = [];
  if (draft.customerEmail === "") errors.push("Choose a customer.");
  if (draft.orderedOn !== "" && draft.orderedOn > form.today) errors.push("The order date can't be in the future.");
  const chosen = draft.lines.filter((l) => l.product !== "");
  if (chosen.length === 0) errors.push("Add at least one product.");
  if (chosen.length < draft.lines.length) errors.push("Choose a product on every line, or remove the empty line.");

  const candidate = {
    customer_email: draft.customerEmail,
    ...(draft.orderedOn === "" ? {} : { ordered_on: draft.orderedOn }),
    lines: chosen.map((l) => ({ product: l.product, quantity: Number(l.quantity) })),
  };
  const parsed = createOrderInput.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      // The schema's own messages ("quantity must be a whole number from 1 to
      // 10000.") are written for people; skip ones already said above.
      const path = issue.path[0];
      if (path === "customer_email" && draft.customerEmail === "") continue;
      if (path === "lines" && issue.path.length === 1 && chosen.length === 0) continue;
      const lineNumber = path === "lines" && typeof issue.path[1] === "number" ? `Line ${issue.path[1] + 1}: ` : "";
      errors.push(lineNumber + issue.message);
    }
  }
  const unique = [...new Set(errors)];
  return unique.length === 0 && parsed.success ? { ok: true, input: parsed.data } : { ok: false, errors: unique };
}

// The order's value at today's list prices, for the review step. Only an
// estimate: create_order copies the price in the database at the moment of
// sale, and its result is the real total.
export function estimate(draft: Draft, products: FormProduct[]): { lines: { product: string; quantity: number; unit_price: number; amount: number }[]; total: number } {
  const price = new Map(products.map((p) => [p.name, p.list_price]));
  const lines = draft.lines
    .filter((l) => l.product !== "" && Number.isInteger(Number(l.quantity)) && Number(l.quantity) > 0)
    .map((l) => {
      const unit = price.get(l.product) ?? 0;
      const quantity = Number(l.quantity);
      return { product: l.product, quantity, unit_price: unit, amount: Math.round(unit * quantity * 100) / 100 };
    });
  return { lines, total: Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100 };
}
