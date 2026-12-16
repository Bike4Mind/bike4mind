/* Inlined in a chart's frame beside frameHost.js. It listens from the first moment of the document,
   so a theme change that lands while the libraries are still loading is not lost. */
window.addEventListener('message', function (event) {
  if (event.source !== window.parent) return;
  if (!event.data || event.data.type !== 'artifact-theme') return;
  window.__b4mChartPalette = event.data.palette;
  window.dispatchEvent(new Event('b4m-chart-palette'));
});
