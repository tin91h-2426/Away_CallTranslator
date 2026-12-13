#!/usr/bin/env node
// Build-time hardening: obfuscate the app's own JS files IN PLACE before packaging,
// so the installed app does not ship readable source. Runs on the CI runner only,
// right before electron-builder; the repo copy (and dev `npm start`) stays plain source.
// Keep module/file names as plain strings (reservedStrings) so require()/addModule() paths
// (including the dynamic require(path.join(..., 'stt-engine.js')) in engine-host.js /
// stt-worker.js, and audioWorklet.addModule('audio-worklet.js') in renderer.js) still resolve.
const fs = require('path').join; // no-op require to silence unused lint tools
const path = require('path');
const fsm = require('fs');
const JO = require('javascript-obfuscator');

const SRC = path.join(__dirname, '..', 'src');

// target 'node': runs under Electron's Node (main process, preload, worker, helper modules)
const NODE_FILES = [
  'main.js', 'preload.js', 'phrases-preload.js', 'recorder-preload.js', 'settings.js', 'ai.js',
  'local-stt.js', 'engine-host.js', 'stt-engine.js', 'stt-worker.js',
  'deepgram.js', 'groq-stt.js', 'groq-chat.js', 'knowledge.js', 'live-client.js', 'license-online.js', 'me-live.js', 'duck.js',
];
// target 'browser': runs in a renderer <script> or an AudioWorklet, no require/module system
const BROWSER_FILES = ['renderer.js', 'phrases.js', 'phrases-win.js', 'audio-worklet.js', 'recorder.js'];

const RESERVED = [
  'main\\.js', 'preload\\.js', 'phrases-preload\\.js', 'recorder-preload\\.js', 'recorder\\.js', 'recorder\\.html', 'icon\\.png', 'phrases-win\\.js', 'phrases\\.js',
  'renderer\\.js', 'audio-worklet\\.js', 'settings\\.js', 'ai\\.js', 'local-stt\\.js',
  'engine-host\\.js', 'stt-engine\\.js', 'stt-worker\\.js', 'deepgram\\.js', 'groq-stt\\.js', 'groq-chat\\.js',
  'knowledge\\.js', 'live-client\\.js', 'license-online\\.js', 'me-live\\.js', 'duck\\.js', 'index\\.html', 'phrases\\.html', 'styles\\.css',
];

function run(file, target) {
  const p = path.join(SRC, file);
  if (!fsm.existsSync(p)) { console.error('obf: skip (not found) ' + file); return; }
  const code = fsm.readFileSync(p, 'utf8');
  const out = JO.obfuscate(code, {
    compact: true,
    target,
    identifierNamesGenerator: 'mangled-shuffled',
    renameGlobals: false,
    stringArray: true,
    stringArrayThreshold: 0.8,
    stringArrayEncoding: ['base64'],
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayWrappersCount: 2,
    stringArrayWrappersType: 'function',
    splitStrings: true,
    splitStringsChunkLength: 12,
    reservedStrings: RESERVED,
    numbersToExpressions: true,
    simplify: true,
    selfDefending: target === 'browser', // self-defending wrapper can misbehave under Node's module loader
    debugProtection: false,
    disableConsoleOutput: false,
    controlFlowFlattening: false, // too costly for files this size
  }).getObfuscatedCode();
  fsm.writeFileSync(p, out);
  console.error('obf: ' + file + ' ' + code.length + ' -> ' + out.length + ' bytes');
}

NODE_FILES.forEach((f) => run(f, 'node'));
BROWSER_FILES.forEach((f) => run(f, 'browser'));
