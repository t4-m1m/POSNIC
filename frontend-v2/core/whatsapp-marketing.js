const svg = (name) => {
  const paths = {
    megaphone:'<path d="m3 11 18-5v12L3 13v-2Z"/><path d="M11.6 14.8 13 21l-4-1-1.3-6.8M5 14.2l-.8 4.3"/>',
    users:'<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="10" cy="7" r="4"/><path d="M20 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
    send:'<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    check:'<path d="m5 12 4 4L19 6"/>',
    search:'<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    chart:'<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-5 5"/>',
    file:'<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h8"/>',
    clock:'<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    spark:'<path d="m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3Z"/><path d="m19 14 1.1 2.9L23 18l-2.9 1.1L19 22l-1.1-2.9L15 18l2.9-1.1L19 14Z"/>'
  };
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+(paths[name]||paths.megaphone)+'</svg>';
};
const money = n => (Number(n)||0).toLocaleString('fr-DZ',{maximumFractionDigits:0});
export function renderWhatsAppMarketing({state,customers,templates,campaigns,esc}) {
  const all=Array.isArray(customers)?customers:[];
  const selected=new Set(state.waCampaignSelected||[]);
  const query=String(state.waCampaignSearch||'').toLocaleLowerCase('fr');
  const segment=state.waAudienceSegment||'all';
  const consent=c=>c.preferences?.whatsappNotifications===true||c.whatsapp_opt_in===true||c.whatsapp_consent===true;
  const lastPurchase=c=>new Date(c.lastPurchaseDate||c.last_purchase_date||c.last_purchase||0).getTime();
  const filtered=all.filter(c=>{
    const name=String(c.name||c.customer_name||'').toLocaleLowerCase('fr');
    const phone=String(c.phone||c.customer_phone||'').toLocaleLowerCase('fr');
    const search=[name,phone,c.email,c.instagram,c.city,c.state].join(' ').toLocaleLowerCase('fr');
    if(query&&!search.includes(query))return false;
    if(segment==='consented'&&!consent(c))return false;
    if(segment==='vip'&&!(c.vip===true||c.is_vip===true||String(c.customer_status||'').toLowerCase()==='vip'))return false;
    if(segment==='wishlist'&&!(Array.isArray(c.wishlist)&&c.wishlist.length))return false;
    if(segment==='repeat'&&Number(c.total_orders??c.total_purchases??c.totalPurchases??0)<2)return false;
    if(segment==='inactive'){const t=lastPurchase(c);if(!t||Date.now()-t<60*86400000)return false;}
    return true;
  });
  const eligible=filtered.filter(c=>consent(c)&&String(c.phone||c.customer_phone||'').trim());
  const chosen=all.filter(c=>selected.has(String(c._id||c.id)));
  const chosenEligible=chosen.filter(c=>consent(c)&&String(c.phone||c.customer_phone||'').trim());
  const lastResults=Array.isArray(state.waCampaignLastResults)?state.waCampaignLastResults:[];
  const sent=lastResults.filter(x=>x.status==='sent').length;
  const failed=lastResults.filter(x=>x.status==='failed').length;
  const tpl=(type,fallback)=>templates.find(x=>x.template_type===type)?.message||fallback;
  const templateCard=(type,title,sub,fallback)=>{const t=templates.find(x=>x.template_type===type)||{};return '<article class="wm-template"><div class="wm-template-title"><div><b>'+title+'</b><small>'+sub+'</small></div><span class="wm-tag '+(t._id?'is-saved':'')+'">'+(t._id?'Enregistré':'Nouveau')+'</span></div><textarea id="wa-template-'+type+'" maxlength="1000">'+esc(t.message||fallback)+'</textarea><div class="wm-template-foot"><small>Variables : {customer_name}, {company_name}</small><button type="button" data-wa-save-template="'+type+'" data-template-id="'+esc(t._id||'')+'">Enregistrer le modèle</button></div></article>';};
  const rows=filtered.slice(0,500).map(c=>{const id=String(c._id||c.id),ok=consent(c)&&String(c.phone||c.customer_phone||'').trim(),vip=c.vip===true||c.is_vip===true||String(c.customer_status||'').toLowerCase()==='vip';return '<label class="wm-recipient '+(ok?'':'is-ineligible')+'" data-wa-search="'+esc([c.name,c.customer_name,c.phone,c.customer_phone,c.email].join(' ').toLowerCase())+'"><input type="checkbox" data-wa-customer="'+esc(id)+'" '+(selected.has(id)?'checked':'')+'><span class="wm-recipient-main"><b>'+esc(c.name||c.customer_name||'Client')+'</b><small>'+esc(c.phone||c.customer_phone||'Sans téléphone')+'</small></span><span class="wm-recipient-tags">'+(vip?'<i class="vip">VIP</i>':'')+(c.wishlist?.length?'<i>Wishlist</i>':'')+'</span><span class="wm-consent '+(ok?'yes':'no')+'">'+(ok?'Autorisé':'Non éligible')+'</span></label>';}).join('');
  const resultRows=lastResults.slice(-12).reverse().map(x=>'<div class="wm-result-row"><span class="'+(x.status==='sent'?'good':'bad')+'">'+(x.status==='sent'?'Envoyé':'Échec')+'</span><b>'+esc(x.name||'Client')+'</b><small>'+esc(x.error||'WhatsApp')+'</small></div>').join('');
  const campaignRows=(Array.isArray(campaigns)?campaigns:[]).slice(0,8).map(x=>'<div class="wm-campaign-row"><span class="wm-campaign-status">'+esc(x.status||'Brouillon')+'</span><b>'+esc(x.name||'Campagne WhatsApp')+'</b><small>'+esc(x.last_run_date?new Date(x.last_run_date).toLocaleDateString('fr-DZ'):'Non envoyée')+'</small><strong>'+Number(x.sent_count||0)+' envoyés</strong></div>').join('');
  const tab=state.waMarketingTab||'campaign';
  return '<section class="whatsapp-marketing-v3">'+
    '<header class="wm-header"><div class="wm-brand"><span class="wm-brand-icon">'+svg('megaphone')+'</span><div><div class="wm-eyebrow">SAMARINAPOS CRM <i></i> CENTRE DE COMMUNICATION</div><h1>WhatsApp Marketing</h1><p>Segmentez votre clientèle, préparez vos messages et pilotez vos campagnes.</p></div></div><div class="wm-header-actions"><span class="wm-connection"><i></i> WhatsApp lié</span><button type="button" data-action="open-whatsapp-settings">Gérer la connexion ↗</button></div></header>'+
    '<div class="wm-metrics"><article><span>'+svg('users')+'Clients CRM</span><b>'+all.length.toLocaleString('fr-FR')+'</b><small>Base clients chargée</small></article><article><span>'+svg('check')+'Audience éligible</span><b>'+eligible.length.toLocaleString('fr-FR')+'</b><small>Consentement + numéro</small></article><article><span>'+svg('send')+'Sélectionnés</span><b>'+chosen.length.toLocaleString('fr-FR')+'</b><small>'+chosenEligible.length+' prêts à contacter</small></article><article><span>'+svg('chart')+'Dernier envoi</span><b>'+sent+' / '+(sent+failed)+'</b><small>'+failed+' échec(s) · session actuelle</small></article></div>'+
    '<nav class="wm-nav"><button data-wa-tab="campaign" class="'+(tab==='campaign'?'active':'')+'">'+svg('megaphone')+' Campagnes</button><button data-wa-tab="templates" class="'+(tab==='templates'?'active':'')+'">'+svg('file')+' Modèles</button><button data-wa-tab="history" class="'+(tab==='history'?'active':'')+'">'+svg('clock')+' Historique</button></nav>'+
    (tab==='templates'?'<div class="wm-template-grid">'+templateCard('general','Campagne marketing','Nouveautés, collections et offres.','Bonjour {customer_name} ! Découvrez nos nouveautés chez {company_name}.')+templateCard('sales_receipt','Après achat','Confirmation et remerciement.','Bonjour {customer_name}, merci pour votre achat chez {company_name} ! À bientôt.')+templateCard('payment_reminder','Rappel de crédit','Relance courtoise du solde client.','Bonjour {customer_name}, nous vous rappelons votre solde à régler chez {company_name}. Merci.')+'</div>':
    tab==='history'?'<div class="wm-history"><div class="wm-panel-heading"><div><h2>Campagnes récentes</h2><p>Suivi des campagnes enregistrées par le moteur marketing.</p></div></div>'+(campaignRows||'<div class="wm-empty">Aucune campagne enregistrée.</div>')+(lastResults.length?'<h3>Résultats du dernier envoi local</h3>'+resultRows:'')+'</div>':
    '<div class="wm-workspace"><section class="wm-panel wm-audience"><div class="wm-panel-heading"><div><h2>Audience & segmentation</h2><p>Choisissez les profils à contacter. Les non-consentants restent exclus de l’envoi.</p></div><span class="wm-step">01 · CIBLAGE</span></div><div class="wm-segment-row"><label>Segment<select id="wa-audience-segment"><option value="all" '+(segment==='all'?'selected':'')+'>Tous les clients</option><option value="consented" '+(segment==='consented'?'selected':'')+'>Consentement WhatsApp</option><option value="vip" '+(segment==='vip'?'selected':'')+'>Clients VIP</option><option value="wishlist" '+(segment==='wishlist'?'selected':'')+'>Liste d’attente / Wishlist</option><option value="repeat" '+(segment==='repeat'?'selected':'')+'>Clients fidèles · 2+ achats</option><option value="inactive" '+(segment==='inactive'?'selected':'')+'>Inactifs · 60 jours</option></select></label><div class="wm-audience-count"><b>'+filtered.length+'</b><small>profils correspondants</small></div></div><div class="wm-audience-tools"><label class="wm-search">'+svg('search')+'<input id="wa-audience-search" value="'+esc(state.waCampaignSearch||'')+'" placeholder="Nom, téléphone, e-mail…"></label><button type="button" data-action="wa-select-visible">Sélectionner visibles</button><button type="button" data-action="wa-clear-selection">Vider</button></div><div class="wm-recipient-list">'+(rows||'<div class="wm-empty">Aucun client dans ce segment.</div>')+'</div><div class="wm-audience-foot"><span>'+chosen.length+' sélectionné(s)</span><span>'+chosenEligible.length+' éligible(s) · '+(chosen.length-chosenEligible.length)+' exclu(s)</span></div></section>'+
    '<section class="wm-panel wm-composer"><div class="wm-panel-heading"><div><h2>Composer le message</h2><p>Personnalisez votre communication avant l’envoi.</p></div><span class="wm-step">02 · CRÉATION</span></div><label class="wm-form-label">Nom de campagne<input id="wa-campaign-title" maxlength="80" value="'+esc(state.waCampaignTitle||'')+'" placeholder="Ex. Nouvelle collection · Décembre"></label><label class="wm-form-label">Message<textarea id="wa-campaign-message" maxlength="1000" rows="8" placeholder="Bonjour {customer_name}, …">'+esc(state.waCampaignMessage||tpl('general','Bonjour {customer_name} ! Découvrez nos nouveautés chez {company_name}.'))+'</textarea></label><div class="wm-variables"><b>Variables</b><code>{customer_name}</code><code>{company_name}</code><span>Le message est personnalisé pour chaque destinataire.</span></div><div class="wm-preview"><span>APERÇU DU MESSAGE</span><p>'+esc(String(state.waCampaignMessage||tpl('general','Bonjour {customer_name} !')).replace(/{customer_name}/g,'Cliente').replace(/{company_name}/g,'SamarinaPOS'))+'</p></div><div class="wm-send-bar"><span>'+chosenEligible.length+' destinataire(s) prêts</span><button type="button" data-action="wa-prepare-campaign" '+(chosenEligible.length?'':'disabled')+'>'+svg('send')+' Préparer l’envoi</button></div></section></div>'+
    (lastResults.length?'<section class="wm-panel wm-last-results"><div class="wm-panel-heading"><div><h2>Dernière campagne · Résultats</h2><p>'+sent+' envoyé(s), '+failed+' échec(s)</p></div></div>'+resultRows+'</section>':''));
}
