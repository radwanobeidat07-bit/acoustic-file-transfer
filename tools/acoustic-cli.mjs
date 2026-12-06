#!/usr/bin/env node
/**
 * V15 command-line tool (offline; local files only — no network, no audio devices).
 *
 *   npm run build:sdk                      # once: bundles src/sdk/offline.ts into dist-sdk/
 *   node tools/acoustic-cli.mjs encode <file> [-o out.wav] [--speaker] [--password <pw>] [--amplitude 0.35] [--rate 44100|48000]
 *   node tools/acoustic-cli.mjs decode <recording.wav> [-o <dir>] [--password <pw>]
 *   node tools/acoustic-cli.mjs manifest <old-file> [-o old.aftm]
 *   node tools/acoustic-cli.mjs delta <old.aftm> <new-file> [-o new.aftd]
 *   node tools/acoustic-cli.mjs apply <old-file> <new.aftd> [-o rebuilt]
 *   node tools/acoustic-cli.mjs inspect <hex>
 *   node tools/acoustic-cli.mjs channels
 *
 * Play an encoded WAV through any speaker near a device running the app (Receive, or Lab →
 * Data capsules → Open), or decode a recording made elsewhere. Decoded files are written only
 * after their SHA-256 matches. Exit code 0 = success, 1 = nothing verified / error, 2 = usage.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const bundle = join(here, '..', 'dist-sdk', 'acoustic-offline.mjs');
if (!existsSync(bundle)) {
  console.error('SDK bundle missing: run `npm run build:sdk` first.');
  process.exit(2);
}
const sdk = await import(pathToFileURL(bundle).href);

const MIME = { txt: 'text/plain', md: 'text/markdown', json: 'application/json', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', csv: 'text/csv', html: 'text/html', zip: 'application/zip', wav: 'audio/wav', mp3: 'audio/mpeg' };
const mimeOf = (p) => MIME[p.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

function parse(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') opt.out = argv[++i];
    else if (a === '--password') opt.password = argv[++i];
    else if (a === '--amplitude') opt.amplitude = Number(argv[++i]);
    else if (a === '--rate') opt.rate = Number(argv[++i]);
    else if (a === '--speaker') opt.speaker = true;
    else if (a === '-h' || a === '--help') opt.help = true;
    else pos.push(a);
  }
  return { pos, opt };
}

function usage(code = 2) {
  const text = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith(' *   node') || l.startsWith(' *   npm')).map((l) => l.slice(3)).join('\n');
  console.log(`Acoustic SDK ${sdk.SDK_VERSION} — offline tools\n\n${text}`);
  process.exit(code);
}

const bytes = (p) => new Uint8Array(readFileSync(resolve(p)));
const [cmd, ...rest] = process.argv.slice(2);
const { pos, opt } = parse(rest);
if (!cmd || opt.help) usage(cmd ? 0 : 2);

try {
  switch (cmd) {
    case 'encode': {
      if (pos.length !== 1) usage();
      const src = pos[0];
      const r = await sdk.encodeFile({ name: basename(src), mime: mimeOf(src), bytes: bytes(src) }, { profile: opt.speaker ? 'speaker' : 'quiet', password: opt.password, amplitude: opt.amplitude, sampleRate: opt.rate });
      const out = opt.out ?? `${basename(src)}.${opt.speaker ? 'speaker' : 'quiet'}.wav`;
      writeFileSync(out, r.wav);
      console.log(`${out}: ${r.seconds.toFixed(1)} s, ${r.bursts} bursts, ${r.sampleRate} Hz${r.encrypted ? ', encrypted' : ''}${opt.speaker ? ' (audible speaker-compatible band)' : ' (quiet band — keep it lossless)'}`);
      break;
    }
    case 'decode': {
      if (pos.length !== 1) usage();
      const d = await sdk.decodeWavFile(bytes(pos[0]));
      if (d.appFrames.length) console.log(`${d.appFrames.length} APP frame(s) found (messages/presence; not decoded here).`);
      if (!d.files.length) { console.error('No complete, verified file found in this recording.'); process.exit(1); }
      const dir = opt.out ?? '.';
      mkdirSync(dir, { recursive: true });
      for (const f of d.files) {
        let file = f;
        if (sdk.isCapsule(f.bytes)) {
          if (!opt.password) { console.error(`${f.name}: encrypted capsule — pass --password to open it.`); process.exitCode = 1; continue; }
          const o = await sdk.openCapsule(f.bytes, opt.password);
          file = { ...o, sha256: f.sha256 };
        }
        const name = basename(file.name).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || 'received.bin';
        writeFileSync(join(dir, name), file.bytes);
        console.log(file !== f
          ? `${join(dir, name)}: ${file.bytes.length} bytes, decrypted and authenticated (AES-GCM; encrypted container SHA-256 ${f.sha256} verified)`
          : `${join(dir, name)}: ${file.bytes.length} bytes, SHA-256 ${f.sha256} verified`);
      }
      break;
    }
    case 'manifest': {
      if (pos.length !== 1) usage();
      const m = sdk.encodeManifest(sdk.buildManifest(bytes(pos[0])));
      const out = opt.out ?? `${basename(pos[0])}.aftm`;
      writeFileSync(out, m);
      console.log(`${out}: ${m.length} bytes`);
      break;
    }
    case 'delta': {
      if (pos.length !== 2) usage();
      const m = sdk.decodeManifest(bytes(pos[0]));
      if (!m) throw new Error('not a valid manifest');
      const target = bytes(pos[1]);
      const d = sdk.buildDelta(m, target);
      const out = opt.out ?? `${basename(pos[1])}.aftd`;
      writeFileSync(out, d);
      console.log(`${out}: ${d.length} bytes (new file ${target.length} bytes)`);
      break;
    }
    case 'apply': {
      if (pos.length !== 2) usage();
      const r = sdk.applyDelta(bytes(pos[0]), bytes(pos[1]));
      const out = opt.out ?? `${basename(pos[0])}.updated`;
      writeFileSync(out, r);
      console.log(`${out}: ${r.length} bytes, SHA-256 verified against the new version`);
      break;
    }
    case 'inspect': {
      const hex = pos.join('').replace(/[^0-9a-f]/gi, '');
      if (!hex || hex.length % 2) usage();
      const d = sdk.decodeApp(Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16)));
      if (!d.ok) throw new Error(`not an APP frame: ${d.reason}`);
      const f = d.frame;
      console.log(JSON.stringify({ kind: sdk.APP_KIND_NAMES[f.kind] ?? f.kind, secure: f.secure, src: sdk.formatShortId(f.src), dst: f.dst ? sdk.formatShortId(f.dst) : 'everyone', channel: f.chan, id: f.id, relay: f.relay ?? null, payloadBytes: f.payload.length }, null, 2));
      break;
    }
    case 'channels': {
      for (const c of sdk.PHYSICAL_CHANNELS) {
        const i = sdk.channelInfo(c);
        console.log(`${c.name.padEnd(14)} ${(i.loHz / 1000).toFixed(2)}–${(i.hiHz / 1000).toFixed(2)} kHz  ${i.carriers} carriers  ${i.rawBitrateByMode[0].bps}/${i.rawBitrateByMode[1].bps} bit/s raw`);
      }
      break;
    }
    default:
      usage();
  }
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
