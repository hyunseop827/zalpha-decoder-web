import type { APIRoute } from "astro";

// Same file with or without PUBLIC_ALLOW_INDEXING. While indexing is off the pages carry
// <meta name="robots" content="noindex">; blocking them here would stop crawlers from ever
// reading that tag, and a linked URL could still be listed without content.
const BODY = "User-agent: *\nAllow: /\nDisallow: /api/\n";

export const GET: APIRoute = () =>
  new Response(BODY, { headers: { "content-type": "text/plain; charset=utf-8" } });
