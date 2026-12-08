import { state, basket } from './store.js';

export function installKeyboard({ render, focusSearch, onFunctionKey, onOpenCopilot }) {
  const handler = (event) => {
    const typing = event.target?.matches?.('input,textarea,select,[contenteditable=true]');
    if (event.key === 'Escape') {
      if (state.drawer) { state.drawer = null; render(); focusSearch(); }
      return;
    }
    const shortcut=localStorage.getItem('samarina-copilot-shortcut')||'ctrl+k';
    const hotkey=(shortcut==='ctrl+k'&&(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k')||(shortcut==='ctrl+space'&&event.ctrlKey&&event.code==='Space')||(shortcut==='alt+a'&&event.altKey&&event.key.toLowerCase()==='a');
    if(hotkey&&localStorage.getItem('samarina-copilot-enabled')!=='false'){event.preventDefault();event.stopPropagation();if(typeof onOpenCopilot==='function')onOpenCopilot();return;}
    // The barcode field owns its complete keyboard editing lifecycle. Do not let global POS shortcuts, arrows, Delete or character routing mutate it.
    if (event.target?.id === 'barcode-search' && !(/^F[1-8]$/.test(event.key) || event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'Tab'))) return;
    if (event.ctrlKey && event.key === 'Tab') {
      event.preventDefault();
      const index = state.baskets.findIndex((entry) => entry.id === state.activeBasket);
      state.activeBasket = state.baskets[(index + 1) % state.baskets.length].id;
      render();
      return;
    }
    // Editing an existing ticket must never fall through to the normal new-sale F1/F2 actions.
    if ((event.key === 'F1' || event.key === 'F2') && state.view === 'caisse' && state.tab === 0 && state.saleEditContext) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (typeof onFunctionKey === 'function') onFunctionKey(event.key);
      else document.querySelector('.fkey-grid [data-action="' + event.key + '"]')?.click();
      return;
    }
    if (event.key === 'F6' && state.view === 'caisse' && state.tab === 0) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (typeof onFunctionKey === 'function') onFunctionKey('F6');
      else document.querySelector('.fkey-grid [data-action="F6"]')?.click();
      return;
    }
    if (state.drawer) return;
    // Restore full cashier product-grid keyboard navigation. Arrow keys move
    // between visible products; Enter activates the focused product tile.
    if (state.view === 'caisse' && state.tab === 0) {
      const productGrid = document.querySelector('#product-results');
      const productTiles = productGrid ? [...productGrid.querySelectorAll('button.quick-item[data-add-item],button.quick-item[data-open-variant-selector]')].filter(node => !node.disabled && node.offsetParent !== null) : [];
      const activeTile = productTiles.indexOf(document.activeElement);
      if (productTiles.length && (activeTile >= 0 || (event.target?.id === 'barcode-search' && event.key === 'ArrowDown'))) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          const columns = Math.max(1, (getComputedStyle(productGrid).gridTemplateColumns || '').split(' ').filter(Boolean).length);
          let next = activeTile < 0 ? 0 : activeTile;
          if (event.key === 'ArrowRight') next = Math.min(productTiles.length - 1, next + 1);
          if (event.key === 'ArrowLeft') next = Math.max(0, next - 1);
          if (event.key === 'ArrowDown') next = Math.min(productTiles.length - 1, next + columns);
          if (event.key === 'ArrowUp') next = Math.max(0, next - columns);
          if (event.key === 'Home') next = 0;
          if (event.key === 'End') next = productTiles.length - 1;
          productTiles[next]?.focus({ preventScroll: true });
          productTiles[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return;
        }
        if (event.key === 'Enter' && activeTile >= 0) {
          event.preventDefault();
          productTiles[activeTile].click();
          return;
        }
      }
    }
    if ((event.altKey || event.ctrlKey) && event.shiftKey && /^[1-5]$/.test(event.key)) { const target = ['caisse','catalogue','achats','clients','zr-express'][Number(event.key)-1]; if (target) { event.preventDefault(); state.view=target; state.tab=0; location.hash=target; render(); } return; }
    const actions = { F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6', F7: 'F7', F8: 'F8' };
    if (actions[event.key]) {
      event.preventDefault();
      document.querySelector('.fkey-grid [data-action="' + actions[event.key] + '"]')?.click();
      return;
    }
    const scanInput = event.target?.id === 'barcode-search';
    if (event.key === '/' && !typing) { event.preventDefault(); focusSearch(); return; }
    if (typing && !scanInput) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = [...document.querySelectorAll('.cart-workspace [data-cart-line]')];
      if (!rows.length) return;
      event.preventDefault();
      const index = rows.findIndex((row) => row.classList.contains('selected'));
      rows.forEach((row) => row.classList.remove('selected'));
      const next = rows[Math.max(0, Math.min(rows.length - 1, (index < 0 ? 0 : index) + (event.key === 'ArrowDown' ? 1 : -1)))];
      rows.forEach((row) => row.classList.remove('selected'));
      next.classList.add('selected');
      state.selectedLineId = next.dataset.cartLine;
      return;
    }
    if ((event.key === '+' || event.key === '-') && basket().items.length) {
      event.preventDefault();
      const rows = [...document.querySelectorAll('.cart-workspace [data-cart-line]')];
      const index = rows.findIndex((row) => row.classList.contains('selected'));
      const item = basket().items[index < 0 ? 0 : index];
      if (item) {
        const next = item.quantity + (event.key === '+' ? 1 : -1);
        const available = Number(item.available_quantity);
        if (event.key === '+' && item.track_inventory && !item.negative_stock && available >= 0 && next > available) return;
        item.quantity = Math.max(1, next);
        state.selectedLineId = String(item._id);
        render();
      }
      return;
    }
    if (event.key === 'Delete' && basket().items.length) {
      const index = [...document.querySelectorAll('.cart-workspace [data-cart-line]')].findIndex((row) => row.classList.contains('selected'));
      basket().items.splice(index < 0 ? basket().items.length - 1 : index, 1);
      state.selectedLineId = basket().items[0] ? String(basket().items[0]._id) : null;
      render();
      return;
    }
    // When the scanner field owns focus, let the browser perform native editing.
    // This preserves selection replacement (Ctrl+A, then type) instead of appending.
    if (scanInput) return;
    if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      // The event began outside the scanner input. Prevent the browser from
      // inserting the same character again after focusSearch() moves focus.
      event.preventDefault();
      focusSearch();
      const input = document.querySelector('#barcode-search');
      if (input) {
        input.value += event.key;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  };
  window.addEventListener('keydown', handler, true);
  return () => window.removeEventListener('keydown', handler, true);
}
