'use strict';
const BaseModel=require('../models/base.model');
const {ObjectId}=require('mongodb');
const crypto=require('crypto');
const {searchImages,downloadImage}=require('../services/item-image-finder');
const admin=req=>{
 const roles=[req.user?.role,req.user?.usertype,req.user?.role_name,req.user?.user_type].map(x=>String(x||'').toLowerCase().replace(/[^a-z]/g,''));
 return roles.some(x=>['admin','adminuser','administrator','superadmin','superadministrator','owner','root','superuser'].includes(x))||req.user?.is_admin===true||req.user?.is_super_admin===true||req.user?.isSuperAdmin===true;
};
const branchOf=req=>req.tenantContext?.branchId||req.user?.branch_id||req.session?.branch_id;
const permitted=(req,action)=>req.user?.access?.item?.[action]!==false;
function decrypt(value){
 try{const b=Buffer.from(value,'base64'),iv=b.subarray(0,12),tag=b.subarray(12,28),data=b.subarray(28),key=crypto.createHash('sha256').update(process.env.JWT_SECRET||process.env.ENCRYPTION_KEY||'samarina-pos-local-copilot-key').digest(),d=crypto.createDecipheriv('aes-256-gcm',key,iv);d.setAuthTag(tag);return Buffer.concat([d.update(data),d.final()]).toString();}catch{return '';}
}
function json(res,data){return res.json({type:'success',data});}
function fail(res,message,status=400){return res.status(status).json({type:'error',message});}
function productQueries(b){
 const name=String(b.name||'').trim().slice(0,140),brand=String(b.brand||'').trim().slice(0,100),reference=String(b.reference||'').trim().slice(0,100),barcode=String(b.barcode||'').trim().slice(0,80),description=String(b.description||'').trim().slice(0,160);
 const exact=[brand,name,reference].filter(Boolean).join(' '),queries=[];
 if(exact)queries.push([exact,barcode].filter(Boolean).join(' '));
 if(brand&&reference)queries.push('"'+brand+'" "'+reference+'" product');
 if(barcode)queries.push('"'+barcode+'" product image');
 if(name&&!exact.includes(name))queries.push(name+' '+description);
 if(!queries.length&&description)queries.push(description);
 return [...new Set(queries)].slice(0,4);
}
exports.search=async(req,res)=>{
 try{
  if(!branchOf(req))return fail(res,'Contexte boutique manquant.',400);
  if(!permitted(req,'read'))return fail(res,'Accès catalogue refusé.',403);
  const queries=productQueries(req.body||{});if(!queries.length)return fail(res,'Saisissez un nom, une marque, une référence ou un code-barres.');
  const results=[],seen=new Set();
  for(const query of queries){
   try{const found=await searchImages(query,8);for(const row of found){if(seen.has(row.url))continue;seen.add(row.url);let domain='';try{domain=new URL(row.url).hostname.replace(/^www\./,'');}catch{}results.push({...row,domain,source:'Bing Images'});if(results.length>=16)break;}}catch(error){if(!results.length)throw error;}
   if(results.length>=16)break;
  }
  return json(res,{results,queries,provider:'Bing Images'});
 }catch(error){return fail(res,error.message||'Recherche d’images indisponible.',502);}
};
exports.preview=async(req,res)=>{
 try{
  if(!branchOf(req))return fail(res,'Contexte boutique manquant.',400);
  if(!permitted(req,'read'))return fail(res,'Accès catalogue refusé.',403);
  const url=String(req.body?.url||'').trim();if(!url||url.length>3000)return fail(res,'Adresse de photo invalide.');
  const image=await downloadImage(url),mime=image.extension==='jpg'?'image/jpeg':'image/'+image.extension;
  return json(res,{dataUrl:'data:'+mime+';base64,'+image.buffer.toString('base64'),width:image.width,height:image.height,extension:image.extension});
 }catch(error){return fail(res,error.message||'Téléchargement de la photo impossible.',422);}
};
exports.generate=async(req,res)=>{
 try{
  if(!branchOf(req))return fail(res,'Contexte boutique manquant.',400);
  if(!admin(req))return fail(res,'La génération IA est réservée à l’administrateur.',403);
  if(!permitted(req,'write'))return fail(res,'Accès catalogue en écriture refusé.',403);
  const db=await BaseModel.getDb(),branch=branchOf(req),id=ObjectId.isValid(String(branch))?new ObjectId(String(branch)):branch;
  const cfg=(await db.collection('copilot_settings').findOne({branch_id:id}))?.settings||{};
  const encryptedImageKey=cfg.imageApiKeyEncrypted||(cfg.provider==='openai'?cfg.apiKeyEncrypted:'');if(!encryptedImageKey)return fail(res,'Ajoutez une clé OpenAI Images dans Paramètres → Copilote IA → Visual AI Product Studio.',400);
  const key=decrypt(encryptedImageKey);if(!key)return fail(res,'La clé OpenAI enregistrée ne peut pas être déchiffrée. Enregistrez-la à nouveau dans les paramètres Copilote.',400);
  const prompt=String(req.body?.prompt||'').trim().slice(0,2500);if(!prompt)return fail(res,'Décrivez le visuel à créer.');
  const name=String(req.body?.name||'').trim().slice(0,140),brand=String(req.body?.brand||'').trim().slice(0,100),reference=String(req.body?.reference||'').trim().slice(0,100);
  const identity=[brand,name,reference].filter(Boolean).join(' · ');
  const finalPrompt='Create a professional retail product image. Product identity supplied by the merchant: '+(identity||'merchant supplied product')+'. '+prompt+'. Preserve the reference product faithfully: do not invent or alter brand marks, model geometry, colorway, materials, seams, hardware, labels, or proportions. If no reference image is supplied, do not invent a real-world brand logo or claim exact product authenticity. No added text, no watermark.';
  const input=String(req.body?.referenceImage||'');
  let response;
  if(input){
   const match=input.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/i);if(!match)return fail(res,'La photo de référence doit être une image JPEG, PNG ou WebP valide.');
   const bytes=Buffer.from(match[2],'base64');if(!bytes.length||bytes.length>5*1024*1024)return fail(res,'La photo de référence doit peser 5 Mo maximum.');
   const mime='image/'+match[1].toLowerCase(),form=new FormData();form.append('model','gpt-image-2.5-flare');form.append('prompt',finalPrompt);form.append('quality','high');form.append('output_format','jpeg');form.append('size','1024x1024');form.append('image[]',new Blob([bytes],{type:mime}), 'product-reference.'+(mime==='image/jpeg'?'jpg':mime.split('/')[1]));
   response=await fetch('https://api.openai.com/v1/images/edits',{method:'POST',headers:{Authorization:'Bearer '+key},body:form,signal:AbortSignal.timeout(120000)});
  }else{
   response=await fetch('https://api.openai.com/v1/images/generations',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-image-2.5-flare',prompt:finalPrompt,n:1,size:'1024x1024',quality:'high',output_format:'jpeg'}),signal:AbortSignal.timeout(120000)});
  }
  const body=await response.json().catch(()=>({}));
  if(!response.ok){const detail=body?.error?.message||('OpenAI Images API · HTTP '+response.status);return fail(res,detail,response.status===429?429:502);}
  const encoded=body?.data?.[0]?.b64_json;if(!encoded)return fail(res,'Le fournisseur IA n’a retourné aucune image exploitable.',502);
  return json(res,{dataUrl:'data:image/jpeg;base64,'+encoded,revisedPrompt:body.data[0].revised_prompt||finalPrompt,model:'gpt-image-2.5-flare',width:1024,height:1024});
 }catch(error){return fail(res,error.name==='TimeoutError'?'La génération a dépassé le délai autorisé. Réessayez avec une instruction plus courte.':error.message||'Génération IA impossible.',502);}
};

exports.test=async(req,res)=>{
 try{
  if(!branchOf(req)||!admin(req))return fail(res,'Cette vérification est réservée à l’administrateur.',403);
  const db=await BaseModel.getDb(),branch=branchOf(req),id=ObjectId.isValid(String(branch))?new ObjectId(String(branch)):branch,cfg=(await db.collection('copilot_settings').findOne({branch_id:id}))?.settings||{};
  const supplied=String(req.body?.apiKey||'').trim(),key=supplied||(cfg.imageApiKeyEncrypted?decrypt(cfg.imageApiKeyEncrypted):(cfg.provider==='openai'?decrypt(cfg.apiKeyEncrypted):''));
  if(!key)return fail(res,'Saisissez une clé OpenAI Images ou enregistrez-la dans les paramètres.');
  const response=await fetch('https://api.openai.com/v1/models',{headers:{Authorization:'Bearer '+key},signal:AbortSignal.timeout(12000)});
  if(!response.ok){const data=await response.json().catch(()=>({}));return fail(res,data?.error?.message||'OpenAI a refusé la clé (HTTP '+response.status+').',response.status===401?401:502);}
  return json(res,{valid:true,message:'Clé OpenAI valide. Le Studio peut générer et retoucher des images.'});
 }catch(error){return fail(res,error.message||'Vérification OpenAI impossible.',502);}
};
