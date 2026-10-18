// Runs before first paint (blocking, in <head>) so a saved theme never flashes.
// External file rather than inline so the CSP can stay free of 'unsafe-inline'.
try {
  var t = localStorage.getItem("theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) {}
