'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getStableHostname, parseStatus } = require('../src/companion-remote-tailscale');
test('uses the stable Tailscale MagicDNS hostname', () => {
  assert.equal(getStableHostname({ BackendState: 'Running', Self: { DNSName: 'samarina-pos.example-tailnet.ts.net.' } }), 'samarina-pos.example-tailnet.ts.net');
});
test('rejects disconnected Tailscale nodes', () => {
  assert.throws(() => getStableHostname({ BackendState: 'NeedsLogin', Self: { DNSName: 'samarina-pos.example-tailnet.ts.net.' } }), /not connected/i);
});
test('rejects missing or non-Tailscale DNS names', () => {
  assert.throws(() => getStableHostname({ BackendState: 'Running', Self: { DNSName: '' } }), /MagicDNS/i);
  assert.throws(() => getStableHostname({ BackendState: 'Running', Self: { DNSName: 'example.com' } }), /MagicDNS/i);
});
test('rejects invalid status JSON', () => { assert.throws(() => parseStatus('not-json'), /unreadable status/i); });
