// Dedicated V2 administrative-record form controller.
// Installed in capture phase so these three forms never enter the legacy
// application-wide submit dispatcher.
const text = (form, name) => String(new FormData(form).get(name) ?? '').trim();
const checked = (form, name) => form.elements[name]?.checked === true;
const idString = value => {
  if (value && typeof value === 'object') value = value._id || value.id || value.$oid || value.branch_id;
  return String(value || '').trim();
};
function payloadFor(form, getState) {
  const kind = String(form.dataset.kind || '').trim().toLowerCase();
  const id = text(form, 'id');
  const body = {};
  if (kind === 'vendor') {
    const state = getState();
    body.name = text(form, 'name');
    body.phone = text(form, 'phone');
    body.job_title = text(form, 'job_title') || 'Vendeur';
    body.badge_color = text(form, 'badge_color') || '#2563eb';
    body.branch_id = idString(state.user?.branch_id || state.user?.branch?._id ||
      state.user?.default_branch_id || state.user?.branch_access?.[0]?.branch_id);
    body.active = checked(form, 'active');
  } else if (kind === 'employee') {
    body.name = text(form, 'name');
    body.job_title = text(form, 'job_title');
    body.phone = text(form, 'phone');
    body.monthly_salary = Number(text(form, 'monthly_salary') || 0);
    body.hourly_rate = Number(text(form, 'hourly_rate') || 0);
    body.start_date = text(form, 'start_date');
    body.active = checked(form, 'active');
    body.notes = text(form, 'notes');
  } else if (kind === 'user') {
    const state = getState();
    const branchAccess = Array.isArray(state.editUserBranchData) && state.editUserBranchData.length
      ? state.editUserBranchData.map(branch => ({ ...branch, branch_id: idString(branch.branch_id || branch.id) }))
      : null;
    const branchId = idString(state.editUserBranchId || state.user?.branch_id ||
      state.user?.branch?._id || state.user?.default_branch_id || state.user?.branch_access?.[0]?.branch_id);
    body.username = text(form, 'username');
    body.firstname = text(form, 'firstname');
    body.lastname = text(form, 'lastname');
    body.email = text(form, 'email');
    body.role = text(form, 'role').toLowerCase() || 'cashier';
    body.usertype = body.role;
    body.activate = checked(form, 'activate');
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
    const password = String(new FormData(form).get('password') || '');
    if (password) body.password = password;
    if (!id && !body.password) throw new Error('Un mot de passe est obligatoire à la création.');
  } else {
    throw new Error('Type de fiche administrative invalide.');
  }
  return { kind, id, body };
}

export function installAdminRecordCrudController(root, {
  persist,
  getState,
  onSaved,
  toast,
}) {
  if (!root || typeof persist !== 'function') throw new Error('Contrôleur de fiches administratives indisponible.');
  root.addEventListener('submit', async event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.id !== 'admin-record-crud-form') return;
    event.preventDefault();
    event.stopImmediatePropagation();

    const button = form.querySelector('[data-save-task]');
    if (button?.disabled) return;
    const errorBox = form.querySelector('[data-save-error]');
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ''; }
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = 'Enregistrement…';
    }

    try {
      const { kind, id, body } = payloadFor(form, getState);
      const saved = await persist(kind, id, body);
      const savedId = idString(saved?._id || saved?.id);
      if (!savedId) throw new Error('La base n’a pas confirmé la création ou la modification.');
      if (button) button.textContent = 'Enregistré';
      toast(kind === 'vendor'
        ? (id ? 'Vendeur modifié et enregistré en base.' : 'Vendeur créé et enregistré en base.')
        : kind === 'employee'
          ? (id ? 'Employé modifié et enregistré en base.' : 'Employé créé et enregistré en base.')
          : (id ? 'Utilisateur modifié et enregistré en base.' : 'Utilisateur créé et enregistré en base.'), 'success');
      // Do not keep the save button waiting for an unrelated list refresh.
      void Promise.resolve(onSaved?.(kind, saved)).catch(error => {
        console.error('[admin-record-crud] post-save refresh failed:', error);
        toast('La fiche est enregistrée. Actualisez la liste pour la voir.', 'warning');
      });
    } catch (error) {
      const message = error?.message || 'Enregistrement impossible.';
      if (errorBox) { errorBox.hidden = false; errorBox.textContent = message; }
      if (button) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = button.dataset.idleLabel || 'Réessayer';
      }
      toast(message, 'error');
    }
  }, true);
}
