const icon = (name) => {
  const paths = {
    user: '<circle cx="12" cy="8" r="4"/><path d="M5 21a7 7 0 0 1 14 0"/>',
    phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.4 19.4 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7l.4 2.8a2 2 0 0 1-.6 1.7L7.2 9.9a16 16 0 0 0 6 6l1.7-1.7a2 2 0 0 1 1.7-.6l2.8.4a2 2 0 0 1 1.6 2.9Z"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
    pin: '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
    instagram: '<rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><path d="M17.5 6.5h.01"/>',
    shirt: '<path d="m16 4 5 3-2 4-3-1v10H8V10l-3 1-2-4 5-3a4 4 0 0 0 8 0Z"/>',
    heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.8-7.5 1.1-1.1a5.5 5.5 0 0 0-.1-7.8Z"/>',
    gift: '<rect x="3" y="8" width="18" height="13" rx="2"/><path d="M12 8v13M3 12h18M12 8H7.5a2.5 2.5 0 1 1 2.5-2.5V8Zm0 0h4.5A2.5 2.5 0 1 0 14 5.5V8Z"/>',
    note: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h8"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    calendar: '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    wallet: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h18M16 14h2"/>',
    star: '<path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/>'
  };
  return '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + (paths[name] || paths.user) + '</svg>';
};

export function renderCustomerFiche(customer, summary, sales, customerId, helpers) {
  const { esc, money, fmtDate, saleTimestamp, saleDisplayDate } = helpers;
  const name = String(customer.name || customer.customer_name || 'Client');
  const phone = String(customer.phone || customer.customer_phone || customer.mobile || '');
  const spent = Number(summary.totalSpent ?? summary.total_spent ?? summary.totalAmount ?? summary.total_amount ?? customer.totalSpent ?? customer.total_spent ?? sales.reduce((n, x) => n + Number(x.sales_total ?? x.total ?? x.grand_total ?? x.items_total ?? 0), 0)) || 0;
  const orders = Number(summary.totalPurchases ?? summary.total_purchases ?? summary.totalSales ?? summary.total_sales ?? customer.totalPurchases ?? customer.total_purchases ?? sales.length) || 0;
  const avg = orders ? spent / orders : 0;
  const due = Number(summary.totalDue ?? summary.total_due ?? summary.outstanding ?? customer.outstanding ?? customer.currentBalance ?? customer.current_balance ?? customer.balance ?? 0) || 0;
  const loyalty = summary.loyalty || {};
  const points = Number(loyalty.balance ?? customer.loyalty?.points ?? customer.loyalty_points ?? customer.points_balance ?? 0) || 0;
  const loyaltyTier = String(loyalty.tier || customer.loyalty?.tier || 'Standard');
  const pointValue = Number(loyalty.redeemValuePerPoint ?? 0) * points;
  const nextTier = loyalty.nextTier || null;
  const returns = sales.filter(x => /return|retourn|exchange|echang/i.test(String(x.sale_process || x.sale_status || x.status || ''))).length;
  const last = sales.slice().sort((x, y) => saleTimestamp(y) - saleTimestamp(x))[0];
  const lastVisit = customer.lastPurchaseDate || customer.last_purchase_date || customer.last_purchase || last?.date || last?.createdAt || '';
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase() || 'C';
  const tier = Math.max(1, Math.min(3, Number(customer.price_tier ?? 1) || 1));
  const status = customer.vip === true || customer.is_vip === true || String(customer.customer_status || '').toLowerCase() === 'vip' ? 'VIP' : String(customer.customer_status || 'Standard');
  const prefs = customer.preferences || {};
  const sizes = Array.isArray(customer.preferred_sizes) ? customer.preferred_sizes : [];
  const sizeValue = key => {
    const item = sizes.find(value => new RegExp('^' + key + '\\s*:', 'i').test(String(value)));
    return item ? String(item).split(':').slice(1).join(':').trim() : '';
  };
  const otherSizes = sizes.filter(value => !/^Haut\s*:|^Bas\s*:|^Chaussures\s*:/i.test(String(value))).join(', ');
  const style = Array.isArray(customer.style_preferences) ? customer.style_preferences.join(', ') : String(customer.style_preferences || '');
  const wishlist = Array.isArray(customer.wishlist) ? customer.wishlist.join('\n') : String(customer.wishlist || '');
  const field = (label, key, value, placeholder = '', type = 'text', glyph = 'user') => `
    <label class="cf-field">
      <span class="cf-label">${icon(glyph)}${label}</span>
      <input name="${key}" type="${type}" value="${esc(value ?? '')}" placeholder="${esc(placeholder)}" autocomplete="off">
    </label>`;
  const history = sales.slice().sort((x, y) => saleTimestamp(y) - saleTimestamp(x)).map(row => {
    const id = String(row._id || row.id || row.sales_id || '');
    const ticket = String(row.sales_id || row.sale_number || row.receipt_number || row.reference || '—');
    const date = fmtDate(saleDisplayDate(row));
    const amount = Number(row.sales_total ?? row.total ?? row.grand_total ?? row.items_total ?? row.amount ?? 0) || 0;
    const raw = String(row.sale_process || row.sale_status || row.delivery_status || row.payment_status || row.status || '').toLowerCase();
    const state = /return|retourn|annul/.test(raw) ? 'Retourné' : /exchange|echang/.test(raw) ? 'Échangé' : /delivery|livraison|zr/.test(raw) ? 'Livraison' : 'Complété';
    return `<tr data-customer-history-row data-search="${esc([ticket, date, state].join(' ').toLowerCase())}">
      <td>${esc(date)}</td><td><strong>${esc(ticket)}</strong></td><td class="cf-amount">${money(amount)} DA</td>
      <td><span class="cf-order-state">${state}</span></td><td>${id ? `<button type="button" class="cf-open-sale" data-sale-edit="${esc(id)}">Voir</button>` : '—'}</td>
    </tr>`;
  }).join('');
  const debtLedger = Array.isArray(summary.debtLedger) ? summary.debtLedger.filter(row => !row.is_voided && Number(row.pending) > 0) : [];
  const debtRows = debtLedger.map(row => `<tr data-credit-correction-row>
    <td><strong>${esc(row.receipt_number || row.sale_id || 'Ticket importé')}</strong><small>${esc(fmtDate(row.date))}</small></td>
    <td class="cf-amount">${money(Number(row.pending)||0)} DA</td>
    <td><input data-credit-correction-reason maxlength="240" placeholder="Motif : déjà réglée dans l’ancien POS" aria-label="Motif de correction"></td>
    <td><button type="button" class="cf-debt-void" data-credit-void="${esc(row.transaction_id)}" data-customer-id="${esc(customerId)}">Neutraliser</button></td>
  </tr>`).join('');
  const safeName = esc(name);
  return `
  <section class="customer-fiche-v3">
    <header class="cf-hero">
      <div class="cf-identity">
        <div class="cf-avatar">${esc(initials)}</div>
        <div class="cf-heading">
          <div class="cf-eyebrow">PROFIL CLIENT <span>·</span> #${esc(String(customerId).slice(-8).toUpperCase())}</div>
          <h1>${safeName}</h1>
          <div class="cf-subline"><span>${icon('phone')}${esc(phone || 'Téléphone non renseigné')}</span><span>${icon('pin')}${esc(customer.city || customer.wilaya || customer.state || 'Localisation à compléter')}</span><b class="${status === 'VIP' ? 'cf-vip-tag' : 'cf-standard-tag'}">${status === 'VIP' ? icon('star') : ''}${esc(status)}</b></div>
        </div>
      </div>
      <div class="cf-hero-actions">
        <button type="button" class="cf-close" data-customer-sheet-cancel>Fermer <kbd>Échap</kbd></button>
      </div>
    </header>

    <div class="cf-kpis">
      <article class="cf-kpi cf-kpi-blue"><span>${icon('wallet')}Chiffre d’affaires</span><strong>${money(spent)} <small>DA</small></strong><em>Valeur cumulée</em></article>
      <article class="cf-kpi cf-kpi-mint"><span>${icon('calendar')}Achats effectués</span><strong>${orders}</strong><em>Tickets enregistrés</em></article>
      <article class="cf-kpi cf-kpi-violet"><span>${icon('gift')}Panier moyen</span><strong>${money(avg)} <small>DA</small></strong><em>Valeur moyenne</em></article>
      <article class="cf-kpi ${due > 0 ? 'cf-kpi-debt' : 'cf-kpi-amber'}"><span>${icon('wallet')}Solde client</span><strong>${money(due)} <small>DA</small></strong><em>${due > 0 ? 'À recouvrer' : 'Aucun solde dû'}</em></article>
      <article class="cf-kpi cf-kpi-cyan"><span>${icon('star')}Fidélité · Points</span><strong>${points.toLocaleString('fr-FR')}</strong><em>${returns} retour(s) / échange(s)</em></article>
    </div>

    <form id="customer-sheet-form" data-id="${esc(customerId)}" class="cf-form">
      <div class="cf-left">
        <section class="cf-panel">
          <div class="cf-section-head"><div><span class="cf-section-number">01</span><div><h2>Coordonnées</h2><p>Les informations essentielles pour retrouver et contacter le client.</p></div></div><span class="cf-section-icon">${icon('user')}</span></div>
          <div class="cf-fields cf-grid-two">
            ${field('Nom complet', 'name', name, 'Nom et prénom', 'text', 'user')}
            ${field('Téléphone principal', 'phone', phone, '05 / 06 / 07…', 'tel', 'phone')}
            ${field('Téléphone secondaire', 'secondary_phone', customer.alternatePhone || customer.alternate_phone || '', 'Autre numéro', 'tel', 'phone')}
            ${field('Adresse e-mail', 'email', customer.email || '', 'nom@exemple.com', 'email', 'mail')}
            ${field('Instagram / Réseau', 'instagram', customer.instagram || customer.social_handle || '', '@compte', 'text', 'instagram')}
            ${field('Wilaya', 'wilaya', customer.wilaya || customer.state || '', 'Wilaya', 'text', 'pin')}
            ${field('Commune', 'city', customer.city || customer.commune || '', 'Commune', 'text', 'pin')}
            ${field('Adresse / repère', 'address', customer.address || customer.delivery_address || '', 'Adresse de livraison ou repère', 'text', 'pin')}
          </div>
        </section>

        <section class="cf-panel">
          <div class="cf-section-head"><div><span class="cf-section-number">02</span><div><h2>Profil boutique</h2><p>Tailles, goûts et tarif à appliquer automatiquement en caisse.</p></div></div><span class="cf-section-icon">${icon('shirt')}</span></div>
          <div class="cf-fields cf-grid-three">
            ${field('Haut', 'crm_size_haut', sizeValue('Haut'), 'Taille', 'text', 'shirt')}
            ${field('Bas', 'crm_size_bas', sizeValue('Bas'), 'Taille', 'text', 'shirt')}
            ${field('Chaussures', 'crm_size_chaussures', sizeValue('Chaussures'), 'Pointure', 'text', 'shirt')}
          </div>
          <div class="cf-fields cf-grid-two cf-field-row">
            ${field('Autres tailles', 'crm_size_other', otherSizes, 'Veste, accessoires…', 'text', 'shirt')}
            <label class="cf-field"><span class="cf-label">${icon('gift')}Tarif par défaut</span><select name="price_tier"><option value="1" ${tier === 1 ? 'selected' : ''}>Prix 1 · Standard</option><option value="2" ${tier === 2 ? 'selected' : ''}>Prix 2 · Fidélité</option><option value="3" ${tier === 3 ? 'selected' : ''}>Prix 3 · Privilège</option></select></label>
            <label class="cf-field"><span class="cf-label">${icon('star')}Statut relationnel</span><select name="customer_status"><option value="Standard" ${status === 'Standard' ? 'selected' : ''}>Standard</option><option value="VIP" ${status === 'VIP' ? 'selected' : ''}>VIP</option><option value="Alerte" ${status === 'Alerte' ? 'selected' : ''}>À surveiller</option></select></label>
            ${field('Préférences de style', 'crm_style_preferences', style, 'Coupe, couleurs, marques…', 'text', 'heart')}
          </div>
          <label class="cf-field cf-wide"><span class="cf-label">${icon('heart')}Liste d’attente / Wishlist</span><textarea name="crm_wishlist" rows="2" placeholder="Articles, couleurs ou tailles recherchés…">${esc(wishlist)}</textarea></label>
        </section>

        <section class="cf-panel cf-communication">
          <div class="cf-section-head"><div><span class="cf-section-number">03</span><div><h2>Communication</h2><p>Respecter les canaux autorisés par le client.</p></div></div><span class="cf-section-icon">${icon('mail')}</span></div>
          <input type="hidden" name="crm_sms_opt_in" value="${prefs.smsNotifications === true ? 'true' : 'false'}">
          <input type="hidden" name="crm_preferred_communication" value="${esc(prefs.preferredCommunication || 'any')}">
          <div class="cf-consents">
            <input type="hidden" name="crm_whatsapp_notifications" value="${prefs.whatsappNotifications === true ? 'true' : 'false'}">
            <label><input type="checkbox" name="whatsapp_marketing_opt_in" ${prefs.whatsappMarketingConsent === true ? 'checked' : ''}><span><b>Consentement marketing WhatsApp</b><small>Autorisation explicite pour les nouveautés et campagnes promotionnelles.</small></span></label>
            <label><input type="checkbox" name="email_opt_in" ${prefs.emailNotifications === true ? 'checked' : ''}><span><b>E-mail autorisé</b><small>Offres et informations de boutique.</small></span></label>
          </div>
        </section>
      </div>

      <aside class="cf-right">
        <section class="cf-panel cf-history">
          <div class="cf-section-head"><div><span class="cf-section-number">04</span><div><h2>Historique d’achat</h2><p>${sales.length} vente(s) associée(s) à ce client.</p></div></div><span class="cf-section-icon">${icon('calendar')}</span></div>
          <label class="cf-history-search">${icon('search')}<input type="search" data-customer-history-search placeholder="Rechercher un ticket, une date, un état…"></label>
          <div class="cf-table-wrap"><table><thead><tr><th>Date</th><th>Ticket</th><th>Total</th><th>État</th><th></th></tr></thead><tbody>${history || '<tr><td colspan="5" class="cf-empty">Aucun achat enregistré pour le moment.</td></tr>'}</tbody></table></div>
          <div class="cf-last-purchase"><span>Dernier achat</span><strong>${esc(lastVisit ? fmtDate(lastVisit) : 'Aucune visite enregistrée')}</strong></div>
        </section>
        <section class="cf-panel cf-debt-reconciliation">
          <div class="cf-section-head"><div><span class="cf-section-number">05</span><div><h2>Correction des dettes importées</h2><p>Neutraliser uniquement les faux restes dus issus de la migration.</p></div></div><span class="cf-section-icon">${icon('wallet')}</span></div>
          <p class="cf-debt-note">Cette action conserve le ticket et son montant d’origine. Elle retire seulement cette dette des soldes à encaisser. Aucun paiement, recette ou mouvement de caisse n’est créé.</p>
          <div class="cf-table-wrap"><table><thead><tr><th>Ticket / date</th><th>Reste affiché</th><th>Motif obligatoire</th><th></th></tr></thead><tbody>${debtRows || '<tr><td colspan="4" class="cf-empty">Aucune dette ouverte à corriger.</td></tr>'}</tbody></table></div>
        </section>
        <section class="cf-panel cf-loyalty">
          <div class="cf-section-head"><div><span class="cf-section-number">06</span><div><h2>Fidélité & relation</h2><p>Repères utiles au prochain passage en boutique.</p></div></div><span class="cf-section-icon">${icon('star')}</span></div>
          <div class="cf-points-card"><div><span>Solde de points</span><strong>${points.toLocaleString('fr-FR')}</strong></div><span class="cf-points-symbol">${icon('gift')}</span></div>
          <div class="cf-detail-row"><span>Niveau</span><b>${esc(loyaltyTier)}</b></div>
          <div class="cf-detail-row"><span>Valeur des points</span><b>${pointValue>0?money(pointValue)+' DA':'—'}</b></div>
          <div class="cf-detail-row"><span>Prochain niveau</span><b>${nextTier?esc(nextTier.name)+' · '+Number(nextTier.needs||0).toLocaleString('fr-FR')+' pts':'Niveau maximal'}</b></div>
          <div class="cf-detail-row"><span>Points cumulés à vie</span><b>${Number(loyalty.lifetime||customer.loyalty?.pointsEarned||0).toLocaleString('fr-FR')}</b></div>
          <div class="cf-detail-row"><span>Client depuis</span><b>${esc(customer.created_date ? fmtDate(customer.created_date) : '—')}</b></div>
          <div class="cf-detail-row"><span>Retours / échanges</span><b>${returns}</b></div>
          <div class="cf-detail-row"><span>WhatsApp</span><b>${prefs.whatsappNotifications === true ? 'Autorisé' : 'Non autorisé'}</b></div>
        </section>
        <section class="cf-panel cf-notes">
          <div class="cf-section-head"><div><span class="cf-section-number">07</span><div><h2>Notes privées</h2><p>Informations à garder en tête lors de la vente.</p></div></div><span class="cf-section-icon">${icon('note')}</span></div>
          <textarea name="notes" rows="3" placeholder="Préférences, demandes particulières, suivi…">${esc(customer.notes || '')}</textarea>
        </section>
      </aside>
    </form>
    <footer class="cf-footer"><span><kbd>F10</kbd> Enregistrer <i></i><kbd>Échap</kbd> Fermer <i></i>Données client existantes préservées</span><button type="submit" form="customer-sheet-form" class="cf-save">${icon('user')} Enregistrer la fiche <kbd>F10</kbd></button></footer>
  </section>`;
}
