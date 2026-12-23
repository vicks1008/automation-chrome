// macOS live test for focus-watch. Makes the automation Chrome take focus the ways
// the guard cannot block, then reads the macOS log for how long it stayed in front.
// Uses only its own pages. The screen may flicker for an instant per case.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';

const MAX_MS = 250;
const base = `http://127.0.0.1:${Number(process.env.FOCUS_GUARD_LISTEN_PORT || 9333)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (command, args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1e8 });
const chromePid = read('lsof', ['-tiTCP:9335', '-sTCP:LISTEN']).trim();

const { webSocketDebuggerUrl } = await (await fetch(`${base}/json/version`)).json();
const ws = new WebSocket(webSocketDebuggerUrl);
await once(ws, 'open');
let id = 0;
const waiting = new Map();
ws.addEventListener('message', ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id) waiting.get(msg.id)?.(msg);
  // Leave the dialog up briefly, as a real client does before it answers.
  else if (msg.method === 'Page.javascriptDialogOpening') {
    setTimeout(() => call('Page.handleJavaScriptDialog', { accept: true }, msg.sessionId), 300);
  }
});
function call(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const requestId = ++id;
    waiting.set(requestId, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id: requestId, method, params, sessionId }));
  });
}
const evaluate = (sessionId, expression) => call('Runtime.evaluate', { expression, userGesture: true }, sessionId);

const cases = {
  'page opens a tab': (s) => evaluate(s, `window.open('about:blank')`),
  'page opens a popup': (s) => evaluate(s, `window.open('about:blank', 'probe', 'width=300,height=300')`),
  '"Leave site?" dialog': async (s) => {
    await evaluate(s, `addEventListener('beforeunload', (e) => e.preventDefault())`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', { type, x: 50, y: 50, button: 'left', clickCount: 1 }, s);
    }
    await call('Page.reload', {}, s);
  },
};

const began = new Date(Date.now() - 1000);
const steps = [];
try {
  for (const [name, run] of Object.entries(cases)) {
    const { targetId } = await call('Target.createTarget', { url: 'data:text/html,<body style="height:100vh">focus-watch probe</body>' });
    try {
      const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
      await call('Page.enable', {}, sessionId);
      await sleep(1000);
      const start = Date.now();
      await run(sessionId);
      await sleep(1500);
      steps.push({ name, start, end: Date.now() });
    } finally {
      const { targetInfos } = await call('Target.getTargets');
      for (const child of targetInfos.filter((t) => t.openerId === targetId)) await call('Target.closeTarget', { targetId: child.targetId });
      await call('Target.closeTarget', { targetId });
    }
  }
} finally {
  ws.close();
}

const local = `${began.toLocaleDateString('sv')} ${began.toLocaleTimeString('sv')}`;
const fronts = [...read('/usr/bin/log', ['show', '--start', local, '--style', 'compact', '--predicate',
  'process == "launchservicesd" AND eventMessage CONTAINS "SETFRONT"'])
  .matchAll(/^(\S+ \S+) .*SETFRONT: pid=(\d+)/gm)].map(([, time, pid]) => ({ pid, at: new Date(time.replace(' ', 'T')).getTime() }));

for (const { name, start, end } of steps) {
  const held = fronts.flatMap(({ pid, at }, i) => (
    pid === chromePid && at >= start - 50 && at <= end ? [(fronts[i + 1]?.at ?? Infinity) - at] : []));
  console.log(`${name}: ${held.length ? `took focus, returned after ${held.join(' + ')} ms` : 'did not take focus'}`);
  assert.ok(held.every((ms) => ms <= MAX_MS), `${name}: Chrome kept the front (is focus-watch running?)`);
}
