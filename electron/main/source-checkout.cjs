// @ts-check

/**
 * Helpers for running Codiff straight from its source checkout.
 *
 * The app keeps running after its windows close, and a later `codiff` command
 * hands its request to that running copy. A copy started before a rebuild
 * would then keep serving old code. These helpers let the running copy notice
 * that the checkout has changed since it started, and start again from it.
 *
 * An installed app never needs this, because an update replaces the whole app.
 */

const { readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');

/** The variables the `codiff` command uses to tell the app what to open. */
const isLaunchVariable = (/** @type {string} */ name) =>
  name.startsWith('CODIFF_') || name === 'ELECTRON_RENDERER_URL';

/**
 * `getCodeStamp` returns when the checkout's runnable code last changed: the
 * main process's files, and the built window that `vpr build` rewrites.
 *
 * @param {string} root
 */
const getCodeStamp = (root) => {
  const electronRoot = join(root, 'electron');
  const files = [
    join(root, 'dist', 'index.html'),
    ...readdirSync(electronRoot, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith('.cjs'))
      .map((name) => join(electronRoot, name)),
  ];
  return Math.max(...files.map((file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0));
};

/** `getLaunchEnvironment` returns what this launch was asked to open, so a restarted app can open the same thing. */
const getLaunchEnvironment = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => isLaunchVariable(name)));

module.exports = { getCodeStamp, getLaunchEnvironment };
