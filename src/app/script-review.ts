import { scriptDigest, suiteScripts, type Recipe } from '../policy/index.js';
import { readRegular } from '../storage/files.js';

/** Only return the exact pinned package scripts for a reviewed revision. Never store their text. */
export function matchingCommands(recipe: Recipe, values: unknown): Record<string, string> {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return {};
  const scripts = values as Record<string, unknown>;
  const entries = new Map<string, string>();
  for (const { script, scriptDigest: pin } of recipe.suites.flatMap(suiteScripts)) {
    if (!Object.hasOwn(scripts, script)) continue;
    const value = scripts[script];
    if (typeof value === 'string' && scriptDigest(value) === pin) entries.set(script, value);
  }
  return Object.fromEntries(entries);
}

export function checkoutCommands(checkout: string, recipe: Recipe) {
  try {
    const { bytes } = readRegular(checkout, 'package.json');
    if (bytes.length <= 4_194_304)
      return matchingCommands(recipe, JSON.parse(bytes.toString('utf8')).scripts);
  } catch {
    // A missing, edited or unsafe file has no reviewable commands. Do not expose the source path.
  }
  return {};
}
