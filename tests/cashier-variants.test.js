import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCashierVariantFamily, makeCashierVariantLine, resolveCashierColorRgb } from '../frontend-v2/core/cashier-variants.js';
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
test('missing SKU identity is rejected while repeated cell SKUs remain individually selectable',()=>{
 assert.throws(()=>normalizeCashierVariantFamily([{variant_attributes:{Couleur:'Rouge',Taille:'S'}}]),/Aucune variante SKU valide/);
 const family=normalizeCashierVariantFamily([familyRows[0],{...familyRows[0],id:'duplicate-sku',barcode_id:'1234599'}]);
 assert.equal(family.variants.length,2);
 assert.deepEqual(family.duplicateCells,[{color:'Rouge',size:'S',skuIds:['sku-red-s','duplicate-sku']}]);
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

const cashierApp = readFileSync(new URL('../frontend-v2/core/app.js', import.meta.url), 'utf8');
const cashierCss = readFileSync(new URL('../frontend-v2/styles/cashier-variants.css', import.meta.url), 'utf8');
const cashierIndex = readFileSync(new URL('../frontend-v2/index.html', import.meta.url), 'utf8');

test('cashier loads authoritative persisted family SKU rows before using catalogue cache fallback', () => {
  const open = cashierApp.slice(cashierApp.indexOf('async function openCashierVariantSelector'), cashierApp.indexOf('async function renderCashierVariantSelector'));
  assert.ok(open.indexOf("get('items/family'") < open.indexOf('const family=normalizeCashierVariantFamily(source,itemOrGroup)'));
  assert.match(open, /const cachedRows=Array\.isArray\(itemOrGroup\?\._cashierVariantRows\)/);
  assert.match(open, /source=rowsOf\(response/);
  assert.match(open, /if\(!source\.length&&cachedRows\.length\)source=cachedRows/);
  assert.match(open, /normalizeCashierVariantFamily\(source,itemOrGroup\)/);
});

test('colour navigation and size SKU tiles are rendered from actual saved variants', () => {
  assert.match(cashierApp, /data-variant-color=/);
  assert.match(cashierApp, /data-variant-sku=/);
  assert.match(cashierApp, /visibleRows=rows\.filter/);
  assert.match(cashierApp, /variantSelectorSelectedColor/);
  assert.doesNotMatch(cashierApp, /cashier-variant-grid-head/);
  assert.match(cashierCss, /\.variant-picker-v2/);
  assert.match(cashierCss, /\.variant-color-choice\.is-selected/);
  assert.match(cashierCss, /\.variant-sku-tile:hover:not\(:disabled\)/);
});

test('selecting a SKU avoids competing basket renders and preserves the exact variant line', () => {
  assert.match(cashierApp, /addItem\(item,1,\{render:false\}\)/);
  assert.match(cashierApp, /await renderCashierVariantSelector\(\)/);
  assert.match(cashierApp, /makeCashierVariantLine\(row,state\.variantSelectorParent\|\|\{\}\)/);
  assert.match(cashierApp, /item\.variant_display_name\+' ajouté au panier/);
});

test('the replacement picker stylesheet is linked with a fresh cache key', () => {
  assert.match(cashierIndex, /cashier-variants\.css\?v=2\.0\.0-rebrand\.64/);
  assert.match(cashierIndex, /app\.js\?v=2\.0\.0-rebrand\.64/);
});

test('saved SKU rows with dynamic axis names and variant_options normalize to color and size',()=>{
 const rows=[
  {_id:'dynamic-1',name:'Robe bleue 38',variant_axis_1:'Coloris',variant_value_1:'Bleu',variant_axis_2:'Pointure',variant_value_2:'38',variant_options:[{axis:'Coloris',value:'Bleu'},{axis:'Pointure',value:'38'}],variant_attributes:{Coloris:'Bleu',Pointure:'38'},variant_group_id:'dynamic-family',available_quantity:3},
  {_id:'dynamic-2',name:'Robe bleue 39',variant_axis_1:'Coloris',variant_value_1:'Bleu',variant_axis_2:'Pointure',variant_value_2:'39',variant_options:[{axis:'Coloris',value:'Bleu'},{axis:'Pointure',value:'39'}],variant_attributes:{Coloris:'Bleu',Pointure:'39'},variant_group_id:'dynamic-family',available_quantity:1}
 ];
 const family=normalizeCashierVariantFamily(rows,{name:'Robe'});
 assert.deepEqual(family.colors.map(x=>x.name),['Bleu']);
 assert.deepEqual(family.sizes,['38','39']);
 assert.equal(makeCashierVariantLine(family.variants[0],family.parent).name,'Robe · Bleu / 38');
});
test('saved SKU rows can recover a legacy color/size pair from variant_value',()=>{
 const family=normalizeCashierVariantFamily([{_id:'legacy-pair',name:'Pull noir M',variant_value:'Noir / M',variant_group_id:'legacy-family'}],{name:'Pull'});
 assert.equal(family.variants[0]._selectorColor,'Noir');
 assert.equal(family.variants[0]._selectorSize,'M');
});

test('saved SKU rows resolve color and size correctly when custom axes are reversed',()=>{
 const family=normalizeCashierVariantFamily([
  {_id:'reverse-1',name:'Jupe 38 Bleu',variant_axis_1:'Pointure',variant_value_1:'38',variant_axis_2:'Coloris',variant_value_2:'Bleu',variant_attributes:{Pointure:'38',Coloris:'Bleu'},variant_group_id:'reverse-family'}
 ],{name:'Jupe'});
 assert.equal(family.variants[0]._selectorColor,'Bleu');
 assert.equal(family.variants[0]._selectorSize,'38');
});


test('accented color and size labels retain their identity and do not collide',()=>{
 const family=normalizeCashierVariantFamily([
  {_id:'sky-36',variant_attributes:{Couleur:'Bleu Ciel',Taille:'36'}},
  {_id:'sky-37',variant_attributes:{Couleur:'Bleu Ciel',Taille:'37'}},
  {_id:'navy-36',variant_attributes:{Couleur:'Bleu Marine',Taille:'36'}}
 ],{name:'Chaussure'});
 assert.equal(family.variants.length,3);
 assert.equal(family.duplicateCells.length,0);
 assert.deepEqual(family.colors.map(x=>x.name),['Bleu Ciel','Bleu Marine']);
 assert.deepEqual(family.sizes,['36','37']);
});


test('Ajouter and Modifier use one shared matrix UI with editable missing SKU cells and AI copilot review',()=>{
 assert.match(cashierApp,/variant-editor-grid/);
 assert.match(cashierApp,/data-variant-new-row/);
 assert.match(cashierApp,/variants:\[\.\.\.variants,\.\.\.additions\]/);
 assert.match(cashierApp,/data-action="matrix-ai-review"/);
 assert.doesNotMatch(cashierApp,/async function generateVariantRows/);
 assert.doesNotMatch(cashierApp,/action==='generate-variant-rows'/);
 const matrixCss=readFileSync(new URL('../frontend-v2/styles/variant-matrix.css',import.meta.url),'utf8');
 assert.match(matrixCss,/\.variant-editor-grid/);
 assert.match(matrixCss,/\.variant-editor-new-sku/);
 assert.match(cashierIndex,/variant-matrix\.css\?v=2\.0\.0-rebrand\.64/);
});


const matrixController = readFileSync(new URL('../api/src/controllers/items.controller.js',import.meta.url),'utf8');
const itemServiceSource = readFileSync(new URL('../api/src/services/item.service.js',import.meta.url),'utf8');
test('matrix API creates only explicitly selected missing cells through the normal item service',()=>{
 assert.match(matrixController,/const newRows = rows\.filter/);
 assert.match(matrixController,/this\.service\.addItem\(\{ data: payload/);
 assert.match(matrixController,/rollbackNewSkus/);
 assert.match(matrixController,/requestedNewCells/);
 assert.match(matrixController,/variant_value_1: value1/);
 assert.match(matrixController,/variant_value_2: value2/);
});
test('server-side family creation normalizes accents and whitespace before rejecting duplicate combinations',()=>{
 assert.match(itemServiceSource,/const valueKey = value\.normalize\('NFD'\)/);
 assert.match(itemServiceSource,/seenValues\.has\(valueKey\)/);
 assert.match(itemServiceSource,/seenValues\.add\(valueKey\)/);
});


test('SKU cell comparison collapses repeated whitespace without merging different products',()=>{
 const family=normalizeCashierVariantFamily([
  {_id:'space-a',variant_attributes:{Couleur:'Bleu Ciel',Taille:'36'}},
  {_id:'space-b',variant_attributes:{Couleur:'Bleu   Ciel',Taille:'36'}},
  {_id:'space-c',variant_attributes:{Couleur:'Bleu Marine',Taille:'36'}}
 ],{name:'Chaussure'});
 assert.equal(family.variants.length,3);
 assert.equal(family.duplicateCells.length,1);
 assert.deepEqual(family.duplicateCells[0].skuIds,['space-a','space-b']);
});


test('editable matrix keeps parent colors and sizes even when no SKU exists for an entire axis value',()=>{
 const family=normalizeCashierVariantFamily([
  {_id:'only-blue-36',variant_attributes:{Couleur:'Bleu',Taille:'36'},parent_model:{name:'Chaussure',colors:[{name:'Bleu',colorHex:'#0000FF'},{name:'Noir',colorHex:'#111111'},{name:'Rouge',colorHex:'#FF0000'}],sizes:['36','37','38']}}
 ],{name:'Chaussure'});
 assert.deepEqual(family.colors.map(x=>x.name),['Bleu']);
 assert.deepEqual(family.sizes,['36']);
 assert.deepEqual(family.matrixColors.map(x=>x.name),['Bleu','Noir','Rouge']);
 assert.deepEqual(family.matrixSizes,['36','37','38']);
});


test('catalogue color normalization preserves real saved HEX and converts RGB metadata without beige fallbacks', () => {
 const rows = [
  {_id:'hex-black',variant_attributes:{Couleur:'Noir',Taille:'36'},parent_model:{name:'Chaussure',colors:[{name:'Noir',colorHex:'#B8A99A',color_hex:'#000000'},{name:'Blanc',hex_code:'#FFFFFF'},{name:'Bleu ciel',rgb:'rgb(135, 206, 235)'}]}},
  {_id:'hex-white',variant_attributes:{Couleur:'Blanc',Taille:'37'}},
  {_id:'rgb-sky',variant_attributes:{Couleur:'Bleu ciel',Taille:'38'}}
 ];
 const family=normalizeCashierVariantFamily(rows,{name:'Chaussure'});
 const colors=Object.fromEntries(family.matrixColors.map(color=>[color.name,color.colorHex]));
 assert.equal(colors.Noir,'rgb(0, 0, 0)');
 assert.equal(colors.Blanc,'rgb(255, 255, 255)');
 assert.equal(colors['Bleu ciel'],'rgb(135, 206, 235)');
 assert.ok(family.matrixColors.every(color=>color.colorHex!=='#B8A99A'));
});
test('catalogue swatches do not inherit the beige placeholder when saved color metadata is absent', () => {
 const family=normalizeCashierVariantFamily([
  {_id:'named-black',variant_attributes:{Couleur:'Noir',Taille:'36'}},
  {_id:'named-white',variant_attributes:{Couleur:'Blanc',Taille:'37'}}
 ],{name:'Chaussure'});
 assert.deepEqual(family.matrixColors.map(color=>color.colorHex),['rgb(0, 0, 0)','rgb(255, 255, 255)']);
});

test('RGB swatch resolver uses saved RGB/HEX first and named RGB codes without random or beige fallbacks', () => {
 assert.equal(resolveCashierColorRgb('Noir','#B8A99A'),'0, 0, 0');
 assert.equal(resolveCashierColorRgb('Blanc','rgb(255, 255, 255)'),'255, 255, 255');
 assert.equal(resolveCashierColorRgb('Bleu Ciel','rgb(135, 206, 235)'),'135, 206, 235');
 assert.equal(resolveCashierColorRgb('Rouge'),'220, 38, 38');
 assert.equal(resolveCashierColorRgb('Bleu Marine'),'0, 0, 128');
 assert.equal(resolveCashierColorRgb('Couleur personnalisée'),'148, 163, 184');
});
test('cashier catalogue dots use RGB triplets and do not use the previous hash-color generator', () => {
 const source=readFileSync(new URL('../frontend-v2/core/app.js', import.meta.url), 'utf8');
 assert.match(source,/--swatch-rgb:/);
 assert.doesNotMatch(source,/hashColor\s*=/);
 assert.doesNotMatch(source,/#B8A99A/);
});
test('sales-history topbar uses the same one-row catalogue topbar geometry without hiding shortcuts', () => {
 const source=readFileSync(new URL('../frontend-v2/styles/pos-ui-final-fixes.css', import.meta.url), 'utf8');
 const block=source.slice(source.indexOf('Caisse / Historique des ventes: exact single-row topbar geometry'));
 assert.match(block,/grid-template-columns:minmax\(0,1fr\) max-content minmax\(0,1fr\)/);
 assert.match(block,/flex-flow:row nowrap/);
 assert.doesNotMatch(block,/display:\s*none/);
});
