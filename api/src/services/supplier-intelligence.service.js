'use strict';
const { ObjectId } = require('mongodb');
const BaseModel = require('../models/base.model');
const num = value => { const n=Number(value); return Number.isFinite(n)?n:0; };
const validId = value => ObjectId.isValid(String(value||'')) ? new ObjectId(String(value)) : null;
const dateOf = row => { for (const key of ['received_date','date','created_at','created_date','updated_date','order_date']) { const d=row?.[key]?new Date(row[key]):null; if(d&&!Number.isNaN(d.getTime())) return d; } return null; };
const monthKey = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0');
class SupplierIntelligenceService {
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
  const activeReceipts=receipts.filter(r=>!/cancel|void|annul/i.test(String(r.status||r.receiving_status||'')));
  let receivedSpend=0,paid=0,openBalance=0,receivedUnits=0,receiptCount=0,lastReceipt=null;
  const monthly=new Map(), itemTotals=new Map(), costHistory=new Map();
  for(const r of activeReceipts){
   const amount=num(r.total??r.total_amount??r.grand_total??r.subtotal); receivedSpend+=amount;
   paid+=num(r.paid_amount??r.amount_paid??r.payment_amount);
   openBalance+=Math.max(0,num(r.balance??r.due_amount??(amount-num(r.paid_amount??r.amount_paid??0))));
   receiptCount++;
   const d=dateOf(r); if(d&&(!lastReceipt||d>lastReceipt))lastReceipt=d;
   const month=d?monthKey(d):null, point=month?(monthly.get(month)||{month,amount:0,units:0,receipts:0}):null;
   if(point){point.amount+=amount;point.receipts++;}
   for(const line of (Array.isArray(r.items)?r.items:[])){
    const qty=Math.max(0,num(line.quantity??line.item_quantity??line.qty_received)); if(!qty)continue;
    receivedUnits+=qty;if(point)point.units+=qty;
    const key=String(line.item?._id||line.item||line.item_id||line.id||line.item_name||'Article');
    const name=String(line.item_name||line.name||line.product_name||'Article');
    const entry=itemTotals.get(key)||{item_id:key,name,units:0,spend:0,weightedCost:0,costUnits:0};
    const unitCost=num(line.cost_price??line.company_price??line.purchase_cost_dzd??(num(line.total)>0?num(line.total)/qty:0));
    entry.units+=qty;entry.spend+=unitCost*qty;if(unitCost>0){entry.weightedCost+=unitCost*qty;entry.costUnits+=qty;}
    itemTotals.set(key,entry);
    if(d&&unitCost>0){const h=costHistory.get(key)||{name,points:[]};h.points.push({date:d,unit_cost:unitCost});costHistory.set(key,h);}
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
   trend,top_items:topItems,cost_trends:costTrends,
   data_quality:{receipts:activeReceipts.length,orders:validOrders.length,delivery_dates_measured:measuredDelivery,linked_orders_with_receipts:receiptByPo.size}
  };
 }
}
module.exports=SupplierIntelligenceService;
