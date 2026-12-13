(function(){
'use strict';
if('serviceWorker' in navigator && window.isSecureContext){navigator.serviceWorker.register('/mobile/sw.js',{scope:'/mobile/'}).catch(error=>console.warn('[Samarina Companion] offline shell registration failed:',error));}
const $=id=>document.getElementById(id);
const params=new URLSearchParams(location.hash.slice(1));
let apiBase=localStorage.getItem('samarina_server')||params.get('server')||(location.origin+'/api/samarina/v1');
let token=localStorage.getItem('samarina_token')||(localStorage.getItem('samarina_authenticated')?'__cookie__':'');
let profile=null,basket=[];try{const savedBasket=JSON.parse(localStorage.getItem('samarina_basket')||'[]');basket=Array.isArray(savedBasket)?savedBasket:[];}catch(_){try{localStorage.removeItem('samarina_basket');}catch(__){}}let cameraStream=null,scanFrame=0,detector=null,scanTarget='basket',cameraRequestId=0,zxingControls=null,recentScans=Object.create(null),cameraFacing='environment',torchOn=false,scanBusy=false,currentItemPhotos=[],currentPrintItemIds=[];
function cleanBase(value){let v=String(value||'').trim().replace(/\/+$/,'');if(!/^https?:\/\//i.test(v))throw new Error('Adresse serveur invalide.');if(!/\/api\/samarina\/v1$/i.test(v))v=v.replace(/\/api$/i,'')+'/api/samarina/v1';return v;}
function showToast(message){$('toast').textContent=message;$('toast').classList.add('show');setTimeout(()=>$('toast').classList.remove('show'),2400);}
async function request(path,options){const opts=options||{},headers=Object.assign({},opts.headers||{}),timeoutMs=Number(opts.timeoutMs)||0,fetchOptions=Object.assign({credentials:'include',cache:'no-store'},opts,{headers});delete fetchOptions.timeoutMs;if(token&&token!=='__cookie__')headers.Authorization='Bearer '+token;if(opts.body&&!(opts.body instanceof FormData))headers['Content-Type']='application/json';let timer=null,controller=null;if(timeoutMs&&window.AbortController){controller=new AbortController();fetchOptions.signal=controller.signal;timer=setTimeout(()=>controller.abort(),timeoutMs);}let response;try{response=await fetch(apiBase+path,fetchOptions);}catch(error){if(error&&error.name==='AbortError')throw new Error('Le PC met trop de temps à répondre. Vérifiez que SamarinaPOS est ouvert et que le téléphone utilise le même Wi-Fi, puis réessayez.');throw new Error('Serveur inaccessible. Vérifiez le Wi-Fi du téléphone et l’accès réseau de SamarinaPOS sur Windows.');}finally{if(timer)clearTimeout(timer);}const data=await response.json().catch(()=>({}));if(!response.ok){if(response.status===401){token='';localStorage.removeItem('samarina_token');localStorage.removeItem('samarina_authenticated');}throw new Error(data.error?.message||data.message||'Erreur serveur '+response.status);}return data;}
function setOnline(value){$('network').textContent=value===true?'En ligne':value===false?'Hors connexion':'Connexion…';$('network').classList.toggle('online',value===true);$('live-text').textContent=value===true?'Synchronisé':value===false?'Connexion interrompue':'Connexion…';$('connection-retry').hidden=value!==false;}
function showWorkspace(){ $('workspace').hidden=false;$('logout').hidden=false;$('quick-expense-open').hidden=true;$('quick-items-open').hidden=true;$('quick-owner-open').hidden=true;$('hello').textContent='Bonjour '+(profile?.staffName||'');$('branch').textContent=profile?.branchName||'Magasin';document.querySelectorAll('.owner-only,.admin-only').forEach(el=>el.hidden=!profile?.isOwner);}
async function bootstrap(){profile=await request('/bootstrap',{timeoutMs:12000});localStorage.setItem('samarina_profile',JSON.stringify(profile));showWorkspace();setOnline(true);$('connection-error').hidden=true;loadCatalogue('');}
async function restore(){try{apiBase=cleanBase(apiBase);}catch(error){token='';localStorage.removeItem('samarina_token');location.replace('/mobile/login');return;}const cached=localStorage.getItem('samarina_profile');if(token){try{profile=cached?JSON.parse(cached):{staffName:'',branchName:'Magasin',isOwner:false,currency:'DA'};showWorkspace();setOnline(null);const rows=localStorage.getItem('samarina_catalogue_');if(rows){try{renderRows(JSON.parse(rows),$('catalogue-results'),false);}catch(_){}}}catch(_){profile=null;}}try{if(!token){location.replace('/mobile/login'+(location.hash||''));return;}await bootstrap();}catch(error){if(!token){location.replace('/mobile/login'+(location.hash||''));return;}if(!profile){profile={staffName:'',branchName:'Magasin',isOwner:false,currency:'DA'};showWorkspace();}setOnline(false);$('connection-error').textContent=error.message;$('connection-error').hidden=false;}}
function money(value){return (Number(value)||0).toLocaleString('fr-DZ',{maximumFractionDigits:2})+' '+(profile?.currency||'DA');}
function renderRows(rows,host,editable){host.replaceChildren();host.className='results'+(!rows.length?' empty':'');if(!rows.length){host.textContent='Aucun article trouvé.';return;}rows.forEach(row=>{const card=document.createElement('article');card.className='product';const imageValue=Array.isArray(row.image)?(row.image.find(x=>x&&x.cover==='yes')||row.image[0])?.name||'':(row.image&&typeof row.image==='object'?(row.image.url||row.image.name||''):row.image);if(typeof imageValue==='string'&&imageValue){const img=document.createElement('img');img.className='product-photo';img.src=imageValue.startsWith('http')?imageValue:(location.origin+(imageValue.startsWith('/')?'':'/uploads/')+imageValue);img.alt=row.name;card.append(img);}const body=document.createElement('div');body.className='product-body';const title=document.createElement('strong');title.textContent=row.name;const meta=document.createElement('small');meta.textContent='Code : '+(row.barcode||row.sku||'—')+' · Stock : '+Number(row.quantity||0)+(row.variantValue?' · Variante : '+(row.variantAxis?row.variantAxis+' / ':'')+row.variantValue:'');const price=document.createElement('div');price.className='price';price.textContent=money(row.price??row.selling_price);body.append(title,meta,price);if(editable){const edit=document.createElement('button');edit.className='secondary';edit.type='button';edit.textContent='Modifier';edit.onclick=()=>openEditor(row.id);body.append(edit);const print=document.createElement('button');print.className='secondary';print.type='button';print.textContent='Imprimer étiquette';print.onclick=()=>requestLabelPrint(row.id,1);body.append(print);}card.append(body);host.append(card);});}
async function loadCatalogue(query,target,editable){const host=target||$('catalogue-results'),needle=String(query||'').trim(),key='samarina_catalogue_'+needle.toLowerCase(),cached=JSON.parse(localStorage.getItem(key)||'null'),allCached=JSON.parse(localStorage.getItem('samarina_catalogue_all')||'null');const offlineFallback=Array.isArray(cached)?cached:(Array.isArray(allCached)&&needle?allCached.filter(row=>[row.name,row.barcode,row.sku,row.variantValue].some(value=>String(value||'').toLowerCase().includes(needle.toLowerCase()))):null);if(Array.isArray(offlineFallback))renderRows(offlineFallback,host,editable===true);else host.textContent='Chargement du catalogue…';try{const data=await request('/catalogue?q='+encodeURIComponent(needle),{timeoutMs:15000});const rows=data.rows||[];localStorage.setItem(key,JSON.stringify(rows));if(!needle)localStorage.setItem('samarina_catalogue_all',JSON.stringify(rows));renderRows(rows,host,editable===true);setOnline(true);return rows;}catch(error){if(Array.isArray(offlineFallback)){setOnline(false);return offlineFallback;}host.textContent=error.message;setOnline(false);return [];}}
async function resolveCode(code){const rows=await loadCatalogue(code,$('catalogue-results'),false);return rows.find(row=>[row.barcode,row.sku].some(v=>String(v||'').toLowerCase()===String(code).toLowerCase()))||rows[0]||null;}
function saveBasket(){localStorage.setItem('samarina_basket',JSON.stringify(basket));renderBasket();}
function beep(){try{const C=window.AudioContext||window.webkitAudioContext;if(!C)return;const c=new C(),o=c.createOscillator(),g=c.createGain();o.frequency.value=880;g.gain.value=.045;o.connect(g);g.connect(c.destination);o.start();o.stop(c.currentTime+.075);o.onended=()=>c.close();}catch(_){}}
function addToBasket(item,qty){let row=basket.find(x=>x.itemId===item.id);if(row)row.quantity+=qty;else{row={itemId:item.id,name:item.name,barcode:item.barcode||item.sku||'',price:Number(item.price??item.selling_price??0),quantity:qty,sentQuantity:0};basket.push(row);}saveBasket();if($('direct-send-scan').checked)pushBasketToPc({silent:true});if(navigator.vibrate)navigator.vibrate(35);beep();showToast(item.name+' ajouté au panier');}
function renderBasket(){const host=$('basket-items');host.replaceChildren();host.className='results'+(!basket.length?' empty':'');if(!basket.length)host.textContent='Scannez un article pour commencer.';basket.forEach(row=>{const el=document.createElement('div');el.className='queue-row';const d=document.createElement('div');d.className='details';const name=document.createElement('b');name.textContent=row.name;const small=document.createElement('small');small.textContent=(row.barcode||row.itemId)+' · '+money(row.price);d.append(name,small);const q=document.createElement('div');q.className='qty';const minus=document.createElement('button');minus.textContent='−';minus.disabled=Number(row.sentQuantity||0)>=row.quantity;minus.onclick=()=>{row.quantity--;if(row.quantity<=0)basket=basket.filter(v=>v!==row);saveBasket();};const count=document.createElement('b');count.textContent=row.quantity;const plus=document.createElement('button');plus.textContent='+';plus.onclick=()=>{row.quantity++;saveBasket();};q.append(minus,count,plus);el.append(d,q);host.append(el);});const units=basket.reduce((n,r)=>n+r.quantity,0),total=basket.reduce((n,r)=>n+r.price*r.quantity,0);$('basket-count').textContent=basket.length+' article(s) · '+units+' unité(s)';$('basket-total').textContent=money(total);$('basket-badge').textContent=String(units);$('basket-badge').hidden=!units;}
async function addBasketByCode(code,preserveScanner){try{const rows=await loadCatalogue(code,$('catalogue-results'),false),needle=String(code).trim().toLowerCase(),item=rows.find(r=>[r.barcode,r.sku].some(v=>String(v||'').trim().toLowerCase()===needle));if(!item)throw Error('Aucun article ne correspond exactement à ce code-barres.');addToBasket(item,1);$('basket-code').value='';if(!preserveScanner)activate('basket');}catch(error){$('basket-status').textContent=error.message;showToast(error.message);}}
function syncMobileItemName(){const type=$('item-type').value.trim(),brand=$('item-brand-abbr').value.trim(),ref=$('item-reference').value.trim(),date=$('item-reference-date').value||(()=>{const d=new Date();return String(d.getFullYear()).slice(-2)+'-'+String(d.getMonth()+1).padStart(2,'0');})();const base=[type,brand].filter(Boolean).join(' ');if(base||ref)$('item-name').value=base+(ref?(base?'-':'')+date+'/'+ref:'');}
function newItem(){variantMatrixDraft.clear();$('item-form').hidden=false;$('item-form').reset();$('item-has-variants').disabled=false;$('item-variant-axis').disabled=false;$('item-variant-axis-2').disabled=false;$('item-variant-values').disabled=false;$('item-variant-values-2').disabled=false;$('item-id').value='';$('item-family-id').value='';const d=new Date();$('item-reference-date').value=String(d.getFullYear()).slice(-2)+'-'+String(d.getMonth()+1).padStart(2,'0');$('item-exchange-rate').value='280';syncMobileItemName();$('item-track-stock').checked=true;$('item-photo-state').textContent='Aucune photo sélectionnée.';$('item-error').textContent='';$('item-print').hidden=true;currentItemPhotos=[];currentPrintItemIds=[];renderVariantMatrix();window.scrollTo({top:$('item-form').offsetTop,behavior:'smooth'});}
async function openEditor(id){try{variantMatrixDraft.clear();$('item-form').reset();$('item-has-variants').disabled=false;$('item-variant-axis').disabled=false;$('item-variant-axis-2').disabled=false;$('item-variant-values').disabled=false;$('item-variant-values-2').disabled=false;const row=await request('/items/'+encodeURIComponent(id));$('item-form').hidden=false;$('item-family-id').value='';$('item-id').value=row.id;$('item-name').value=row.name||'';$('item-price').value=row.selling_price??0;$('item-price-2').value=row.selling_price_2??'';$('item-price-3').value=row.selling_price_3??'';$('item-cost-eur').value=row.purchase_price_eur??'';$('item-exchange-rate').value=row.purchase_exchange_rate??280;$('item-extra-cost').value=row.purchase_extra_cost_dzd??0;$('item-cost').value=row.purchase_cost_dzd??row.company_price??'';$('item-quantity').value=row.available_quantity??row.quantity??0;$('item-reorder').value=row.reorder_point??'';$('item-unit').value=row.unit||'qty';$('item-purchase-unit').value=row.purchase_unit||'';$('item-pack-size').value=row.conversion_factor??'';$('item-position').value=row.position??'';$('item-track-stock').checked=row.inventory!==false&&row.track_inventory!==false;$('item-negative-stock').checked=row.negative_stock===true;$('item-open-price').checked=row.open_price===true;$('item-weight').checked=row.item_weight_machine_based===true;$('item-sku').value=row.sku_id||row.sku||row.itemid||'';$('item-plu').value=row.plu_code||'';$('item-barcode').value=row.barcode_id||row.barcode||'';$('item-gtin').value=row.gtin||'';$('item-alt-barcodes').value=Array.isArray(row.barcodes)?row.barcodes.join(', '):'';$('item-category-id').value=row.category_id||'';$('item-category-name').value=row.category_name||'';$('item-brand').value=row.brand||'';$('item-brand-abbr').value=row.brand_abbreviation||'';$('item-type').value=row.article_type||'';$('item-reference').value=row.model_reference||'';$('item-reference-date').value=row.reference_date||'';$('item-tags').value=Array.isArray(row.tags)?row.tags.join(', '):row.tags||'';$('item-tax-id').value=row.tax_id||'';$('item-tax-name').value=row.tax_name||'';$('item-tax-rate').value=row.tax??'';$('item-tax-type').value=row.tax_type||'inclusive';$('item-hsn').value=row.hsn_code||'';$('item-hsn-description').value=row.hsn_description||'';$('item-mfg').value=row.items_mfg_date?String(row.items_mfg_date).slice(0,10):'';$('item-expiry').value=row.items_expiry_date?String(row.items_expiry_date).slice(0,10):'';$('item-description').value=row.description||'';$('item-has-variants').checked=false;$('item-variant-axis').value=row.variant_axis_1||'Couleur';$('item-variant-values').value='';$('item-variant-axis-2').value=row.variant_axis_2||'';$('item-variant-values-2').value='';$('item-variant-matrix').hidden=true;
if(row.variant_group_id){
 const familyData=await request('/items/family?group_id='+encodeURIComponent(String(row.variant_group_id)));
 const family=familyData.family||{},variants=familyData.variants||[],axes=Array.isArray(family.axes)&&family.axes.length?family.axes:[row.variant_axis_1||'Couleur',row.variant_axis_2||'Taille'];
 const axis1=String(axes[0]||'Couleur'),axis2=String(axes[1]||''),isSizeAxis=value=>/taille|size|pointure|dimension/i.test(String(value||'')),isColorAxis=value=>/couleur|color|colour|coloris|teinte|shade/i.test(String(value||''));
 if((isSizeAxis(axis1)&&isColorAxis(axis2))||(isColorAxis(axis1)&&isSizeAxis(axis2))){
  const colors=(family.colors||[]).map(value=>typeof value==='string'?value:value.name||value.color||'').filter(Boolean);
  const sizes=(family.sizes||[]).map(value=>String(value||'')).filter(Boolean);
  variants.forEach(variant=>{
   const attrs=variant.variant_attributes||{},color=String(variant.color||attrs.Couleur||attrs.Color||attrs.Coloris||variant.variant_value_1||''),size=String(variant.size||attrs.Taille||attrs.Size||attrs.Pointure||variant.variant_value_2||'');
   const v1=isSizeAxis(axis1)?size:color,v2=axis2?(isSizeAxis(axis2)?size:color):'';
   if(v1&&!colors.includes(v1)&&isColorAxis(axis1))colors.push(v1);if(v1&&!sizes.includes(v1)&&isSizeAxis(axis1))sizes.push(v1);
   if(v2&&!colors.includes(v2)&&isColorAxis(axis2))colors.push(v2);if(v2&&!sizes.includes(v2)&&isSizeAxis(axis2))sizes.push(v2);
   variantMatrixDraft.set(variantMatrixKey(v1,v2),{item_id:variant.id||String(variant._id||''),stock:variant.available_quantity??variant.quantity??0,cost:variant.company_price??variant.cost_price??row.company_price??0,price1:variant.selling_price??0,price2:variant.selling_price_2??variant.selling_price??0,price3:variant.selling_price_3??variant.selling_price_2??variant.selling_price??0,barcode:variant.barcode_id||'',color,size,colorHex:variant.colorHex||variant.color_hex||variantColorHex(color)});
  });
  $('item-name').value=family.name||row.variant_parent_name||row.name||'';
  $('item-has-variants').checked=true;$('item-has-variants').disabled=true;$('item-variant-axis').disabled=true;$('item-variant-axis-2').disabled=true;$('item-variant-values').disabled=true;$('item-variant-values-2').disabled=true;$('item-family-id').value=String(row.variant_group_id);
  $('item-id').value='';$('item-variant-axis').value=axis1;$('item-variant-axis-2').value=axis2;
  $('item-variant-values').value=(isSizeAxis(axis1)?sizes:colors).join(', ');$('item-variant-values-2').value=(axis2?(isSizeAxis(axis2)?sizes:colors):[]).join(', ');
  currentPrintItemIds=variants.map(value=>value.id||String(value._id||'')).filter(Boolean);
  $('item-quantity').value=variants.reduce((sum,value)=>sum+Number(value.available_quantity??value.quantity??0),0);
 }
}$('item-photo').value='';$('remove-photo').checked=false;currentItemPhotos=Array.isArray(row.multi_image)?row.multi_image.slice():Array.isArray(row.image)?row.image.slice():(row.image?[{name:row.image,size:0,cover:'yes'}]:[]);$('item-photo-state').textContent=currentItemPhotos.length?currentItemPhotos.length+' photo(s) enregistrée(s).':'Aucune photo.';$('item-error').textContent='';if(!row.variant_group_id)currentPrintItemIds=[row.id];$('item-print').hidden=false;$('item-print').onclick=()=>requestLabelPrint(currentPrintItemIds,Number($('item-print-copies').value||1));renderVariantMatrix();window.scrollTo({top:$('item-form').offsetTop,behavior:'smooth'});}catch(error){$('item-error').textContent=error.message;$('item-form').hidden=false;}}
async function compressPhoto(file){const bitmap=await createImageBitmap(file),scale=Math.min(1,1000/bitmap.width),canvas=document.createElement('canvas');canvas.width=Math.round(bitmap.width*scale);canvas.height=Math.round(bitmap.height*scale);canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.82));if(!blob)throw new Error('Compression de la photo impossible.');const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=reject;reader.readAsDataURL(blob);});return {name:'samarina-'+Date.now()+'.jpg',size:blob.size,cover:'yes',data};}
function splitList(value){return String(value||'').split(',').map(v=>v.trim()).filter(Boolean);}
function generatedBarcode(used){for(let i=0;i<1000;i++){const value=String(1000000+Math.floor(Math.random()*9000000));if(!used.has(value)){used.add(value);return value;}}throw Error('Impossible de générer un code-barres unique.');}

let variantMatrixDraft=new Map();
function variantMatrixKey(color,size){return String(color||'').trim().toLocaleLowerCase('fr')+'|'+String(size||'').trim().toLocaleLowerCase('fr');}
function renderVariantMatrix(){
 const host=$('item-variant-matrix');if(!host)return;
 const enabled=$('item-has-variants').checked,axis1=$('item-variant-axis').value.trim(),axis2=$('item-variant-axis-2').value.trim();
 const values1=splitList($('item-variant-values').value),values2=splitList($('item-variant-values-2').value);
 host.replaceChildren();host.hidden=!enabled;
 if(!enabled)return;
 if(!axis1||!values1.length){host.textContent='Saisissez le premier axe et ses valeurs pour générer la matrice.';return;}
 if(axis2&&!values2.length){host.textContent='Saisissez les valeurs du deuxième axe ou effacez son nom pour une seule dimension.';return;}if(!axis2&&values2.length){host.textContent='Indiquez le nom du deuxième axe.';return;}
 const combinations=axis2?values1.flatMap(v1=>values2.map(v2=>({v1,v2}))):values1.map(v1=>({v1,v2:''}));
 if(combinations.length>500){host.textContent='Limite : 500 combinaisons par famille.';return;}
 const table=document.createElement('table');table.className='variant-matrix-table';
 const thead=document.createElement('thead'),header=document.createElement('tr');
 [axis1,axis2||'Variante','Stock','Coût achat','Tarif 1','Tarif 2','Tarif 3','Code-barres'].forEach(label=>{const th=document.createElement('th');th.textContent=label;header.append(th);});thead.append(header);table.append(thead);
 const tbody=document.createElement('tbody'),used=new Set();
 combinations.forEach(({v1,v2})=>{
  const key=variantMatrixKey(v1,v2),draft=variantMatrixDraft.get(key)||{};
  const tr=document.createElement('tr');tr.dataset.variantKey=key;tr.dataset.value1=v1;tr.dataset.value2=v2;
  [v1,v2||'—'].forEach(value=>{const td=document.createElement('td');td.textContent=value;tr.append(td);});
  const fields=[['stock','number',draft.stock??$('item-quantity').value??'0'],['cost','number',draft.cost??buildItemPayload().company_price??'0'],['price1','number',draft.price1??$('item-price').value??'0'],['price2','number',draft.price2??$('item-price-2').value??$('item-price').value??'0'],['price3','number',draft.price3??$('item-price-3').value??$('item-price-2').value??$('item-price').value??'0'],['barcode','text',draft.barcode||generatedBarcode(used)]];
  fields.forEach(([name,type,value])=>{const td=document.createElement('td'),input=document.createElement('input');input.type=type;input.dataset.variantField=name;input.inputMode=type==='number'?'decimal':'text';if(type==='number'){input.min='0';input.step='any';}input.value=String(value);input.setAttribute('aria-label',name+' · '+v1+(v2?' / '+v2:''));input.addEventListener('input',()=>{const next=variantMatrixDraft.get(key)||{};next[name]=input.value;variantMatrixDraft.set(key,next);});td.append(input);tr.append(td);});
  tbody.append(tr);
 });
 table.append(tbody);host.append(table);
}
function readVariantMatrixPayload(base){
 const axis1=$('item-variant-axis').value.trim(),axis2=$('item-variant-axis-2').value.trim(),rows=[...$('item-variant-matrix').querySelectorAll('tbody tr')];
 if(!rows.length)throw new Error('Générez au moins une combinaison de variante.');
 const colors=[],sizes=[],items=[];
 for(const row of rows){
  const v1=row.dataset.value1||'',v2=row.dataset.value2||'',fields={};
  row.querySelectorAll('[data-variant-field]').forEach(input=>fields[input.dataset.variantField]=input.value);
  const isColorAxis=value=>/couleur|color|colour|coloris|teinte|shade/i.test(String(value||'')),isSizeAxis=value=>/taille|size|pointure|dimension/i.test(String(value||''));
  const isColor1=isColorAxis(axis1),isColor2=isColorAxis(axis2),isSize1=isSizeAxis(axis1),isSize2=isSizeAxis(axis2);
  const color=isColor1?v1:isColor2?v2:'',size=isSize1?v1:isSize2?v2:'',value1=isSize1?size:isColor1?color:v1,value2=axis2?(isSize2?size:isColor2?color:v2):'';
  if(color&&!colors.some(x=>x.name.toLowerCase()===color.toLowerCase()))colors.push({name:color,colorHex:variantColorHex(color)});
  if(size&&!sizes.some(x=>x.toLowerCase()===size.toLowerCase()))sizes.push(size);
  const variantValue=[v1,v2].filter(Boolean).join(' / '),attrs={};
  if(axis1)attrs[axis1]=v1;if(axis2)attrs[axis2]=v2;
  if(color)attrs.Couleur=color;if(size)attrs.Taille=size;
  const stock=Math.max(0,Number(fields.stock)||0),cost=Number(fields.cost),price=Number(fields.price1),price2=Number(fields.price2),price3=Number(fields.price3),barcode=String(fields.barcode||'').trim();
  if(!barcode)throw new Error('Chaque variante doit avoir un code-barres.');
  if(!Number.isFinite(cost)||cost<0||!Number.isFinite(price)||price<0||!Number.isFinite(price2)||price2<0||!Number.isFinite(price3)||price3<0)throw new Error('Vérifiez le coût d’achat et les trois tarifs de chaque variante.');
  const draft=variantMatrixDraft.get(row.dataset.variantKey)||{};
  const canonicalColor=color||draft.color||'',canonicalSize=size||draft.size||'';
  items.push({...base,item_id:draft.item_id||undefined,name:base.name+' / '+variantValue,label:variantValue,color:canonicalColor,size:canonicalSize,colorHex:draft.colorHex||variantColorHex(canonicalColor),attributes:{...attrs,...(canonicalColor?{Couleur:canonicalColor}:{}),...(canonicalSize?{Taille:canonicalSize}:{})},variant_axis:[axis1,axis2].filter(Boolean).join(' / '),variant_axis_1:axis1,variant_axis_2:axis2||'',variant_value:variantValue,variant_value_1:canonicalColor||(!axis2&&!isSize1?v1:''),variant_value_2:canonicalSize||(axis2&&!isColor2?v2:(!axis2&&isSize1?v1:'')),variant_attributes:attrs,barcode_id:barcode,sku_id:'',gtin:'',plu_code:'',barcodes:[],company_price:cost,cost_price:cost,purchase_cost_dzd:cost,purchase_cost_manual_override:true,selling_price:price,selling_price_2:price2,selling_price_3:price3,available_quantity:base.inventory?stock:0,quantity:base.inventory?stock:0,qty:base.inventory?stock:0,track_inventory:base.inventory,buyingPrice:cost,sellingPrice:price});
 }
 return {axis:[axis1,axis2].filter(Boolean).join(' / '),axis1,axis2,colors,sizes,items};
}
function variantColorHex(name){
 const key=String(name||'').trim().toLowerCase();
 const map={'noir':'#000000','black':'#000000','blanc':'#FFFFFF','white':'#FFFFFF','rouge':'#E53935','red':'#E53935','bleu':'#2563EB','blue':'#2563EB','vert':'#16A34A','green':'#16A34A','jaune':'#FACC15','yellow':'#FACC15','rose':'#EC4899','pink':'#EC4899','beige':'#D8C3A5','marron':'#8B5E3C','brown':'#8B5E3C','gris':'#9CA3AF','grey':'#9CA3AF','gray':'#9CA3AF','orange':'#F97316','violet':'#8B5CF6','purple':'#8B5CF6'};
 if(/^#[0-9a-f]{6}$/i.test(key))return key.toUpperCase();
 return map[key]||'#94A3B8';
}

function buildItemPayload(){const price=Number($('item-price').value),eurRaw=$('item-cost-eur').value,eur=Number(eurRaw),rate=Number($('item-exchange-rate').value)||280,extra=Math.max(0,Number($('item-extra-cost').value)||0),base=eurRaw===''?null:Math.round(eur*rate*100)/100,computed=base===null?null:base+extra,entered=$('item-cost').value===''?computed:Number($('item-cost').value),cost=Number.isFinite(entered)?entered:0,price2=$('item-price-2').value===''?price:Number($('item-price-2').value),price3=$('item-price-3').value===''?price2:Number($('item-price-3').value);return {name:$('item-name').value.trim(),selling_price:price,selling_price_2:price2,selling_price_3:price3,company_price:cost,purchase_price_eur:base===null?undefined:eur,purchase_exchange_rate:base===null?undefined:rate,purchase_extra_cost_dzd:base===null?undefined:extra,purchase_base_dzd:base,purchase_vat_dzd:base===null?undefined:extra,purchase_cost_dzd:base===null&&$('item-cost').value===''?undefined:cost,purchase_cost_manual_override:computed!==null&&Math.abs(cost-computed)>.009,mrp_price:0,reorder_point:$('item-reorder').value===''?undefined:Number($('item-reorder').value),unit:$('item-unit').value.trim()||'qty',unit_id:'',purchase_unit:$('item-purchase-unit').value.trim(),conversion_factor:$('item-pack-size').value===''?undefined:Number($('item-pack-size').value),position:Number($('item-position').value)||0,inventory:$('item-track-stock').checked,track_inventory:$('item-track-stock').checked,available_quantity:Math.max(0,Number($('item-quantity').value)||0),negative_stock:$('item-negative-stock').checked,open_price:$('item-open-price').checked,item_weight_machine_based:$('item-weight').checked,sku_id:$('item-sku').value.trim(),plu_code:$('item-plu').value.trim(),barcode_id:$('item-barcode').value.trim(),gtin:$('item-gtin').value.trim(),barcodes:splitList($('item-alt-barcodes').value),category_id:$('item-category-id').value.trim(),category_name:$('item-category-name').value.trim(),brand:$('item-brand').value.trim(),brand_abbreviation:$('item-brand-abbr').value.trim().toLowerCase(),article_type:$('item-type').value.trim(),model_reference:$('item-reference').value.trim(),reference_date:$('item-reference-date').value.trim(),tags:splitList($('item-tags').value),tax_id:$('item-tax-id').value.trim(),tax_name:$('item-tax-name').value.trim(),tax:Number($('item-tax-rate').value)||0,tax_type:$('item-tax-type').value,hsn_code:$('item-hsn').value.trim(),hsn_description:$('item-hsn-description').value.trim(),items_mfg_date:$('item-mfg').value||undefined,items_expiry_date:$('item-expiry').value||undefined,description:$('item-description').value.trim(),item_kind:'product',service_unit:'fixed',discount_amount:0,discount_percentage:0,channel_off:[],cover_image:'item.svg',image:currentItemPhotos.slice()};}
async function saveItem(event){event.preventDefault();if(!$('item-family-id').value)syncMobileItemName();const id=$('item-id').value;$('item-error').textContent='';try{let payload=buildItemPayload();const files=Array.from($('item-photo').files||[]);if($('remove-photo').checked)currentItemPhotos=[];if(files.length){const uploads=await Promise.all(files.map(compressPhoto)),response=await request('/items/photo',{method:'POST',body:JSON.stringify({items_image:uploads.map((photo,index)=>Object.assign({},photo,{cover:currentItemPhotos.length||index?'no':'yes'}))})}),newPhotos=Array.isArray(response.data)?response.data:response.data?.data||[];if(!newPhotos.length)throw Error('Les photos n’ont pas été enregistrées.');currentItemPhotos=$('remove-photo').checked?newPhotos:currentItemPhotos.concat(newPhotos); }payload.image=currentItemPhotos.map((photo,index)=>({name:photo.name,size:Number(photo.size)||0,cover:photo.cover==='yes'||(!currentItemPhotos.some(p=>p.cover==='yes')&&index===0)?'yes':'no'}));payload.cover_image=payload.image.find(photo=>photo.cover==='yes')?.name||'item.svg';let savedResult,ids=[];const familyId=$('item-family-id').value,isFamily=$('item-has-variants').checked;if(isFamily){const matrix=readVariantMatrixPayload(payload);if(familyId){await request('/items/family/'+encodeURIComponent(familyId),{method:'PUT',body:JSON.stringify({variants:matrix.items,colors:matrix.colors,sizes:matrix.sizes,base:payload})});const refreshed=await request('/items/family?group_id='+encodeURIComponent(familyId));ids=(refreshed.variants||[]).map(row=>row.id||String(row._id||'' )).filter(Boolean);}else{const family={variant_axis:matrix.axis,variant_axis_1:matrix.axis1,variant_axis_2:matrix.axis2,variant_parent_name:payload.name,colors:matrix.colors,sizes:matrix.sizes,items:matrix.items};savedResult=await request('/items/createFamily',{method:'POST',body:JSON.stringify(family)});ids=savedResult.data?.created||[];$('item-family-id').value=savedResult.data?.variant_group_id||'';if($('item-family-id').value){$('item-has-variants').disabled=true;$('item-variant-axis').disabled=true;$('item-variant-axis-2').disabled=true;$('item-variant-values').disabled=true;$('item-variant-values-2').disabled=true;}}}else if(id){savedResult=await request('/items/'+encodeURIComponent(id)+'/details',{method:'PUT',body:JSON.stringify(payload)});ids=[id];}else{savedResult=await request('/items',{method:'POST',body:JSON.stringify(payload)});const newId=savedResult.id||savedResult.data?.id||savedResult.data?._id;ids=newId?[newId]:[];}if(!ids.length)throw Error('SamarinaPOS n’a pas retourné l’identifiant de l’article enregistré.');currentPrintItemIds=ids;$('item-id').value=ids[0];$('item-form').hidden=false;$('item-print').hidden=false;$('item-print').onclick=()=>requestLabelPrint(currentPrintItemIds,Number($('item-print-copies').value||1));$('item-photo-state').textContent=currentItemPhotos.length+' photo(s) enregistrée(s).';showToast(familyId?'Matrice de variantes mise à jour':id?'Article modifié':isFamily?'Famille d’articles créée':'Article créé');await loadCatalogue($('manage-search').value,$('manage-results'),true);}catch(error){$('item-error').textContent=error.message;}}
async function saveQuickExpense(event){event.preventDefault();const amount=Number($('expense-amount').value),category=$('expense-category').value,description=$('expense-description').value.trim()||('Dépense mobile · '+category),paymentSource=$('expense-source').value;$('expense-status').textContent='Enregistrement…';try{let receiptPhoto='';const file=$('expense-receipt').files[0];if(file){$('expense-photo-state').textContent='Compression du reçu…';const compressed=await compressPhoto(file),upload=await request('/items/photo',{method:'POST',body:JSON.stringify({items_image:[compressed]})}),rows=Array.isArray(upload.data)?upload.data:upload.data?.data||[];if(!rows[0]?.name)throw Error('Photo du reçu non enregistrée.');receiptPhoto=rows[0].name;}$('expense-photo-state').textContent=receiptPhoto?'Reçu ajouté.':'';await request('/expenses/quick',{method:'POST',body:JSON.stringify({amount,category,description,paymentSource,receiptPhoto})});$('quick-expense-form').reset();$('expense-status').textContent=paymentSource==='personal'?'Avance personnelle enregistrée, hors caisse.':'Dépense débitée de la caisse et ajoutée à la clôture.';showToast('Dépense enregistrée');}catch(error){$('expense-status').textContent=error.message;}}
async function requestLabelPrint(itemIds,copies){const ids=Array.isArray(itemIds)?itemIds:[itemIds];try{let count=0;for(const itemId of ids){if(!itemId)continue;await request('/print-jobs',{method:'POST',body:JSON.stringify({itemId,copies:Number(copies)||1})});count++;}showToast(count+' demande(s) d’impression envoyée(s) au PC.');}catch(error){showToast(error.message);}}
async function pushBasketToPc(options){const opts=options||{},lines=basket.map(row=>({itemId:row.itemId,quantity:Math.max(0,Number(row.quantity||0)-Number(row.sentQuantity||0))})).filter(row=>row.quantity>0);if(!lines.length){if(!opts.silent)showToast('Aucun nouvel article à envoyer.');return;}const button=$('push-basket-pc');button.disabled=true;$('push-basket-status').textContent='Envoi vers le PC…';try{const result=await request('/basket/push',{method:'POST',body:JSON.stringify({lines})});const sent=new Map(lines.map(row=>[row.itemId,row.quantity]));basket.forEach(row=>{const n=sent.get(row.itemId)||0;row.sentQuantity=Math.min(row.quantity,Number(row.sentQuantity||0)+n);});saveBasket();$('push-basket-status').textContent=result.message||'Articles envoyés. Le PC les ajoute à la vente active.';if(!opts.silent)showToast(result.message||'Panier envoyé au PC');}catch(error){$('push-basket-status').textContent=error.message;if(!opts.silent)showToast(error.message);}finally{button.disabled=false;}}

const selectedLabels=new Map();
let activeCabin=1,cabinRefreshTimer=null,labelRefreshTimer=null;
function renderLabelSelection(){
  $('label-selected-count').textContent=selectedLabels.size+' article(s) sélectionné(s)';
  $('label-print-selected').disabled=!selectedLabels.size;
}
function renderLabelRows(rows){
  const host=$('label-results');host.replaceChildren();host.className='results'+(!rows.length?' empty':'');
  if(!rows.length){host.textContent='Aucun article trouvé.';return;}
  rows.forEach(row=>{
    const card=document.createElement('article');card.className='product label-product';
    if(row.image){const img=document.createElement('img');img.className='product-photo';img.src=row.image.startsWith('http')?row.image:(location.origin+(row.image.startsWith('/')?'':'/uploads/')+row.image);img.alt=row.name;card.append(img);}
    const body=document.createElement('div');body.className='product-body';
    const name=document.createElement('strong');name.textContent=row.name;
    const meta=document.createElement('small');meta.textContent=(row.barcode||row.sku||'Sans code')+' · Stock '+Number(row.quantity||0);
    const pick=document.createElement('button');pick.className=selectedLabels.has(row.id)?'primary':'secondary';pick.type='button';pick.textContent=selectedLabels.has(row.id)?'✓ Sélectionné':'Sélectionner';
    pick.onclick=()=>{if(selectedLabels.has(row.id))selectedLabels.delete(row.id);else selectedLabels.set(row.id,row);renderLabelRows(rows);renderLabelSelection();};
    body.append(name,meta,pick);card.append(body);host.append(card);
  });
}
async function searchLabelItems(query){
  $('label-results').textContent='Recherche…';
  try{const rows=await loadCatalogue(query,$('catalogue-results'),false);renderLabelRows(rows);}
  catch(error){$('label-results').textContent=error.message;}
}
async function addLabelByCode(code){
  const value=String(code||'').trim();if(!value)return;
  try{const rows=await loadCatalogue(value,$('catalogue-results'),false);const row=rows.find(x=>[x.barcode,x.sku].some(v=>String(v||'').trim().toLowerCase()===value.toLowerCase()));
    if(!row)throw new Error('Aucun article ne correspond exactement à ce code.');
    selectedLabels.set(row.id,row);renderLabelRows([row]);renderLabelSelection();showToast('Article ajouté aux étiquettes : '+row.name);
  }catch(error){showToast(error.message);}
}
async function printSelectedLabels(){
  const button=$('label-print-selected');button.disabled=true;
  try{const copies=Math.max(1,Math.min(999,Number($('label-copies').value)||1));
    let sent=0;for(const row of [...selectedLabels.values()]){await request('/print-jobs',{method:'POST',body:JSON.stringify({itemId:row.id,copies})});selectedLabels.delete(row.id);sent++;renderLabelSelection();}
    showToast(sent+' demande(s) envoyée(s) au PC.');await loadLabelQueue();
  }catch(error){showToast(error.message);}
  finally{button.disabled=!selectedLabels.size;}
}
async function loadLabelQueue(){
  const host=$('label-queue');try{const data=await request('/print-jobs/status');host.replaceChildren();const title=document.createElement('b');title.textContent='File d’impression';host.append(title);
    const rows=data.rows||[];if(!rows.length){const p=document.createElement('p');p.textContent='Aucune demande récente.';host.append(p);return;}
    rows.forEach(row=>{const line=document.createElement('div');line.className='queue-status-row';const label=document.createElement('span');label.textContent=row.name||'Article';const status=document.createElement('b');status.textContent=({pending:'En attente',processing:'En cours',printed:'Imprimé',failed:'Échec'}[row.state]||row.state);line.append(label,status);host.append(line);});
  }catch(error){host.textContent='File indisponible : '+error.message;}
}
function renderCabins(rows){
  const host=$('cabin-grid');host.replaceChildren();
  for(let n=1;n<=4;n++){
    const cabin=rows.find(x=>Number(x.cabinId)===n)||{cabinId:n,items:[]},items=Array.isArray(cabin.items)?cabin.items:[];
    const card=document.createElement('article');card.className='cabin-card'+(items.length?' occupied':'');
    const head=document.createElement('div');head.className='cabin-head';
    const title=document.createElement('b');title.textContent='Cabine '+n;
    const status=document.createElement('span');status.className='cabin-state';status.textContent=items.length?items.length+' article(s)':'Libre';
    head.append(title,status);card.append(head);
    const list=document.createElement('div');list.className='cabin-items';
    if(!items.length){const p=document.createElement('p');p.textContent='Prête à accueillir';list.append(p);}
    items.forEach(item=>{
      const line=document.createElement('div');line.className='cabin-item';
      const name=document.createElement('span');name.textContent=item.name+(item.variant?' · '+item.variant:'');
      const actions=document.createElement('div');
      [['Vendu sur PC','sold'],['Refusé','rejected'],['Déplacer','move'],['Retirer','remove']].forEach(([label,outcome])=>{const btn=document.createElement('button');btn.type='button';btn.className='mini-action';btn.textContent=label;btn.onclick=()=>outcome==='move'?moveCabinItem(n,item):finishCabinItem(n,item.eventId,outcome);actions.append(btn);});
      line.append(name,actions);list.append(line);
    });
    card.append(list);
    const add=document.createElement('button');add.className='secondary';add.type='button';add.textContent='＋ Ajouter un article';add.onclick=()=>{$('cabin-code').focus();activeCabin=n;showToast('Scanner pour la cabine '+n);};card.append(add);
    host.append(card);
  }
}
async function loadCabins(){
  try{const data=await request('/fitting-rooms');renderCabins(data.cabins||[]);$('cabin-status').textContent='Synchronisé · '+new Date().toLocaleTimeString('fr-DZ');}
  catch(error){$('cabin-status').textContent='Synchronisation indisponible : '+error.message;}
}
async function addCabinByCode(code){
  const value=String(code||'').trim();if(!value)return;
  try{const rows=await loadCatalogue(value,$('catalogue-results'),false);const row=rows.find(x=>[x.barcode,x.sku].some(v=>String(v||'').trim().toLowerCase()===value.toLowerCase()));
    if(!row)throw new Error('Article introuvable.');await request('/fitting-rooms/events',{method:'POST',body:JSON.stringify({eventId:'mob-'+crypto.randomUUID(),cabinId:activeCabin,eventType:'cabin_add',itemId:row.id,sku:row.barcode||row.sku||row.id,name:row.name,variant:row.variantValue||'',timestamp:new Date().toISOString()})});
    $('cabin-code').value='';await loadCabins();showToast(row.name+' ajouté à la cabine '+activeCabin);
  }catch(error){$('cabin-status').textContent=error.message;showToast(error.message);}
}
async function finishCabinItem(cabinId,eventId,outcome){
  let rejectReason='';if(outcome==='rejected'){rejectReason=window.prompt('Motif du refus (facultatif) :','')||'';}
  try{await request('/fitting-rooms/events',{method:'POST',body:JSON.stringify({eventId:'mob-'+crypto.randomUUID(),cabinId,eventType:'cabin_'+outcome,sourceEventId:eventId,rejectReason,timestamp:new Date().toISOString()})});await loadCabins();}
  catch(error){showToast(error.message);}
}
async function moveCabinItem(fromCabin,item){
 const target=Number(window.prompt('Déplacer vers la cabine (1 à 4) :',String(fromCabin===4?1:fromCabin+1)));
 if(!Number.isInteger(target)||target<1||target>4||target===fromCabin)return;
 try{await request('/fitting-rooms/events',{method:'POST',body:JSON.stringify({eventId:'mob-'+crypto.randomUUID(),cabinId:fromCabin,eventType:'cabin_remove',sourceEventId:item.eventId,timestamp:new Date().toISOString()})});await request('/fitting-rooms/events',{method:'POST',body:JSON.stringify({eventId:'mob-'+crypto.randomUUID(),cabinId:target,eventType:'cabin_add',itemId:item.itemId,timestamp:new Date().toISOString()})});activeCabin=target;await loadCabins();}
 catch(error){showToast(error.message);}
}
function closureRange(){
 const now=new Date(),today=localDateKey(now),mode=$('closure-period').value;let start=today,end=today;
 if(mode==='yesterday'){const d=new Date(now);d.setDate(d.getDate()-1);start=end=localDateKey(d);}
 else if(mode==='7'||mode==='30'){const d=new Date(now);d.setDate(d.getDate()-Number(mode)+1);start=localDateKey(d);}
 else if(mode==='month')start=localDateKey(new Date(now.getFullYear(),now.getMonth(),1));
 else if(mode==='custom'){start=$('closure-start').value;end=$('closure-end').value;}
 return {start,end};
}
async function loadClosure(){
 const host=$('closure-metrics');host.replaceChildren();$('closure-error').textContent='';
 const range=closureRange();if(!range.start||!range.end){$('closure-error').textContent='Sélectionnez les deux dates.';return;}
 try{
  const data=await request('/reports?starting_date='+encodeURIComponent(range.start)+'&ending_date='+encodeURIComponent(range.end)),r=data.data||data;
  const metric=(label,value,count=false)=>{
   const card=document.createElement('div');card.className='metric';
   const caption=document.createElement('small');caption.textContent=label;
   const amount=document.createElement('b');amount.textContent=value===null||value===undefined?'Données incomplètes':count?String(value):money(value);
   card.append(caption,amount);host.append(card);
  };
  metric('Ventes brutes',r.gross_sales_total);metric('Remises',r.discount_total);metric('Ventes nettes',r.sales_total);
  metric('Coût des articles',r.cost_of_goods_total);metric('Espèces attendues',r.cash_expected);
  metric('Espèces ventes',r.sales_cash_total);metric('Différences modifications',r.sale_edit_cash_difference_total);
  metric('Recouvrements dettes · cash',r.credit_cash_collections_total);metric('Versements · cash',r.versement_cash_collected_total);
  metric('Dépenses',r.expenses_total);metric('Acomptes employés',r.salary_advances_total);metric('Primes',r.salary_primes_total);
  metric('Solde ouverture caisse',r.cash_opening_balance);metric('Autres mouvements caisse',r.cash_other_movements_net_outflow);
  metric('Tickets comptabilisés',r.sales_count,true);metric('ZR COD · hors ventes',r.delivery_cod_sales_total);
  const pay=$('closure-payments');pay.replaceChildren();
  const sections=[['Paiements ventes',r.payment_details||[]],['Recouvrements clients',r.debt_payment_details||[]],['Versements',r.versement_payment_details||[]]];
  sections.forEach(([title,rows])=>{const block=document.createElement('div'),heading=document.createElement('b');heading.textContent=title;block.append(heading);
   if(!rows.length){const p=document.createElement('p');p.textContent='Aucun mouvement';block.append(p);}
   rows.forEach(p=>{const line=document.createElement('div');line.className='daily-card-head';const a=document.createElement('span'),b=document.createElement('strong');a.textContent=p.payment_mode||'Autre';b.textContent=money(p.sale_payment??p.amount??0);line.append(a,b);block.append(line);});pay.append(block);});
  const moves=$('closure-movements');moves.replaceChildren();
  [['Dépenses caisse',r.expenses_total],['Salaires',r.salary_payments_total],['Acomptes',r.salary_advances_total],['Primes',r.salary_primes_total],['Encaissements dettes',r.debt_payment_total],['Versements',r.versement_payment_total],['Remboursements espèces',r.cash_refunds_total],['Différence de modifications',r.sale_edit_cash_difference_total]].forEach(([label,value])=>{const line=document.createElement('div');line.className='daily-card-head';const a=document.createElement('span'),b=document.createElement('strong');a.textContent=label;b.textContent=value===null||value===undefined?'Données incomplètes':money(value);line.append(a,b);moves.append(line);});
  const warnings=[...(r.cash_data_warnings||[]),...(r.cost_data_warnings||[]),...(r.outstanding_data_warnings||[])];
  $('closure-error').textContent=[r.cash_data_complete===false?'Calcul des espèces incomplet.':'',r.cost_data_complete===false?'COGS incomplet.':'',r.sales_data_complete===false?'Ventes ou remises incomplètes.':'',...warnings].filter(Boolean).join(' ');
 }catch(error){$('closure-error').textContent=error.message;}
}
async function loadTicketHistory(){
 const host=$('ticket-history');host.textContent='Chargement…';
 const start=$('ticket-start').value,end=$('ticket-end').value;
 try{const data=await request('/reports/tickets?starting_date='+encodeURIComponent(start||localDateKey(new Date()))+'&ending_date='+encodeURIComponent(end||start||localDateKey(new Date())));host.replaceChildren();
  const query=$('ticket-search').value.trim().toLowerCase();const rows=(data.rows||[]).filter(row=>!query||String(row.number||'').toLowerCase().includes(query)||String(row.customer||'').toLowerCase().includes(query));if(!rows.length){host.textContent='Aucun ticket sur cette période.';return;}
  rows.forEach(row=>{const card=document.createElement('article');card.className='daily-card';const head=document.createElement('div');head.className='daily-card-head';const label=document.createElement('b');label.textContent='#'+row.number+' · '+row.customer;const total=document.createElement('strong');total.textContent=money(row.total);head.append(label,total);const meta=document.createElement('small');meta.textContent=new Date(row.date).toLocaleString('fr-DZ')+' · '+row.itemCount+' ligne(s)';const open=document.createElement('button');open.className='secondary';open.type='button';open.textContent='Voir ticket';open.onclick=()=>loadTicketHistoryDetail(row.id);card.append(head,meta,open);host.append(card);});
 }catch(error){host.textContent=error.message;}
}
async function loadTicketHistoryDetail(id){
 const host=$('ticket-history-detail');host.hidden=false;host.textContent='Chargement…';
 try{const data=await request('/reports/tickets/'+encodeURIComponent(id)),t=data.ticket||{};host.replaceChildren();const h=document.createElement('h3');h.textContent='Ticket #'+t.number+' · '+money(t.total);host.append(h);
  const p=document.createElement('p');p.textContent=(t.customer||'Client')+' · '+new Date(t.date).toLocaleString('fr-DZ');host.append(p);
  (t.items||[]).forEach(item=>{const line=document.createElement('div');line.className='daily-card-head';const n=document.createElement('span'),v=document.createElement('strong');n.textContent=(item.item_name||item.name||'Article')+' × '+Number(item.quantity||item.item_quantity||1);v.textContent=money(item.total||item.subtotal||item.item_price||item.price||0);line.append(n,v);host.append(line);});
  const payments=document.createElement('p');payments.textContent='Paiements : '+JSON.stringify(t.payments||[]);host.append(payments);
 }catch(error){host.textContent=error.message;}
}

function activate(tab){document.querySelectorAll('.tab').forEach(el=>el.classList.toggle('active',el.dataset.tab===tab));document.querySelectorAll('.page').forEach(el=>{el.classList.toggle('active',el.id==='page-'+tab);if(el.id==='page-'+tab)el.hidden=false;});if(tab!=='labels'&&labelRefreshTimer){clearInterval(labelRefreshTimer);labelRefreshTimer=null;}if(tab!=='cabins'&&cabinRefreshTimer){clearInterval(cabinRefreshTimer);cabinRefreshTimer=null;}if(tab==='dashboard')loadDashboard();if(tab==='owner')loadOwnerSettings();if(tab==='labels'){searchLabelItems($('label-search').value);loadLabelQueue();if(labelRefreshTimer)clearInterval(labelRefreshTimer);labelRefreshTimer=setInterval(()=>{if(!document.hidden&&document.getElementById('page-labels').classList.contains('active'))loadLabelQueue();},5000);}if(tab==='cabins'){loadCabins();if(cabinRefreshTimer)clearInterval(cabinRefreshTimer);cabinRefreshTimer=setInterval(()=>{if(!document.hidden&&document.getElementById('page-cabins').classList.contains('active'))loadCabins();},5000);}if(tab==='closure')loadClosure();if(tab==='tickets')loadTicketHistory();if(tab==='scanner'){const active=document.querySelector('.tab.active');openCamera(active?.dataset.scanTarget||'catalogue');}}
function dashboardMoney(n){return money(n);}
function localDateKey(date){return date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');}
function reportDateRange(){const now=new Date(),today=localDateKey(now),mode=$('report-period').value;let start=today,end=today;if(mode==='yesterday'){const d=new Date(now);d.setDate(d.getDate()-1);start=end=localDateKey(d);}else if(mode==='7'||mode==='30'){const d=new Date(now);d.setDate(d.getDate()-(Number(mode)-1));start=localDateKey(d);}else if(mode==='month'){start=localDateKey(new Date(now.getFullYear(),now.getMonth(),1));}else if(mode==='custom'){start=$('report-start').value;end=$('report-end').value;}return {start,end};}
function appendMetric(host,label,value,isCount){const card=document.createElement('article');card.className='metric';const small=document.createElement('small'),b=document.createElement('b');small.textContent=label;b.textContent=isCount?String(value||0):money(value);card.append(small,b);host.append(card);}
async function loadDashboard(){
 const host=$('dashboard-cards');host.replaceChildren();$('dashboard-error').textContent='';
 const range=reportDateRange();if(!range.start||!range.end){$('dashboard-error').textContent='Choisissez les deux dates de la période.';return;}
 try{
  const query='starting_date='+encodeURIComponent(range.start)+'&ending_date='+encodeURIComponent(range.end);
  const response=await request('/reports?'+query),report=response.data||response;
  let purchaseRows=[];try{const p=await request('/reports/purchases?'+query);purchaseRows=p.data||p.rows||[];}catch(_){}
  const purchasesReceived=purchaseRows.reduce((n,row)=>n+Number(row.receiving_payment_received||0),0);
  const purchasesOpen=purchaseRows.reduce((n,row)=>n+Number(row.receiving_payment_open||0),0);
  appendMetric(host,'Ventes brutes',report.gross_sales_total);
  appendMetric(host,'Ventes nettes',report.sales_total);
  appendMetric(host,'Remises',report.discount_total);
  appendMetric(host,'Bénéfice net',report.net_profit_total);
  appendMetric(host,'Espèces attendues',report.cash_expected);
  appendMetric(host,'Espèces ventes',report.sales_cash_total);
  appendMetric(host,'Encaissements dettes',report.credit_cash_collections_total);
  appendMetric(host,'Versements encaissés',report.versement_cash_collected_total);
  appendMetric(host,'Crédits à recevoir',report.outstanding_amount);
  appendMetric(host,'Dépenses caisse',report.expenses_total);
  appendMetric(host,'Coût des articles',report.cost_of_goods_total);
  appendMetric(host,'Ventes',report.sales_count,true);
  appendMetric(host,'ZR COD · hors ventes',report.delivery_cod_sales_total);
  appendMetric(host,'Achats reçus',purchasesReceived);
  appendMetric(host,'Achats ouverts',purchasesOpen);
  renderReportPayments(report);renderTopItems(report.product_details||[]);await loadReportTickets(range);
  const warnings=[...(report.cash_data_warnings||[]),...(report.cost_data_warnings||[]),...(report.outstanding_data_warnings||[])];
  if(report.cash_data_complete===false||report.cost_data_complete===false||report.sales_data_complete===false||report.outstanding_data_complete===false)
   $('dashboard-error').textContent='Attention : certaines données du rapport sont incomplètes. '+warnings.join(' ');
 }catch(error){$('dashboard-error').textContent=error.message;}
}
function renderReportPayments(report){const host=$('report-payment-breakdown');host.replaceChildren();const sections=[['Paiements des ventes',report.payment_details||[]],['Recouvrements clients',report.debt_payment_details||[]],['Versements',report.versement_payment_details||[]]];sections.forEach(([title,rows])=>{const block=document.createElement('div'),heading=document.createElement('b');heading.textContent=title;block.append(heading);if(!rows.length){const p=document.createElement('p');p.textContent='Aucun mouvement';block.append(p);}rows.forEach(row=>{const line=document.createElement('div');line.className='daily-card-head';const label=document.createElement('span'),value=document.createElement('strong');label.textContent=row.payment_mode||'Autre';value.textContent=money(row.sale_payment??row.amount);line.append(label,value);block.append(line);});host.append(block);});}
function renderTopItems(rows){const host=$('report-top-items');host.replaceChildren();rows.slice().sort((a,b)=>Number(b.product_qty||0)-Number(a.product_qty||0)).slice(0,15).forEach(row=>{const line=document.createElement('div');line.className='daily-card-head';const label=document.createElement('span'),value=document.createElement('strong');label.textContent=(row.product_name||'Article')+' · '+Number(row.product_qty||0)+' unité(s)';value.textContent=money(row.product_total);line.append(label,value);host.append(line);});if(!host.children.length)host.textContent='Aucun article vendu sur cette période.';}
async function loadReportTickets(range){const host=$('report-tickets');host.textContent='Chargement…';$('ticket-details').hidden=true;try{const data=await request('/reports/tickets?starting_date='+encodeURIComponent(range.start)+'&ending_date='+encodeURIComponent(range.end)),rows=data.rows||[];host.replaceChildren();if(!rows.length){host.textContent='Aucun ticket sur cette période.';return;}rows.forEach(row=>{const card=document.createElement('article');card.className='daily-card';const head=document.createElement('div');head.className='daily-card-head';const label=document.createElement('b'),total=document.createElement('strong');label.textContent='#'+row.number+' · '+row.customer;total.textContent=money(row.total);const button=document.createElement('button');button.className='secondary';button.type='button';button.textContent='Détail ticket';button.onclick=()=>loadTicketDetail(row.id);card.append(head,label,total,button);host.append(card);});}catch(error){host.textContent=error.message;}}
async function loadTicketDetail(id){const host=$('ticket-details');host.hidden=false;host.textContent='Chargement du ticket…';try{const data=await request('/reports/tickets/'+encodeURIComponent(id)),ticket=data.ticket||{},items=ticket.items||[];host.replaceChildren();const title=document.createElement('h3');title.textContent='Ticket #'+ticket.number+' · '+money(ticket.total);host.append(title);const customer=document.createElement('p');customer.textContent=ticket.customer+' · '+new Date(ticket.date).toLocaleString('fr-DZ');host.append(customer);items.forEach(item=>{const line=document.createElement('div');line.className='daily-card-head';const name=document.createElement('span'),amount=document.createElement('strong');name.textContent=(item.item_name||item.name||'Article')+' × '+Number(item.quantity||item.item_quantity||1);amount.textContent=money(Number(item.total||item.subtotal||item.item_price||item.price||0));line.append(name,amount);host.append(line);});const close=document.createElement('button');close.className='secondary';close.textContent='Fermer le détail';close.onclick=()=>{host.hidden=true;};host.append(close);}catch(error){host.textContent=error.message;}}

async function loadOwnerSettings(){try{const data=await request('/owner/settings');$('owner-phone').value=data.ownerPhone||'';$('auto-z').checked=data.autoZReport===true;}catch(error){$('owner-status').textContent=error.message;}}
async function saveOwnerSettings(event){event.preventDefault();try{await request('/owner/settings',{method:'PUT',body:JSON.stringify({ownerPhone:$('owner-phone').value.trim(),autoZReport:$('auto-z').checked})});$('owner-status').textContent='Paramètres enregistrés.';}catch(error){$('owner-status').textContent=error.message;}}
async function sendZ(){try{const result=await request('/owner/z-report',{method:'POST',body:'{}'});$('owner-status').textContent=result.message||'Rapport envoyé.';}catch(error){$('owner-status').textContent=error.message;}}
async function openCamera(target){
 scanTarget=target||'basket';
 if(cameraStream||zxingControls)closeCamera();
 const id=++cameraRequestId;
 $('camera').hidden=false;$('retry-camera').hidden=true;$('video').hidden=true;$('camera-torch').hidden=true;
 $('camera-status').textContent='Préparation de la caméra…';torchOn=false;
 if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia){
  $('camera-status').textContent='Safari exige une connexion HTTPS pour autoriser la caméra. Ouvrez le lien HTTPS du QR de jumelage ou utilisez la saisie manuelle.';
  return;
 }
 const startZxing=async()=>{
  if(!window.ZXingBrowser?.BrowserMultiFormatReader)throw new Error('Le moteur de lecture n’a pas été chargé. Rechargez la page avec une connexion Internet.');
  const reader=new ZXingBrowser.BrowserMultiFormatReader();
  $('video').hidden=false;$('camera-status').textContent='Scanner continu actif · gardez le code dans le cadre.';
  const callback=(result,error)=>{
   if(id!==cameraRequestId||$('camera').hidden)return;
   if(result){const value=typeof result.getText==='function'?result.getText():result.text;if(value)handleDetectedCode(value);}
   if(error&&error.name!=='NotFoundException'&&error.name!=='ChecksumException'&&error.name!=='FormatException'){
    $('camera-status').textContent='Lecture en cours… '+(error.message||'');
   }
  };
  const constraints={audio:false,video:{facingMode:{ideal:cameraFacing},width:{ideal:1280},height:{ideal:720}}};
  if(typeof reader.decodeFromConstraints==='function')zxingControls=await reader.decodeFromConstraints(constraints,$('video'),callback);
  else if(typeof reader.decodeFromVideoDevice==='function')zxingControls=await reader.decodeFromVideoDevice(undefined,$('video'),callback);
  else throw new Error('Version du lecteur incompatible avec Safari.');
  if(id!==cameraRequestId){try{zxingControls?.stop();}catch(_){}zxingControls=null;return;}
  cameraStream=$('video').srcObject;
  const track=cameraStream?.getVideoTracks?.()[0],caps=track?.getCapabilities?track.getCapabilities():{};
  $('camera-torch').hidden=!caps.torch;
 };
 try{
  if(!('BarcodeDetector'in window)){await startZxing();return;}
  try{
   const wanted=['ean_13','ean_8','code_128','code_39','code_93','upc_a','upc_e','itf','codabar','qr_code','data_matrix'];
   const supported=typeof BarcodeDetector.getSupportedFormats==='function'?await BarcodeDetector.getSupportedFormats():wanted;
   const formats=wanted.filter(format=>supported.includes(format));
   if(!formats.length)throw new Error('Formats de codes non pris en charge.');
   const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:cameraFacing},width:{ideal:1280},height:{ideal:720}},audio:false});
   if(id!==cameraRequestId){stream.getTracks().forEach(track=>track.stop());return;}
   cameraStream=stream;$('video').srcObject=stream;$('video').hidden=false;await $('video').play();
   const track=stream.getVideoTracks()[0],caps=track?.getCapabilities?track.getCapabilities():{};
   $('camera-torch').hidden=!caps.torch;detector=new BarcodeDetector({formats});
   $('camera-status').textContent='Scanner continu actif · gardez le code dans le cadre.';scanLoop();return;
  }catch(nativeError){
   detector=null;
   if(id!==cameraRequestId)return;
   if(cameraStream)cameraStream.getTracks().forEach(track=>track.stop());
   cameraStream=null;$('video').srcObject=null;
   await startZxing();return;
  }
 }catch(error){
  if(id!==cameraRequestId)return;
  const n=error?.name;
  $('camera-status').textContent=n==='NotAllowedError'?'Accès caméra refusé. Dans Réglages iPhone → Safari → Appareil photo, autorisez l’accès puis réessayez.':n==='NotFoundError'?'Aucune caméra disponible.':n==='NotReadableError'?'La caméra est utilisée par une autre application.':(error.message||'Impossible d’ouvrir la caméra.');
  $('retry-camera').hidden=false;
 }
}
async function captureBarcodePhoto(file){if(!file)return;const url=URL.createObjectURL(file);let code='';try{if('BarcodeDetector'in window){try{const supported=await BarcodeDetector.getSupportedFormats(),formats=['ean_13','ean_8','code_128','code_39','upc_a','upc_e','qr_code'].filter(x=>supported.includes(x));if(formats.length){const bitmap=await createImageBitmap(file),reader=new BarcodeDetector({formats}),found=await reader.detect(bitmap);bitmap.close();if(found.length)code=found[0].rawValue;}}catch(_){}}if(!code&&window.ZXingBrowser?.BrowserMultiFormatReader){try{const reader=new ZXingBrowser.BrowserMultiFormatReader(),result=await reader.decodeFromImageUrl(url);if(result)code=result.getText();}catch(_){}}}finally{URL.revokeObjectURL(url);}if(code){handleDetectedCode(code);showToast('Code détecté : '+code);}else showToast('Aucun code détecté. Saisissez-le manuellement.');}
async function toggleTorch(){const track=cameraStream&&cameraStream.getVideoTracks()[0];if(!track||!track.applyConstraints)return;try{torchOn=!torchOn;await track.applyConstraints({advanced:[{torch:torchOn}]});$('camera-torch').textContent=torchOn?'Éteindre lampe':'Lampe';}catch(_){torchOn=false;showToast('Lampe non prise en charge par cette caméra.');}}
async function switchCamera(){cameraFacing=cameraFacing==='environment'?'user':'environment';closeCamera();openCamera(scanTarget);}
function handleDetectedCode(value){const code=String(value||'').trim();if(!code)return;const now=Date.now();if(recentScans[code]&&now-recentScans[code]<1800)return;recentScans[code]=now;$('camera-status').textContent='Dernier scan : '+code+' · lecture toujours active';if(scanTarget==='item'){$('item-barcode').value=code;showToast('Code-barres ajouté à la fiche article');return;}if(scanTarget==='labels'){addLabelByCode(code);return;}if(scanTarget==='cabin'){addCabinByCode(code);return;}if(scanTarget==='catalogue'){loadCatalogue(code,$('catalogue-results'),false);return;}addBasketByCode(code,true);}
async function scanLoop(){if($('camera').hidden||!detector)return;if(scanBusy){scanFrame=requestAnimationFrame(scanLoop);return;}scanBusy=true;try{const codes=await detector.detect($('video'));if(codes.length){const values=[...new Set(codes.map(item=>String(item.rawValue||'').trim()).filter(Boolean))];values.forEach(handleDetectedCode);}}catch(_){}finally{scanBusy=false;}if(!$('camera').hidden&&detector)scanFrame=requestAnimationFrame(scanLoop);}
function closeCamera(){cameraRequestId++;scanBusy=false;cancelAnimationFrame(scanFrame);if(zxingControls){try{zxingControls.stop();}catch(_){}zxingControls=null;}if(cameraStream)cameraStream.getTracks().forEach(t=>t.stop());cameraStream=null;detector=null;torchOn=false;$('video').srcObject=null;$('camera').hidden=true;}
$('connection-retry').onclick=()=>{$('connection-error').hidden=true;setOnline(null);restore();};document.querySelectorAll('.tab').forEach(el=>el.addEventListener('click',()=>activate(el.dataset.tab)));['item-has-variants','item-variant-axis','item-variant-values','item-variant-axis-2','item-variant-values-2'].forEach(id=>$(id).addEventListener('input',renderVariantMatrix));$('item-has-variants').addEventListener('change',renderVariantMatrix);$('label-search-form').addEventListener('submit',e=>{e.preventDefault();searchLabelItems($('label-search').value);});$('label-scan').onclick=()=>openCamera('labels');$('label-print-selected').onclick=printSelectedLabels;$('cabin-scan-form').addEventListener('submit',e=>{e.preventDefault();addCabinByCode($('cabin-code').value);});$('cabin-camera').onclick=()=>openCamera('cabin');$('closure-period').onchange=()=>{const custom=$('closure-period').value==='custom';$('closure-start').hidden=!custom;$('closure-end').hidden=!custom;loadClosure();};$('closure-start').onchange=loadClosure;$('closure-end').onchange=loadClosure;$('closure-refresh').onclick=loadClosure;$('ticket-refresh').onclick=loadTicketHistory;$('ticket-search').oninput=loadTicketHistory;
$('search-form').addEventListener('submit',e=>{e.preventDefault();loadCatalogue($('search').value.trim());});
$('refresh').onclick=()=>loadCatalogue($('search').value.trim());
$('scan-catalogue').onclick=()=>openCamera('catalogue');$('scan-basket').onclick=()=>openCamera('basket');
$('basket-form').addEventListener('submit',e=>{e.preventDefault();addBasketByCode($('basket-code').value.trim());});$('clear-basket').onclick=()=>{basket=[];saveBasket();};$('push-basket-pc').onclick=()=>pushBasketToPc();
$('new-item').onclick=newItem;$('cancel-item').onclick=()=>{$('item-form').hidden=true;};$('item-form').addEventListener('submit',saveItem);['item-type','item-brand-abbr','item-reference','item-reference-date'].forEach(id=>$(id).addEventListener('input',syncMobileItemName));['item-type','item-brand-abbr','item-reference','item-reference-date'].forEach(id=>$(id).addEventListener('input',syncMobileItemName));$('item-barcode-scan').onclick=()=>openCamera('item');
$('manage-search-form').addEventListener('submit',e=>{e.preventDefault();loadCatalogue($('manage-search').value.trim(),$('manage-results'),true);});
$('quick-expense-open').onclick=()=>activate('expense');$('quick-items-open').onclick=()=>activate('items');$('quick-owner-open').onclick=()=>activate('owner');$('quick-expense-form').addEventListener('submit',saveQuickExpense);$('reload-dashboard').onclick=loadDashboard;$('report-period').onchange=()=>{const custom=$('report-period').value==='custom';$('report-start').hidden=!custom;$('report-end').hidden=!custom;loadDashboard();};$('report-start').onchange=loadDashboard;$('report-end').onchange=loadDashboard;$('owner-form').addEventListener('submit',saveOwnerSettings);$('send-z').onclick=sendZ;
$('close-camera').onclick=closeCamera;$('retry-camera').onclick=()=>openCamera(scanTarget);$('camera-switch').onclick=switchCamera;$('camera-torch').onclick=toggleTorch;$('camera-capture').onclick=()=>$('camera-file').click();$('camera-file').onchange=()=>{captureBarcodePhoto($('camera-file').files[0]);$('camera-file').value='';};$('scan-fullscreen').onclick=()=>openCamera('catalogue');$('scanner-manual-form').addEventListener('submit',e=>{e.preventDefault();const code=$('scanner-manual-code').value.trim();if(code)loadCatalogue(code,$('catalogue-results'),false);$('scanner-manual-code').value='';});$('logout').onclick=async()=>{try{await request('/logout',{method:'POST',body:'{}'});}catch(_){}token='';localStorage.removeItem('samarina_token');localStorage.removeItem('samarina_authenticated');location.reload();};
window.addEventListener('online',()=>{if(token)restore();window.setInterval(()=>{if(!document.hidden)request('/heartbeat',{method:'POST',body:JSON.stringify({})}).catch(()=>{});},45000);});window.addEventListener('offline',()=>setOnline(false));
renderBasket();
restore();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/mobile/sw.js', { scope: '/mobile/' }).catch(function () {});
})();