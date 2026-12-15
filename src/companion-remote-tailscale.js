'use strict';
/*
 * Persistent public Companion transport using Tailscale Funnel.
 * Public traffic is confined to the existing loopback-only Companion gateway.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { createCompanionGateway } = require('./companion-remote');

function findTailscaleExecutable() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || 'tailscale';
}
function runTailscale(executable, args, timeout = 35000) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      const output = [stdout, stderr].filter(Boolean).join('\n').trim();
      if (error) {
        const wrapped = new Error(output || error.message || 'Tailscale command failed.');
        wrapped.code = error.code;
        return reject(wrapped);
      }
      resolve(output);
    });
  });
}
function parseStatus(output) {
  try { return JSON.parse(output); }
  catch (_) { throw new Error('Tailscale returned an unreadable status response.'); }
}
function getStableHostname(status) {
  const dnsName = String(status?.Self?.DNSName || '').replace(/\.$/, '').toLowerCase();
  if (!dnsName || !/^[a-z0-9.-]+\.ts\.net$/.test(dnsName)) {
    throw new Error('Tailscale is not connected to a tailnet with MagicDNS enabled. Sign in and enable MagicDNS.');
  }
  if (status.BackendState && status.BackendState !== 'Running') {
    throw new Error('Tailscale is not connected. Current state: ' + status.BackendState);
  }
  return dnsName;
}
async function start({ apiPort, log = console.log, onSetupRequired } = {}) {
  if (process.platform !== 'win32') throw new Error('Tailscale Funnel auto-start currently supports Windows only.');
  const port = Number(apiPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local POS API port.');
  const executable = findTailscaleExecutable();
  let output;
  try { output = await runTailscale(executable, ['status', '--json'], 12000); }
  catch (error) {
    if (error.code === 'ENOENT') {
      try { onSetupRequired?.(); } catch (_) {}
      throw new Error('Tailscale is not installed. Install it from the official page, sign in once, then restart SamarinaPOS.');
    }
    throw new Error('Tailscale is installed but not ready: ' + error.message);
  }
  const hostname = getStableHostname(parseStatus(output));
  const gateway = await createCompanionGateway(port);
  try {
    // --bg persists across reboot; reapplying refreshes the local gateway port.
    await runTailscale(executable, ['funnel', '--bg', '--https=443', 'http://127.0.0.1:' + gateway.port], 30000);
    const refreshed = parseStatus(await runTailscale(executable, ['status', '--json'], 12000));
    if (getStableHostname(refreshed) !== hostname) throw new Error('Tailscale device DNS name changed during Funnel setup.');
    log('[Companion Remote] Permanent Funnel active: https://' + hostname + '/mobile/');
    return {
      url: 'https://' + hostname,
      hostname,
      gateway: gateway.server,
      stop() { try { gateway.server.close(); } catch (_) {} },
    };
  } catch (error) {
    try { gateway.server.close(); } catch (_) {}
    const message = String(error.message || error);
    if (/login|not logged|not authenticated|needs login/i.test(message)) {
      throw new Error('Tailscale needs a one-time sign-in. Open Tailscale from the Windows tray, sign in, then restart SamarinaPOS.');
    }
    if (/funnel|nodeattr|policy|not allowed|permission|approval/i.test(message)) {
      throw new Error('Tailscale Funnel needs one-time approval in the Tailscale admin console. ' + message);
    }
    throw new Error('Could not activate Tailscale Funnel: ' + message);
  }
}
module.exports = { start, findTailscaleExecutable, getStableHostname, parseStatus };
