import { state, basket } from './store.js';

export function installKeyboard({ render, focusSearch, onFunctionKey, onOpenCopilot }) {
  const handler = (event) => {
    const typing = event.target?.matches?.('input,textarea,select,[contenteditable=true]');
    const cashierActive = state.view === 'caisse' && state.tab === 0;
    const scanInput = event.target?.id === 'barcode-search';
    if (event.key === 'Escape') {
      if (state.drawer) { event.preventDefault(); state.drawer = null; render(); focusSearch(); return; }
      const overlayClose = document.querySelector('.drawer-backdrop .modal-close, .drawer-backdrop [data-hr-action="cancel-worker"], .drawer-backdrop [data-hr-action="cancel-tx"], [role="dialog"] .modal-close');
      if (overlayClose) { event.preventDefault(); overlayClose.click(); return; }
      if (cashierActive) {
        event.preventDefault();
        const input = document.querySelector('#barcode-search');
        if (input && input.value) {
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        focusSearch();
      }
      return;
    }
    const shortcut=localStorage.getItem('samarina-copilot-shortcut')||'ctrl+k';
    const hotkey=(shortcut==='ctrl+k'&&(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k')||(shortcut==='ctrl+space'&&event.ctrlKey&&event.code==='Space')||(shortcut==='alt+a'&&event.altKey&&event.key.toLowerCase()==='a');
    if(hotkey&&localStorage.getItem('samarina-copilot-enabled')!=='false'){event.preventDefault();event.stopPropagation();if(typeof onOpenCopilot==='function')onOpenCopilot();return;}
    if (event.ctrlKey && event.key === 'Tab') {
      event.preventDefault();
      const index = state.baskets.findIndex((entry) => entry.id === state.activeBasket);
      state.activeBasket = state.baskets[(index + 1) % state.baskets.length].id;
      render();
      return;
    }
    // Editing an existing ticket must never fall through to normal new-sale actions.
    if ((event.key === 'F1' || event.key === 'F2') && cashierActive && state.saleEditContext) {
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      if (!event.repeat && typeof onFunctionKey === 'function') onFunctionKey(event.key);
      return;
    }
    if (event.key === 'F6' && cashierActive) {
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      if (!event.repeat && typeof onFunctionKey === 'function') onFunctionKey('F6');
      return;
    }
    if (state.drawer) return;
    if ((event.altKey || event.ctrlKey) && event.shiftKey && /^[1-5]$/.test(event.key)) {
      const target = ['caisse','catalogue','achats','clients','zr-express'][Number(event.key)-1];
      if (target) { event.preventDefault(); state.view=target; state.tab=0; location.hash=target; render(); }
      return;
    }
    const actions = { F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6', F7: 'F7', F8: 'F8' };
    if (actions[event.key]) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) document.querySelector('.fkey-grid [data-action="' + actions[event.key] + '"]')?.click();
      return;
    }
    // Keep normal typing in customer/quantity fields native; cashier shortcuts still work in the scanner.
    if (typing && !scanInput) return;
    if (event.key === '/' && !typing) { event.preventDefault(); focusSearch(); return; }
    if (!cashierActive) return;
    const rows = [...document.querySelectorAll('.cart-workspace [data-cart-line]')];
    const currentIndex = rows.findIndex((row) => row.classList.contains('selected') || String(row.dataset.cartLine) === String(state.selectedLineId));
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!rows.length) return;
      event.preventDefault(); event.stopPropagation();
      const nextIndex = Math.max(0, Math.min(rows.length - 1, (currentIndex < 0 ? 0 : currentIndex) + (event.key === 'ArrowDown' ? 1 : -1)));
      rows.forEach(row => row.classList.remove('selected'));
      const next = rows[nextIndex];
      next.classList.add('selected');
      state.selectedLineId = next.dataset.cartLine;
      return;
    }
    const isPlus = event.key === '+' || event.code === 'NumpadAdd' || (event.key === '=' && event.shiftKey);
    const isMinus = event.key === '-' || event.code === 'NumpadSubtract';
    if ((isPlus || isMinus) && basket().items.length) {
      event.preventDefault(); event.stopPropagation();
      const selectedId = rows[currentIndex]?.dataset.cartLine || state.selectedLineId;
      const item = basket().items.find(line => String(line._id) === String(selectedId)) || basket().items[currentIndex < 0 ? 0 : currentIndex];
      if (item) {
        const next = Number(item.quantity || 1) + (isPlus ? 1 : -1);
        const available = Number(item.available_quantity);
        if (isPlus && item.track_inventory && !item.negative_stock && available >= 0 && next > available) return;
        item.quantity = Math.max(1, next);
        state.selectedLineId = String(item._id);
        render();
      }
      return;
    }
    if (event.key === 'Delete' && basket().items.length) {
      event.preventDefault(); event.stopPropagation();
      const selectedId = rows[currentIndex]?.dataset.cartLine || state.selectedLineId;
      const itemIndex = basket().items.findIndex(line => String(line._id) === String(selectedId));
      const removeIndex = itemIndex < 0 ? (currentIndex < 0 ? basket().items.length - 1 : currentIndex) : itemIndex;
      if (removeIndex >= 0) basket().items.splice(removeIndex, 1);
      state.selectedLineId = basket().items[0] ? String(basket().items[0]._id) : null;
      render();
      return;
    }
    if (scanInput) return;
    if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault(); focusSearch();
      const input = document.querySelector('#barcode-search');
      if (input) { input.value += event.key; input.dispatchEvent(new Event('input', { bubbles: true })); }
    }
  };
  window.addEventListener('keydown', handler, true);
  return () => window.removeEventListener('keydown', handler, true);
}