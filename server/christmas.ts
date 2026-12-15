/**
 * One rule for "is this a Christmas item?", used by every Christmas screen:
 * orders, delivery/collection, route and labels.
 *
 * An item is Christmas when any of these hold:
 *  - its product's category says xmas/christmas
 *  - its name says christmas/xmas/festive bundle
 *  - it is a festive side sold as part of a bundle (2+ festive sides in the
 *    same order). Product imports can lose the Woo category, so the side
 *    names are the safety net. A single side on its own stays a regular item.
 */

type ProductLike = { id: number; name: string; category: string | null };
type ItemLike = { productId?: number | null; productName: string };

const CATEGORY_RE = /(^|\W)(xmas|christmas)(\W|$)/i;
const NAME_RE = /\b(christmas|xmas|festive bundle)\b/i;

const FESTIVE_SIDES = [
  "garlic & herb roast potatoes", "potato dauphinoise", "roasted dauphinoise potatoes",
  "honey roasted carrots & parsnips", "cauliflower cheese", "pigs in blankets",
  "sage & onion stuffing", "meat stuffing", "maple & bacon brussels sprouts",
  "honey pancetta roasted brussels", "braised red cabbage & apple", "creamed leeks & spinach",
];
const normalise = (name: string) =>
  name.toLowerCase().replace(/&amp;/g, "&").replace(/[^a-z0-9]+/g, " ").trim();
const FESTIVE_SIDE_SET = new Set(FESTIVE_SIDES.map(normalise));
export const isFestiveSide = (name: string) => FESTIVE_SIDE_SET.has(normalise(name));

/** Build a matcher once per request, then call it per order with all of that order's items. */
export function christmasMatcher(products: ProductLike[]) {
  const ids = new Set<number>();
  const names = new Set<string>();
  for (const p of products) {
    if (CATEGORY_RE.test(p.category || "")) {
      ids.add(p.id);
      names.add(p.name.trim().toLowerCase());
    }
  }
  return function forOrder<T extends ItemLike>(items: T[]) {
    const isBundle = items.filter(i => isFestiveSide(i.productName)).length >= 2;
    return (item: T) =>
      Boolean(item.productId && ids.has(item.productId)) ||
      names.has(item.productName.trim().toLowerCase()) ||
      NAME_RE.test(item.productName) ||
      (isBundle && isFestiveSide(item.productName));
  };
}

/** Keep only the Christmas lines of each order and drop orders left empty. */
export function christmasOnly<T extends { items: I[] }, I extends ItemLike>(orders: T[], products: ProductLike[]): T[] {
  const match = christmasMatcher(products);
  return orders
    .map(o => {
      const isXmas = match(o.items);
      return { ...o, items: o.items.filter(isXmas) };
    })
    .filter(o => o.items.length > 0);
}
