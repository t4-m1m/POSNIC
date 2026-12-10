// Independent V2 administrative-record form controller.
// Captures every vendor/employee/user save button before the legacy dispatcher.
const readForm = form => {
  const data = new FormData(form);
  const value = name => String(data.get(name) ?? '').trim();
  const checked = name => form.elements.namedItem(name)?.checked === true;
  return { data, value, checked };
};
const idString = value => {
  if (value && typeof value === 'object') value = value._id || value.id || value.$oid || value.branch_id;
  return String(value || '').trim();
};
function payloadFor(form, kind, getState) {
  const { data, value, checked } = readForm(form);
  const id = value('id');
  const body = {};
  if (kind === 'vendor') {
    const state = getState();
    body.name = value('name');
    body.phone = value('phone');
    body.job_title = value('job_title') || 'Vendeur';
    body.badge_color = value('badge_color') || '#2563eb';
    body.branch_id = idString(state.user?.branch_id || state.user?.branch?._id ||
      state.user?.default_branch_id || state.user?.branch_access?.[0]?.branch_id);
    body.active = checked('active');
  } else if (kind === 'employee') {
    body.name = value('name');
    body.job_title = value('job_title');
    body.phone = value('phone');
    body.monthly_salary = Number(value('monthly_salary') || 0);
    body.hourly_rate = Number(value('hourly_rate') || 0);
    body.start_date = value('start_date');
    body.active = checked('active');
    body.notes = value('notes');
  } else if (kind === 'user') {
    const state = getState();
    const branchAccess = Array.isArray(state.editUserBranchData) && state.editUserBranchData.length
      ? state.editUserBranchData.map(branch => ({ ...branch, branch_id: idString(branch.branch_id || branch.id) }))
      : null;
    const branchId = idString(state.editUserBranchId || state.user?.branch_id ||
      state.user?.branch?._id || state.user?.default_branch_id || state.user?.branch_access?.[0]?.branch_id);
    body.username = value('username');
    body.firstname = value('firstname');
    body.lastname = value('lastname');
    body.email = value('email');
    body.role = value('role').toLowerCase() || 'cashier';
    body.usertype = body.role;
    body.activate = checked('activate');
    body.user_status = body.activate ? 'active' : 'inactive';
    if (!id || branchAccess?.length || state.editUserBranchId) {
      if (branchAccess?.length) {
        body.branch_id = branchId || branchAccess[0].branch_id;
        body.branch_data = branchAccess;
      } else if (branchId) {
        body.branch_id = branchId;
        body.branch_data = [{
          branch_id: branchId,
          branch_name: String(state.user?.branch_name || state.user?.branch?.branch_name || state.user?.branch?.name || 'Boutique'),
          branch_image: String(state.user?.branch?.logo || 'store.png'),
        }];
      }
    }
    const password = String(data.get('password') || '');
    if (password) body.password = password;
    if (!id && !body.password) throw new Error('Un mot de passe est obligatoire à la création.');
  } else {
    throw new Error('Type de fiche administrative invalide.');
  }
  return { id, body };
}
export function installAdminRecordCrudController(root, { persist, getState, onSaved, toast }) {
  if (!root || typeof persist !== 'function') throw new Error('Contrôleur de fiches administratives indisponible.');
  root.addEventListener('submit', async event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const button = form.querySelector('[data-save-task]');
    const kind = String(form.dataset.kind || button?.dataset.saveTask || '').trim().toLowerCase();
    if (!button || !['vendor', 'employee', 'user'].includes(kind)) return;

    // This runs in capture phase and owns all three resource forms, including
    // any legacy-ID form that may still be present in a cached/older view.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (button.disabled) return;

    const errorBox = form.querySelector('[data-save-error]');
    const idleLabel = button.dataset.idleLabel || button.textContent || 'Enregistrer';
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ''; }
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = 'Enregistrement…';

    let watchdog;
    try {
      const { id, body } = payloadFor(form, kind, getState);
      // The API layer aborts at 12 seconds; this outer guard guarantees the UI
      // can never remain in a permanent pending state if a promise regresses.
      const saved = await Promise.race([
        Promise.resolve().then(() => persist(kind, id, body)),
        new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(new Error('Délai dépassé : aucune confirmation du serveur après 15 secondes. Vérifiez la connexion puis réessayez.')), 15000);
        }),
      ]);
      clearTimeout(watchdog);
      const savedId = idString(saved?._id || saved?.id);
      if (!savedId) throw new Error('La base n’a pas confirmé la création ou la modification.');
      button.textContent = 'Enregistré';
      button.removeAttribute('aria-busy');
      button.disabled = false;
      toast(kind === 'vendor'
        ? (id ? 'Vendeur modifié et enregistré en base.' : 'Vendeur créé et enregistré en base.')
        : kind === 'employee'
          ? (id ? 'Employé modifié et enregistré en base.' : 'Employé créé et enregistré en base.')
          : (id ? 'Utilisateur modifié et enregistré en base.' : 'Utilisateur créé et enregistré en base.'), 'success');
      void Promise.resolve(onSaved?.(kind, saved)).catch(error => {
        console.error('[admin-record-crud] post-save refresh failed:', error);
        toast('La fiche est enregistrée. Actualisez la liste pour la voir.', 'warning');
      });
    } catch (error) {
      console.error('[admin-record-crud] save failed:', { kind, id: form.elements.namedItem('id')?.value || '', error });
      const message = error?.message || 'Enregistrement impossible.';
      if (errorBox) { errorBox.hidden = false; errorBox.textContent = message; }
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = idleLabel;
      toast(message, 'error');
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }
  }, true);
}
