/* SamarinaPOS DashboardRebuild — standalone retail POS dashboard.
 * No inline SVGs and no runtime chart dependency: charts are drawn on fixed-size canvases.
 */
const n = value => {
  if (value && typeof value === 'object') value = value.amount ?? value.value ?? value.total ?? value.$numberDecimal ?? 0;
  const raw = String(value ?? 0).trim().replace(/\s/g,'').replace(/,/g,'.');
  const parsed = Number(raw); return Number.isFinite(parsed) ? parsed : 0;
};
const money = value => new Intl.NumberFormat('fr-DZ',{maximumFractionDigits:0}).format(n(value))+' DA';
const count = value => new Intl.NumberFormat('fr-DZ',{maximumFractionDigits:0}).format(n(value));
const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const rows = value => Array.isArray(value)?value:Array.isArray(value?.list)?value.list:Array.isArray(value?.data)?value.data:Array.isArray(value?.data?.list)?value.data.list:[];
const periodOptions = [['today','Aujourd’hui'],['7days','Hebdo'],['month','Mensuel'],['all','Tout']];
const fmtDate = value => { try{return new Date(value+'T12:00:00').toLocaleDateString('fr-FR',{day:'2-digit',month:'short'});}catch{return String(value||'');} };
const trend = value => value===null||value===undefined||!Number.isFinite(Number(value))?'<span class="sdb-trend neutral">—</span>':'<span class="sdb-trend '+(Number(value)>=0?'up':'down')+'">'+(Number(value)>=0?'⌃ +':'⌄ ')+Number(value).toFixed(1)+'%</span>';
const iconGlyph = {sales:'▥',orders:'♙',star:'★',profit:'◈',stock:'▣',cash:'◷',delivery:'⇄',basket:'▱',value:'◆',returns:'↶',parcel:'▰'};
const badge = (kind,tone)=>'<span class="sdb-icon sdb-'+tone+'" aria-hidden="true">'+(iconGlyph[kind]||'•')+'</span>';
const header = (title,kind,tone,control='')=>'<div class="sdb-card-head">'+badge(kind,tone)+'<h2>'+esc(title)+'</h2><div class="sdb-card-control">'+control+'</div></div>';
const select = (period,opts=periodOptions)=>'<select class="sdb-select" data-dashboard-period aria-label="Période">'+opts.map(([v,l])=>'<option value="'+v+'" '+(period===v?'selected':'')+'>'+l+'</option>').join('')+'</select>';
const card = (title,kind,tone,body,control='')=>'<article class="sdb-card">'+header(title,kind,tone,control)+body+'</article>';
const empty = message => '<div class="sdb-empty">'+esc(message)+'</div>';
const chartCanvas = (kind,data,height=120)=>'<div class="sdb-chart-wrap" style="height:'+height+'px"><canvas class="sdb-chart" data-chart="'+kind+'" data-points="'+esc(JSON.stringify(data))+'" role="img" aria-label="Graphique '+kind+'"></canvas></div>';
const legend = items=>'<div class="sdb-legend">'+items.map(x=>'<span><i style="background:'+x[1]+'"></i>'+esc(x[0])+'</span>').join('')+'</div>';
const dotRow = (label,value,color)=>'<div class="sdb-stat-row"><span><i style="background:'+color+'"></i>'+esc(label)+'</span><b>'+esc(value)+'</b></div>';
function drawCharts(){
 const palette={indigo:'#6366F1',blue:'#3B82F6',pink:'#D946EF',amber:'#F59E0B',sky:'#7DD3FC',orange:'#F97316'};
 document.querySelectorAll('.sdb-chart').forEach(canvas=>{
  const wrap=canvas.parentElement,rect=wrap.getBoundingClientRect(),w=Math.max(140,Math.floor(rect.width)),h=Math.max(90,Math.floor(rect.height)),dpr=Math.min(2,window.devicePixelRatio||1);
  canvas.width=w*dpr;canvas.height=h*dpr;canvas.style.width='100%';canvas.style.height='100%';
  const ctx=canvas.getContext('2d');if(!ctx)return;ctx.scale(dpr,dpr);ctx.clearRect(0,0,w,h);
  let data=[];try{data=JSON.parse(canvas.dataset.points||'[]')}catch{}
  const pad={l:8,r:8,t:12,b:20},cw=w-pad.l-pad.r,ch=h-pad.t-pad.b;
  const values=Array.isArray(data)?data:[],max=Math.max(1,...values.flatMap(x=>Array.isArray(x)?x:[x.value||0,x.store||0,x.delivery||0]).map(n));
  const xy=(v,i,len)=>({x:pad.l+(len<=1?cw/2:i*cw/(len-1)),y:pad.t+ch-(n(v)/max)*ch});
  const grid=()=>{ctx.strokeStyle='#EEF2F7';ctx.lineWidth=1;for(let i=1;i<=3;i++){const y=pad.t+ch*i/4;ctx.beginPath();ctx.moveTo(pad.l,y);ctx.lineTo(w-pad.r,y);ctx.stroke();}};
  const line=(vals,color,fill=false)=>{
   if(!vals.length)return;const pts=vals.map((v,i)=>xy(v,i,vals.length));
   if(fill){const grad=ctx.createLinearGradient(0,pad.t,0,h-pad.b);grad.addColorStop(0,color+'2E');grad.addColorStop(1,color+'00');ctx.beginPath();ctx.moveTo(pts[0].x,h-pad.b);pts.forEach(p=>ctx.lineTo(p.x,p.y));ctx.lineTo(pts[pts.length-1].x,h-pad.b);ctx.closePath();ctx.fillStyle=grad;ctx.fill();}
   ctx.beginPath();pts.forEach((p,i)=>{if(!i)ctx.moveTo(p.x,p.y);else{const prev=pts[i-1],mid=(prev.x+p.x)/2;ctx.bezierCurveTo(mid,prev.y,mid,p.y,p.x,p.y);}});ctx.strokeStyle=color;ctx.lineWidth=2.5;ctx.lineCap='round';ctx.stroke();
   pts.forEach((p,i)=>{ctx.beginPath();ctx.arc(p.x,p.y,i===pts.length-1?4:2.4,0,Math.PI*2);ctx.fillStyle=color;ctx.fill();if(i===pts.length-1&&fill){ctx.beginPath();ctx.arc(p.x,p.y,8,0,Math.PI*2);ctx.strokeStyle=color+'55';ctx.lineWidth=3;ctx.stroke();}});
  };
  if(canvas.dataset.chart==='line'||canvas.dataset.chart==='wave'){grid();line(values.map(x=>n(x.value)),canvas.dataset.chart==='wave'?palette.amber:palette.indigo,true);}
  else if(canvas.dataset.chart==='bars'){grid();const bw=Math.max(8,Math.min(25,cw/Math.max(1,values.length)*.52));values.forEach((x,i)=>{const v=n(x.value),p=xy(v,i,values.length),height=h-pad.b-p.y;ctx.fillStyle='#BAE6FD';const r=6;ctx.beginPath();ctx.moveTo(p.x-bw/2,h-pad.b);ctx.lineTo(p.x-bw/2,p.y+r);ctx.quadraticCurveTo(p.x-bw/2,p.y,p.x-bw/2+r,p.y);ctx.lineTo(p.x+bw/2-r,p.y);ctx.quadraticCurveTo(p.x+bw/2,p.y,p.x+bw/2,p.y+r);ctx.lineTo(p.x+bw/2,h-pad.b);ctx.closePath();ctx.fill();ctx.fillStyle='#64748B';ctx.font='10px Inter,Arial';ctx.textAlign='center';ctx.fillText(String(x.label||''),p.x,h-4);});}
  else if(canvas.dataset.chart==='dual'){grid();line(values.map(x=>n(x.store)),palette.blue);line(values.map(x=>n(x.delivery)),palette.pink);values.forEach((x,i)=>{const p=xy(x.store,i,values.length),q=xy(x.delivery,i,values.length);for(const [pt,col] of [[p,palette.blue],[q,palette.pink]]){ctx.beginPath();ctx.arc(pt.x,pt.y,3,0,Math.PI*2);ctx.fillStyle=col;ctx.fill();}ctx.fillStyle='#64748B';ctx.font='10px Inter,Arial';ctx.textAlign='center';ctx.fillText(String(x.label||''),p.x,h-4);});}
  else if(canvas.dataset.chart==='donut'){const total=values.reduce((a,x)=>a+n(x.value),0);if(total>0){let angle=-Math.PI/2;const colors=[palette.sky,palette.amber,palette.orange];values.forEach((x,i)=>{const next=angle+n(x.value)/total*Math.PI*2;ctx.beginPath();ctx.arc(w/2,h/2,Math.min(w,h)*.38,angle,next);ctx.strokeStyle=colors[i%colors.length];ctx.lineWidth=Math.min(w,h)*.18;ctx.lineCap='butt';ctx.stroke();angle=next;});}}
 });
}
export async function renderRetailDashboard(response,ctx){
 const {state,get,loadAllCatalogueItems}=ctx;
 const current=response?.data||response||{},period=current.period||state.executivePeriod||'month';
 const params={period};
 const dashboard=period==='custom'&&state.executiveStart&&state.executiveEnd?await get('reports/executive-dashboard',{period:'custom',startDate:state.executiveStart,endDate:state.executiveEnd}).catch(()=>current):current;
 const d=dashboard?.data||dashboard||{},m=d.metrics||{},range=d.range||{};
 const start=range.start||'',end=range.end||'';
 const today=new Date(),todayKey=today.getFullYear()+'-'+String(today.getMonth()+1).padStart(2,'0')+'-'+String(today.getDate()).padStart(2,'0');
 const branch=state.user?.branch_id||state.user?.branch?._id||state.user?.default_branch_id;
 const [salesResponse,productsResponse,zrResponse,todayResponse,cashSummaryResponse,previousSalesResponse]=await Promise.all([
  get('sales',{starting_date:start||todayKey,ending_date:end||todayKey,limit:2000,page:1}).catch(()=>[]),
  loadAllCatalogueItems(true).catch(()=>[]),
  get('zrexpress').catch(()=>[]),
  period==='today'?Promise.resolve(dashboard):get('reports/executive-dashboard',{period:'today'}).catch(()=>({})),
  get('sales/cashierDaySummary',{...(branch?{branch}:{}),starting_date:todayKey,ending_date:todayKey,type:'VIEW'}).catch(()=>null),
  d.comparison?.previousStart&&d.comparison?.previousEnd?get('sales',{starting_date:d.comparison.previousStart,ending_date:d.comparison.previousEnd,limit:2000,page:1}).catch(()=>[]):Promise.resolve([])
 ]);
 const sales=rows(salesResponse),previousSales=rows(previousSalesResponse),ticketGrowth=previousSales.length?((sales.length-previousSales.length)/previousSales.length*100):null,products=Array.isArray(productsResponse)?productsResponse:rows(productsResponse),zr=rows(zrResponse);
 const stockQty=p=>Math.max(0,n(p.available_quantity??p.quantity_available??p.current_stock??p.stock_quantity??p.quantity));
 const low=products.filter(p=>p.track_inventory!==false&&stockQty(p)<=Math.max(1,n(p.low_stock_alert??p.minimum_stock??p.min_stock??p.reorder_point??5))).sort((a,b)=>stockQty(a)-stockQty(b));
 const top=Array.isArray(d.topItems)?d.topItems:[];
 const topRows=top.slice().sort((a,b)=>n(b.units)-n(a.units)).slice(0,4);
 const stockRows=low.slice(0,Math.max(0,4-topRows.length));
 const list=(topRows.map(x=>({name:x.name,sub:count(x.units)+' vendu(s)',tag:'Top vente',low:false})).concat(stockRows.map(x=>({name:x.name,sub:x.reference||x.itemid||'Variante',tag:count(stockQty(x))+' restant(s)',low:true}))));
 const rowsHtml=list.slice(0,4).map(x=>'<div class="sdb-product-row"><span class="sdb-avatar">'+esc(String(x.name||'A').slice(0,2).toUpperCase())+'</span><span class="sdb-product-copy"><b>'+esc(x.name||'Article')+'</b><small>'+esc(x.sub)+'</small></span><span class="sdb-tag '+(x.low?'warn':'ok')+'">'+esc(x.tag)+'</span></div>').join('')||empty('Aucune vente ni alerte de stock.');
 const pending=zr.filter(x=>{const s=String(x.status||x.state||x.etat||'').toLowerCase();return !/livr|delivered|return|retour|cancel|annul|refus/.test(s);});
 const pendingValue=pending.reduce((a,x)=>a+n(x.cod_amount??x.delivery_cod??x.amount??x.total??x.sales_total),0);
 const salesDate=x=>{const raw=x.date??x.created_date??x.createdAt??x.created_at;const dt=new Date(raw);return Number.isNaN(dt.getTime())?'':dt.getFullYear()+'-'+String(dt.getMonth()+1).padStart(2,'0')+'-'+String(dt.getDate()).padStart(2,'0');};
 const discounts=sales.reduce((a,x)=>a+n(x.sale_extra_discount??x.extra_discount??x.discount??x.discount_amount),0);
 const returned=sales.reduce((a,x)=>a+n(x.items_return_total??x.return_total),0);
 const returnedUnits=sales.reduce((a,x)=>a+(Array.isArray(x.items)?x.items:[]).reduce((q,y)=>q+n(y.return_quantity??y.returned_quantity??y.quantity_returned),0),0);
 const stockUnits=products.reduce((a,x)=>a+stockQty(x),0),retailValue=n(m.retailValue);
 const todayData=todayResponse?.data||todayResponse||{},tm=todayData.metrics||m;
 const cashSummary=cashSummaryResponse?.summary||cashSummaryResponse?.data?.summary||cashSummaryResponse||{};
 const drawer=cashSummary.cash_expected??cashSummary.net_cash??tm.cash??0;
 const paymentRows=[['Espèces (boutique)',n(tm.cash),'#0EA5E9'],['Carte / CIB / Edahabia',n(tm.tpe),'#F59E0B'],['BaridiMob',n(tm.baridimob),'#F97316'],['ZR Express / COD',n(tm.delivery),'#8B5CF6']];
 const series=Array.isArray(d.series)?d.series:[];
 const points=series.slice(-7).map(x=>({value:n(x.revenue),label:fmtDate(x.date)}));
 const orderCounts=new Map();sales.forEach(sale=>{const key=salesDate(sale);if(key)orderCounts.set(key,(orderCounts.get(key)||0)+1);});
 const orderPoints=series.slice(-7).map(x=>({value:orderCounts.get(String(x.date||'').slice(0,10))||0,label:fmtDate(x.date)}));
 const wave=series.slice(-7).map(x=>({value:n(x.revenue),label:fmtDate(x.date)}));
 const dual=Array.from({length:7},(_,i)=>({label:['Lun','Mar','Mer','Jeu','Ven','Sam','Dim'][i],store:0,delivery:0}));
 sales.forEach(s=>{const k=salesDate(s);if(!k)return;const dt=new Date(k+'T12:00:00'),ix=(dt.getDay()+6)%7,isDelivery=/zr|express|livraison|delivery|cod/i.test([s.channel,s.channel_partner,s.fulfilment,s.sale_method,s.delivery,s.order_type].join(' '));const amount=n(s.sales_total??s.total);dual[ix][isDelivery?'delivery':'store']+=amount;});
 const dateLabel=start&&end?fmtDate(start)+' → '+fmtDate(end):today.toLocaleDateString('fr-FR',{day:'2-digit',month:'short',year:'numeric'});
 const profit=n(m.netProfit),profitKnown=d.financials===true&&m.netProfit!==null&&m.netProfit!==undefined&&m.cogsKnown!==false;
 const revenue=n(m.netSales),cogs=n(m.cogs),expenses=n(m.charges),discountsAndReturns=discounts+returned;
 const profitParts=[{label:'Bénéfice net',value:Math.max(0,profit),color:'#0EA5E9'},{label:'Coût marchandise',value:Math.max(0,cogs),color:'#F59E0B'},{label:'Remises & retours',value:Math.max(0,discountsAndReturns),color:'#F97316'}];
 const profitTotal=profitParts.reduce((a,x)=>a+x.value,0);
 const profitRows=profitParts.map(x=>dotRow(x.label,revenue?(x.value/revenue*100).toFixed(2)+'%':'0.00%',x.color)).join('');
 const finance=profitKnown?'<div class="sdb-finance"><div><div class="sdb-kpi-line"><strong>'+money(profit)+'</strong>'+trend(m.profitGrowth)+'</div><p class="sdb-subtitle">Bénéfice net après coût des marchandises et charges.</p>'+profitRows+'</div><div class="sdb-donut-box">'+chartCanvas('donut',profitParts,145)+'<div class="sdb-donut-center"><small>Total</small><b>'+money(profit)+'</b></div></div></div>':empty('Données de coût historiques insuffisantes ou accès financier non autorisé.');
 const salesControl=select(period);
 const salesCard=card('Performance des Ventes','sales','coral','<div class="sdb-split"><div><div class="sdb-kpi-line"><strong>'+money(revenue)+'</strong>'+trend(m.growth)+'</div><p class="sdb-subtitle">'+(m.growth===null?'Comparaison indisponible.':'Bonne dynamique ! '+(n(m.growth)>=0?'Vos ventes progressent de ':'Vos ventes reculent de ')+Math.abs(n(m.growth)).toFixed(1)+'% par rapport à la période précédente.')+'</p>'+legend([['Payées','#3B82F6'],['En attente','#F59E0B'],['Annulées / retours','#EC4899']])+'</div>'+chartCanvas('line',points,120)+'</div>',salesControl);
 const orderCard=card('Volume Clients & Commandes','orders','indigo','<div class="sdb-split sdb-orders"><div><div class="sdb-kpi-line"><strong>'+count(m.tickets)+'</strong>'+trend(ticketGrowth)+'</div><p class="sdb-subtitle">Tickets enregistrés · '+count(m.units)+' unités vendues.</p></div>'+chartCanvas('bars',orderPoints,120)+'</div>',select(period,[['7days','Semaine'],['month','Mois'],['all','Tout']]));
 const peakCard=card('Performance Étoile','star','amber','<div class="sdb-kpi-line"><strong>'+money(Math.max(0,...series.map(x=>n(x.revenue))))+'</strong><span class="sdb-caption">Pic de ventes</span></div>'+chartCanvas('wave',wave,155),select(period));
 const profitCard=card('Marges & Bénéfice Net','profit','green',finance,select(period));
 const stockCard=card('Suivi Stock & Top Articles','stock','sky',rowsHtml,'<button class="sdb-pill" data-view="catalogue" data-tab="0">Voir tout</button>');
 const cashBody='<div class="sdb-shift"><span class="sdb-live-dot"></span>Situation de caisse · aujourd’hui</div><div class="sdb-cash-hero"><strong>'+money(drawer)+'</strong><a href="#" data-view="rapports" data-tab="0">▶ Détails de la caisse</a></div>'+paymentRows.map(x=>'<div class="sdb-payment-row"><span><i style="background:'+x[2]+'"></i>'+x[0]+'</span><b>'+money(x[1])+'</b></div>').join('');
 const cashCard=card('Caisse & Encaissements','cash','blue',cashBody,'<span class="sdb-open-pill">Ouverte</span>');
 const deliveryCard=card('Boutique vs. Livraison','delivery','violet','<div class="sdb-delivery-summary"><b>Cette semaine</b><span>'+count(n(m.deliveryParcels))+' commandes ZR</span></div>'+chartCanvas('dual',dual,120)+legend([['Ventes boutique','#3B82F6'],['Livraisons ZR','#D946EF']]),select(period,[['7days','Cette semaine'],['month','Ce mois'],['all','Tout']]));
 const compact=(title,kind,tone,value,sub,delta)=>'<article class="sdb-card sdb-compact">'+header(title,kind,tone)+'<div class="sdb-kpi-line"><strong>'+value+'</strong>'+trend(delta)+'</div><p class="sdb-subtitle">'+sub+'</p></article>';
 const average=n(m.averageBasket);
 const cards='<div class="sdb-grid sdb-two">'+salesCard+orderCard+'</div><div class="sdb-grid sdb-two">'+peakCard+profitCard+'</div><div class="sdb-grid sdb-three">'+stockCard+cashCard+deliveryCard+'</div><div class="sdb-grid sdb-four">'+compact('Panier Moyen','basket','indigo',money(average),'Montant moyen par ticket.',null)+compact('Valeur du Stock','value','amber',money(retailValue),count(stockUnits)+' pièces en stock.',null)+compact('Remises & Retours','returns','coral',money(discounts),count(returnedUnits)+' articles retournés · '+money(returned)+' de retours.',null)+compact('Colis ZR Express','parcel','green',count(pending.length)+' colis',money(pendingValue)+' de valeur COD active.',null)+'</div>';
 const html='<section class="sdb-dashboard"><div class="sdb-heading"><div><h1>Vue d’ensemble</h1><p>Performance de votre boutique · '+esc(today.toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long'}))+'</p></div><div class="sdb-heading-actions"><span class="sdb-range">'+esc(dateLabel)+'</span><button class="sdb-pill" data-action="refresh-dashboard">Actualiser ↻</button></div></div>'+cards+'</section>';
 if(typeof requestAnimationFrame==='function')requestAnimationFrame(()=>requestAnimationFrame(drawCharts));
 return html;
}
