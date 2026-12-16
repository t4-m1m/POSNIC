'use strict';
const { ObjectId } = require('mongodb');
const BaseModel = require('../models/base.model');
const num = value => { const n=Number(value); return Number.isFinite(n)?n:0; };
const validId = value => ObjectId.isValid(String(value||'')) ? new ObjectId(String(value)) : null;
const dateOf = row => { for (const key of ['received_date','date','created_at','created_date','updated_date','order_date']) { const d=row?.[key]?new Date(row[key]):null; if(d&&!Number.isNaN(d.getTime())) return d; } return null; };
const monthKey = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0');
const round2 = value => Math.round((num(value) + Number.EPSILON) * 100) / 100;

const isCancelled = row => /cancel|void|annul/i.test(String(row?.status||row?.receiving_status||''));
const receivedQty = (line, receipt) => {
 if(line?.qty_received!==undefined&&line.qty_received!==null&&num(line.qty_received)>0)return Math.max(0,num(line.qty_received));
 if((receipt?.receiving_status==='Received'||receipt?.status==='received')&&receipt?.closed_short!==true)return Math.max(0,num(line?.item_quantity??line?.quantity));
 return 0;
};
const unitCost = (line, orderedQty) => {
 const direct=line?.cost_price??line?.company_price??line?.purchase_cost_dzd??line?.item_price;
 if(direct!==undefined&&direct!==null&&Number.isFinite(Number(direct))&&Number(direct)>0)return Number(direct);
 const total=num(line?.total??line?.line_total);
 return total>0&&orderedQty>0?total/orderedQty:0;
};
const actualLines = receipt => (Array.isArray(receipt?.items)?receipt.items:[]).map(line=>{
 const qty=receivedQty(line,receipt),ordered=Math.max(0,num(line.item_quantity??line.quantity));
 return {line,qty,unitCost:unitCost(line,ordered)};
}).filter(x=>x.qty>0);
const receiptSpend = receipt => {
 const lines=actualLines(receipt);
 if(lines.length)return lines.reduce((sum,x)=>sum+x.qty*x.unitCost,0);
 if(receipt?.closed_short===true)return 0;
 return receipt?.receiving_status==='Received'||receipt?.status==='received'?num(receipt.total??receipt.total_amount??receipt.grand_total??receipt.subtotal):0;
};
const hasReceivedGoods = receipt => actualLines(receipt).length>0 || ((receipt?.receiving_status==='Received'||receipt?.status==='received')&&receipt?.closed_short!==true);

class SupplierIntelligenceService {

 async getOverview(context={}) {
  const db=await BaseModel.getDb(), license=context.licenseId||BaseModel.license, branch=context.branchId||BaseModel.currentBranch;
  if(!branch)throw new Error('Branche active introuvable. Sélectionnez une boutique avant de consulter les analyses.');
  const scope=value=>validId(value)||value;
  const base={}; if(license)base.license=scope(license); if(branch)base.branch_id=scope(branch);
  const [receipts,orders,suppliers,products]=await Promise.all([
   db.collection('receivings').find(base).sort({created_at:-1,created_date:-1}).limit(10000).toArray(),
   db.collection('purchase_orders').find(base).sort({order_date:-1}).limit(5000).toArray(),
   db.collection('suppliers').find(license?{license:scope(license)}:{}).limit(5000).toArray(),
   db.collection('items').find(base).project({_id:1,brand_name:1,brand_abbreviation:1,brand:1,name:1,itemid:1}).limit(20000).toArray()
  ]);
  const financialReceipts=receipts.filter(r=>!isCancelled(r));
  const active=financialReceipts.filter(hasReceivedGoods);
  const supplierMap=new Map(suppliers.map(s=>[String(s._id),s.name||s.company_name||'Fournisseur']));
  const itemMap=new Map(products.map(p=>[String(p._id),p]));
  const bySupplier=new Map(),byBrand=new Map(),byMonth=new Map();
  let receivedSpend=0,receivedUnits=0,paid=0,openBalance=0;
  for(const r of financialReceipts){
   paid+=num(r.paid_amount??r.amount_paid??r.payment_amount);
   const invoiceAmount=num(r.total??r.total_amount??r.grand_total??r.subtotal);
   openBalance+=Math.max(0,num(r.balance??r.due_amount??(invoiceAmount-num(r.paid_amount??r.amount_paid??0))));
  }
  for(const r of active){
   const lines=actualLines(r),amount=receiptSpend(r);receivedSpend+=amount;
   const sid=String(r.supplier?._id||r.supplier_id?._id||r.supplier_id||r.supplier||'');
   const sname=r.supplier_name||supplierMap.get(sid)||'Fournisseur non identifié';
   const s=bySupplier.get(sid||sname)||{id:sid,name:sname,spend:0,receipts:0,units:0};
   s.spend+=amount;s.receipts++;
   bySupplier.set(sid||sname,s);
   const d=dateOf(r);
   if(d){const key=monthKey(d),m=byMonth.get(key)||{month:key,spend:0,receipts:0,units:0};m.spend+=amount;m.receipts++;byMonth.set(key,m);}
   for(const entry of lines){
    const {line,qty,unitCost:cost}=entry;
    receivedUnits+=qty;s.units+=qty;if(d)byMonth.get(monthKey(d)).units+=qty;
    const id=String(line.item?._id||line.item_id?._id||line.item_id||line.item||'');
    const product=itemMap.get(id)||{};
    const brand=String(product.brand_name||product.brand_abbreviation||product.brand||line.brand_name||line.brand_abbreviation||line.brand||'Sans marque').trim()||'Sans marque';
    const b=byBrand.get(brand)||{brand,spend:0,units:0,lines:0,weightedCost:0,costUnits:0};
    b.spend+=cost*qty;b.units+=qty;b.lines++;
    if(cost>0){b.weightedCost+=cost*qty;b.costUnits+=qty;}
    byBrand.set(brand,b);
   }
  }
  const activeOrders=orders.filter(o=>!['cancelled'].includes(String(o.status||'').toLowerCase()));
  const orderedValue=activeOrders.reduce((n,o)=>n+num(o.grand_total??o.total),0);
  return {
   summary:{received_spend:round2(receivedSpend),paid:round2(paid),open_balance:round2(openBalance),received_units:Math.round(receivedUnits*1000)/1000,receipts:active.length,purchase_orders:activeOrders.length,ordered_value:round2(orderedValue),suppliers:suppliers.length,brands:byBrand.size},
   monthly:[...byMonth.values()].sort((a,b)=>a.month.localeCompare(b.month)).slice(-12).map(x=>({...x,spend:round2(x.spend)})),
   top_suppliers:[...bySupplier.values()].sort((a,b)=>b.spend-a.spend).slice(0,15).map(x=>({...x,spend:round2(x.spend)})),
   brands:[...byBrand.values()].sort((a,b)=>b.spend-a.spend).slice(0,30).map(x=>({...x,spend:round2(x.spend),average_unit_cost:x.costUnits?round2(x.weightedCost/x.costUnits):null})),
   data_quality:{receipts_scanned:receipts.length,active_receipts:active.length,products_with_brand:products.filter(p=>p.brand_name||p.brand_abbreviation||p.brand).length,receipts_with_lines:active.filter(r=>Array.isArray(r.items)&&r.items.length).length}
  };
 }
 async getBrandAnalytics(context={}) {
  const overview=await this.getOverview(context);
  return {summary:overview.summary,monthly:overview.monthly,brands:overview.brands,top_suppliers:overview.top_suppliers,data_quality:overview.data_quality};
 }

 async get(supplierId, context={}) {
  const id=validId(supplierId); if(!id) throw new Error('Identifiant fournisseur invalide.');
  const db=await BaseModel.getDb(), license=context.licenseId||BaseModel.license, branch=context.branchId||BaseModel.currentBranch;
  const wall={_id:id}; if(license) wall.license=validId(license)||license;
  if(branch) wall.branch_id=validId(branch)||branch;
  const supplier=await db.collection('suppliers').findOne(wall);
  if(!supplier) throw new Error('Fournisseur introuvable dans cette boutique.');
  const supplierIds=[id,String(id)];
  const base={}; if(license)base.license=validId(license)||license; if(branch)base.branch_id=validId(branch)||branch;
  const receiptFilter={...base,$or:[{supplier:{$in:supplierIds}},{supplier_id:{$in:supplierIds}},{supplier_name:supplier.name}]};
  const poFilter={...base,$or:[{supplier_id:{$in:supplierIds}},{supplier_name:supplier.name}]};
  const [receipts,orders]=await Promise.all([
   db.collection('receivings').find(receiptFilter).sort({created_at:-1,created_date:-1}).limit(3000).toArray(),
   db.collection('purchase_orders').find(poFilter).sort({order_date:-1,created_date:-1}).limit(2000).toArray()
  ]);
  const financialReceipts=receipts.filter(r=>!isCancelled(r));
  const activeReceipts=financialReceipts.filter(hasReceivedGoods);
  const referencedItemIds=[...new Set(activeReceipts.flatMap(r=>(r.items||[]).map(line=>String(line.item?._id||line.item_id?._id||line.item_id||line.item||'')).filter(Boolean)))].map(validId).filter(Boolean);
  const itemDocuments=referencedItemIds.length?await db.collection('items').find({_id:{$in:referencedItemIds}}).project({_id:1,brand:1,brand_name:1,brand_abbreviation:1,name:1}).toArray():[];
  const itemBrands=new Map(itemDocuments.map(item=>[String(item._id),String(item.brand_name||item.brand_abbreviation||item.brand||'Sans marque').trim()||'Sans marque']));
  let receivedSpend=0,paid=0,openBalance=0,receivedUnits=0,receiptCount=0,lastReceipt=null;
  for(const r of financialReceipts){
   paid+=num(r.paid_amount??r.amount_paid??r.payment_amount);
   const invoiceAmount=num(r.total??r.total_amount??r.grand_total??r.subtotal);
   openBalance+=Math.max(0,num(r.balance??r.due_amount??(invoiceAmount-num(r.paid_amount??r.amount_paid??0))));
  }
  const monthly=new Map(), itemTotals=new Map(), costHistory=new Map(), brandTotals=new Map();
  for(const r of activeReceipts){
   const lines=actualLines(r),amount=receiptSpend(r);receivedSpend+=amount;receiptCount++;
   const d=dateOf(r);if(d&&(!lastReceipt||d>lastReceipt))lastReceipt=d;
   const month=d?monthKey(d):null,point=month?(monthly.get(month)||{month,amount:0,units:0,receipts:0}):null;
   if(point){point.amount+=amount;point.receipts++;}
   for(const entry of lines){
    const {line,qty,unitCost:cost}=entry;
    receivedUnits+=qty;if(point)point.units+=qty;
    const key=String(line.item?._id||line.item_id?._id||line.item_id||line.item||line.id||line.item_name||'Article');
    const name=String(line.item_name||line.name||line.product_name||'Article');
    const itemEntry=itemTotals.get(key)||{item_id:key,name,units:0,spend:0,weightedCost:0,costUnits:0};
    itemEntry.units+=qty;itemEntry.spend+=cost*qty;if(cost>0){itemEntry.weightedCost+=cost*qty;itemEntry.costUnits+=qty;}
    itemTotals.set(key,itemEntry);
    const brand=itemBrands.get(key)||String(line.brand_name||line.brand_abbreviation||line.brand||'Sans marque').trim()||'Sans marque';
    const brandEntry=brandTotals.get(brand)||{brand,units:0,spend:0,lines:0,weightedCost:0,costUnits:0};
    brandEntry.units+=qty;brandEntry.spend+=cost*qty;brandEntry.lines++;
    if(cost>0){brandEntry.weightedCost+=cost*qty;brandEntry.costUnits+=qty;}
    brandTotals.set(brand,brandEntry);
    if(d&&cost>0){const h=costHistory.get(key)||{name,points:[]};h.points.push({date:d,unit_cost:cost});costHistory.set(key,h);}
   }
  }
  const validOrders=orders.filter(o=>!['cancelled'].includes(String(o.status||'').toLowerCase()));
  let orderedValue=0,orderedUnits=0,poReceivedUnits=0,onTime=0,late=0,leadDays=[],measuredDelivery=0;
  const receiptByPo=new Map();
  for(const r of activeReceipts){const poId=String(r.source_po_id||r.purchase_order_id||'');if(!poId)continue;const d=dateOf(r);if(d&&(!receiptByPo.has(poId)||d<receiptByPo.get(poId)))receiptByPo.set(poId,d);}
  for(const po of validOrders){
   orderedValue+=num(po.grand_total??po.total);for(const line of (po.items||[])){orderedUnits+=num(line.qty_ordered);poReceivedUnits+=num(line.qty_received);}
   const actual=receiptByPo.get(String(po._id)),expected=po.expected_date?new Date(po.expected_date):null,ordered=po.order_date?new Date(po.order_date):dateOf(po);
   if(actual&&expected&&!Number.isNaN(expected.getTime())){measuredDelivery++;if(actual<=expected)onTime++;else late++;}
   if(actual&&ordered&&!Number.isNaN(ordered.getTime())){const days=(actual-ordered)/86400000;if(days>=0&&days<365)leadDays.push(days);}
  }
  const topItems=[...itemTotals.values()].sort((a,b)=>b.spend-a.spend).slice(0,8).map(x=>({name:x.name,units:x.units,spend:Math.round(x.spend*100)/100,average_unit_cost:x.costUnits?Math.round(x.weightedCost/x.costUnits*100)/100:null}));
  const costTrends=[...costHistory.values()].map(h=>({name:h.name,points:h.points.sort((a,b)=>a.date-b.date).slice(-12).map(p=>({date:p.date,unit_cost:p.unit_cost}))})).filter(h=>h.points.length>1).slice(0,8);
  const trend=[...monthly.values()].sort((a,b)=>a.month.localeCompare(b.month)).slice(-12).map(x=>({...x,amount:Math.round(x.amount*100)/100}));
  const orderedReceiptRatio=orderedUnits?Math.min(100,poReceivedUnits/orderedUnits*100):null;
  return {
   supplier:{id:String(supplier._id),name:supplier.name||supplier.company_name||'Fournisseur',company_name:supplier.company_name||'',phone:supplier.phone||'',email:supplier.email||'',balance:num(supplier.balance),payment_terms:supplier.payment_terms||'',credit_limit:num(supplier.credit_limit)},
   summary:{received_spend:Math.round(receivedSpend*100)/100,paid:Math.round(paid*100)/100,open_balance:Math.round(Math.max(openBalance,num(supplier.balance))*100)/100,receipts:receiptCount,received_units:Math.round(receivedUnits*1000)/1000,purchase_orders:validOrders.length,ordered_value:Math.round(orderedValue*100)/100,fill_rate_percent:orderedReceiptRatio===null?null:Math.round(orderedReceiptRatio*10)/10,on_time_percent:measuredDelivery?Math.round(onTime/measuredDelivery*1000)/10:null,late_deliveries:late,average_lead_days:leadDays.length?Math.round(leadDays.reduce((a,b)=>a+b,0)/leadDays.length*10)/10:null,last_receipt:lastReceipt},
   trend,top_items:topItems,brands:[...brandTotals.values()].sort((a,b)=>b.spend-a.spend).map(x=>({...x,spend:Math.round(x.spend*100)/100,average_unit_cost:x.costUnits?Math.round(x.weightedCost/x.costUnits*100)/100:null})),cost_trends:costTrends,
   data_quality:{receipts:activeReceipts.length,orders:validOrders.length,delivery_dates_measured:measuredDelivery,linked_orders_with_receipts:receiptByPo.size}
  };
 }
}
module.exports=SupplierIntelligenceService;
