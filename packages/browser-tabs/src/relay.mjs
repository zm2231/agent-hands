import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

// Without a context these reach Chrome's default one, which is not the session's.
const IN_CONTEXT = new Set([
  'Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies', 'Target.createTarget',
  'Browser.setDownloadBehavior', 'Browser.grantPermissions', 'Browser.resetPermissions', 'Browser.setPermission',
]);
const OWN_IDS = 1e9;

// Shows one browser context of a running Chrome as if it were the whole browser.
export async function relay({ address, contextId, stopped }) {
  const server = http.createServer((request, response) => {
    if (request.url !== '/stopped') return response.writeHead(404).end();
    stopped();
  });
  const sockets = new WebSocketServer({ server, maxPayload: 0 });
  sockets.on('connection', client => bridge(client, address, contextId));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    close() {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
}

function bridge(client, address, contextId) {
  const chrome = new WebSocket(address, { maxPayload: 0, perMessageDeflate: false });
  const contexts = new Set([contextId]);
  const creating = new Set();
  const waiting = [];
  let ownId = OWN_IDS;
  const send = message => {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    if (chrome.readyState === WebSocket.OPEN) chrome.send(text);
    else waiting.push(text);
  };
  chrome.on('open', () => { for (const text of waiting.splice(0)) chrome.send(text); });
  client.on('message', data => {
    const text = data.toString();
    const message = JSON.parse(text);
    if (message.sessionId) return send(text);
    if (message.method === 'Browser.close') return client.send(JSON.stringify({ id: message.id, result: {} }));
    if (message.method === 'Target.createBrowserContext') creating.add(message.id);
    if (!IN_CONTEXT.has(message.method) || message.params?.browserContextId) return send(text);
    send({ ...message, params: { ...message.params, browserContextId: contextId } });
  });
  chrome.on('message', data => {
    const text = data.toString();
    const message = JSON.parse(text);
    if (message.id >= OWN_IDS) return;
    if (creating.delete(message.id) && message.result) contexts.add(message.result.browserContextId);
    const target = message.method === 'Target.attachedToTarget' && !message.sessionId ? message.params.targetInfo : undefined;
    if (!target?.browserContextId || contexts.has(target.browserContextId)) return client.send(text);
    const { sessionId } = message.params;
    if (message.params.waitingForDebugger) send({ id: ++ownId, sessionId, method: 'Runtime.runIfWaitingForDebugger' });
    send({ id: ++ownId, method: 'Target.detachFromTarget', params: { sessionId } });
  });
  for (const [one, other] of [[client, chrome], [chrome, client]]) {
    one.on('close', () => other.terminate());
    one.on('error', () => other.terminate());
  }
}
