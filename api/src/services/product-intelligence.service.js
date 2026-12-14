'use strict';
const { ObjectId } = require('mongodb');
const BaseModel = require('../models/base.model');
const asId = value => ObjectId.isValid(String(value || '')) ? new ObjectId(String(value)) : null;
const idText = value => {
 if(value==null)return '';
 if(typeof value==='string'||typeof value==='number')return String(value);
 if(typeof value.toHexString==='function')return value.toHexString();
 if(typeof value==='object')return String(value._id??value.id??value.$oid??value.item_id??'');
 return String(value);
};
const idValues = value => { const text=idText(value);if(!text)return [];const id=asId(text);return id?[id,text]:[text]; };
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const dateOf = sale => { const value=sale.date||sale.created_date||sale.order_date||sale.updated_date||sale.createdAt; const d=value?new Date(value):null; return d&&!Number.isNaN(d.getTime())?d:null; };
const lineItemId = line => idText(line.item?._id??line.item?.id??line.item??line.item_id?._id??line.item_id?.id??line.item_id??line.itemId??line.product_id??line.product?._id??line.product?.id??line.product??line.id);
const returned = (sale,line) => line.return===true || /return|retourn|exchange|echang/i.test(String(line.item_status||'')) || /delete|cancel|void|annul/i.test(String(sale.sale_process||sale.sale_status||''));
class ProductIntelligenceService {
 async get(itemId) {
  const id=asId(itemId); if(!id) throw new Error('Identifiant article invalide.');
  const db=await BaseModel.getDb(), license=BaseModel.license, branch=BaseModel.currentBranch;
  const scope=(value)=>value?{$in:idValues(value)}:undefined;
  const itemQuery={_id:id};
  if(license)itemQuery.license=scope(license);
  if(branch)itemQuery.$or=[{branch_id:scope(branch)},{branch_id:{$exists:false}},{branch_id:null}];
  const product=await db.collection('items').findOne(itemQuery);
  if(!product) throw new Error('Article introuvable dans cette boutique.');
  const familyId=product.variant_group_id||product.variantGroupId||product.family_id||null;
  const familyQuery={};
  if(license)familyQuery.license=scope(license);
  if(familyId)familyQuery.$or=[{variant_group_id:scope(familyId)},{variantGroupId:scope(familyId)},{family_id:scope(familyId)}];
  if(branch)familyQuery.$and=[{$or:[{branch_id:scope(branch)},{branch_id:{$exists:false}},{branch_id:null}]}];
  const variants=familyId?await db.collection('items').find(familyQuery).limit(300).toArray():[product];
  const rows=variants.length?variants:[product], ids=rows.map(x=>x._id).filter(Boolean), stringIds=ids.map(String), idSet=new Set(stringIds);
  const barcodes=rows.flatMap(x=>[x.barcode_id,x.barcode,x.itemid,x.sku]).map(x=>String(x||'').trim()).filter(Boolean);
  const itemRefs=ids.flatMap(x=>idValues(x));
  const lineMatches=[
   {item:{$in:itemRefs}},{item_id:{$in:itemRefs}},{'item._id':{$in:itemRefs}},{'item.id':{$in:itemRefs}},{'item_id._id':{$in:itemRefs}},{'item_id.id':{$in:itemRefs}},
   {itemId:{$in:itemRefs}},{product_id:{$in:itemRefs}},{'product._id':{$in:itemRefs}},{'product.id':{$in:itemRefs}},
   ...(barcodes.length?[{barcode_id:{$in:barcodes}},{item_barcode_id:{$in:barcodes}},{barcode:{$in:barcodes}},{itemid:{$in:barcodes}}]:[])
  ];
  const query={items:{$elemMatch:{$or:lineMatches}}};
  if(license)query.license=scope(license);
  if(branch)query.$or=[{branch_id:scope(branch)},{branch_id:{$exists:false}},{branch_id:null}];
  const sales=await db.collection('sales').find(query,{projection:{_id:1,sales_id:1,date:1,created_date:1,order_date:1,sale_process:1,customer_id:1,customer:1,items:1}}).sort({date:-1,created_date:-1}).limit(5000).toArray();
  const matches=line=>{const key=lineItemId(line),barcode=String(line.barcode_id||line.item_barcode_id||line.barcode||line.itemid||'');return idSet.has(key)||(barcode&&barcodes.includes(barcode));};
  let units=0,revenue=0,discounts=0,cogs=0,returnedUnits=0,costKnownUnits=0,salesCount=0,lastSale=null;
  const months=new Map(), customers=new Set(), variantSales=new Map();
  for(const sale of sales){
   const lines=(Array.isArray(sale.items)?sale.items:[]).filter(matches); if(!lines.length)continue;
   const saleDate=dateOf(sale); let included=false;
   for(const line of lines){
    const qty=Math.abs(number(line.quantity)); if(returned(sale,line)){returnedUnits+=qty;continue;} if(qty<=0)continue;
    included=true; units+=qty;
    const amount=Math.max(0,number(line.total??line.total_amount)||qty*number(line.unit_price)); revenue+=amount;
    discounts+=Math.max(0,number(line.discount??line.item_discount));
    const cost=line.company_price_total!=null&&number(line.company_price_total)>0?number(line.company_price_total):line.company_price!=null&&number(line.company_price)>0?number(line.company_price)*qty:line.purchase_cost_dzd!=null&&number(line.purchase_cost_dzd)>0?number(line.purchase_cost_dzd)*qty:null;
    if(cost!==null){cogs+=cost;costKnownUnits+=qty;}
    const key=lineItemId(line),variant=rows.find(row=>String(row._id)===key),label=String(variant?.variant_value||variant?.variant_label||variant?.variant_name||'Article standard');
    const v=variantSales.get(label)||{name:label,units:0,revenue:0};v.units+=qty;v.revenue+=amount;variantSales.set(label,v);
   }
   if(included){
    salesCount++;const customer=sale.customer_id||sale.customer;if(customer)customers.add(String(customer));
    if(!lastSale||(saleDate&&saleDate>lastSale))lastSale=saleDate;
    if(saleDate){const key=saleDate.getFullYear()+'-'+String(saleDate.getMonth()+1).padStart(2,'0'),point=months.get(key)||{month:key,units:0,revenue:0};
     point.units+=lines.filter(line=>!returned(sale,line)).reduce((n,line)=>n+Math.abs(number(line.quantity)),0);
     point.revenue+=lines.filter(line=>!returned(sale,line)).reduce((n,line)=>n+Math.max(0,number(line.total??line.total_amount)||Math.abs(number(line.quantity))*number(line.unit_price)),0);months.set(key,point);}
   }
  }
  const stock=rows.reduce((sum,row)=>sum+Math.max(0,number(row.available_quantity??row.quantity)),0);
  const costComplete=units>0&&costKnownUnits>=units,weeklyVelocity=units/Math.max(1,months.size*4.33),insights=[];
  if(units>0&&stock<=0)insights.push({level:'warning',title:'Rupture de stock',detail:'Cet article a déjà généré des ventes mais son stock actuel est nul.'});
  if(weeklyVelocity>0&&stock>0){const weeks=stock/weeklyVelocity;if(weeks<=2)insights.push({level:'warning',title:'Réapprovisionnement à prévoir',detail:'Au rythme observé, le stock couvre environ '+weeks.toFixed(1)+' semaine(s).'});else if(weeks>=12)insights.push({level:'info',title:'Stock élevé',detail:'Le stock représente environ '+weeks.toFixed(0)+' semaines de ventes au rythme observé.'});}
  if(!units)insights.push({level:'info',title:'Historique insuffisant',detail:'Aucune vente correspondante trouvée dans les ventes accessibles de cette boutique.'});
  const cost=number(product.purchase_cost_dzd||product.company_price||product.cost_price);
  return {
   product:{id:String(product._id),name:product.name||product.variant_parent_name||'',sku:product.sku||product.itemid||'',barcode:product.barcode_id||'',category:product.category_name||'',brand:product.brand_name||product.brand_abbreviation||'',supplier:product.supplier_name||'',supplier_id:product.supplier_id?String(product.supplier_id):'',selling_price:number(product.selling_price),purchase_cost_current:cost,stock,variants:rows.map(row=>({id:String(row._id),label:row.variant_value||row.variant_label||row.variant_name||'',color:row.variant_attributes?.Couleur||row.variant_value_1||'',size:row.variant_attributes?.Taille||row.variant_value_2||'',stock:Math.max(0,number(row.available_quantity??row.quantity)),selling_price:number(row.selling_price),barcode:row.barcode_id||''}))},
   performance:{sales_count:salesCount,units_sold:units,units_returned:returnedUnits,revenue:Math.round(revenue*100)/100,discounts:Math.round(discounts*100)/100,cogs:costComplete?Math.round(cogs*100)/100:null,gross_profit:costComplete?Math.round((revenue-cogs)*100)/100:null,margin_percent:costComplete&&revenue>0?Math.round(((revenue-cogs)/revenue)*10000)/100:null,average_selling_price:units?Math.round(revenue/units*100)/100:0,unique_customers:customers.size,last_sale:lastSale,cost_coverage_percent:units?Math.round(costKnownUnits/units*100):null},
   trend:[...months.values()].sort((a,b)=>a.month.localeCompare(b.month)).slice(-6),variants:[...variantSales.values()].sort((a,b)=>b.units-a.units),insights,
   note:costComplete?'':'La rentabilité historique est masquée lorsque le coût d’achat enregistré au moment de la vente est absent. Le coût catalogue actuel n’est jamais utilisé pour réécrire le passé.'
  };
 }
}
module.exports=ProductIntelligenceService;
