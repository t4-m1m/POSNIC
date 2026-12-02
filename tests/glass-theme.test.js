import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const index = readFileSync(new URL('frontend-v2/index.html', root), 'utf8');
const store = readFileSync(new URL('frontend-v2/core/store.js', root), 'utf8');
const css = readFileSync(new URL('frontend-v2/styles/glass-theme.css', root), 'utf8');
const appCss = readFileSync(new URL('frontend-v2/styles/app.css', root), 'utf8');
const appJs = readFileSync(new URL('frontend-v2/core/app.js', root), 'utf8');

test('Aurora Glass is loaded after the existing V2 layout and scroll styles while Light remains the default', () => {
  assert.match(index, /glass-theme\.css\?v=2\.0\.0-rebrand\.63/);
  assert.ok(index.indexOf('scroll-recovery.css') < index.indexOf('glass-theme.css'));
  assert.match(index, /data-theme="light"/);
});

test('existing Glass activation is migrated to the existing Light default without forcing dark on new installs', () => {
  assert.match(store, /samarinapos-glass-theme-activation/);
  assert.match(store, /localStorage\.setItem\('sm-theme','light'\)/);
  assert.match(store, /theme:localStorage.getItem\('sm-theme'\)\|\|'light'/);
  assert.doesNotMatch(store, /localStorage\.setItem\('sm-theme','dark'\)/);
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


test('Aurora Glass uses a cool blue identity and removes purple styling from the theme layer', () => {
  assert.match(css, /--accent-brand:\s*#7DD3FC/i);
  assert.match(css, /#071321/i);
  assert.match(css, /rgba\(14,165,233/);
  assert.match(appJs, /'Mode clair':'Aurora Glass'/);
  assert.doesNotMatch(css, /#A78BFA|#B69AF5|#C4A8FF|#B99AFF|rgba\(135,\s*103,\s*190/);
});

test('cashier colour × size picker renders one header and one close control', () => {
  assert.match(appCss, /\.drawer\.modal-dialog:has\(\.variant-picker-v2\)>\.drawer-head\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /\.variant-picker-v2 \.cashier-variant-close/);
  assert.match(css, /\.drawer\.modal-dialog:has\(\.variant-picker-v2\)>\.drawer-head\s*\{\s*display:none!important;/);
});
