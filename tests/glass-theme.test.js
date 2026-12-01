import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const index = readFileSync(new URL('frontend-v2/index.html', root), 'utf8');
const store = readFileSync(new URL('frontend-v2/core/store.js', root), 'utf8');
const css = readFileSync(new URL('frontend-v2/styles/glass-theme.css', root), 'utf8');

test('warm glass theme is loaded after the existing V2 layout and scroll styles', () => {
  assert.match(index, /glass-theme\\.css\\?v=2\\.0\\.0-rebrand\\.60/);
  assert.ok(index.indexOf('scroll-recovery.css') < index.indexOf('glass-theme.css'));
  assert.match(index, /data-theme="dark"/);
});

test('glass theme is activated once on existing installs before preserving later user choice', () => {
  assert.match(store, /samarinapos-glass-theme-activation/);
  assert.match(store, /localStorage\.setItem\('sm-theme','dark'\)/);
  assert.match(store, /theme:localStorage.getItem\('sm-theme'\)\|\|'dark'/);
});

test('glass layer styles the real sidebar, topbar and executive dashboard', () => {
  for (const selector of ['.rail', '.nav-primary.active', '.topbar', '.sam-dashboard', '.sam-dash-kpi', '.sam-dash-panel', '.cat-kpi']) {
    assert.ok(css.includes(selector), 'missing theme selector: ' + selector);
  }
  assert.match(css, /backdrop-filter:\s*blur\(/);
  assert.match(css, /--glass-panel:/);
});

test('glass layer is paint-only and cannot rewrite V2 layout or scrolling rules', () => {
  const paintOnlyTheme = css.split('/* V2 cashier SKU picker')[0];
  for (const property of ['display', 'position', 'grid-template', 'overflow', 'width', 'height', 'margin', 'padding', 'inset']) {
    assert.doesNotMatch(paintOnlyTheme, new RegExp('(?:^|[;{\\s])' + property.replace('-', '\\-') + '\\s*:', 'm'), 'layout property is forbidden: ' + property);
  }
  let depth = 0;
  for (const char of paintOnlyTheme) {
    if (char === '{') depth++;
    if (char === '}') depth--;
    assert.ok(depth >= 0, 'unexpected closing CSS brace');
  }
  assert.equal(depth, 0, 'unclosed CSS block');
});
