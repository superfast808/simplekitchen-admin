import { useMemo } from "react";
import { ChefHat, Printer, Truck, Store, AlertTriangle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

type Order = {
  id: number;
  fulfillmentType: string | null;
  deliveryAddress: string | null;
  items: { productName: string; quantity: number }[];
};

const isDelivery = (o: Order) => (o.fulfillmentType || "").toLowerCase() === "delivery";
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** How many of each Christmas dish to make, split by delivery and collection. */
export function XmasDishBreakdown({ orders, loading, rangeLabel }: { orders: Order[]; loading?: boolean; rangeLabel: string }) {
  const { dishes, totals, noAddress } = useMemo(() => {
    const map = new Map<string, { name: string; delivery: number; collection: number; orders: Set<number> }>();
    for (const o of orders) {
      const delivery = isDelivery(o);
      for (const i of o.items) {
        if (/add\s+delivery/i.test(i.productName)) continue;
        const name = i.productName.replace(/&amp;/g, "&").trim();
        const key = name.toLowerCase();
        const row = map.get(key) ?? { name, delivery: 0, collection: 0, orders: new Set<number>() };
        if (delivery) row.delivery += i.quantity; else row.collection += i.quantity;
        row.orders.add(o.id);
        map.set(key, row);
      }
    }
    const dishes = Array.from(map.values())
      .map(d => ({ ...d, total: d.delivery + d.collection, orderCount: d.orders.size }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    const totals = dishes.reduce((t, d) => ({ delivery: t.delivery + d.delivery, collection: t.collection + d.collection, total: t.total + d.total }),
      { delivery: 0, collection: 0, total: 0 });
    const noAddress = orders.filter(o => isDelivery(o) && !(o.deliveryAddress || "").trim()).length;
    return { dishes, totals, noAddress };
  }, [orders]);

  const deliveryOrders = orders.filter(isDelivery).length;
  const collectionOrders = orders.length - deliveryOrders;

  const print = () => {
    const rows = dishes.map(d => `<tr><td>${esc(d.name)}</td><td class="n">${d.delivery || ""}</td><td class="n">${d.collection || ""}</td><td class="n b">${d.total}</td><td class="tick"></td></tr>`).join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Christmas dish breakdown</title><style>
      body{font:13px Arial,sans-serif;margin:18px;color:#111}h1{font-size:18px;margin:0}.sub{color:#555;margin:2px 0 12px}
      table{width:100%;border-collapse:collapse}th,td{border:1px solid #bbb;padding:6px}th{background:#eee;text-align:left}
      .n{text-align:right;width:90px}.b{font-weight:bold}.tick{width:40px}tfoot td{font-weight:bold;background:#f6f6f6}
      @media print{button{display:none}}</style></head><body><button onclick="print()">Print</button>
      <h1>🎄 Christmas dish breakdown</h1>
      <div class="sub">${esc(rangeLabel)} · ${orders.length} orders (${deliveryOrders} delivery, ${collectionOrders} collection)</div>
      <table><thead><tr><th>Dish</th><th class="n">Delivery</th><th class="n">Collection</th><th class="n">Total</th><th>✓</th></tr></thead>
      <tbody>${rows}</tbody><tfoot><tr><td>Total</td><td class="n">${totals.delivery}</td><td class="n">${totals.collection}</td><td class="n">${totals.total}</td><td></td></tr></tfoot></table>
      </body></html>`;
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(html);
    w.document.close();
  };

  return (
    <Card data-testid="card-xmas-dish-breakdown">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ChefHat className="h-5 w-5" />Dish breakdown
          <span className="text-sm font-normal text-muted-foreground">
            {orders.length} orders · <Truck className="inline h-3.5 w-3.5" /> {deliveryOrders} · <Store className="inline h-3.5 w-3.5" /> {collectionOrders}
          </span>
        </CardTitle>
        <Button size="sm" variant="outline" onClick={print} disabled={!dishes.length} data-testid="button-print-dish-breakdown">
          <Printer className="mr-1.5 h-4 w-4" />Print kitchen sheet
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {noAddress > 0 && (
          <p className="flex items-start gap-1.5 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-300" data-testid="text-xmas-no-address">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            {noAddress} delivery order{noAddress === 1 ? " has" : "s have"} no address, so {noAddress === 1 ? "it isn't" : "they aren't"} on the route below. {noAddress === 1 ? "It is" : "They are"} still counted here.
          </p>
        )}
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : dishes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No Christmas orders in these dates.</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="p-2 text-left">Dish</th>
                  <th className="p-2 text-right"><span className="hidden sm:inline">Delivery</span><Truck className="inline h-4 w-4 sm:hidden" /></th>
                  <th className="p-2 text-right"><span className="hidden sm:inline">Collection</span><Store className="inline h-4 w-4 sm:hidden" /></th>
                  <th className="p-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {dishes.map(d => (
                  <tr key={d.name} data-testid={`row-dish-${d.name}`}>
                    <td className="p-2">
                      <div className="font-medium">{d.name}</div>
                      <div className="text-xs text-muted-foreground">{d.orderCount} order{d.orderCount === 1 ? "" : "s"}</div>
                    </td>
                    <td className="p-2 text-right tabular-nums">{d.delivery || <span className="text-muted-foreground">–</span>}</td>
                    <td className="p-2 text-right tabular-nums">{d.collection || <span className="text-muted-foreground">–</span>}</td>
                    <td className="p-2 text-right text-base font-semibold tabular-nums">{d.total}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t bg-muted/40 font-semibold">
                <tr>
                  <td className="p-2">Total</td>
                  <td className="p-2 text-right tabular-nums">{totals.delivery}</td>
                  <td className="p-2 text-right tabular-nums">{totals.collection}</td>
                  <td className="p-2 text-right tabular-nums">{totals.total}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
