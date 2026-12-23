// The site is deliberately kept out of search engines (anyone who has the address can use it):
// pages carry a noindex robots meta tag unless the build sets PUBLIC_ALLOW_INDEXING=true.
// Anything else, including unset, keeps indexing off.
export const ALLOW_INDEXING = import.meta.env.PUBLIC_ALLOW_INDEXING === "true";
