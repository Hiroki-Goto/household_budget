// Keep the local server alive while any app page is open.
(function () {
  const ping = () => fetch('/api/heartbeat', { method: 'POST', cache: 'no-store' }).catch(() => {});
  ping();
  const timer = setInterval(ping, 10000);
  window.addEventListener('pagehide', () => clearInterval(timer));
})();
