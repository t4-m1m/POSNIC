const state={tab:'workers',workers:[],transactions:[],payroll:[],summary:{},loadWarnings:[],period:new Date().toISOString().slice(0,7),workerId:'',edit:null,workerEditorOpen:false,txWorker:'',txType:'advance',txAmount:'',skipNextLoad:false};
let loadRevision=0;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=n=>new Intl.NumberFormat('fr-DZ',{minimumFractionDigits:2,maximumFractionDigits:2}).format(Number(n)||0);
const rows=d=>Array.isArray(d)?d:Array.isArray(d?.data)?d.data:Array.isArray(d?.data?.rows)?d.data.rows:[];
async function load(api){
 const revision=++loadRevision;
 const [w,t,s,p]=await Promise.allSettled([
  api.get('hr/workers'),
  api.get('hr/transactions',{...(state.workerId?{worker_id:state.workerId}:{}),period:state.period}),
  api.get('hr/summary'),
  api.get('hr/payroll/'+encodeURIComponent(state.period))
 ]);
 if(revision!==loadRevision)return;
 if(w.status==='rejected')throw w.reason;
 state.workers=rows(w.value);
 state.transactions=t.status==='fulfilled'?rows(t.value):[];
 state.summary=s.status==='fulfilled'?(s.value?.data||s.value||{}):{};
 state.payroll=p.status==='fulfilled'?rows(p.value):[];
 state.loadWarnings=[
  ...(t.status==='rejected'?['Historique des mouvements temporairement indisponible.']:[]),
  ...(s.status==='rejected'?['Résumé RH temporairement indisponible.']:[]),
  ...(p.status==='rejected'?['Calcul de paie temporairement indisponible.']:[])
 ];
}
export async function renderHR(api){
 if(state.skipNextLoad){state.skipNextLoad=false;loadRevision+=1;}else await load(api);
 const w=state.workers,active=w.filter(x=>x.active!==false),tx=state.transactions;
 const fmtDate=v=>{const d=new Date(v);return Number.isNaN(d.getTime())?'—':d.toLocaleDateString('fr-FR');};
 const payrollById=new Map(state.payroll.map(x=>[String(x._id),x]));
 const workerRows=w.map(x=>'<tr><td><b>'+esc(x.name)+'</b><div class="muted small">'+esc(x.phone||'')+'</div></td><td>'+esc(x.job_title||'—')+'</td><td>'+money(x.monthly_salary)+' DZD</td><td>'+money(x.hourly_rate||0)+' DZD/h</td><td>'+money(payrollById.get(String(x._id))?.advances||0)+' DZD · reste '+money(payrollById.get(String(x._id))?.remaining||0)+' DZD</td><td>'+fmtDate(x.start_date)+'</td><td>'+(x.active===false?'<span class="badge danger">Inactif</span>':'<span class="badge success">Actif</span>')+'</td><td><div class="row-actions"><button type="button" class="btn" data-hr-action="edit" data-id="'+esc(x._id)+'">Modifier</button><button type="button" class="btn" data-hr-action="pay" data-id="'+esc(x._id)+'" data-type="salary_payment">Salaire</button><button type="button" class="btn" data-hr-action="pay" data-id="'+esc(x._id)+'" data-type="advance">Acompte</button><button type="button" class="btn" data-hr-action="pay" data-id="'+esc(x._id)+'" data-type="prime_monthly">Prime mensuelle</button><button type="button" class="btn" data-hr-action="pay" data-id="'+esc(x._id)+'" data-type="prime_weekly">Prime hebdo.</button><button type="button" class="btn" data-hr-action="pay" data-id="'+esc(x._id)+'" data-type="overtime">Heures sup.</button><button type="button" class="btn" data-hr-action="pay" data-id="'+esc(x._id)+'" data-type="adjustment">Ajustement</button><button type="button" class="btn danger" data-hr-action="delete" data-id="'+esc(x._id)+'">Désactiver</button></div></td></tr>').join('');
 const payrollRows=state.payroll.map(x=>'<tr><td>'+esc(x.name)+'</td><td>'+money(x.monthly_salary)+' DZD</td><td>'+money(x.overtime)+' DZD</td><td>'+money(x.weekly_primes)+' DZD</td><td>'+money(x.monthly_primes)+' DZD</td><td>'+money(x.advances)+' DZD</td><td>'+money(x.paid)+' DZD</td><td><b>'+money(x.remaining)+' DZD</b></td><td><button type="button" class="btn primary" data-hr-action="pay" data-id="'+esc(x._id)+'" data-type="salary_payment">Enregistrer paiement</button></td></tr>').join('');
 const txRows=tx.map(x=>'<tr><td>'+fmtDate(x.date)+'</td><td>'+esc(x.worker_name)+'</td><td>'+esc(({salary_payment:'Paiement salaire',advance:'Acompte',prime_weekly:'Prime hebdomadaire',prime_monthly:'Prime mensuelle',overtime:'Heures supplémentaires',adjustment:'Ajustement'})[x.type]||x.type)+'</td><td>'+esc(x.period||'')+'</td><td>'+money(x.amount)+' DZD</td><td>'+esc(x.method||'cash')+'</td><td>'+esc([x.reference||'',x.notes||'',x.cancellation_note||''].filter(Boolean).join(' · ')||'—')+'</td><td>'+(['salary_payment','advance'].includes(x.type)?'<button type="button" class="btn danger" data-hr-action="delete-transaction" data-id="'+esc(x._id)+'">Supprimer</button>':'—')+'</td></tr>').join('');
 const selected=state.edit||{};
 const workerEditor=state.workerEditorOpen?'<div class="drawer-backdrop"><section class="drawer modal-dialog" style="max-height:calc(100vh - 32px);overflow-y:auto"><div class="drawer-head"><div><h2>'+(selected._id?'Modifier un employé':'Nouvel employé')+'</h2><p class="muted small">Les champs obligatoires sont vérifiés avant l’enregistrement.</p></div><button type="button" class="modal-close" data-hr-action="cancel-worker">×</button></div><form id="hr-worker-form" class="form-grid" autocomplete="off"><input type="hidden" name="id" value="'+esc(selected._id||'')+'"><div class="form-field"><label>Nom complet *</label><input class="field" name="name" required value="'+esc(selected.name||'')+'" autofocus></div><div class="form-field"><label>Poste / Rôle</label><input class="field" name="job_title" value="'+esc(selected.job_title||'')+'"></div><div class="form-field"><label>Téléphone</label><input class="field" name="phone" value="'+esc(selected.phone||'')+'"></div><div class="form-field"><label>Salaire mensuel de base (DZD) *</label><input class="field" name="monthly_salary" type="number" min="0" step=".01" required value="'+(selected.monthly_salary??0)+'"></div><div class="form-field"><label>Taux horaire (DZD)</label><input class="field" name="hourly_rate" type="number" min="0" step=".01" value="'+(selected.hourly_rate??0)+'"></div><div class="form-field"><label>Date d’embauche</label><input class="field" name="start_date" type="date" value="'+esc(String(selected.start_date||new Date().toISOString()).slice(0,10))+'"></div><div class="form-field"><label><input type="checkbox" name="active" '+(selected.active===false?'':'checked')+'> Employé actif</label></div><div class="form-field full"><label>Notes</label><textarea class="field" name="notes">'+esc(selected.notes||'')+'</textarea></div><div class="form-field full"><div class="actions"><button type="submit" class="btn primary" data-save-task>'+(selected._id?'Enregistrer les modifications':'Créer l’employé')+'</button><button type="button" class="btn" data-hr-action="cancel-worker">Annuler</button></div><p class="muted small" data-save-error hidden role="alert"></p></div></form></section></div>':'';
 const txDrawer=state.txWorker?'<div class="drawer-backdrop"><section class="drawer modal-dialog"><div class="drawer-head"><h2>Enregistrer un mouvement · '+esc(state.workers.find(x=>String(x._id)===state.txWorker)?.name||'Employé')+'</h2><button type="button" class="modal-close" data-hr-action="cancel-tx">×</button></div><form id="hr-tx-form" class="form-grid"><input type="hidden" name="worker_id" value="'+esc(state.txWorker)+'"><input type="hidden" name="type" value="'+esc(state.txType)+'"><div class="form-field"><label>Type</label><select class="field" name="type_select"><option value="salary_payment" '+(state.txType==='salary_payment'?'selected':'')+'>Paiement salaire</option><option value="advance" '+(state.txType==='advance'?'selected':'')+'>Acompte</option><option value="prime_weekly" '+(state.txType==='prime_weekly'?'selected':'')+'>Prime hebdomadaire</option><option value="prime_monthly" '+(state.txType==='prime_monthly'?'selected':'')+'>Prime mensuelle</option><option value="overtime" '+(state.txType==='overtime'?'selected':'')+'>Heures supplémentaires</option></select></div><div class="form-field"><label>Date</label><input class="field" name="date" type="date" required value="'+new Date().toISOString().slice(0,10)+'"></div><div class="form-field"><label>Période</label><input class="field" name="period" type="month" required value="'+esc(state.period)+'"></div><div class="form-field"><label>Montant (DZD)</label><input class="field" name="amount" type="number" min=".01" step=".01" value="'+esc(state.txAmount||'')+'"></div><div class="form-field"><label>Heures (si heures sup.)</label><input class="field" name="hours" type="number" min=".01" step=".25"></div><div class="form-field"><label>Taux horaire (DZD)</label><input class="field" name="hourly_rate" type="number" min="0" step=".01"></div><div class="form-field"><label>Moyen de paiement</label><select class="field" name="method"><option value="cash">Espèces</option><option value="bank">Virement</option><option value="cheque">Chèque</option><option value="other">Autre</option></select></div><div class="form-field"><label>Référence</label><input class="field" name="reference"></div><div class="form-field full"><label>Note</label><textarea class="field" name="notes"></textarea></div><div class="form-field full"><button type="submit" class="btn primary">Enregistrer le mouvement</button><button type="button" class="btn" data-hr-action="cancel-tx">Annuler</button></div></form></section></div>':'';
 let mainContent='';
 if(state.tab==='workers')mainContent='<div class="section-head"><div><h3>Liste des employés</h3><p class="muted small">Créer un dossier depuis « Ajouter un employé », puis gérer sa paie depuis les actions.</p></div><button type="button" class="btn primary" data-hr-action="new">＋ Ajouter un employé</button></div><div class="table-wrap"><table><thead><tr><th>Employé</th><th>Poste</th><th>Salaire mensuel</th><th>Taux horaire</th><th>Acomptes / reste à payer</th><th>Embauche</th><th>Statut</th><th>Actions</th></tr></thead><tbody>'+(workerRows||'<tr><td colspan="8" class="empty">Aucun employé enregistré.</td></tr>')+'</tbody></table></div>';
 else if(state.tab==='payroll')mainContent='<div class="toolbar"><label>Période de paie <input class="field" type="month" id="hr-period" value="'+esc(state.period)+'"></label><button type="button" class="btn" data-hr-action="reload">Afficher</button></div><div class="table-wrap"><table><thead><tr><th>Employé</th><th>Salaire de base</th><th>Heures sup.</th><th>Primes hebdo.</th><th>Primes mensuelles</th><th>Acomptes</th><th>Déjà payé</th><th>Reste à payer</th><th>Action</th></tr></thead><tbody>'+(payrollRows||'<tr><td colspan="9" class="empty">Aucun salarié actif.</td></tr>')+'</tbody></table></div>';
 else mainContent='<div class="toolbar"><label>Employé <select class="field" id="hr-worker-filter"><option value="">Tous les employés</option>'+w.map(x=>'<option value="'+esc(x._id)+'" '+(state.workerId===String(x._id)?'selected':'')+'>'+esc(x.name)+'</option>').join('')+'</select></label><label>Période <input class="field" id="hr-period" type="month" value="'+esc(state.period)+'"></label><button type="button" class="btn" data-hr-action="reload">Filtrer</button></div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Employé</th><th>Type</th><th>Période</th><th>Montant</th><th>Méthode</th><th>Référence / note</th><th>Action</th></tr></thead><tbody>'+(txRows||'<tr><td colspan="8" class="empty">Aucun mouvement pour cette période.</td></tr>')+'</tbody></table></div>';
 const loadWarning=state.loadWarnings.length?'<div class="panel" role="status"><p class="muted small">'+state.loadWarnings.map(esc).join(' · ')+'</p></div>':'';
 return '<div class="page-head"><div><h1>RH & Salaires</h1><div class="muted">Gestion des employés, paie, acomptes, primes et historique</div></div></div>'+loadWarning+'<div class="stats"><div class="stat"><div class="label">Employés actifs</div><div class="value">'+active.length+'</div></div><div class="stat"><div class="label">Masse salariale mensuelle</div><div class="value">'+money(state.summary.monthlyPayroll)+' DZD</div></div><div class="stat"><div class="label">Acomptes du mois</div><div class="value">'+money(state.summary.advances)+' DZD</div></div><div class="stat"><div class="label">Salaires payés</div><div class="value">'+money(state.summary.payments)+' DZD</div></div></div><div class="panel"><div class="tabs"><button type="button" class="tab '+(state.tab==='workers'?'active':'')+'" data-hr-action="tab" data-tab="workers">Employés</button><button type="button" class="tab '+(state.tab==='payroll'?'active':'')+'" data-hr-action="tab" data-tab="payroll">Paie mensuelle</button><button type="button" class="tab '+(state.tab==='transactions'?'active':'')+'" data-hr-action="tab" data-tab="transactions">Historique des mouvements</button></div>'+mainContent+'</div>'+workerEditor+txDrawer;
}
export async function handleHRAction(el,api){
 const action=el?.dataset?.hrAction;
 if(!action)return false;
 if(action==='tab'){state.tab=el.dataset.tab;state.edit=null;state.workerEditorOpen=false;await api.render?.();return true;}
 if(action==='new'){state.edit={};state.workerEditorOpen=true;state.skipNextLoad=true;await api.render?.();return true;}
 if(action==='edit'){state.edit=state.workers.find(x=>String(x._id)===String(el.dataset.id))||{};state.workerEditorOpen=true;state.skipNextLoad=true;await api.render?.();return true;}
 if(action==='save-worker'){
  const form=document.querySelector('#hr-worker-form');
  if(!form)throw new Error('Le formulaire de création employé est introuvable. Rouvrez « Ajouter un employé ».');
  if(!form.reportValidity())return true;
  const fd=new FormData(form),id=String(fd.get('id')||'');
  const body={name:String(fd.get('name')||'').trim(),job_title:String(fd.get('job_title')||'').trim(),phone:String(fd.get('phone')||'').trim(),monthly_salary:Number(fd.get('monthly_salary')||0),hourly_rate:Number(fd.get('hourly_rate')||0),start_date:String(fd.get('start_date')||'').trim()||new Date().toISOString().slice(0,10),active:form.elements.active?.checked===true,notes:String(fd.get('notes')||'').trim()};
  if(!body.name)throw new Error('Le nom complet est obligatoire.');
  if(!Number.isFinite(body.monthly_salary)||body.monthly_salary<0)throw new Error('Le salaire mensuel doit être un montant positif ou nul.');
  const idle=el.textContent;
  el.disabled=true;el.textContent='Enregistrement…';
  try{
   const saved=id?await api.put('hr/workers/'+encodeURIComponent(id),body):await api.post('hr/workers',body);
   if(saved?.status===false||saved?.success===false||saved?.data?.status===false||saved?.data?.success===false)throw new Error(saved?.message||saved?.data?.message||'L’employé n’a pas été enregistré.');
   state.edit=null;state.workerEditorOpen=false;
   api.toast?.(id?'Fiche employé mise à jour.':'Nouvel employé créé avec succès.','success');
   await api.render?.();
  }catch(error){el.disabled=false;el.textContent=idle;throw error;}
  return true;
 }
 if(action==='cancel-worker'){state.edit=null;state.workerEditorOpen=false;state.skipNextLoad=true;await api.render?.();return true;}
 if(action==='delete-transaction'){if(!confirm('Supprimer ce mouvement ? Les totaux seront recalculés.'))return true;await api.post('hr/transactions/'+encodeURIComponent(el.dataset.id)+'/delete',{});await api.render?.();return true;}
 if(action==='delete'){if(!confirm('Désactiver cet employé ? Son historique sera conservé.'))return true;await api.post('hr/workers/'+encodeURIComponent(el.dataset.id)+'/delete',{});await api.render?.();return true;}
 if(action==='pay'){state.txWorker=String(el.dataset.id);state.txType=el.dataset.type||'advance';state.txAmount=state.txType==='salary_payment'?String(Math.max(0,Number(state.payroll.find(x=>String(x._id)===state.txWorker)?.remaining||0)).toFixed(2)):'';await api.render?.();return true;}
 if(action==='cancel-tx'){state.txWorker='';state.txAmount='';await api.render?.();return true;}
 if(action==='reload'){state.period=document.querySelector('#hr-period')?.value||state.period;state.workerId=document.querySelector('#hr-worker-filter')?.value||'';await api.render?.();return true;}
 return false;
}
export async function handleHRSubmit(form,fd,api,toast){
 if(form.id==='hr-worker-form'){
  const id=String(fd.get('id')||'');
  const body={
   name:String(fd.get('name')||'').trim(),
   job_title:String(fd.get('job_title')||'').trim(),
   phone:String(fd.get('phone')||'').trim(),
   monthly_salary:Number(fd.get('monthly_salary')||0),
   hourly_rate:Number(fd.get('hourly_rate')||0),
   start_date:String(fd.get('start_date')||'').trim()||new Date().toISOString().slice(0,10),
   active:fd.get('active')==='on',
   notes:String(fd.get('notes')||'').trim()
  };
  if(!body.name)throw new Error('Le nom complet est obligatoire.');
  if(!Number.isFinite(body.monthly_salary)||body.monthly_salary<0)throw new Error('Le salaire mensuel doit être un montant positif ou nul.');
  if(!Number.isFinite(body.hourly_rate)||body.hourly_rate<0)throw new Error('Le taux horaire doit être un montant positif ou nul.');
  const saved=id
   ?await api.put('hr/workers/'+encodeURIComponent(id),body)
   :await api.post('hr/workers',body);
  if(saved?.status===false||saved?.success===false||saved?.data?.status===false||saved?.data?.success===false)
   throw new Error(saved?.message||saved?.data?.message||'L’employé n’a pas été enregistré.');
  state.edit=null;
  state.workerEditorOpen=false;
  toast(id?'Fiche employé mise à jour.':'Nouvel employé créé avec succès.','success');
  await api.render?.();
  return true;
 }
 if(form.id==='hr-tx-form'){
  const type=String(fd.get('type_select')||fd.get('type')||'advance');
  const body={
   worker_id:String(fd.get('worker_id')),
   type,
   date:String(fd.get('date')),
   period:String(fd.get('period')),
   amount:Number(fd.get('amount')||0),
   hours:Number(fd.get('hours')||0),
   hourly_rate:Number(fd.get('hourly_rate')||0),
   method:String(fd.get('method')||'cash'),
   reference:String(fd.get('reference')||''),
   notes:String(fd.get('notes')||'')
  };
  if(type==='overtime'&&!(body.hours>0))throw new Error('Saisissez le nombre d’heures supplémentaires.');
  if(type!=='overtime'&&!(body.amount>0))throw new Error('Saisissez un montant supérieur à zéro.');
  await api.post('hr/transactions',body);
  state.txWorker='';
  state.txAmount='';
  state.tab='payroll';
  state.period=body.period;
  toast('Mouvement RH enregistré.','success');
  await api.render?.();
  return true;
 }
 return false;
}

export function cleanupHRState(){state.txWorker='';state.txAmount='';state.edit=null;state.workerEditorOpen=false;}
