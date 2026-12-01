import esbuild from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'fs';
import { resolve } from 'path';
import { TRUESCORE_API_BASE } from './src/shared/api-base';

// `--api-base=<url> --out=<dir>` builds a copy that calls another server (a local
// one, for an e2e run). Never into ./truescore: that's the loaded unpacked extension.
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const API_BASE = arg('api-base');
const OUT = arg('out') ?? 'truescore';

if (API_BASE && resolve(OUT) === resolve('truescore')) throw new Error('--api-base needs --out=<dir>: ./truescore is the loaded unpacked extension');

// React (the base-ui dropdowns) reads NODE_ENV to drop its dev-only checks.
const production = { 'process.env.NODE_ENV': '"production"' };
const define = API_BASE ? { ...production, __TRUESCORE_API_BASE__: JSON.stringify(API_BASE) } : production;

// Clean
rmSync(OUT, { recursive: true, force: true });

mkdirSync(`${OUT}/sites`, { recursive: true });

mkdirSync(`${OUT}/popup`, { recursive: true });

// Bundle site scripts
await esbuild.build({
  entryPoints: [
    'src/sites/airbnb.ts',
    'src/sites/airbnb-search.ts',
    'src/sites/airbnb-map.ts',
    'src/sites/amazon-search.ts',
    'src/sites/amazon-product.ts',
    'src/sites/booking-search.ts',
    'src/sites/booking-hotel.ts',
    'src/sites/decathlon-pdp.ts',
    'src/sites/decathlon-plp.ts',
    'src/sites/uniqlo-pdp.ts',
    'src/sites/uniqlo-plp.ts',
    'src/sites/ikea-pdp.ts',
    'src/sites/ikea-plp.ts',
    'src/sites/dm-pdp.ts',
    'src/sites/dm-plp.ts',
    'src/sites/docmorris-pdp.ts',
    'src/sites/docmorris-plp.ts',
    'src/sites/rossmann-pdp.ts',
    'src/sites/rossmann-plp.ts',
    'src/sites/otto-pdp.ts',
    'src/sites/otto-plp.ts',
    'src/sites/printful-pdp.ts',
    'src/sites/printful-plp.ts',
    'src/sites/mediamarkt-pdp.ts',
    'src/sites/mediamarkt-plp.ts',
    'src/sites/bjjfanatics-pdp.ts',
    'src/sites/progress-pdp.ts',
    'src/sites/progress-plp.ts',
    'src/sites/tatami-pdp.ts',
    'src/sites/tatami-plp.ts',
    'src/sites/bjjfanatics-plp.ts',
    'src/sites/helpfulcrowd-pdp.ts',
    'src/sites/helpfulcrowd-plp.ts',
    'src/sites/etsy.ts',
    'src/sites/etsy-pdp.ts',
    'src/sites/aliexpress.ts',
    'src/sites/aliexpress-pdp.ts',
    'src/sites/goodreads.ts',
    'src/sites/gmaps.ts',
    'src/sites/gmaps-bridge.ts',
    'src/sites/gmaps-capture.ts',
    'src/sites/gmaps-search.ts',
    'src/sites/imdb.ts',
    'src/sites/letterboxd.ts',
    'src/sites/letterboxd-log.ts',
    'src/sites/reddit.ts',
    'src/sites/transfermarkt.ts',
    'src/sites/vinted.ts',
  ],
  bundle: true,
  outdir: `${OUT}/sites`,
  format: 'iife',
  target: ['chrome120'],
  minify: false,
  jsx: 'automatic',
  define,
});

// Bundle background
await esbuild.build({
  entryPoints: ['src/background.ts'],
  bundle: true,
  outdir: OUT,
  format: 'iife',
  target: ['chrome120'],
  minify: false,
  define,
});

// Bundle popup
await esbuild.build({
  entryPoints: ['src/popup/popup.ts'],
  bundle: true,
  outdir: `${OUT}/popup`,
  format: 'iife',
  target: ['chrome120'],
  minify: false,
  define,
});

// Static assets
if (API_BASE) {
  const manifest = JSON.parse(readFileSync('src/manifest.json', 'utf8'));
  manifest.host_permissions = manifest.host_permissions.map((p: string) => (p === `${TRUESCORE_API_BASE}/*` ? `${API_BASE}/*` : p));
  writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 2));
} else cpSync('src/manifest.json', `${OUT}/manifest.json`);

cpSync('src/saturn-bv-rules.json', `${OUT}/saturn-bv-rules.json`);

cpSync('src/icons', `${OUT}/icons`, { recursive: true });

cpSync('src/popup/popup.html', `${OUT}/popup/popup.html`);

cpSync('src/popup/popup.css', `${OUT}/popup/popup.css`);

cpSync('src/styles/amazon-product.css', `${OUT}/sites/amazon-product.css`);

cpSync('src/styles/gmaps.css', `${OUT}/sites/gmaps.css`);

cpSync('src/styles/booking-hotel.css', `${OUT}/sites/booking-hotel.css`);

cpSync('src/styles/select.css', `${OUT}/sites/select.css`);

cpSync('src/styles/booking-search.css', `${OUT}/sites/booking-search.css`);

cpSync('src/styles/letterboxd.css', `${OUT}/sites/letterboxd.css`);

cpSync('src/styles/imdb.css', `${OUT}/sites/imdb.css`);

cpSync('src/styles/reddit.css', `${OUT}/sites/reddit.css`);

console.log(`Build complete → ./${OUT}/`);

// `--watch`: rebuild (in a fresh process, one at a time) whenever the sources change.
if (process.argv.includes('--watch')) {
  const args = process.argv.slice(2).filter((a) => a !== '--watch');
  let timer: Timer;
  let queue = Promise.resolve();

  for (const dir of ['src', '../gmaps-shared/src'])
    watch(dir, { recursive: true }, (_, name) => {
      // cpSync of src/icons fires an event on that directory; only file changes count
      if (name && statSync(`${dir}/${name}`, { throwIfNoEntry: false })?.isDirectory()) return;

      clearTimeout(timer);
      timer = setTimeout(() => (queue = queue.then(() => Bun.spawn(['bun', 'build.ts', ...args], { stdio: ['inherit', 'inherit', 'inherit'] }).exited.then(() => {}))), 200);
    });
  console.log('Watching src/ and gmaps-shared/src/ for changes…');
}
