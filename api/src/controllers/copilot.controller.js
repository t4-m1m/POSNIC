'use strict';
const BaseModel=require('../models/base.model');
const {ObjectId}=require('mongodb');
const crypto=require('crypto');
const dns=require('dns').promises;

const admin=req=>{
 const roles=[req.user?.role,req.user?.usertype,req.user?.role_name,req.user?.user_type].map(x=>String(x||'').toLowerCase().replace(/[^a-z]/g,''));
 return roles.some(x=>['admin','adminuser','administrator','superadmin','superadministrator','owner','root','superuser'].includes(x))||req.user?.is_admin===true||req.user?.is_super_admin===true||req.user?.isSuperAdmin===true;
};
function scope(req){
 const b=req.tenantContext?.branchId||req.user?.branch_id||req.session?.branch_id,l=req.tenantContext?.licenseId||req.user?.license||req.user?.license_id;
 if(!b)throw Error('Contexte boutique manquant.');
 const id=x=>x&&ObjectId.isValid(String(x))?new ObjectId(String(x)):x;
 return {branch_id:id(b),...(l?{license:id(l)}:{})};
}
const n=x=>Number.isFinite(Number(x))?Number(x):0;
const dateOf=s=>new Date(s.date||s.created_date||s.sale_date||s.createdAt||s.created_at||0);
const totalOf=s=>n(s.sales_total??s.sale_total??s.total_amount??s.grand_total??s.total??s.amount);
const linesOf=s=>Array.isArray(s.items)?s.items:Array.isArray(s.itemsale)?s.itemsale:Array.isArray(s.products)?s.products:[];
const qtyOf=x=>n(x.item_quantity??x.quantity??x.qty??1);
const itemName=x=>String(x.item_name||x.name||x.product_name||x.article_name||'Article');
const stockOf=x=>n(x.available_quantity??x.quantity_available??x.current_stock??x.stock_quantity??x.quantity??x.stock);
const costOf=x=>n(x.buyingPrice??x.buying_price??x.cost_price??x.purchase_price??x.company_price);
const canceled=s=>/(cancel|void|annul)/i.test(String(s.status||s.sale_status||s.sale_process||''));
function decrypt(value){
 try{const b=Buffer.from(value,'base64'),iv=b.subarray(0,12),tag=b.subarray(12,28),data=b.subarray(28),key=crypto.createHash('sha256').update(process.env.JWT_SECRET||process.env.ENCRYPTION_KEY||'samarina-pos-local-copilot-key').digest(),d=crypto.createDecipheriv('aes-256-gcm',key,iv);d.setAuthTag(tag);return Buffer.concat([d.update(data),d.final()]).toString();}
 catch{return '';}
}
function rangeFor(q,now){
 const start=new Date(now.getFullYear(),now.getMonth(),now.getDate()),day=86400000;
 if(/hier|yesterday/.test(q))return {start:new Date(+start-day),end:start,label:'Hier',previousStart:new Date(+start-2*day),previousEnd:new Date(+start-day)};
 if(/7 derniers jours|7 jours|semaine|weekly|this week/.test(q)){const end=new Date(+start+day),from=new Date(+end-7*day);return {start:from,end,label:'7 derniers jours',previousStart:new Date(+from-7*day),previousEnd:from};}
 if(/30 derniers jours|30 jours|dernier mois|last 30/.test(q)){const end=new Date(+start+day),from=new Date(+end-30*day);return {start:from,end,label:'30 derniers jours',previousStart:new Date(+from-30*day),previousEnd:from};}
 if(/mois précédent|mois dernier|last month/.test(q)){const from=new Date(now.getFullYear(),now.getMonth()-1,1),end=new Date(now.getFullYear(),now.getMonth(),1),prev=new Date(now.getFullYear(),now.getMonth()-2,1);return {start:from,end,label:'Mois précédent',previousStart:prev,previousEnd:from};}
 if(/ce mois|mois en cours|this month/.test(q)){const from=new Date(now.getFullYear(),now.getMonth(),1),end=new Date(+start+day),prev=new Date(now.getFullYear(),now.getMonth()-1,1);return {start:from,end,label:'Ce mois',previousStart:prev,previousEnd:from};}
 return {start,end:new Date(+start+day),label:'Aujourd’hui',previousStart:new Date(+start-day),previousEnd:start};
}
function result(answerText,rows=[],columns=[],kpis=[],chart=null,extra={}){return {answerText,kpis,table:{columns,rows},chart:chart||{type:'bar',labels:[],values:[]},...extra};}
function money(v){return Math.round(n(v)).toLocaleString('fr-FR')+' DZD';}
function safeConversation(value){
 return (Array.isArray(value)?value:[]).slice(-8).map(x=>({role:x?.role==='assistant'?'assistant':'user',content:String(x?.content||'').slice(0,700)}));
}
async function cloudReply(cfg,question,conversation,snapshot){
 if(cfg.mode!=='hybrid'||!cfg.apiKeyEncrypted)return null;
 const key=decrypt(cfg.apiKeyEncrypted);if(!key)return null;
 try{
  const system=`Tu es SAMARINA AI AGENT, le copilote opérationnel de SamarinaPOS. Tu aides l'équipe à piloter toute la boutique: caisse et ventes, catalogue, stock, variantes couleur/taille, achats et réceptions, fournisseurs, clients, crédits, versements, paiements, dépenses, RH, livraisons ZR Express, inventaires, mouvements de stock, rapports et paramètres. Réponds en français, comme un agent senior proactif: comprends l'objectif, exploite les données POS fournies, relie les domaines, détecte anomalies et risques, explique les causes probables, propose un plan d'action concret et les étapes exactes dans l'interface. Tu dois distinguer faits vérifiés, estimations et hypothèses. Utilise exclusivement le contexte POS fourni pour les affirmations sur cette boutique; ne fabrique jamais de chiffres, personnes, références, stocks ou événements. Si une collection est absente ou vide, dis-le clairement au lieu d'inventer. Respecte strictement le rôle: un utilisateur non administrateur ne reçoit aucun montant, coût, marge, dette, dépense, salaire, solde ou autre donnée financière; ne révèle pas non plus les champs financiers cachés dans le contexte. Tu es actuellement en mode analyse et préparation: tu ne peux pas écrire dans MongoDB, encaisser, modifier prix/stock, annuler vente, payer, créer une réception ni changer les paramètres. Ne prétends jamais avoir exécuté une action. Pour une action, prépare un plan clair et demande validation; indique qu'elle doit encore être confirmée dans le POS. Si la demande manque d'une donnée indispensable, pose une seule question précise. Pour une question générale hors POS, réponds normalement.`;
  const messages=[{role:'system',content:system},{role:'system',content:'Contexte POS autorisé (JSON): '+JSON.stringify(snapshot).slice(0,18000)},...conversation,{role:'user',content:question}];
  let url,headers,body;
  if(cfg.provider==='openai'||cfg.provider==='openrouter'){
   url=cfg.provider==='openai'?'https://api.openai.com/v1/chat/completions':'https://openrouter.ai/api/v1/chat/completions';
   headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
   body={model:cfg.model||'gpt-4o-mini',messages,temperature:.25,max_tokens:500};
  }else{
   url='https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(cfg.model||'gemini-3.8-flash')+':generateContent?key='+encodeURIComponent(key);
   headers={'Content-Type':'application/json'};
   body={systemInstruction:{parts:[{text:system+'\nContexte POS autorisé: '+JSON.stringify(snapshot).slice(0,14000)}]},contents:[...conversation.map(x=>({role:x.role==='assistant'?'model':'user',parts:[{text:x.content}]})),{role:'user',parts:[{text:question}]}],generationConfig:{maxOutputTokens:500}};
  }
  const response=await fetch(url,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error('IA HTTP '+response.status);
  const data=await response.json();
  return cfg.provider==='gemini'?data.candidates?.[0]?.content?.parts?.[0]?.text:data.choices?.[0]?.message?.content;
 }catch{return null;}
}

exports.test=async(req,res)=>{
 if(!admin(req))return res.status(403).json({type:'error',message:'Réservé à l’administrateur.'});
 let stage='résolution de la boutique';
 try{
  const input=req.body||{};
  const sc=scope(req),db=await BaseModel.getDb();
  stage='lecture des paramètres enregistrés';
  const branchId=sc.branch_id;
  const savedDoc=await db.collection('copilot_settings').findOne({branch_id:{$in:[branchId,String(branchId)]}});
  const saved=savedDoc?.settings||{};
  const provider=String(input.provider||saved.provider||'gemini').trim().toLowerCase();
  const model=String(input.model||saved.model||'gemini-3.8-flash').trim();
  stage='déverrouillage de la clé enregistrée';
  const apiKey=String(input.apiKey||decrypt(saved.apiKeyEncrypted)||'').trim();
  if(!apiKey)return res.status(400).json({type:'error',message:'Aucune clé API disponible. Enregistrez la clé dans Paramètres puis relancez le test.'});
  if(provider==='gemini'||provider==='google'){
   if(!/^AIza[0-9A-Za-z_-]{20,}$/.test(apiKey))return res.status(400).json({type:'error',message:'Format de clé Google AI Studio invalide. Collez la clé API complète, sans espaces.'});
   stage='résolution DNS de Google';
   await dns.lookup('generativelanguage.googleapis.com');
   const base='https://generativelanguage.googleapis.com/v1beta';
   stage='validation de la clé auprès de Google AI Studio';
   const listResponse=await fetch(base+'/models?key='+encodeURIComponent(apiKey),{method:'GET',headers:{Accept:'application/json'},signal:AbortSignal.timeout(12000)});
   const listData=await listResponse.json().catch(()=>({}));
   if(!listResponse.ok){
    const detail=String(listData?.error?.message||listData?.message||listResponse.statusText||'Erreur inconnue').slice(0,700);
    return res.status(400).json({type:'error',message:'Google · validation de la clé · HTTP '+listResponse.status+' : '+detail});
   }
   const models=Array.isArray(listData.models)?listData.models:[];
   const normalizedName=value=>{const name=String(value||'');return name.startsWith('models/')?name.slice(7):name;};
   const supportsGeneration=item=>Array.isArray(item?.supportedGenerationMethods)&&item.supportedGenerationMethods.includes('generateContent');
   let available=models.find(item=>normalizedName(item.name)===normalizedName(model)&&supportsGeneration(item));
   // A saved default may no longer exist in Google's live model catalogue.
   // Preserve a valid selection; otherwise choose a currently supported model.
   let selectedModel=normalizedName(available?.name);
   if(!available){
    const candidates=models.filter(item=>supportsGeneration(item)&&/flash/i.test(normalizedName(item.name))&&!/(deprecated|experimental|preview)/i.test(normalizedName(item.name)));
    candidates.sort((a,b)=>String(b.name||'').localeCompare(String(a.name||'')));
    available=candidates[0]||models.find(supportsGeneration);
    selectedModel=normalizedName(available?.name);
   }
   if(!available||!selectedModel)return res.status(400).json({type:'error',message:'La clé Google est valide, mais aucun modèle disponible ne prend en charge generateContent. Vérifiez les modèles activés dans Google AI Studio.'});
   stage='test de génération Gemini · '+selectedModel;
   const response=await fetch(base+'/models/'+encodeURIComponent(selectedModel)+':generateContent?key='+encodeURIComponent(apiKey),{
    method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify({contents:[{parts:[{text:'Réponds uniquement OK.'}]}],generationConfig:{maxOutputTokens:8}}),
    signal:AbortSignal.timeout(30000)
   });
   const data=await response.json().catch(()=>({}));
   if(!response.ok){
    const detail=String(data?.error?.message||data?.message||response.statusText||'Erreur inconnue').slice(0,700);
    return res.status(400).json({type:'error',message:'Google · génération · HTTP '+response.status+' : '+detail});
   }
   const answer=String(data?.candidates?.[0]?.content?.parts?.map(part=>part.text||'').join('')||'').trim();
   if(!answer)return res.status(400).json({type:'error',message:'Clé et modèle acceptés, mais Google n’a renvoyé aucun texte. Vérifiez les quotas et les restrictions du projet.'});
   if(selectedModel!==normalizedName(model)){
    await db.collection('copilot_settings').updateOne({branch_id:{$in:[branchId,String(branchId)]}},{$set:{'settings.model':selectedModel,updated_at:new Date()}});
   }
   return res.json({type:'success',message:'Connexion Gemini confirmée. Modèle actif : '+selectedModel+(selectedModel!==normalizedName(model)?' (modèle remplacé automatiquement car le modèle configuré n’est plus disponible).':'')});
  }
  let url,headers,body;
  if(provider==='openai'||provider==='openrouter'){
   stage='connexion au fournisseur '+provider;
   url=provider==='openai'?'https://api.openai.com/v1/chat/completions':'https://openrouter.ai/api/v1/chat/completions';
   headers={Authorization:'Bearer '+apiKey,'Content-Type':'application/json'};
   body={model:model||(provider==='openai'?'gpt-4o-mini':'openai/gpt-4o-mini'),messages:[{role:'user',content:'Réponds uniquement OK.'}],max_tokens:5};
  }else return res.status(400).json({type:'error',message:'Fournisseur IA non pris en charge : '+provider});
  const response=await fetch(url,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(22000)});
  const data=await response.json().catch(()=>({}));
  if(!response.ok){const detail=String(data?.error?.message||data?.message||response.statusText||'Erreur inconnue').slice(0,700);return res.status(400).json({type:'error',message:provider+' · HTTP '+response.status+' : '+detail});}
  const answer=String(data?.choices?.[0]?.message?.content||'').trim();
  if(!answer)return res.status(400).json({type:'error',message:'Le fournisseur a accepté la clé, mais n’a renvoyé aucune réponse texte.'});
  return res.json({type:'success',message:'Connexion complète au fournisseur IA réussie.'});
 }catch(error){
  const code=String(error?.cause?.code||error?.code||'');
  const detail=String(error?.cause?.message||error?.message||'Erreur inconnue').slice(0,500);
  const prefix='Échec pendant « '+stage+' »';
  const message=error?.name==='TimeoutError'||error?.name==='AbortError'
   ?prefix+' : délai dépassé. Le test a atteint cette étape mais le fournisseur n’a pas répondu.'
   :prefix+(code?' · '+code:'')+' : '+detail;
  return res.status(400).json({type:'error',message});
 }
};

exports.ask=async(req,res)=>{
 const started=Date.now();
 try{
  const question=String(req.body?.question||'').trim().slice(0,1000);
  if(!question)return res.status(400).json({type:'error',message:'Saisissez une question.'});
  const sc=scope(req),isAdmin=admin(req),db=await BaseModel.getDb();
  const cfg=(await db.collection('copilot_settings').findOne({branch_id:sc.branch_id}))?.settings||{};
  const now=new Date(),range=rangeFor(question.toLowerCase(),now);
  const workspaceCollections=['customers','suppliers','receivings','purchase_orders','expenses','hr_workers','credits','versements','zrexpress','inventory_counts','stock_logs','payment_settlements'];
  const [sales,items,...workspaceRows]=await Promise.all([
   db.collection('sales').find(sc).sort({created_date:-1,date:-1}).limit(15000).toArray().catch(()=>[]),
   db.collection('items').find(sc).limit(15000).toArray().catch(()=>[]),
   ...workspaceCollections.map(name=>db.collection(name).find(sc).sort({created_date:-1,date:-1}).limit(name==='customers'?10000:120).toArray().catch(()=>[]))
  ]);
  const workspace=Object.fromEntries(workspaceCollections.map((name,index)=>[name,workspaceRows[index]||[]]));
  const workspaceCounts=await Promise.all(workspaceCollections.map(name=>db.collection(name).countDocuments(sc).catch(()=>0)));
  const workspaceCount=name=>workspaceCounts[workspaceCollections.indexOf(name)]||0;
  const workspaceSummary={
   customers:{count:workspaceCount('customers'),recent:workspace.customers.slice(0,12).map(x=>({name:x.name||x.customer_name||x.full_name||'Client',phone:x.phone||x.mobile||'',status:x.status||''}))},
   suppliers:{count:workspaceCount('suppliers'),recent:workspace.suppliers.slice(0,12).map(x=>({name:x.name||x.supplier_name||'Fournisseur',status:x.status||''}))},
   purchases:{receivings:workspaceCount('receivings'),orders:workspaceCount('purchase_orders'),recent:workspace.receivings.slice(0,10).map(x=>({reference:x.reference||x.receiving_id||x.invoice_number||x._id,date:x.date||x.created_date||x.createdAt,status:x.status||'',...(isAdmin?{total:n(x.total_amount??x.total??x.grand_total)}:{})}))},
   expenses:{count:workspaceCount('expenses'),...(isAdmin?{recent:workspace.expenses.slice(0,12).map(x=>({label:x.name||x.title||x.description||'Dépense',amount:n(x.amount??x.total),date:x.date||x.created_date}))}:{})},
   hr:{employees:workspaceCount('hr_workers'),...(isAdmin?{recent:workspace.hr_workers.slice(0,12).map(x=>({name:x.name||x.full_name||'Employé',role:x.job_title||x.position||'',active:x.active!==false}))}:{})},
   credits:{records:workspace.credits.length,...(isAdmin?{recent:workspace.credits.slice(0,12).map(x=>({customer:x.customer_name||x.name||'Client',amount:n(x.amount??x.total??x.remaining),status:x.status||''}))}:{})},
   versements:{records:workspace.versements.length},
   deliveries:{records:workspace.zrexpress.length,recent:workspace.zrexpress.slice(0,12).map(x=>({reference:x.tracking_number||x.reference||x._id,status:x.status||x.state||'',date:x.date||x.created_date}))},
   inventoryCounts:workspaceCount('inventory_counts'),stockMovements:workspaceCount('stock_logs'),paymentSettlements:workspaceCount('payment_settlements')
  };
  const valid=sales.filter(s=>!canceled(s)),period=valid.filter(s=>dateOf(s)>=range.start&&dateOf(s)<range.end),previous=valid.filter(s=>dateOf(s)>=range.previousStart&&dateOf(s)<range.previousEnd);
  const revenue=list=>list.reduce((a,s)=>a+totalOf(s),0),units=list=>list.reduce((a,s)=>a+linesOf(s).reduce((v,l)=>v+qtyOf(l),0),0);
  const q=question.toLowerCase(),sensitive=/(bénéfice|benefice|profit|marge|margin|cost|co[uû]t|purchase|prix d.?achat|achat|expense|dépense|depense|trésorerie|cash.?flow|\bcash\b|crédit|credit|debt|dette|solde|balance|encaissement|paiement|payment|tpe|baridimob|esp[eè]ces|chiffre d.?affaires|\bca\b|revenue|turnover|revenu|rentab|fournisseur|supplier|salaire|salary|paie|payroll|capital bloqué|valeur du stock|valorisation)/i.test(q);
  if(!isAdmin&&sensitive){
   const blocked=result('Cette analyse est réservée à l’administrateur. Votre accès Copilote reste actif pour les recherches catalogue, le stock, les variantes et les volumes de vente.',[],[],[{label:'Votre accès',value:'Opérationnel'},{label:'Données financières',value:'Protégées'}],null,{restricted:true,permissions:{salesAmounts:false,costs:false,margins:false,expenses:false,debts:false,suppliers:false}});
   return res.json({type:'success',data:blocked});
  }
  let output=null;
  const low=items.filter(it=>stockOf(it)>0&&stockOf(it)<=n(it.low_stock_alert??it.minimum_stock??it.min_stock??it.reorder_point??5)).sort((a,b)=>stockOf(a)-stockOf(b));
  const out=items.filter(it=>stockOf(it)<=0);
  const stockRows=list=>list.slice(0,25).map(it=>({article:it.name||'Article',reference:it.itemid||it.barcode_id||it.sku||'—',stock:stockOf(it),seuil:n(it.low_stock_alert??it.minimum_stock??it.min_stock??it.reorder_point??5)}));
  const customerKey=s=>{const v=s.customer_id??s.customerId??s.customer?._id??s.customer?.id??s.client_id??s.client?._id;return v?String(v):'';};
  const customerSales=new Map();
  for(const sale of valid){const key=customerKey(sale);if(!key)continue;const row=customerSales.get(key)||{count:0,total:0,last:null,first:null,units:0};const when=dateOf(sale);row.count++;row.total+=totalOf(sale);row.units+=linesOf(sale).reduce((sum,line)=>sum+qtyOf(line),0);if(!row.last||when>row.last)row.last=when;if(!row.first||when<row.first)row.first=when;customerSales.set(key,row);}
  const customerRows=workspace.customers.filter(x=>x.is_deleted!==true);
  const customerInsights=customerRows.map(customer=>{const stats=customerSales.get(String(customer._id))||{count:0,total:0,last:null,first:null,units:0};const days=stats.last?Math.max(0,Math.floor((now-stats.last)/86400000)):null;const loyalty=customer.loyalty||{};return {id:String(customer._id),name:customer.name||customer.customer_name||'Client',phone:customer.phone||'',visits:stats.count,units:stats.units,lastPurchase:stats.last,daysSincePurchase:days,lifetimeSpend:stats.total,averageBasket:stats.count?stats.total/stats.count:0,points:Number(loyalty.points)||0,pointsEarned:Number(loyalty.pointsEarned)||0,tier:loyalty.tier||'Bronze',referrer:!!customer.referrer_id};});
  const customerSegments={total:workspaceCount('customers'),repeat:customerInsights.filter(x=>x.visits>=2).length,newCustomers:customerInsights.filter(x=>x.visits===1&&x.daysSincePurchase!==null&&x.daysSincePurchase<=30).length,active30:customerInsights.filter(x=>x.daysSincePurchase!==null&&x.daysSincePurchase<=30).length,atRisk:customerInsights.filter(x=>x.visits>=2&&x.daysSincePurchase>30&&x.daysSincePurchase<=60).length,lapsed:customerInsights.filter(x=>x.visits>0&&x.daysSincePurchase>60).length,loyaltyMembers:customerInsights.filter(x=>x.points>0||x.pointsEarned>0).length,pointsOutstanding:customerInsights.reduce((sum,x)=>sum+x.points,0),referrals:customerInsights.filter(x=>x.referrer).length};
  const loyaltyTiers=customerInsights.reduce((acc,x)=>{const tier=String(x.tier||'Bronze');acc[tier]=(acc[tier]||0)+1;return acc;},{});
  if(/client|clients|customer|fid[eé]lit[eé]|loyalty|loyal|r[eé]compense|points|r[eé]achat|r[eé]tention|client.{0,20}inactif|inactif.{0,20}client|client.{0,20}dormant|dormant.{0,20}client|r[eé]activation|fr[eé]quence d'achat/.test(q)){
   const top=customerInsights.filter(x=>x.visits>0).sort((a,b)=>b.visits-a.visits||b.lifetimeSpend-a.lifetimeSpend).slice(0,15);
   const atRisk=customerInsights.filter(x=>x.visits>=2&&x.daysSincePurchase>30&&x.daysSincePurchase<=60).sort((a,b)=>b.visits-a.visits).slice(0,20);
   const lapsed=customerInsights.filter(x=>x.visits>0&&x.daysSincePurchase>60).sort((a,b)=>(b.visits-a.visits)||((b.daysSincePurchase||9999)-(a.daysSincePurchase||9999))).slice(0,20);
   const rows=(/risqu|inactif|dormant|r[eé]activation/.test(q)?(atRisk.length?atRisk:lapsed):top).map(x=>({client:x.name,visites:x.visits,derniereAchat:x.lastPurchase?x.lastPurchase.toLocaleDateString('fr-FR'):'Aucun achat trouvé',joursSansAchat:x.daysSincePurchase===null?'—':x.daysSincePurchase,segment:x.daysSincePurchase===null?'Sans achat':x.daysSincePurchase>60?'Inactif':x.daysSincePurchase>30?'À risque':x.visits>=5?'Champion':x.visits>=2?'Fidèle':'Nouveau',...(isAdmin?{depenseCumulee:money(x.lifetimeSpend),panierMoyen:money(x.averageBasket)}:{})}));
   const columns=[{key:'client',label:'Client'},{key:'visites',label:'Achats'},{key:'derniereAchat',label:'Dernier achat'},{key:'joursSansAchat',label:'Jours sans achat'},{key:'segment',label:'Segment'},...(isAdmin?[{key:'depenseCumulee',label:'Dépense cumulée'},{key:'panierMoyen',label:'Panier moyen'}]:[])];
   const isLoyalty=/fid[eé]lit[eé]|loyalty|loyal|points|r[eé]compense/.test(q);
   const isRisk=/risqu|inactif|dormant|r[eé]activation/.test(q);
   const kpis=[{label:'Clients enregistrés',value:customerSegments.total},{label:'Clients récurrents',value:customerSegments.repeat},{label:'Actifs · 30 jours',value:customerSegments.active30},{label:'À risque · 31–60 jours',value:customerSegments.atRisk},{label:'Inactifs · +60 jours',value:customerSegments.lapsed},{label:'Membres fidélité',value:customerSegments.loyaltyMembers}];
   if(isLoyalty)kpis.push({label:'Points disponibles',value:customerSegments.pointsOutstanding},{label:'Clients parrainés',value:customerSegments.referrals});
   if(isAdmin)kpis.push({label:'Ventes attribuées aux clients',value:money(customerInsights.reduce((sum,x)=>sum+x.lifetimeSpend,0))});
   const chartLabels=['Actifs 30 j','À risque 31–60 j','Inactifs +60 j','Clients récurrents'],chartValues=[customerSegments.active30,customerSegments.atRisk,customerSegments.lapsed,customerSegments.repeat];
   const tierRows=Object.entries(loyaltyTiers).map(([tier,count])=>({tier,clients:count}));
   const description=isLoyalty?'Analyse des portefeuilles de fidélité clients enregistrés dans le POS. Les points et paliers sont des soldes existants; cette analyse ne crédite ni ne dépense aucun point.':isRisk?'Clients à réactiver, classés selon la récence et la fréquence des achats enregistrés.':'Segmentation client calculée à partir des achats associés à un identifiant client : fréquence, récence, panier moyen et fidélité.';
   output=result(description,rows,columns,kpis,{type:'bar',labels:chartLabels,values:chartValues},{source:'MongoDB · clients + ventes + portefeuille fidélité',customerSegments,loyaltyTiers,loyaltyTierTable:tierRows,actions:[{label:'Ouvrir le répertoire clients',route:'clients',tab:0},{label:'Consulter les crédits',route:'clients',tab:1}]});
  }else if(/valeur du stock|valorisation|capital immobilisé|capital stock/.test(q)){
   const value=items.reduce((a,it)=>a+stockOf(it)*costOf(it),0),unitsInStock=items.reduce((a,it)=>a+stockOf(it),0);
   output=result('Valorisation indicative du stock à partir des quantités disponibles et du coût enregistré sur chaque fiche article. Cette estimation ne remplace pas un inventaire validé.',[{articles:items.length,unites:unitsInStock,valeur:money(value)}],[{key:'articles',label:'Références'},{key:'unites',label:'Unités en stock'},{key:'valeur',label:'Valeur estimée'}],[{label:'Unités en stock',value:unitsInStock},{label:'Valeur estimée',value:money(value)}],null,{source:'MongoDB · catalogue · coût enregistré'});
  }else if(/rupture|épuis|epuis|out of stock/.test(q)){
   output=result('Articles actuellement en rupture de stock, calculés à partir du stock disponible.',stockRows(out),[{key:'article',label:'Article'},{key:'reference',label:'Référence / code-barres'},{key:'stock',label:'Stock'},{key:'seuil',label:'Seuil'}],[{label:'Articles en rupture',value:out.length}],null,{source:'MongoDB · catalogue'});
  }else if(/stock faible|sous le seuil|réappro|reappro|à commander|a commander/.test(q)){
   output=result('Articles dont le stock disponible atteint ou passe sous le seuil de réapprovisionnement.',stockRows(low),[{key:'article',label:'Article'},{key:'reference',label:'Référence'},{key:'stock',label:'Stock actuel'},{key:'seuil',label:'Seuil'}],[{label:'Références à surveiller',value:low.length}],null,{source:'MongoDB · catalogue'});
  }else if(/dormant|immobilis|sans vente|invendu/.test(q)){
   const threshold=Number(cfg.dormantDays)||60,lastSold=new Map();
   for(const sale of valid)for(const line of linesOf(sale)){const id=String(line.item_id?._id||line.item_id||line.item||line.product_id||'');if(id)lastSold.set(id,Math.max(lastSold.get(id)||0,+dateOf(sale)));}
   const dormant=items.filter(it=>stockOf(it)>0&&(!lastSold.has(String(it._id))||now.getTime()-lastSold.get(String(it._id))>=threshold*86400000)).sort((a,b)=>stockOf(b)*costOf(b)-stockOf(a)*costOf(a)).slice(0,20);
   output=result('Articles en stock sans vente récente depuis au moins '+threshold+' jours.',dormant.map(it=>({article:it.name||'Article',stock:stockOf(it),derniereVente:lastSold.has(String(it._id))?new Date(lastSold.get(String(it._id))).toLocaleDateString('fr-FR'):'Aucune vente trouvée',capital:isAdmin?money(stockOf(it)*costOf(it)):'Masqué'})),[{key:'article',label:'Article'},{key:'stock',label:'Stock'},{key:'derniereVente',label:'Dernière vente'},{key:'capital',label:'Capital immobilisé'}],[{label:'Articles dormants',value:dormant.length},{label:'Seuil',value:threshold+' jours'}],null,{source:'MongoDB · ventes + catalogue'});
  }else if(/série|serie|pointure|taille|couleur|variant/.test(q)){
   const variants=items.filter(it=>it.variant_group_id||it.variant_value_1||it.variant_attributes||Array.isArray(it.variants));
   const groups=new Map();for(const it of variants){const key=String(it.variant_group_id||it.variant_parent_name||it.name||'Modèle');if(!groups.has(key))groups.set(key,{modele:it.variant_parent_name||it.name||'Modèle',combinaisons:0,disponibles:0,ruptures:0,details:[]});const g=groups.get(key);g.combinaisons++;if(stockOf(it)>0)g.disponibles++;else g.ruptures++;const color=it.variant_attributes?.Couleur||it.variant_attributes?.Color||it.variant_value_1||'',size=it.variant_attributes?.Taille||it.variant_attributes?.Size||it.variant_value_2||'';g.details.push([color,size,stockOf(it)].filter(Boolean).join(' / '));}
   const rows=[...groups.values()].map(g=>({modele:g.modele,combinaisons:g.combinaisons,disponibles:g.disponibles,ruptures:g.ruptures,details:g.details.slice(0,8).join(' · ')})).sort((a,b)=>a.disponibles-b.disponibles).slice(0,20);
   output=result('État des variantes à partir des articles et de leurs attributs couleur / taille.',rows,[{key:'modele',label:'Modèle'},{key:'combinaisons',label:'Variantes'},{key:'disponibles',label:'Disponibles'},{key:'ruptures',label:'En rupture'},{key:'details',label:'Détail couleur / taille'}],[{label:'Modèles avec variantes',value:groups.size},{label:'Combinaisons',value:variants.length}],null,{source:'MongoDB · catalogue'});
  }else if(/plus rentable|meilleure marge|marge par article|bénéfice par produit|profit par produit/.test(q)&&isAdmin){
   const totals=new Map();
   for(const sale of period)for(const line of linesOf(sale)){const key=String(line.item_id?._id||line.item_id||line.product_id||line.item_name||line.name||'');const row=totals.get(key)||{article:itemName(line),ventes:0,cout:0,brut:0,quantite:0};const amount=n(line.total_amount??line.total??line.subtotal??n(line.unit_price??line.item_price)*qtyOf(line)),cost=costOf(line)*qtyOf(line);row.ventes+=amount;row.cout+=cost;row.brut+=amount-cost;row.quantite+=qtyOf(line);totals.set(key,row);}
   const rows=[...totals.values()].sort((a,b)=>b.brut-a.brut).slice(0,15).map(x=>({article:x.article,quantite:x.quantite,ventes:money(x.ventes),cout:money(x.cout),brut:money(x.brut)}));
   output=result('Articles classés par bénéfice brut estimé sur '+range.label+'. Les coûts proviennent des champs historiques disponibles sur les lignes de vente.',rows,[{key:'article',label:'Article'},{key:'quantite',label:'Unités'},{key:'ventes',label:'Ventes'},{key:'cout',label:'Coût estimé'},{key:'brut',label:'Brut estimé'}],[{label:'Articles analysés',value:totals.size},{label:'Période',value:range.label}],null,{source:'MongoDB · ventes et coûts enregistrés',period:range.label});
  }else if(/plus vendu|meilleur vendeur|top.*article|top.*produit|articles vendus|quantités vendues|quantite vendue/.test(q)){
   const totals=new Map();for(const sale of period)for(const line of linesOf(sale)){const key=String(line.item_id?._id||line.item_id||line.product_id||line.item_name||line.name||'');const current=totals.get(key)||{article:itemName(line),quantite:0,ventes:0};current.quantite+=qtyOf(line);current.ventes++;totals.set(key,current);}
   const rows=[...totals.values()].sort((a,b)=>b.quantite-a.quantite).slice(0,15);
   output=result('Articles classés par quantités vendues sur '+range.label+'.',rows,[{key:'article',label:'Article'},{key:'quantite',label:'Quantités vendues'},{key:'ventes',label:'Lignes de vente'}],[{label:'Articles distincts vendus',value:totals.size},{label:'Unités vendues',value:units(period)}],null,{source:'MongoDB · ventes',period:range.label});
  }else if(/tendance|évolution|evolution|jour par jour|par jour|semaine|7 jours|30 jours/.test(q)){
   const days=Math.min(30,Math.max(7,Math.ceil((range.end-range.start)/86400000))),rows=[],labels=[],values=[];
   for(let i=0;i<days;i++){const d=new Date(+range.start+i*86400000),end=new Date(+d+86400000),list=period.filter(s=>dateOf(s)>=d&&dateOf(s)<end);labels.push(d.toLocaleDateString('fr-FR',{day:'2-digit',month:'2-digit'}));values.push(list.length);rows.push({jour:labels[i],nombreVentes:list.length,articles:units(list),...(isAdmin?{total:money(revenue(list))}:{})});}
   output=result('Évolution quotidienne du volume de ventes sur '+range.label+'.',rows,[{key:'jour',label:'Jour'},{key:'nombreVentes',label:'Nombre de ventes'},{key:'articles',label:'Unités vendues'},...(isAdmin?[{key:'total',label:'Total encaissé / ventes'}]:[])],[{label:'Ventes sur la période',value:period.length},{label:'Unités vendues',value:units(period)}],{type:'bar',labels,values},{source:'MongoDB · ventes',period:range.label});
  }else if(/paiement|répartition.*mode|moyen de paiement|cash|esp[eè]ces|tpe|baridimob/.test(q)){
   const totals=new Map();
   for(const sale of period){let source=sale.multi_payment??sale.payment_details??sale.payment_breakdown??sale.payments??{};if(typeof source==='string'){try{source=JSON.parse(source);}catch{source={};}}
    const add=(method,amount)=>{const key=String(method||'').trim();const value=n(amount);if(key&&value>0)totals.set(key,(totals.get(key)||0)+value);};
    const visit=value=>{if(Array.isArray(value)){for(const row of value){if(!row||typeof row!=='object')continue;if(Array.isArray(row.tenders)&&row.tenders.length)visit(row.tenders);else add(row.method||row.payment_mode||row.type||row.name,row.amount??row.paid??row.total);}}else if(value&&typeof value==='object'){for(const [method,entry] of Object.entries(value)){if(entry&&typeof entry==='object')add(entry.method||entry.payment_mode||method,entry.amount??entry.paid??entry.total);else add(method,entry);}}};
    visit(source);if(!Object.keys(source||{}).length)add(sale.payment_mode||sale.payment_method,totalOf(sale));
   }
   const rows=[...totals].sort((a,b)=>b[1]-a[1]).map(([mode,amount])=>({mode,montant:money(amount)}));
   output=result('Répartition des montants par mode de paiement sur '+range.label+'. Les modes non renseignés dans les ventes ne peuvent pas être reconstitués.',rows,[{key:'mode',label:'Mode de paiement'},{key:'montant',label:'Montant'}],[{label:'Ventes analysées',value:period.length},{label:'Modes détectés',value:totals.size}],null,{source:'MongoDB · détails de paiement',period:range.label});
  }else if(/zr|colis|livré|livraison/.test(q)){
   const zr=await db.collection('zrexpress').find(sc).limit(5000).toArray().catch(()=>[]),del=zr.filter(x=>/livr|deliv/i.test(String(x.status||x.state||''))).length,ret=zr.filter(x=>/retour|return/i.test(String(x.status||x.state||''))).length;
   output=result('Bilan des colis ZR Express à partir des statuts enregistrés localement.',[{statut:'Livrés',colis:del},{statut:'Retours',colis:ret},{statut:'Autres statuts',colis:Math.max(0,zr.length-del-ret)}],[{key:'statut',label:'Statut'},{key:'colis',label:'Colis'}],[{label:'Total colis',value:zr.length},{label:'Taux retours',value:zr.length?Math.round(ret/zr.length*100)+'%':'—'}],{type:'bar',labels:['Livrés','Retours','Autres'],values:[del,ret,Math.max(0,zr.length-del-ret)]},{source:'MongoDB · ZR Express'});
  }else if(/marque|modèle|modele|catégorie|categorie|rentable|top 5/.test(q)){
   const groups=new Map();for(const sale of period)for(const line of linesOf(sale)){const key=String(line.brand_name||line.brand||line.category_name||line.category||line.model_reference||line.reference||itemName(line));const row=groups.get(key)||{article:key,quantite:0,ventes:0,montant:0};row.quantite+=qtyOf(line);row.ventes++;row.montant+=n(line.total_amount??line.total??line.subtotal??n(line.unit_price??line.item_price)*qtyOf(line));groups.set(key,row);}
   const sorted=[...groups.values()].sort((a,b)=>b.quantite-a.quantite).slice(0,15),rows=sorted.map(({article,quantite,ventes,montant})=>({article,quantite,ventes,...(isAdmin?{montant:money(montant)}:{})}));
   output=result('Classement des modèles, marques ou catégories selon les quantités vendues sur '+range.label+'.',rows,[{key:'article',label:'Modèle / groupe'},{key:'quantite',label:'Quantités'},{key:'ventes',label:'Lignes'},...(isAdmin?[{key:'montant',label:'Montant'}]:[])],[{label:'Groupes trouvés',value:groups.size},{label:'Unités vendues',value:units(period)}],null,{source:'MongoDB · ventes',period:range.label});
  }else if(/vente|chiffre|ca aujourd|revenu|rentab|marge|bénéfice|benefice|profit|compar/.test(q)){
   const adminKpis=isAdmin?[{label:'Ventes période',value:money(revenue(period))},{label:'Ventes période précédente',value:money(revenue(previous))},{label:'Variation',value:revenue(previous)?Math.round((revenue(period)-revenue(previous))/revenue(previous)*100)+'%':'—'}]:[];
   const rows=[{periode:range.label,nombreVentes:period.length,unites:units(period),...(isAdmin?{total:money(revenue(period))}:{})},{periode:'Période précédente',nombreVentes:previous.length,unites:units(previous),...(isAdmin?{total:money(revenue(previous))}:{})}];
   output=result('Sur '+range.label+', '+period.length+' vente(s) et '+units(period)+' unité(s) ont été enregistrées. '+(isAdmin?'Le chiffre d’affaires calculé depuis les ventes POS est de '+money(revenue(period))+'.':'Les montants financiers sont réservés à l’administrateur.'),rows,[{key:'periode',label:'Période'},{key:'nombreVentes',label:'Nombre de ventes'},{key:'unites',label:'Unités'},...(isAdmin?[{key:'total',label:'Montant'}]:[])],[{label:'Nombre de ventes',value:period.length},{label:'Unités vendues',value:units(period)},...adminKpis],{type:'bar',labels:[range.label,'Période précédente'],values:[period.length,previous.length]},{source:'MongoDB · ventes',period:range.label});
   if(isAdmin&&/marge|bénéfice|benefice|profit/.test(q)){const cogs=period.reduce((a,s)=>a+linesOf(s).reduce((v,l)=>v+costOf(l)*qtyOf(l),0),0);output.kpis.push({label:'Coût estimé',value:money(cogs),hint:'Selon les coûts enregistrés sur les lignes de vente'});output.kpis.push({label:'Brut estimé',value:money(revenue(period)-cogs),hint:'Ventes moins coût estimé'});}
  }else{
   const inventory=items.reduce((a,it)=>a+stockOf(it),0);
   const snapshot={role:isAdmin?'admin':'staff',period:range.label,authorizedTopics:['catalogue','stock','variantes','volumes de ventes'],sales:{count:period.length,units:units(period),...(isAdmin?{amount:Math.round(revenue(period))}:{})},inventory:{products:items.length,units:inventory,lowStock:low.length,outOfStock:out.length},topItems:(()=>{const m=new Map();for(const sale of period)for(const line of linesOf(sale)){const key=itemName(line);m.set(key,(m.get(key)||0)+qtyOf(line));}return [...m].sort((a,b)=>b[1]-a[1]).slice(0,8).map(([article,qty])=>({article,qty}));})()};
   if(/bonjour|salut|hello|bonsoir|merci|aide|help|que peux-tu faire|que peut faire/.test(q))output=result('Bonjour ! Je peux discuter avec vous et analyser les données autorisées de SamarinaPOS. Essayez par exemple : les ventes et volumes par période, les meilleurs articles, les ruptures, les tailles et couleurs, le stock dormant ou les colis ZR Express. Les marges, coûts, dépenses, crédits et autres données financières restent réservés à l’administrateur.',[],[],[{label:'Articles catalogue',value:items.length},{label:'Unités en stock',value:inventory},{label:'Ventes sur '+range.label,value:period.length}],null,{chat:true});
   else output=result('Je peux répondre aux questions sur les ventes, les produits, les marques, les catégories, les variantes, le stock, les articles dormants et les colis. Pour une conversation libre plus approfondie, activez le mode IA hybride dans Paramètres → Copilote IA. Je n’invente pas de chiffres : les analyses chiffrées proviennent des données POS.',[],[],[{label:'Articles catalogue',value:items.length},{label:'Unités en stock',value:inventory},{label:'Stock faible',value:low.length},{label:'Ruptures',value:out.length}],null,{chat:true,source:'Données POS locales'});
  }
  const conversation=safeConversation(req.body?.conversation);
  const context={role:isAdmin?'admin':'staff',question,answerText:output.answerText,kpis:output.kpis,table:output.table,period:range.label,workspace:workspaceSummary,customerIntelligence:{segments:customerSegments,loyaltyTiers,customersAnalysed:customerInsights.length},inventory:{products:items.length,lowStock:low.length,outOfStock:out.length},agentCapabilities:['analyse_sales','inspect_inventory','inspect_variants','inspect_customers','inspect_suppliers','inspect_purchases','inspect_expenses_if_admin','inspect_staff_if_admin','inspect_credit_and_versement_counts','inspect_deliveries','inspect_inventory_history']};
  const ai=await cloudReply(cfg,question,conversation,context);
  if(ai)output.answerText=ai;
  output.permissions={financial:isAdmin,inventory:true,catalogue:true};
  output.executionMs=Date.now()-started;
  return res.json({type:'success',data:output});
 }catch(e){return res.status(500).json({type:'error',message:e.message});}
};
