// macOS live smoke test for the installed guard. Only touches its own blank pages.
import assert from 'node:assert/strict';
import { once } from 'node:events';

const base = `http://127.0.0.1:${Number(process.env.FOCUS_GUARD_LISTEN_PORT || 9333)}`;
const health = await (await fetch(`${base}/focus-guard/health`)).json();
assert.equal(health.ok, true);
const version = await (await fetch(`${base}/json/version`)).json();
assert.equal(new URL(version.webSocketDebuggerUrl).port, new URL(base).port);
const ws = new WebSocket(version.webSocketDebuggerUrl);
await once(ws, 'open');
let id = 0;

// One command at a time; ignore unsolicited protocol events.
function call(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      ws.removeEventListener('message', receive);
      reject(new Error(`${method} timed out`));
    }, 5000);
    function receive({ data }) {
      const msg = JSON.parse(data);
      if (msg.id !== requestId) return;
      clearTimeout(timer);
      ws.removeEventListener('message', receive);
      if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
      else resolve(msg.result);
    }
    ws.addEventListener('message', receive);
    ws.send(JSON.stringify({ id: requestId, method, params, sessionId }));
  });
}

async function check(route, targetId) {
  assert.ok(targetId, `${route} did not create a target`);
  try {
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const state = async () => (await call('Browser.getWindowForTarget', { targetId })).bounds.windowState;
    const initial = await state();
    const before = await call('Page.captureScreenshot', { format: 'png' }, sessionId);
    await call('Page.bringToFront', {}, sessionId);
    await call('Target.activateTarget', { targetId });
    const { result } = await call('Runtime.evaluate', {
      expression: `new Promise(resolve => {
        document.body.style.background = "teal";
        requestAnimationFrame(() => requestAnimationFrame(() => resolve("painted")));
        setTimeout(() => resolve("stalled"), 1500);
      })`,
      awaitPromise: true, returnByValue: true,
    }, sessionId);
    const { data } = await call('Page.captureScreenshot', { format: 'png' }, sessionId);
    const final = await state();
    console.log(route, { initial, final, frames: result.value, pngBytes: Buffer.byteLength(data, 'base64') });
    assert.equal(initial, 'minimized');
    assert.equal(final, 'minimized');
    assert.equal(result.value, 'painted');
    assert.ok(data.length > 0 && data !== before.data, 'capture did not reflect the color change');
  } finally {
    await call('Target.closeTarget', { targetId });
  }
}

try {
  const { targetId } = await call('Target.createTarget', {
    url: 'about:blank', background: false, focus: true, windowState: 'normal',
  });
  await check('WebSocket', targetId);
  const entry = await (await fetch(`${base}/json/new?about:blank`, { method: 'PUT' })).json();
  await check('HTTP', entry.id);
} finally {
  ws.close();
}
