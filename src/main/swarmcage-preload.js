'use strict';
// Preload of the swarm cage. cage() copies this file into the temp folder of the run and adds it to
// NODE_OPTIONS as --require, so every node process of the cage loads it.
//
// What it does, only inside the cage:
//  - child_process.spawn: drops the empty arguments '--allow-fs-read=' and '--allow-fs-write=' (the test runner of
//    node 24 builds them from empty options and then node refuses to start the child); when the child's env has no
//    permission flag in NODE_OPTIONS, adds the cage's NODE_OPTIONS to it, and TEMP/TMP/TMPDIR when they are missing.
//    So a child started with env {} is caged again. It patches the prototype: the test runner takes spawn before this
//    file runs, so patching the module export would miss it.
//  - spawn, spawnSync, exec, execFile, execFileSync, execSync, fork (the exports, see the loop below): the same for
//    their env option, done before the original runs (only when env is given); promisify.custom of exec and execFile
//    is kept.
//
// This file is NOT a security boundary. A program can drop this preload, call the native bindings or start a child
// through a path that is not patched. It only adds limits and repairs the arguments; the real limit is the Node
// permission model that cage() switches on with the flag in NODE_OPTIONS.
const cp = require('child_process');
const util = require('util');

// the cage's own settings, read once when this process starts (they come from the cage's NODE_OPTIONS and env)
const remembered = {
  NODE_OPTIONS: process.env.NODE_OPTIONS || '',
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  TMPDIR: process.env.TMPDIR,
};

const EMPTY_ARGS = new Set(['--allow-fs-read=', '--allow-fs-write=']);
const PERMISSION_TOKENS = ['--permission', '--experimental-permission'];

/** True when a NODE_OPTIONS value has the permission flag (quotes around the token are ignored). */
function hasPermission(value) {
  const tokens = String(value).replace(/"/g, '').split(/\s+/);
  return PERMISSION_TOKENS.some((t) => tokens.includes(t));
}

/** The cage's NODE_OPTIONS added to a child's NODE_OPTIONS value (kept first). */
function withCage(current) {
  if (!remembered.NODE_OPTIONS) return current;
  return current ? `${current} ${remembered.NODE_OPTIONS}` : remembered.NODE_OPTIONS;
}

/** Child's env as an array of 'KEY=value' pairs (what spawn passes to the native layer). */
function fixPairs(pairs) {
  const out = pairs.slice();
  const idx = out.findIndex((p) => /^NODE_OPTIONS=/i.test(p));
  const current = idx >= 0 ? out[idx].slice(out[idx].indexOf('=') + 1) : '';
  if (!hasPermission(current) && remembered.NODE_OPTIONS) {
    if (idx >= 0) out[idx] = `NODE_OPTIONS=${withCage(current)}`;
    else out.push(`NODE_OPTIONS=${withCage(current)}`);
  }
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) {
    if (!remembered[key]) continue;
    if (!out.some((p) => p.split('=')[0].toUpperCase() === key)) out.push(`${key}=${remembered[key]}`);
  }
  return out;
}

/** The same for an env object (spawnSync, execFileSync, execSync). Returns a new object. */
function fixEnvObject(env) {
  const out = { ...env };
  const key = Object.keys(out).find((k) => k.toUpperCase() === 'NODE_OPTIONS') || 'NODE_OPTIONS';
  const current = out[key] === undefined ? '' : String(out[key]);
  if (!hasPermission(current) && remembered.NODE_OPTIONS) out[key] = withCage(current);
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) {
    if (!remembered[name]) continue;
    if (!Object.keys(out).some((k) => k.toUpperCase() === name)) out[name] = remembered[name];
  }
  return out;
}

// spawn: the prototype method is what every public spawn call ends in
const origSpawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function spawn(options) {
  if (options && typeof options === 'object') {
    if (Array.isArray(options.args)) options.args = options.args.filter((a) => !EMPTY_ARGS.has(a));
    if (Array.isArray(options.envPairs)) options.envPairs = fixPairs(options.envPairs);
  }
  return origSpawn.call(this, options);
};

/** Index of the options object in the arguments of spawnSync/execFileSync/execSync, or -1. */
function optionsIndex(args) {
  for (let i = args.length - 1; i >= 1; i--) {
    const a = args[i];
    if (a && typeof a === 'object' && !Array.isArray(a)) return i;
  }
  return -1;
}

/** The arguments with the env of the options object fixed (a new array and a new options object); others as they are. */
function fixArgs(args) {
  const i = optionsIndex(args);
  if (i < 0 || !args[i].env || typeof args[i].env !== 'object') return args;
  const out = args.slice();
  out[i] = { ...args[i], env: fixEnvObject(args[i].env) };
  return out;
}

// The public functions. The env is fixed HERE, before the original runs: node 24 copies the permission flags into
// options.env itself (unquoted, inside normalizeSpawnArguments) when the env has no permission flag, and with an
// empty env that string breaks on paths with spaces. exec and execFile also call each other through the exports,
// so the wrapper catches them too. promisify.custom is kept and its arguments are fixed the same way (the custom
// version of execFile calls the original function directly, so it must get the fixed arguments from here).
for (const name of ['spawn', 'spawnSync', 'exec', 'execFile', 'execFileSync', 'execSync', 'fork']) {
  const orig = cp[name];
  if (typeof orig !== 'function') continue;
  const wrapper = function patched(...args) {
    return orig.apply(this, fixArgs(args));
  };
  const custom = orig[util.promisify.custom];
  if (typeof custom === 'function') {
    Object.defineProperty(wrapper, util.promisify.custom, {
      value: function patchedCustom(...args) { return custom.apply(this, fixArgs(args)); },
    });
  }
  cp[name] = wrapper;
}

// the ESM view of the builtin (import { spawnSync } from 'child_process') follows the patched exports
require('module').syncBuiltinESMExports();
