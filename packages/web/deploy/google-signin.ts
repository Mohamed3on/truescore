// Keeps the server's throwaway Google account (HETZNER.md, THE ACCOUNT) signed in, from the Mac: launchd runs it every
// 15 minutes, and when the server's last mint went out signed out, it signs in again in a Chrome of its own and sends
// the cookies over. What only a person can do (the first sign-in, a check Google asks for) goes to the phone: that
// Chrome's picture on a page of the tailnet, its link sent on Telegram.
//   bun google-signin.ts           sign in if the server has lost it
//   bun google-signin.ts --force   sign in now
//   bun google-signin.ts --setup   ask for the account on the phone page, then sign in
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

const BOX = '65.108.153.112';
const STATE = `${homedir()}/.local/state/truescore-google`;
const TRIED = `${STATE}/tried`;
const RETRY_MS = 24 * 3600_000;
const SERVICE = 'truescore-google';
const CDP = 'http://127.0.0.1:9377';
const PORT = 8765;
const [W, H] = [420, 640];
const MAPS = 'https://www.google.com/maps';
const SIGN_IN = `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(MAPS)}`;

// The cookies that make a Google session; the rest mark the browser as one Google knows, and stay.
const SESSION = /SID/;

const KEYS = { enter: { key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, back: { key: 'Backspace', windowsVirtualKeyCode: 8 }, tab: { key: 'Tab', windowsVirtualKeyCode: 9 } };

type Target = { type: string; url: string; webSocketDebuggerUrl: string };

type Cookie = { name: string; value: string; domain: string; path: string };

type Account = { email: string; password: string };

type FromPhone = { t: 'tap'; x: number; y: number } | { t: 'scroll'; y: number } | { t: 'text'; v: string } | { t: 'key'; k: keyof typeof KEYS } | { t: 'account'; email: string; password: string };

const run = async (cmd: string[], stdin = '') => {
  const p = Bun.spawn(cmd, { stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);

  if (code) throw new Error(`${cmd[0]} exited ${code}: ${err.trim().slice(0, 300)}`);

  return out.trim();
};

const onBox = (user: string, script: string, stdin?: string) => run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', `${user}@${BOX}`, script], stdin);
const alert = (text: string) => onBox('dev', 'bun ~/bots/send.ts ~/oncall --text "$(cat)"', text);

// Whether the last mint Maps answered went out signed in, told by the server's own log. One that failed on the way
// (a dropped connection) says nothing about the account.
const LAST_MINT = `bun -e 'const {Database}=require("bun:sqlite");console.log(new Database("/var/lib/truescore/cache.sqlite",{readonly:true}).query("SELECT data FROM session_events WHERE type=\\"mint\\" AND (data LIKE \\"%result_:_ok_%\\" OR data LIKE \\"%verify-capped%\\") ORDER BY id DESC LIMIT 1").get()?.data)'`;
const signedInOnServer = async () => (await onBox('root', LAST_MINT)).includes('"signedIn":true');

// In the login keychain, as base64 of JSON, so nothing in it needs quoting; passed on stdin, out of `ps`.
const saveAccount = (a: Account) => run(['security', '-i'], `add-generic-password -U -a account -s ${SERVICE} -w ${btoa(JSON.stringify(a))}\n`);

const savedAccount = async (): Promise<Account | undefined> =>
  run(['security', 'find-generic-password', '-a', 'account', '-s', SERVICE, '-w']).then((v) => JSON.parse(atob(v)), () => undefined);

async function openChrome() {
  await run(['open', '-gjna', 'Google Chrome', '--args', `--user-data-dir=${STATE}/chrome`, `--remote-debugging-port=${new URL(CDP).port}`, '--no-first-run', '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials', `--window-size=${W},${H + 90}`, 'about:blank']);

  const pages = (): Promise<Target[]> => fetch(`${CDP}/json`).then((r) => r.json()).then((l: Target[]) => l.filter((t) => t.type === 'page'), () => []);
  const page = await until(20_000, async () => (await pages())[0]);

  if (!page) throw new Error("Chrome didn't open");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  // Chrome gone mid-way would leave every call waiting: launchd starts afresh.
  let closing = false;
  ws.onclose = () => { if (!closing) { console.error('Chrome went away'); process.exit(1); } };

  // Each call names what Chrome's protocol answers it with.
  const waiting = new Map<number, (v: any) => void>();
  let id = 0;
  let onFrame: (jpeg: string) => void = () => {};

  const send = <T = unknown>(method: string, params = {}) => new Promise<T>((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });

  ws.onmessage = ({ data }) => {
    const m = JSON.parse(String(data));

    if (m.id) { waiting.get(m.id)?.(m.result); waiting.delete(m.id); }

    if (m.method === 'Page.screencastFrame') { onFrame(m.params.data); void send('Page.screencastFrameAck', { sessionId: m.params.sessionId }); }
  };

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: false });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  const cookies = async () => (await send<{ cookies: Cookie[] }>('Storage.getCookies')).cookies;

  return {
    cookies,
    goto: (url: string) => send('Page.navigate', { url }),
    // This page alone: Chrome opens pop-ups of its own after a sign-in.
    url: async () => (await pages()).find((t) => t.webSocketDebuggerUrl === page.webSocketDebuggerUrl)?.url ?? '',
    evaluate: async <T>(expression: string) => (await send<{ result: { value: T } }>('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value,
    text: (text: string) => send('Input.insertText', { text }),
    tap: async (x: number, y: number) => { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); },
    scroll: (deltaY: number) => send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: W / 2, y: H / 2, deltaX: 0, deltaY }),
    key: async (name: keyof typeof KEYS) => {
      const key = { ...KEYS[name], code: KEYS[name].key };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key, text: undefined });
    },
    show: (to: (jpeg: string) => void) => { onFrame = to;

 return send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: W * 2, maxHeight: H * 2 }); },
    // The session goes to the server alone: one used in two places is ended by Google.
    forget: async () => { for (const c of await cookies()) if (/(^|\.)google\.[a-z.]+$|youtube/.test(c.domain) && SESSION.test(c.name)) await send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path }); },
    close: async () => { closing = true; await Promise.race([send('Browser.close'), Bun.sleep(3000)]); },
  };
}

type Chrome = Awaited<ReturnType<typeof openChrome>>;

async function until<T>(ms: number, get: () => Promise<T | undefined | false>, every = 500): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(every)) {
    const got = await get();

    if (got) return got;
  }

  return undefined;
}

const mapsCookies = async (chrome: Chrome) => (await chrome.cookies()).filter((c) => c.domain === '.google.com' && '/maps'.startsWith(c.path));

const signedIn = async (chrome: Chrome) =>
  (await chrome.url()).startsWith(MAPS) && (await mapsCookies(chrome)).some((c) => c.name === '__Secure-1PSID');

// The Cookie header Maps gets. Google caps a session without __Secure-1PSIDTS, which a page of its own fetches some
// minutes after the sign-in: asked for here, as that page does.
async function session(chrome: Chrome): Promise<string> {
  await chrome.goto('https://accounts.google.com/robots.txt');
  await until(10_000, () => chrome.evaluate<boolean>("location.host === 'accounts.google.com' && document.readyState === 'complete'"));
  await chrome.evaluate(`void fetch('/RotateCookies', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[000,"-0000000000000000000"]' })`);

  const cookies = await until(20_000, async () => {
    const sent = await mapsCookies(chrome);

    return sent.some((c) => c.name === '__Secure-1PSIDTS') && sent;
  });

  if (!cookies) throw new Error("Google didn't give the session its __Secure-1PSIDTS");

  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

// Where the middle of a control is, once it shows.
const spot = (chrome: Chrome, selector: string) => chrome.evaluate<[number, number] | null>(
  `(() => { const r = [...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.getBoundingClientRect()).find((r) => r.width > 20 && r.height > 10); return r ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`);

// Types into a box and sends it, once the text is seen in it: a box still sliding into place misses the tap.
async function fill(chrome: Chrome, selector: string, text: string): Promise<boolean> {
  const landed = await until(15_000, async () => {
    const at = await spot(chrome, selector);

    if (!at) return false;
    await chrome.tap(...at);

    if (!await chrome.evaluate<boolean>(`document.activeElement?.matches(${JSON.stringify(selector)}) && (document.activeElement.select(), true)`)) return false;
    await chrome.text(text);

    return chrome.evaluate<boolean>(`document.activeElement?.value === ${JSON.stringify(text)}`);
  });

  if (landed) await chrome.key('enter');

  return !!landed;
}

// Types the account in. Whatever else Google asks is left to the person.
async function typeIn(chrome: Chrome, { email, password }: Account): Promise<void> {
  const EMAIL = 'input[type=email], input[name=identifier]';
  const PASSWORD = 'input[type=password]:not([aria-hidden=true])';
  const known = `[data-identifier="${email}" i]`;
  await until(15_000, () => spot(chrome, `${EMAIL}, ${known}, ${PASSWORD}`));
  const account = await spot(chrome, known);

  if (account) await chrome.tap(...account);
  else if (!await spot(chrome, PASSWORD) && !await fill(chrome, EMAIL, email)) return;
  await fill(chrome, PASSWORD, password);
}

// The page for the phone: on the tailnet address alone, under a path no one can guess.
async function openPhonePage(chrome: Chrome, onAccount: (a: Account) => Promise<void>) {
  const ip = (await run(['tailscale', 'ip', '-4'])).split('\n')[0]!;
  const path = `/${crypto.randomUUID()}`;
  const phones = new Set<Bun.ServerWebSocket<unknown>>();
  let frame = '';

  const act = async (m: FromPhone) => {
    if (m.t === 'tap') await chrome.tap(m.x * W, m.y * H);
    else if (m.t === 'scroll') await chrome.scroll(m.y * H);
    else if (m.t === 'text') await chrome.text(m.v);
    else if (m.t === 'key') await chrome.key(m.k);
    else if (m.t === 'account') await onAccount({ email: m.email.trim(), password: m.password });
  };

  const server = Bun.serve({
    hostname: ip, port: PORT,
    fetch: async (req, s) => {
      const { pathname } = new URL(req.url);

      if (pathname === `${path}/ws` && s.upgrade(req)) return undefined;

      return pathname === path
        ? new Response((await Bun.file(`${import.meta.dir}/google-signin.html`).text()).replace('{{ratio}}', `${W}/${H}`).replace('{{account}}', await savedAccount() ? 'hidden' : ''),
          { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
        : new Response('', { status: 404 });
    },
    websocket: {
      open: (p) => { phones.add(p);

 if (frame) p.send(frame); },
      close: (p) => { phones.delete(p); },
      message: (_, m) => { act(JSON.parse(String(m))).catch((e) => console.error('[phone]', e instanceof Error ? e.message : e)); },
    },
  });

  await chrome.show((jpeg) => { frame = jpeg;

 for (const p of phones) p.send(jpeg); });

  return { url: `http://${ip}:${PORT}${path}`, say: (text: string) => { for (const p of phones) p.send(`:${text}`); }, stop: () => server.stop(true) };
}

// The service can write its own code and .env, so root runs neither: they run as the service.
const AS_SERVICE = 'runuser -u truescore -- env HOME=/home/truescore';

// A mint with these cookies, beside the live server, and in a folder of its own.
const TRIAL = `cd /opt/truescore/packages/web && d=$(${AS_SERVICE} mktemp -d) && ${AS_SERVICE} bun --env-file=/opt/truescore/.env -e 'const e=process.env;e.TRUESCORE_ACCOUNT_COOKIES=require("fs").readFileSync(0,"utf8").trim();e.TRUESCORE_CACHE_PATH="'$d'/cache.json";e.TRUESCORE_COOKIES_PATH="'$d'/cookies.json";await (await import("./maps-minter.ts")).mintMapsCreds();process.exit(0)' 2>&1 | grep type=mint; ${AS_SERVICE} rm -r "$d"`;

// Puts the cookies in the server's .env once a mint with them reads reviews: a sign-in Google caps never replaces one
// that works.
async function sendToServer(cookies: string): Promise<boolean> {
  if (/['\n\\]/.test(cookies)) throw new Error("a cookie .env can't hold");
  const trial = await onBox('root', TRIAL, cookies);
  console.log(trial);

  if (!/result=ok .*signedIn=true/.test(trial)) return false;

  await onBox('root', `cd /opt/truescore && ${AS_SERVICE} bun -e 'const fs=require("fs"),p="/opt/truescore/.env",q=String.fromCharCode(39),l="TRUESCORE_ACCOUNT_COOKIES="+q+fs.readFileSync(0,"utf8").trim()+q,t=fs.readFileSync(p,"utf8"),r=/^TRUESCORE_ACCOUNT_COOKIES=.*$/m;fs.writeFileSync(p,r.test(t)?t.replace(r,()=>l):t.trimEnd()+"\\n"+l+"\\n")' && systemctl restart truescore`, cookies);
  await Bun.sleep(15_000);

  return !!await until(40_000, signedInOnServer, 3000);
}

async function signIn(setup: boolean): Promise<void> {
  const chrome = await openChrome();
  let phone: Awaited<ReturnType<typeof openPhonePage>> | undefined;

  try {
    await chrome.forget();
    await chrome.goto(SIGN_IN);
    const account = setup ? undefined : await savedAccount();

    if (account) await typeIn(chrome, account);
    let through = account && await until(30_000, () => signedIn(chrome));

    if (!through) {
      phone = await openPhonePage(chrome, async (a) => { await saveAccount(a); await typeIn(chrome, a); });
      console.log('on the phone page:', phone.url);

      if (!setup) await alert(`Google wants you to sign the TrueScore account in again. Until then, Maps on truescore shows no reviews for new places.\n\nOn your iPhone, with Tailscale on: ${phone.url}`);
      through = await until(RETRY_MS, () => signedIn(chrome), 2000);
    }

    if (!through) throw new Error('nobody signed in');
    phone?.say('Signed in. Checking it on the server…');
    const cookies = await session(chrome);
    await chrome.forget();
    const ok = await sendToServer(cookies);
    phone?.say(ok ? 'Done. You can close this page.' : "The server couldn't use this sign-in.");
    console.log(ok ? 'signed in, and the server uses it' : "signed in, but the server couldn't use it");

    if (ok) await Bun.file(TRIED).delete().catch(() => {});
    else await alert("TrueScore's Google account signed in again, but the server couldn't use it: Maps on truescore still shows no reviews for new places.");
    await Bun.sleep(phone ? 3000 : 0);
  } finally {
    await phone?.stop();
    await chrome.close();
  }
}

const flag = process.argv[2];

mkdirSync(STATE, { recursive: true, mode: 0o700 });

if (flag === '--setup' || flag === '--force') await signIn(flag === '--setup');
else if (!await signedInOnServer() && Date.now() - (await Bun.file(TRIED).exists() ? Bun.file(TRIED).lastModified : 0) > RETRY_MS) {
  await Bun.write(TRIED, '');
  console.log(new Date().toISOString(), 'the server has lost its Google sign-in');
  await signIn(false);
}

process.exit(0);
