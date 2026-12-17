import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRequest, parseRequest, supportedRetailers } from './discovery.mjs';

const watch = 'genuine Mr. Heater F273704 under $25';
const retailerLink = 'https://www.runnings.com/product';
const homeDepotLink = 'https://www.homedepot.com/p/hose/305092305';

test('keeps alert history when the only matching product is unavailable', async () => {
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  const previous = { key: JSON.stringify(['mr. heater', 'F273704', 2500, false]), alertedPrice: 2499 };
  const logs = [];
  const request = async (url) => {
    assert.equal(url.host, 'serpapi.com');
    if (url.searchParams.get('engine') === 'google') {
      return Response.json({ organic_results: [{ link: homeDepotLink, title: 'Mr. Heater F273704' }] });
    }
    return Response.json({ product_results: {
      product_id: '305092305', model_number: 'F273704', link: homeDepotLink,
      brand: { name: 'Mr. Heater' }, availability_type: 'Out of Stock', price: 20,
    } });
  };
  assert.deepEqual(await checkRequest(watch, previous, credentials, request, (line) => logs.push(line)), previous);
  assert.match(logs.at(-1), /no supported retailer returned a verifiable offer/i);
});

test('reports a Home Depot provider error when no other offer can be verified', async () => {
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  const request = async (url) => {
    assert.equal(url.host, 'serpapi.com');
    if (url.searchParams.get('engine') === 'google') {
      return Response.json({ organic_results: [{ link: homeDepotLink, title: 'Mr. Heater F273704' }] });
    }
    return new Response(null, { status: 429 });
  };
  await assert.rejects(checkRequest(watch, {}, credentials, request, () => {}), /SerpApi returned HTTP 429/);
});

test('parses a typed watch request without a retailer URL', () => {
  assert.deepEqual(parseRequest(watch), {
    query: 'Mr. Heater F273704', model: 'F273704', brand: 'Mr. Heater', target: 2500, inclusive: false,
  });
  assert.equal(parseRequest('Mr. Heater F273704 at or below $25').inclusive, true);
  assert.throws(() => parseRequest('heater hose'), /model/i);
});

test('accepts trusted retailer hostnames without changing built-in retailers', () => {
  const retailers = supportedRetailers(' WWW.Example.com, www.homedepot.com ');
  assert.equal(retailers.get('www.example.com'), 'www.example.com');
  assert.equal(retailers.get('www.homedepot.com'), 'Home Depot');
  assert.throws(() => supportedRetailers('https://example.com/shop'), /hostnames/);
});

test('discovers sellers, vets brand and model, and emails a deal only once', async () => {
  let emails = 0;
  let dealPrice = 25;
  const request = async (url, options) => {
    if (url.host === 'api.resend.com') {
      emails++;
      const message = JSON.parse(options.body);
      assert.match(message.text, /Home Depot.*\$24\.99/s);
      return Response.json({ id: 'test-email' });
    }
    if (url.host === 'serpapi.com') {
      if (url.searchParams.get('engine') === 'google') {
        return Response.json({ organic_results: [
          { link: retailerLink, title: 'Mr. Heater F273704' },
          { link: homeDepotLink, title: 'Mr. Heater F273704' },
          { link: 'https://unverified.example/cheap', title: 'Mr. Heater F273704' },
        ] });
      }
      return Response.json({ product_results: {
        product_id: '305092305', model_number: 'F273704', link: homeDepotLink,
        brand: { name: 'Mr. Heater' }, availability_type: 'Available', price: dealPrice,
      } });
    }
    assert.equal(url.href, retailerLink);
    const product = { '@type': 'Product', mpn: 'F273704', brand: { name: 'Clone' }, offers: {
      '@type': 'Offer', price: '10', priceCurrency: 'USD', availability: 'InStock',
    } };
    return new Response(`<script type="application/ld+json">${JSON.stringify(product)}</script>`);
  };
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  const log = () => {};
  const atTarget = await checkRequest(watch, {}, credentials, request, log);
  assert.equal(atTarget.alertedPrice, null);
  assert.equal(emails, 0);
  dealPrice = 24.99;
  const first = await checkRequest(watch, atTarget, credentials, request, log);
  assert.equal(first.alertedPrice, 2499);
  await checkRequest(watch, first, credentials, request, log);
  assert.equal(emails, 1);
});

test('checks later distinct results from the same retailer for a better offer', async () => {
  const checked = [];
  const messages = [];
  const results = ['/missing?ref=search', '/missing#details', '/expensive', '/deal', '/beyond-limit'];
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  const request = async (url, options) => {
    if (url.host === 'serpapi.com') {
      return Response.json({ organic_results: results.map((path) => ({
        link: new URL(path, retailerLink).href, title: 'Mr. Heater F273704',
      })) });
    }
    if (url.host === 'api.resend.com') {
      messages.push(JSON.parse(options.body));
      return Response.json({ id: 'test-email' });
    }
    checked.push(url.pathname);
    if (url.pathname === '/missing') return new Response(null, { status: 404 });
    const product = { '@type': 'Product', mpn: 'F273704', brand: { name: 'Mr. Heater' }, offers: {
      '@type': 'Offer', price: url.pathname === '/expensive' ? '30' : '20',
      priceCurrency: 'USD', availability: 'InStock',
    } };
    return new Response(`<script type="application/ld+json">${JSON.stringify(product)}</script>`);
  };

  const state = await checkRequest(watch, {}, credentials, request, () => {});
  assert.deepEqual(checked, ['/missing', '/expensive', '/deal']);
  assert.equal(state.alertedPrice, 2000);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /https:\/\/www\.runnings\.com\/deal$/);
});

test('uses a bounded retailer-targeted fallback and verifies the product before emailing', async () => {
  const queries = [];
  let emails = 0;
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  const request = async (url) => {
    if (url.host === 'serpapi.com') {
      queries.push(url.searchParams.get('q'));
      return Response.json({ organic_results: queries.length === 1
        ? [{ link: 'https://unknown.example/product', title: 'Mr. Heater F273704' }]
        : [{ link: retailerLink, title: 'Mr. Heater F273704' }] });
    }
    if (url.host === 'api.resend.com') {
      emails++;
      return Response.json({ id: 'fallback-email' });
    }
    assert.equal(url.href, retailerLink);
    const product = { '@type': 'Product', model: 'F273704', brand: 'Mr. Heater', offers: {
      '@type': 'Offer', price: '20', priceCurrency: 'USD', availability: 'InStock',
    } };
    return new Response(`<script type="application/ld+json">${JSON.stringify(product)}</script>`);
  };
  const state = await checkRequest(watch, {}, credentials, request, () => {});
  assert.equal(queries.length, 2);
  assert.match(queries[1], /site:www\.runnings\.com OR/);
  assert.equal(state.alertedPrice, 2000);
  assert.equal(emails, 1);
});

test('empty fallback preserves alert history without emailing or searching indefinitely', async () => {
  let searches = 0;
  const previous = { key: JSON.stringify(['mr. heater', 'F273704', 2500, false]), alertedPrice: 1999 };
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  const state = await checkRequest(watch, previous, credentials, async (url) => {
    assert.equal(url.host, 'serpapi.com');
    searches++;
    return Response.json({ organic_results: [] });
  }, () => {});
  assert.equal(searches, 2);
  assert.deepEqual(state, previous);
});

test('malformed search data remains a provider failure rather than an empty result', async () => {
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  for (const data of [null, [], {}, { organic_results: {} }, { error: 'quota exceeded' }]) {
    await assert.rejects(checkRequest(watch, {}, credentials,
      async () => Response.json(data), () => {}), /could not complete the seller search/);
  }
});

test('fallback recovers from unusable candidates without retrying old links', async () => {
  let searches = 0;
  const checked = [];
  let emails = 0;
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  const state = await checkRequest(watch, {}, credentials, async (url) => {
    if (url.host === 'serpapi.com') {
      searches++;
      return Response.json({ organic_results: [null, ...(
        searches === 1 ? ['/missing', '/old', '/gone', '/overflow'] : ['/missing', '/old', '/gone', '/deal']
      ).map(path => ({ link: new URL(path, retailerLink).href, title: 'Mr. Heater F273704' }))] });
    }
    if (url.host === 'api.resend.com') {
      emails++;
      return Response.json({ id: 'accepted' });
    }
    checked.push(url.pathname);
    if (url.pathname !== '/deal') return new Response(null, { status: 404 });
    return new Response(`<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product', model: 'F273704', brand: 'Mr. Heater', offers: {
        '@type': 'Offer', price: '20', priceCurrency: 'USD', availability: 'InStock',
      },
    })}</script>`);
  }, () => {});
  assert.equal(searches, 2);
  assert.deepEqual(checked, ['/missing', '/old', '/gone', '/deal']);
  assert.equal(emails, 1);
  assert.equal(state.alertedPrice, 2000);
});

test('failed email delivery leaves previous alert history unchanged', async () => {
  const previous = { key: JSON.stringify(['mr. heater', 'F273704', 2500, false]), alertedPrice: 2400 };
  const original = structuredClone(previous);
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  await assert.rejects(checkRequest(watch, previous, credentials, async url => {
    if (url.host === 'serpapi.com') return Response.json({ organic_results: [
      { link: retailerLink, title: 'Mr. Heater F273704' },
    ] });
    if (url.host === 'api.resend.com') return Response.json({ error: 'rejected' });
    return new Response(`<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product', model: 'F273704', brand: 'Mr. Heater', offers: {
        '@type': 'Offer', price: '20', priceCurrency: 'USD', availability: 'InStock',
      },
    })}</script>`);
  }, () => {}), /did not confirm/);
  assert.deepEqual(previous, original);
});

test('Home Depot shares three distinct product lookups across both searches', async () => {
  const credentials = { searchKey: 'search', emailKey: 'email', recipient: 'owner@example.com' };
  let searches = 0;
  const ids = [];
  const state = await checkRequest(watch, {}, credentials, async (url) => {
    if (url.searchParams.get('engine') === 'google') {
      const paths = ++searches === 1
        ? ['/s/search', '/p/hose/111', '/p/111', '/p/222']
        : ['/p/111', '/p/333', '/p/444'];
      return Response.json({ organic_results: paths.map(path => ({
        link: new URL(path, homeDepotLink).href, title: 'Mr. Heater F273704',
      })) });
    }
    ids.push(url.searchParams.get('product_id'));
    return Response.json({ product_results: { availability_type: 'Out of Stock' } });
  }, () => {});
  assert.equal(searches, 2);
  assert.deepEqual(ids, ['111', '222', '333']);
  assert.equal(state.alertedPrice, null);
});
