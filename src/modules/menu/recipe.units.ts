/**
 * `FoodRecipe.qtyPerUnit` is stored in the ingredient's own unit: the one it is priced and stocked in. The recipe
 * form may show another one (`usageUnitId`), so quantities are converted on the way in and back on the way out.
 */
export interface Conversion { toUnitId: string; factor: unknown }

/** How many ingredient units one usage unit is (gram in kilogram: 0.001). Null when the units don't convert. */
export function unitFactor(usageUnitId: string | null | undefined, ingredientUnitId: string | null | undefined, conversionsFrom: Conversion[] = []): number | null {
  if (!usageUnitId || !ingredientUnitId || usageUnitId === ingredientUnitId) return 1;
  const factor = Number(conversionsFrom.find((c) => c.toUnitId === ingredientUnitId)?.factor);
  return factor > 0 ? factor : null;
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** As typed in the form -> as stored (the column keeps 4 decimals). */
export const toStoredQty = (qty: number, factor: number) => round(qty * factor, 4);

/** As stored -> as typed. A small unit loses digits in the 4 stored ones (a piece of a dozen: 0.0833), so 2 decimals there. */
export const toTypedQty = (qty: number, factor: number) => (factor === 1 ? qty : round(qty / factor, factor < 1 ? 2 : 4));

/** Ingredient units one portion of an add-on takes, from the dish's own add-on settings. 0 when the dish no longer has it. */
export function addOnQty(link: { qty: unknown; variantConfig: unknown } | undefined, variantId: string | null | undefined): number {
  if (!link) return 0;
  const sizes = Array.isArray(link.variantConfig) ? (link.variantConfig as { variantId?: string; qty?: unknown }[]) : [];
  const size = variantId ? sizes.find((s) => s.variantId === variantId) : undefined;
  return Number(size?.qty ?? link.qty) || 0;
}
