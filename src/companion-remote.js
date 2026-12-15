'use strict';

/*
 * Temporary, no-domain remote access for the Samarina Companion.
 *
 * Cloudflare Quick Tunnel terminates HTTPS publicly. This tiny loopback-only
 * gateway deliberately forwards ONLY the companion web app, its dedicated
 * API, and product uploads. It never forwards the general POS API, desktop
 * frontend, runtime/health endpoints, or MongoDB.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');

const ALLOWED_PATHS = [
  /^\/mobile(?:\/|$)/,
  /^\/api\/samarina\/v1(?:\/|$)/,
  /^\/samarina\/v1(?:\/|$)/,
  /^\/uploads(?:\/|$)/,
];

function isAllowedPath(requestUrl) {
  let pathname;
  try { pathname = new URL(requestUrl, 'http://localhost').pathname; }
  catch (_) { return false; }
  if (pathname.includes('\0') || pathname.includes('\\')) return false;
  if (/^\/uploads(?:\/|$)/.test(pathname)) {
    // Companion product thumbnails only; never expose uploaded documents or other files.
    return /\.(?:png|jpe?g|webp|gif|svg)$/i.test(pathname);
  }
  return ALLOWED_PATHS.some((pattern) => pattern.test(pathname) && !/^\/uploads(?:\/|$)/.test(pathname));
}

function downloadFile(url, destination, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects downloading cloudflared.'));
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' ||
        !['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].includes(parsed.hostname)) {
      return reject(new Error('Refusing an untrusted cloudflared download host.'));
    }
    const request = https.get(parsed, { headers: { 'User-Agent': 'SamarinaPOS-Companion' }, timeout: 45000 }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const next = new URL(response.headers.location, parsed).toString();
        response.resume();
        return resolve(downloadFile(next, destination, redirects + 1));
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error('cloudflared download failed (HTTP ' + response.statusCode + ').'));
      }
      const output = fs.createWriteStream(destination);
      response.pipe(output);
      output.once('finish', () => output.close(resolve));
      output.once('error', reject);
    });
    request.once('timeout', () => request.destroy(new Error('cloudflared download timed out.')));
    request.once('error', reject);
  });
}

async function ensureCloudflared(userDataPath) {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('Automatic Quick Tunnel setup currently supports Windows 64-bit only.');
  }
  const directory = path.join(userDataPath, 'companion-remote');
  fs.mkdirSync(directory, { recursive: true });
  const executable = path.join(directory, 'cloudflared.exe');
  if (!fs.existsSync(executable) || fs.statSync(executable).size < 5 * 1024 * 1024) {
    const temporary = executable + '.download';
    try {
      await downloadFile(
        'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
        temporary
      );
      if (fs.statSync(temporary).size < 5 * 1024 * 1024) throw new Error('Downloaded cloudflared file is unexpectedly small.');
      fs.rmSync(executable, { force: true });
      fs.renameSync(temporary, executable);
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }); } catch (_) {}
      throw error;
    }
  }
  return executable;
}

function createCompanionGateway(apiPort) {
  const gateway = http.createServer((incoming, outgoing) => {
    if (!isAllowedPath(incoming.url)) {
      incoming.resume();
      outgoing.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return outgoing.end('Not found');
    }
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(incoming.method)) {
      incoming.resume();
      outgoing.writeHead(405, { Allow: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' });
      return outgoing.end();
    }
    // Do not let a public caller forge proxy identity or hop-by-hop headers.
    // Funnel terminates HTTPS before this loopback gateway, so the upstream
    // Companion API receives a trusted HTTPS indication and the actual local
    // proxy peer rather than attacker-controlled X-Forwarded-* values.
    const headers = { ...incoming.headers, host: '127.0.0.1:' + apiPort };
    for (const name of Object.keys(headers)) {
      if (/^(?:connection|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|transfer-encoding|upgrade|cf-|x-forwarded-|x-real-ip$)/i.test(name)) {
        delete headers[name];
      }
    }
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-for'] = incoming.socket.remoteAddress || '127.0.0.1';
    headers['x-real-ip'] = incoming.socket.remoteAddress || '127.0.0.1';
    const upstream = http.request({
      hostname: '127.0.0.1',
      port: apiPort,
      method: incoming.method,
      path: incoming.url,
      headers,
    }, (response) => {
      outgoing.writeHead(response.statusCode || 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.once('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502, { 'Cache-Control': 'no-store' });
      outgoing.end('Companion service unavailable');
    });
    incoming.pipe(upstream);
    outgoing.once('close', () => upstream.destroy());
  });
  return new Promise((resolve, reject) => {
    gateway.once('error', reject);
    gateway.listen(0, '127.0.0.1', () => {
      const address = gateway.address();
      resolve({ server: gateway, port: address.port });
    });
  });
}

async function start({ apiPort, userDataPath, log = console.log } = {}) {
  if (process.platform !== 'win32') throw new Error('Quick Tunnel auto-start is supported on Windows only.');
  if (!Number.isInteger(Number(apiPort)) || Number(apiPort) < 1 || Number(apiPort) > 65535) {
    throw new Error('Invalid local POS API port.');
  }
  const executable = await ensureCloudflared(userDataPath);
  const gateway = await createCompanionGateway(Number(apiPort));
  const child = spawn(executable, [
    'tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + gateway.port,
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  let settled = false;
  let output = '';
  let timeout;
  const cleanup = () => {
    clearTimeout(timeout);
    gateway.server.close();
  };
  const result = await new Promise((resolve, reject) => {
    const inspect = (chunk) => {
      output = (output + chunk.toString()).slice(-16000);
      const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (!settled && match) {
        settled = true;
        clearTimeout(timeout);
        const url = match[0];
        log('[Companion Remote] Quick Tunnel ready: ' + url + '/mobile/');
        resolve({ url, child, gateway: gateway.server });
      }
    };
    child.stdout.on('data', inspect);
    child.stderr.on('data', inspect);
    child.once('error', (error) => {
      if (!settled) { settled = true; cleanup(); reject(error); }
    });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('cloudflared exited before creating a tunnel (code ' + code + '). ' + output.slice(-1200)));
      } else {
        try { gateway.server.close(); } catch (_) {}
        log('[Companion Remote] cloudflared exited (' + code + ').');
      }
    });
    timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        cleanup();
        reject(new Error('Timed out waiting for the Cloudflare Quick Tunnel. ' + output.slice(-1200)));
      }
    }, 60000);
  });
  return {
    ...result,
    stop() {
      try { result.child.kill(); } catch (_) {}
      try { result.gateway.close(); } catch (_) {}
    },
  };
}

module.exports = { start, isAllowedPath, createCompanionGateway };
