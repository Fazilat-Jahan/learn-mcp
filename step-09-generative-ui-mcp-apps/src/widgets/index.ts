// The widgets (step 9): each one is a self-contained HTML page, built from
// widgets/<name>/ by scripts/build-widgets.ts, served as a ui:// resource with
// the MCP Apps MIME type (text/html;profile=mcp-app). A tool names its widget
// in _meta.ui.resourceUri; the host reads the resource, renders it in a
// sandboxed iframe, and hands it the tool's result.
//
// The HTML is the SAME for every user and every company: it holds no data.
// The data only ever arrives in a tool result, which the server scoped to the
// caller's company, so a host may cache this page safely.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML, type WidgetName } from "./html.generated";

interface Widget {
  uri: `ui://stockroom/${string}.html`;
  title: string;
  description: string;
}

// One entry per folder in widgets/. `satisfies` makes the typecheck fail if a
// widget is built but not listed here, or listed but not built.
export const WIDGETS = {
  "orders-table": {
    uri: "ui://stockroom/orders-table.html",
    title: "Orders table",
    description: "An interactive table of the company's sales orders, shown with list_orders results, with a button to load the next page.",
  },
  "sales-chart": {
    uri: "ui://stockroom/sales-chart.html",
    title: "Sales chart",
    description: "A bar chart of the company's sales totals by month, product or customer, shown with get_sales_summary results.",
  },
  "order-form": {
    uri: "ui://stockroom/order-form.html",
    title: "Order form",
    description: "A form to enter a new sales order, shown with open_order_form; it calls create_order after the user reviews the order.",
  },
} satisfies Record<WidgetName, Widget>;

// The resource's UI settings. csp is empty on purpose: the widget is one file
// and loads nothing from the network, so the host's block-everything default
// is right (no connectDomains, no resourceDomains). prefersBorder asks the
// host to draw its card around the widget; hosts differ if it's left out.
const UI_META = { ui: { prefersBorder: true, csp: {} } };

// The _meta a tool registers to show a widget with its results.
export function widgetFor(name: WidgetName) {
  return { ui: { resourceUri: WIDGETS[name].uri } };
}

export function registerWidgets(server: McpServer): void {
  for (const [name, widget] of Object.entries(WIDGETS) as [WidgetName, Widget][]) {
    registerAppResource(server, widget.title, widget.uri, { description: widget.description, _meta: UI_META }, async () => ({
      contents: [
        {
          uri: widget.uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML[name],
          // Hosts read csp and prefersBorder from the content item first (the
          // resources/list entry above is the fallback), so set them on both.
          _meta: UI_META,
        },
      ],
    }));
  }
}
