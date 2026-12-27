const { readFileSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

// The marker belongs to one launch. Never remove a replacement or adopt an existing file.
module.exports = function markRunning() {
  const marker = join(__dirname, '.ziportal-running');
  const identity = JSON.stringify({ pid: process.pid, launch: randomUUID() });
  try {
    writeFileSync(marker, identity, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new Error('Atlas already has a running marker. Check the other launch first.');
    throw error;
  }
  const release = () => {
    try {
      if (readFileSync(marker, 'utf8') === identity) unlinkSync(marker);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Could not clear the Atlas running marker.');
    }
  };
  process.once('exit', release);
  return release;
};
