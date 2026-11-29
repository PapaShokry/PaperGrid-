'use strict';
/**
 * Server-sent events hub. Browser tabs subscribe through /api/events and every
 * job or library change is pushed to all of them.
 */
function createEventHub() {
  const clients = new Set();

  function add(res) { clients.add(res); }
  function remove(res) { clients.delete(res); }

  function broadcast(event, data) {
    const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const client of clients) {
      try { client.write(payload); } catch (e) { clients.delete(client); }
    }
  }

  function closeAll() {
    for (const client of clients) {
      try { client.end(); } catch (e) { /* ignore */ }
    }
    clients.clear();
  }

  return { add, remove, broadcast, closeAll };
}

module.exports = { createEventHub };
