/* SamarinaPOS retail dashboard renderer. All monetary KPIs come from the
 * authenticated executive-dashboard API; auxiliary lists use existing POS APIs. */
const number = value => {
  if (value && typeof value === 'object') value = value.amount ?? value.value ?? value.total ?? value.$numberDecimal ?? 0;
  const n = Number(String(value ?? 0).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};
const money = value => new Intl.NumberFormat('fr-DZ',{maximumFractionDigits:2}).format(number(value));
const count = value => new Intl.NumberFormat('fr-DZ',{maximumFractionDigits:0}).format(number(value));
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const rowsOf = value => Array.isArray(value) ? value : Array.isArray(value?.list) ? value.list : Array.isArray(value?.data) ? value.data : Array.isArray(value?.data?.list) ? value.data.list : [];
const dateOf = row => row?.date ?? row?.created_date ?? row?.createdAt ?? row?.created_at ?? '';
const dayKey = value => {
  if (!value) return '';
  const s=String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
  const d=new Date(value); return Number.isNaN(d.getTime())?'':d.toISOString().slice(0,10);
};
const fmt = value => money(value)+' DA';
const periodLabel = {today:'Aujourd’hui',yesterday:'Hier','7days':'Cette semaine','30days':'30 derniers jours',month:'Ce mois',year:'Cette année',all:'Tout l’historique',custom:'Période personnalisée'};
const periodOptions = [['today','Aujourd’hui'],['7days','Hebdomadaire'],['month','Mensuel'],['all','Tout']];

function smoothPath(points) {
  if (!points.length) return '';
  if (points.length===1) return 'M '+points[0][0]+' '+points[0][1];
  return points.map((p,i)=>{
    if(!i)return 'M '+p[0]+' '+p[1];
    const prev=points[i-1],mid=(prev[0]+p[0])/2;
    return 'C '+mid+' '+prev[1]+' '+mid+' '+p[1]+' '+p[0]+' '+p[1];
  }).join(' ');
}
function lineChart(values,{color='#6366F1',fill='dashLineFill',labels=true,height=124}={}) {
  const data=values.map(x=>number(x.revenue ?? x.value ?? x.netSales));
  if(!data.length) return '<div class="dash-empty-chart">Aucune vente enregistrée sur cette période.</div>';
  const max=Math.max(1,...data), min=Math.min(0,...data), span=Math.max(1,max-min);
  const pts=data.map((v,i)=>[12+(data.length===1?0:i*576/(data.length-1)),104-((v-min)/span)*82]);
  const path=smoothPath(pts), area=path+' L '+pts[pts.length-1][0]+' 112 L '+pts[0][0]+' 112 Z';
  return '<svg class="dash-chart" viewBox="0 0 600 124" role="img" aria-label="Évolution réelle des ventes"><defs><linearGradient id="'+fill+'" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="'+color+'" stop-opacity=".20"/><stop offset="1" stop-color="'+color+'" stop-opacity="0"/></linearGradient></defs>'+[25,52,79,106].map(y=>'<line x1="0" y1="'+y+'" x2="600" y2="'+y+'" class="dash-gridline"/>').join('')+'<path d="'+area+'" fill="url(#'+fill+')"/><path d="'+path+'" fill="none" stroke="'+color+'" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'+pts.map((p,i)=>'<circle cx="'+p[0]+'" cy="'+p[1]+'" r="3.5" fill="#fff" stroke="'+color+'" stroke-width="2"><title>'+esc(values[i].date||'')+' · '+fmt(data[i])+'</title></circle>').join('')+'</svg>'+(labels?'<div class="dash-chart-labels">'+values.slice(-7).map(x=>'<span>'+esc(String(x.date||'').slice(5))+'</span>').join('')+'</div>':'');
}
function barChart(values) {
  const data=values.slice(-7),max=Math.max(1,...data.map(x=>number(x.revenue)));
  if(!data.length)return '<div class="dash-empty-chart">Aucune commande sur cette période.</div>';
  return '<div class="dash-bars">'+data.map(x=>'<div class="dash-bar-col"><div class="dash-bar-track"><i style="height:'+Math.max(2,number(x.revenue)/max*100)+'%"></i></div><small>'+esc(String(x.date||'').slice(5))+'</small></div>').join('')+'</div>';
}
function waveChart(values) {
  if(!values.length)return '<div class="dash-empty-chart">Aucune donnée de vente.</div>';
  const max=Math.max(1,...values.map(x=>number(x.revenue)));
  const pts=values.map((x,i)=>[12+(values.length===1?0:i*576/(values.length-1)),105-number(x.revenue)/max*82]);
  const path=smoothPath(pts),last=pts[pts.length-1],area=path+' L '+last[0]+' 116 L '+pts[0][0]+' 116 Z';
  return '<svg class="dash-chart dash-wave" viewBox="0 0 600 126" role="img" aria-label="Vitesse des ventes"><defs><linearGradient id="dashAmberFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#FBBF24" stop-opacity=".25"/><stop offset="1" stop-color="#FBBF24" stop-opacity="0"/></linearGradient></defs>'+[25,55,85,115].map(y=>'<line x1="0" y1="'+y+'" x2="600" y2="'+y+'" class="dash-gridline"/>').join('')+'<path d="'+area+'" fill="url(#dashAmberFill)"/><path d="'+path+'" fill="none" stroke="#F59E0B" stroke-width="3" stroke-linecap="round"/><circle cx="'+last[0]+'" cy="'+last[1]+'" r="9" fill="#F59E0B" opacity=".18"/><circle cx="'+last[0]+'" cy="'+last[1]+'" r="4.5" fill="#F59E0B"/></svg><div class="dash-chart-labels">'+values.slice(-7).map(x=>'<span>'+esc(String(x.date||'').slice(5))+'</span>').join('')+'</div>';
}
function dualChart(storeValues,deliveryValues,labels) {
  const all=[...storeValues,...deliveryValues],max=Math.max(1,...all);
  const pathFor=arr=>smoothPath(arr.map((v,i)=>[12+(arr.length===1?0:i*576/6),105-number(v)/max*86]));
  const p1=pathFor(storeValues),p2=pathFor(deliveryValues);
  return '<svg class="dash-chart" viewBox="0 0 600 124" role="img" aria-label="Comparaison des ventes boutique et livraison">'+[25,52,79,106].map(y=>'<line x1="0" y1="'+y+'" x2="600" y2="'+y+'" class="dash-gridline"/>').join('')+'<path d="'+p1+'" fill="none" stroke="#3B82F6" stroke-width="2.5"/><path d="'+p2+'" fill="none" stroke="#D946EF" stroke-width="2.5"/>'+storeValues.map((v,i)=>'<circle cx="'+(12+i*96)+'" cy="'+(105-number(v)/max*86)+'" r="3.5" fill="#3B82F6"/>').join('')+deliveryValues.map((v,i)=>'<circle cx="'+(12+i*96)+'" cy="'+(105-number(v)/max*86)+'" r="3.5" fill="#D946EF"/>').join('')+'</svg><div class="dash-chart-labels">'+labels.map(x=>'<span>'+esc(x)+'</span>').join('')+'</div>';
}
function icon(name) {
 const paths={
  chart:'<path d="M4 19V5M4 19h17M8 15l3-4 3 2 5-7"/>',
  users:'<path d="M16 20v-1.5a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4V20M9.5 10.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM17 11a3 3 0 1 0 0-6M17 14.5a4 4 0 0 1 4 4V20"/>',
  star:'<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z"/>',
  wallet:'<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h18M16 14h2"/>',
  box:'<path d="m12 3 9 5-9 5-9-5 9-5ZM3 8v9l9 5 9-5V8M12 13v9"/>',
  truck:'<path d="M3 6h11v11H3zM14 10h4l3 3v4h-7M7 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM18 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"/>',
  bag:'<path d="M4 8h16l-1 13H5L4 8ZM9 8a3 3 0 0 1 6 0"/>',
  coins:'<ellipse cx="9" cy="7" rx="6" ry="3"/><path d="M3 7v5c0 1.7 2.7 3 6 3s6-1.3 6-3V7M15 10c3 0 6 1.3 6 3v5c0 1.7-2.7 3-6 3s-6-1.3-6-3v-3"/>',
  percent:'<path d="m19 5-14 14"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/>'
 };
 return '<span class="dash-icon"><svg viewBox="0 0 24 24" aria-hidden="true">'+(paths[name]||paths.chart)+'</svg></span>';
}
function header(title,ico,tone,control='') {
 return '<div class="dash-card-head">'+icon(ico)+'<div class="dash-card-title">'+esc(title)+'</div><div class="dash-card-control">'+control+'</div></div>';
}
function timeframe(selected) {
 return '<select class="dash-select" aria-label="Période du tableau de bord" data-dashboard-period>'+periodOptions.map(([v,l])=>'<option value="'+v+'" '+(selected===v?'selected':'')+'>'+l+'</option>').join('')+'</select>';
}
function trend(value) {
 if(value===null||value===undefined||!Number.isFinite(Number(value)))return '<span class="dash-trend neutral">—</span>';
 const n=Number(value),positive=n>=0;
 return '<span class="dash-trend '+(positive?'up':'down')+'">'+(positive?'⌃ ':'⌄ ')+(positive?'+':'')+n.toFixed(1)+'%</span>';
}
function empty(text) { return '<div class="dash-empty">'+esc(text)+'</div>'; }
function productRow(item,qty,status,sub='') {
 const label=item?.name||item?.item_name||'Article';
 const initials=String(label).trim().split(/\s+/).slice(0,2).map(x=>x[0]||'').join('').toUpperCase()||'P';
 return '<div class="dash-list-row"><span class="dash-avatar">'+esc(initials)+'</span><span class="dash-list-copy"><b>'+esc(label)+'</b><small>'+esc(sub||item?.itemid||item?.sku||'Référence POS')+'</small></span><span class="dash-status '+(status==='low'?'warn':'ok')+'">'+esc(qty)+'</span></div>';
}
function card(title,ico,tone,body,control='') {
 return '<article class="dash-card tone-'+tone+'">'+header(title,ico,tone,control)+body+'</article>';
}

export async function renderRetailDashboard(response,ctx) {
 const {state,get,loadAllCatalogueItems,smartItemImage,smartItemBadge,brandLabel,fmtDate,head,toast}=ctx;
 const d=response?.data||response||{},m=d.metrics||{},period=d.period||state.executivePeriod||'today',range=d.range||{},series=Array.isArray(d.series)?d.series:[],top=Array.isArray(d.topItems)?d.topItems:[];
 const localNow=new Date(),todayKey=localNow.getFullYear()+'-'+String(localNow.getMonth()+1).padStart(2,'0')+'-'+String(localNow.getDate()).padStart(2,'0');
 const branch=state.user?.branch_id||state.user?.branch?._id||state.user?.default_branch_id;
 const [salesResponse,productsResponse,zrResponse,todayResponse,todaySalesResponse,cashSummaryResponse]=await Promise.all([
  get('sales',{starting_date:range.start,ending_date:range.end,limit:1000,page:1}).catch(()=>[]),
  loadAllCatalogueItems(true).catch(()=>[]),
  get('zrexpress').catch(()=>[]),
  period==='today'?Promise.resolve(response):get('reports/executive-dashboard',{period:'today',channel:'all'}).catch(()=>({})),
 get('sales',{starting_date:todayKey,ending_date:todayKey,limit:1000,page:1}).catch(()=>[]),
 get('sales/cashierDaySummary',{branch,starting_date:todayKey,ending_date:todayKey,type:'VIEW'}).catch(()=>null)
 ]);
 const sales=rowsOf(salesResponse).filter(s=>{const k=dayKey(dateOf(s));return !k||(!range.start||k>=range.start)&&(!range.end||k<=range.end);});
 const products=Array.isArray(productsResponse)?productsResponse:rowsOf(productsResponse);
 const stockOf=x=>Math.max(0,number(x.available_quantity??x.quantity_available??x.current_stock??x.stock_quantity??x.quantity));
 const minOf=x=>Math.max(0,number(x.low_stock_alert??x.minimum_stock??x.min_stock??x.reorder_point??5)||5);
 const low=products.filter(x=>x.track_inventory!==false&&stockOf(x)<=minOf(x)).sort((a,b)=>stockOf(a)-stockOf(b));
 const stockUnits=products.reduce((n,x)=>n+stockOf(x),0),retailValue=number(m.retailValue)||products.reduce((n,x)=>n+stockOf(x)*number(x.selling_price??x.selling_price1??x.items_selling_price),0);
 const costValue=number(m.stockValue)||products.reduce((n,x)=>n+stockOf(x)*number(x.company_price??x.cost_price),0);
 const revenue=number(m.netSales),growth=m.growth,profit=m.netProfit,cogs=number(m.cogs),charges=number(m.charges);
 const discount=sales.reduce((n,s)=>n+number(s.sale_extra_discount??s.extra_discount??s.discount??s.discount_amount),0);
 const returned=number(m.returns)||sales.reduce((n,s)=>n+number(s.items_return_total??s.return_total),0);
 const todayData=todayResponse?.data||todayResponse||{},todayMetrics=todayData.fallback?{}:(todayData.metrics||m);
 const payments=Array.isArray(d.paymentMix)?d.paymentMix:[];
 const paymentValue=key=>number(payments.find(x=>x.key===key)?.value??m[key]);
 const cash=number(todayMetrics.cash),tpe=number(todayMetrics.tpe),baridi=number(todayMetrics.baridimob),delivery=number(todayMetrics.delivery);
 const cashierSummary=cashSummaryResponse?.summary||cashSummaryResponse?.data?.summary||cashSummaryResponse?.data||cashSummaryResponse||{};
 const expectedCash=cashierSummary.cash_expected??cashierSummary.net_cash;
 const cashHero=expectedCash===undefined||expectedCash===null?cash:number(expectedCash);
 const paymentRows=[['Espèces',cash,'#0EA5E9'],['TPE / CIB / Edahabia',tpe,'#F59E0B'],['BaridiMob',baridi,'#F97316'],['ZR Express / COD',delivery,'#8B5CF6']];
 const payTotal=paymentRows.reduce((n,x)=>n+x[1],0);
 const donut=payTotal?'<div class="dash-donut-wrap"><div class="dash-donut" style="background:conic-gradient('+paymentRows.filter(x=>x[1]>0).map((x,i,a)=>{const start=a.slice(0,i).reduce((n,v)=>n+v[1],0)/payTotal*100,end=a.slice(0,i+1).reduce((n,v)=>n+v[1],0)/payTotal*100;return x[2]+' '+start+'% '+end+'%';}).join(',')+')"><div><small>Total</small><b>'+fmt(payTotal)+'</b></div></div></div>':empty('Aucun encaissement pour cette période.');
 const paymentBreakdown=paymentRows.map(x=>'<div class="dash-break-row"><span><i style="background:'+x[2]+'"></i>'+x[0]+'</span><b>'+fmt(x[1])+'</b></div>').join('');
 const zr=rowsOf(zrResponse);
 const pendingZR=zr.filter(p=>{const s=String(p.status||p.state||p.etat||'').toLowerCase();return !/livr|delivered|return|retour|cancel|annul|refus/.test(s);});
 const zrValue=pendingZR.reduce((n,p)=>n+number(p.cod_amount??p.delivery_cod??p.amount??p.total??p.sales_total),0);
 const dayLabels=['Lun','Mar','Mer','Jeu','Ven','Sam','Dim'];
 const byDay=new Map(series.map(x=>[String(x.date||'').slice(0,10),number(x.revenue)]));
 const dailyStore=Array(7).fill(0),dailyDelivery=Array(7).fill(0);
 for(const s of sales){
  const k=dayKey(dateOf(s));if(!k)continue;
  const dt=new Date(k+'T12:00:00'),idx=(dt.getDay()+6)%7;
  const isDelivery=[s.channel,s.channel_partner,s.fulfilment,s.sale_method,s.delivery,s.zrExpress,s.zr_express,s.order_type].map(v=>String(v??'').toLowerCase()).join(' ').match(/zr|express|livraison|delivery|cod/);
  const amount=number(s.sales_total??s.total);
  if(isDelivery)dailyDelivery[idx]+=amount;else dailyStore[idx]+=amount;
 }
 const chartSeries=series.slice(-7);
 const periodControl=timeframe(period);
 const rangeText=range.start&&range.end?esc(range.start)+(range.start!==range.end?' → '+esc(range.end):''):esc(periodLabel[period]||'Période sélectionnée');
 const heroGrowth=trend(growth);
 const topRows=top.slice().sort((a,b)=>number(b.units)-number(a.units)).slice(0,4).map(x=>productRow({name:x.name,itemid:x.brand||'Meilleure vente'},count(x.units)+' vendu(s)','ok',fmt(x.revenue))).join('');
 const alertRows=low.slice(0,Math.max(0,4-Math.min(4,top.length))).map(x=>productRow(x,count(stockOf(x))+' restant(s)','low',[x.variant_value_2||x.size||'',x.variant_value_1||x.color||''].filter(Boolean).join(' · ')||x.itemid||'Stock critique')).join('');
 const stockRows=(topRows+alertRows)||empty('Aucune vente ni alerte de stock à afficher.');
 const maxCategory=Math.max(1,revenue),profitPct=revenue?Math.max(0,number(profit)/revenue*100):0,cogsPct=revenue?cogs/revenue*100:0,chargePct=revenue?charges/revenue*100:0;
 const profitSegments=[{label:'Bénéfice net',value:Math.max(0,number(profit)),color:'#0EA5E9'},{label:'Coût produits',value:Math.max(0,cogs),color:'#F59E0B'},{label:'Remises & retours',value:Math.max(0,discount+returned),color:'#F97316'}];
 const profitTotal=profitSegments.reduce((n,x)=>n+x.value,0);
 const profitDonut=profit===null?empty('Coût historique incomplet : bénéfice non calculable.'):profitTotal?'<div class="dash-donut-wrap"><div class="dash-donut" style="background:conic-gradient('+profitSegments.map((x,i)=>{const a=profitSegments.slice(0,i).reduce((n,y)=>n+y.value,0)/profitTotal*100,b=profitSegments.slice(0,i+1).reduce((n,y)=>n+y.value,0)/profitTotal*100;return x.color+' '+a+'% '+b+'%';}).join(',')+')"><div><small>Bénéfice net</small><b>'+fmt(profit)+'</b></div></div></div>':empty('Données financières indisponibles ou aucune activité.');
 const financialBreakdown=profitSegments.map((x,i)=>'<div class="dash-break-row"><span><i style="background:'+x.color+'"></i>'+x.label+'</span><b>'+(x.label==='Bénéfice net'&&profit===null?'—':(revenue?(x.value/revenue*100).toFixed(2):'0.00'))+'%</b></div>').join('');
 const todaySales=rowsOf(todaySalesResponse);
 const discountsToday=todaySales.reduce((n,s)=>n+number(s.sale_extra_discount??s.extra_discount??s.discount??s.discount_amount),0);
 const returnsToday=todaySales.reduce((n,s)=>n+number(s.items_return_total??s.return_total),0);
 const returnedUnitsToday=todaySales.reduce((n,s)=>n+(Array.isArray(s.items)?s.items:Array.isArray(s.itemsale)?s.itemsale:[]).reduce((q,line)=>q+number(line.return_quantity??line.returned_quantity??line.quantity_returned),0),0);
 const todayLabel=new Date().toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long'});
 const salesTrend=card('Sales Performance','chart','coral','<div class="dash-hero-line"><strong>'+fmt(revenue)+'</strong>'+heroGrowth+'</div><p class="dash-subtitle">'+(growth==null?'Comparaison indisponible.':('Ventes '+(growth>=0?'en hausse de ':'en baisse de ')+Math.abs(Number(growth)).toFixed(1)+'% par rapport à la période précédente.'))+'</p>'+lineChart(series,{color:'#6366F1'})+'<div class="dash-legend"><span><i class="blue"></i>Payées / validées</span><span><i class="amber"></i>En attente / COD</span><span><i class="pink"></i>Retours</span></div>',timeframe(period));
 const customers=card('Customer & Footfall Volume','users','indigo','<div class="dash-hero-line"><strong>'+count(m.tickets)+'</strong>'+trend(growth)+'</div><p class="dash-subtitle">Tickets enregistrés · '+count(m.units)+' unités vendues.</p>'+barChart(series)+'<p class="dash-footnote">'+rangeText+'</p>',timeframe(period));
 const peak=card('Peak Revenue & Star Performance','star','amber','<div class="dash-hero-line"><strong>'+fmt(Math.max(0,...series.map(x=>number(x.revenue))))+'</strong><span class="dash-trend neutral">Pic de la période</span></div><p class="dash-subtitle">Meilleure journée de chiffre d’affaires enregistré.</p>'+waveChart(series),timeframe(period));
 const profitCard=d.financials===true?card('Profit Margins & Net Income','wallet','green','<div class="dash-finance-layout"><div class="dash-finance-copy"><div class="dash-hero-line"><strong>'+(profit===null?'—':fmt(profit))+'</strong>'+trend(m.profitGrowth)+'</div><p class="dash-subtitle">Marge nette : '+(profit===null?'Indisponible':(revenue?(number(profit)/revenue*100).toFixed(2):'0.00')+'% sur la période.')+'</p>'+financialBreakdown+'</div>'+profitDonut+'</div>',timeframe(period)):card('Profit Margins & Net Income','wallet','green',empty('Les indicateurs financiers ne sont pas autorisés pour ce compte.'),timeframe(period));
 const stockCard=card('Top Selling & Low Stock Alerts','box','sky',stockRows,'<button class="dash-pill-btn" data-view="catalogue" data-tab="0">Voir tout</button>');
 const cashCard=card('Cash Register & Payment Split','wallet','blue','<div class="dash-cash-hero"><span>'+(expectedCash===undefined||expectedCash===null?'Espèces encaissées aujourd’hui':'Espèces nettes attendues en caisse')+'</span><strong>'+fmt(cashHero)+'</strong><small>Le TPE, BaridiMob et les paiements COD restent séparés des espèces en caisse.</small></div>'+paymentRows.map(x=>'<div class="dash-break-row"><span><i style="background:'+x[2]+'"></i>'+x[0]+'</span><b>'+fmt(x[1])+'</b></div>').join('')+'<button class="dash-text-link" data-view="rapports" data-tab="0">Voir le détail de clôture →</button>');
 const deliveryCard=card('In-Store vs. Delivery Sales','truck','violet','<div class="dash-hero-line"><strong>'+count(m.deliveryParcels||pendingZR.length)+'</strong><span class="dash-trend neutral">Commandes livraison</span></div><p class="dash-subtitle">Comparaison des ventes boutique et des ventes ZR Express.</p>'+dualChart(dailyStore,dailyDelivery,dayLabels)+'<div class="dash-legend"><span><i class="blue"></i>Ventes boutique</span><span><i class="pink"></i>Livraison / ZR</span></div>',timeframe(period));
 const compact=(title,ico,tone,value,sub,delta)=>'<article class="dash-card dash-compact tone-'+tone+'">'+header(title,ico,tone)+'<div class="dash-compact-value"><strong>'+value+'</strong>'+trend(delta)+'</div><p class="dash-subtitle">'+sub+'</p></article>';
 const average=number(m.averageBasket);
 const invValue=retailValue;
 const discountsCard=compact('Today’s Discounts & Returns','percent','coral',fmt(discountsToday),count(returnedUnitsToday)+' article(s) retourné(s) · '+fmt(returnsToday)+' de retours.',null);
 const deliveryCompact=compact('Pending Deliveries (ZR Express)','truck','green',count(pendingZR.length)+' colis',fmt(zrValue)+' de valeur COD en attente',null);
 const cards='<div class="dash-grid dash-grid-two">'+salesTrend+customers+'</div><div class="dash-grid dash-grid-two">'+peak+profitCard+'</div><div class="dash-grid dash-grid-three">'+stockCard+cashCard+deliveryCard+'</div><div class="dash-grid dash-grid-four">'+compact('Average Basket Value','bag','indigo',fmt(average),'Dépense moyenne par ticket.',null)+compact('Total Inventory Value','coins','amber',fmt(invValue),count(stockUnits)+' unités en stock · valorisation prix de vente.',null)+discountsCard+deliveryCompact+'</div>';
 return '<section class="retail-dashboard"><div class="dash-page-heading"><div><h1>Vue d’ensemble</h1><p>Performance de votre boutique · '+esc(todayLabel)+'</p></div><div class="dash-page-actions"><span>'+rangeText+'</span><button class="dash-pill-btn" data-action="refresh-dashboard">Actualiser ↻</button></div></div>'+cards+'</section>';
}
