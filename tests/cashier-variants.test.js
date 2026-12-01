import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCashierVariantFamily, makeCashierVariantLine } from '../frontend-v2/core/cashier-variants.js';
const familyRows = [
 { id:'sku-red-s',name:'T-shirt rouge S',variant_parent_name:'T-shirt',variant_group_id:'family-1',variant_attributes:{Couleur:'Rouge',Taille:'S'},barcode_id:'1234567',available_quantity:4,selling_price:2500,track_inventory:true,parent_model:{name:'T-shirt',colors:[{name:'Rouge',colorHex:'#CC2233'},{name:'Noir',colorHex:'#111111'}],sizes:['S','M']}},
 { id:'sku-red-m',name:'T-shirt rouge M',variant_parent_name:'T-shirt',variant_group_id:'family-1',variant_attributes:{Couleur:'Rouge',Taille:'M'},barcode_id:'1234568',available_quantity:2,selling_price:2600,track_inventory:true},
 { id:'sku-black-s',name:'T-shirt noir S',variant_parent_name:'T-shirt',variant_group_id:'family-1',variant_attributes:{Color:'Noir',Size:'S'},barcode_id:'1234569',available_quantity:0,selling_price:2500,track_inventory:true }
];
test('cashier matrix contains only real SKU rows and exact saved color/size axes',()=>{
 const family=normalizeCashierVariantFamily(familyRows,{});
 assert.deepEqual(family.colors.map(x=>x.name),['Rouge','Noir']);
 assert.deepEqual(family.sizes,['S','M']);
 assert.deepEqual(family.variants.map(x=>x._id),['sku-red-s','sku-red-m','sku-black-s']);
 assert.equal(family.variants.length,3);
});
test('selected cell creates exact SKU basket line with barcode, price, stock and full variant name',()=>{
 const family=normalizeCashierVariantFamily(familyRows,{});
 const line=makeCashierVariantLine(family.variants[0],family.parent);
 assert.equal(line._id,'sku-red-s');assert.equal(line.name,'T-shirt · Rouge / S');assert.equal(line.variant_display_name,'T-shirt · Rouge / S');
 assert.equal(line.barcode_id,'1234567');assert.equal(line.selling_price,2500);assert.equal(line.available_quantity,4);
 assert.equal(line.variant_attributes.Couleur,'Rouge');assert.equal(line.variant_attributes.Taille,'S');
});
test('missing SKU identity and duplicate color-size combinations are rejected instead of inventing a variant',()=>{
 assert.throws(()=>normalizeCashierVariantFamily([{variant_attributes:{Couleur:'Rouge',Taille:'S'}}]),/Aucune variante SKU valide/);
 assert.throws(()=>normalizeCashierVariantFamily([familyRows[0],{...familyRows[0],id:'duplicate-sku'}]),/Combinaison en double/);
});
test('parent product name is used instead of child row variant label',()=>{
 const family=normalizeCashierVariantFamily([familyRows[0]],{});
 assert.equal(makeCashierVariantLine(family.variants[0],family.parent).name,'T-shirt · Rouge / S');
});

test('parent model name wins over a child SKU name when building the family',()=>{
 const child={...familyRows[0],name:'T-shirt rouge taille S'};
 const family=normalizeCashierVariantFamily([child],{name:'T-shirt rouge taille S',variant_parent_name:'T-shirt'});
 assert.equal(family.parent.name,'T-shirt');
 assert.equal(makeCashierVariantLine(family.variants[0],family.parent).name,'T-shirt · Rouge / S');
});
