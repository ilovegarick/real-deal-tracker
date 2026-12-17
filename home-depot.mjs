import { cents, matchesBrand } from './tracker.mjs';

export class HomeDepotProviderError extends Error {}

export function homeDepotItemId(url) {
  if (url?.origin !== 'https://www.homedepot.com') return null;
  return /^\/p\/(?:[^/]+\/)?([0-9]+)\/?$/.exec(url.pathname)?.[1] ?? null;
}

export async function homeDepotPrice(entry, apiKey, request = fetch) {
  const productId = homeDepotItemId(entry.url);
  if (!productId) throw new Error('Use a Home Depot product URL with an Internet number.');
  if (!apiKey?.trim()) throw new Error('Set SERPAPI_API_KEY to enable this Home Depot check.');

  const endpoint = new URL('https://serpapi.com/search.json');
  endpoint.search = new URLSearchParams({
    engine: 'home_depot_product',
    product_id: productId,
    api_key: apiKey.trim(),
  });
  let response;
  try {
    response = await request(endpoint, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  } catch {
    throw new HomeDepotProviderError('Could not reach SerpApi. The tracker will retry on the next check.');
  }
  if (!response.ok) {
    throw new HomeDepotProviderError(`SerpApi returned HTTP ${response.status}. Check your key and usage limits.`);
  }

  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.error ||
      (data.search_metadata?.status && data.search_metadata.status !== 'Success')) {
    throw new HomeDepotProviderError('SerpApi could not complete the Home Depot lookup.');
  }
  const product = data.product_results;
  const link = typeof product?.link === 'string' ? URL.parse(product.link) : null;
  const available = ['Available', 'Limited Stock', 'In Stock Nearby', 'Limited Stock Nearby']
    .includes(product?.availability_type);
  const price = cents(product?.price);
  if (String(product?.product_id) !== productId || product?.model_number !== entry.model ||
      homeDepotItemId(link) !== productId || !matchesBrand(product?.brand, entry.brand) ||
      !available || price === null) {
    throw new Error('Could not verify an available Home Depot price for this exact item.');
  }
  return price;
}
