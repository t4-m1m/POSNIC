'use strict';
const express=require('express');
const {ObjectId}=require('mongodb');
const {protect}=require('../middleware/auth');
const router=express.Router();router.use(protect);
function scope(req){const u=req.user||{},branch=req.tenantContext?.branchId||req.session?.selectedBranchId||req.session?.branch_id||u.branch_id||u.branchId||u.branch?._id||u.default_branch_id,license=req.tenantContext?.licenseId||u.license||u.license_id;if(!req.db||!branch||!license||!ObjectId.isValid(String(branch))){const e=new Error('Active branch and license context are required.');e.status=403;throw e;}return {branch_id:new ObjectId(String(branch)),license:ObjectId.isValid(String(license))?new ObjectId(String(license)):license};}
function col(req){return req.db.collection('fitting_room_events');}
async function indexes(req){await col(req).createIndex({branch_id:1,license:1,eventId:1},{unique:true,name:'fitting_room_event_identity'});await col(req).createIndex({branch_id:1,license:1,timestamp:-1},{name:'fitting_room_event_date'});}
router.post('/events',async(req,res)=>{try{const s=scope(req),items=Array.isArray(req.body?.events)?req.body.events:[];if(items.length>200)return res.status(413).json({type:'error',message:'Maximum 200 events per sync.'});await indexes(req);const ops=[];for(const x of items){const eventId=String(x?.eventId||'').slice(0,100),sku=String(x?.sku||'').trim().slice(0,120),eventType=String(x?.eventType||''),outcome=x?.outcome==null?null:String(x.outcome),timestamp=new Date(x?.timestamp);if(!eventId||!sku||!['try_on','cart','sold','rejected','cabin_add','cabin_remove','cabin_sold','cabin_rejected'].includes(eventType)||!['cart','sold','rejected',null].includes(outcome)||!Number.isFinite(timestamp.getTime()))continue;ops.push({updateOne:{filter:{...s,eventId},update:{$setOnInsert:{...s,eventId,sku,variant:String(x.variant||'').slice(0,120),cabinId:Number(x.cabinId)||null,sourceEventId:String(x.sourceEventId||'').slice(0,100),itemId:String(x.itemId||'').slice(0,100),name:String(x.name||sku).slice(0,180),timestamp,outcome,eventType,rejectReason:String(x.rejectReason||'').slice(0,80),createdAt:new Date()}},upsert:true}});}if(ops.length)await col(req).bulkWrite(ops,{ordered:false});res.json({type:'success',data:{accepted:ops.length}});}catch(e){res.status(e.status||500).json({type:'error',message:e.message||'Could not save fitting-room events.'});}});
router.delete('/events/:eventId',async(req,res)=>{try{const s=scope(req),eventId=String(req.params.eventId||'').slice(0,100);if(!eventId)return res.status(400).json({type:'error',message:'Event ID is required.'});await indexes(req);const result=await col(req).deleteOne({...s,eventId});res.json({type:'success',data:{deleted:result.deletedCount||0}});}catch(e){res.status(e.status||500).json({type:'error',message:e.message||'Could not remove fitting-room event.'});}});

router.get('/cabins',async(req,res)=>{
 try{
  const s=scope(req);await indexes(req);
  const events=await col(req).find(s).sort({timestamp:1}).limit(3000).toArray();
  const cabins=[1,2,3,4].map(cabinId=>({cabinId,items:[]}));
  for(const event of events){
   const cabin=cabins.find(x=>x.cabinId===Number(event.cabinId));if(!cabin)continue;
   if(event.eventType==='cabin_add'||event.eventType==='try_on'&&event.cabinId){
    cabin.items.push({eventId:event.eventId,itemId:String(event.itemId||''),sku:event.sku||'',name:event.name||event.sku||'Article',variant:event.variant||''});
   }else if(['cabin_remove','cabin_sold','cabin_rejected'].includes(event.eventType)){
    const index=cabin.items.findIndex(x=>x.eventId===event.sourceEventId);if(index>=0)cabin.items.splice(index,1);
   }
  }
  res.json({cabins,eventsCount:events.length,updatedAt:new Date().toISOString()});
 }catch(e){res.status(e.status||500).json({type:'error',message:e.message||'Could not load live fitting rooms.'});}
});

router.get('/analytics',async(req,res)=>{try{const s=scope(req),match={...s};if(req.query.from||req.query.to){match.timestamp={};if(req.query.from){const d=new Date(req.query.from);if(Number.isFinite(d.getTime()))match.timestamp.$gte=d;}if(req.query.to){const d=new Date(req.query.to);if(Number.isFinite(d.getTime()))match.timestamp.$lte=d;}}const q=String(req.query.q||'').trim();if(q){const safe=q.replace(/[.*+?^$()|[\]\\]/g,'\\$&');match.$or=[{sku:{$regex:safe,$options:'i'}},{name:{$regex:safe,$options:'i'}},{variant:{$regex:safe,$options:'i'}}];}await indexes(req);const rows=await col(req).aggregate([{$match:match},{$group:{_id:{sku:'$sku',variant:'$variant'},name:{$last:'$name'},tryOns:{$sum:{$cond:[{$in:['$eventType',['try_on','cabin_add']]},1,0]}},cart:{$sum:{$cond:[{$eq:['$eventType','cart']},1,0]}},sold:{$sum:{$cond:[{$or:[{$eq:['$outcome','sold']},{$eq:['$eventType','cabin_sold']}]},1,0]}},rejected:{$sum:{$cond:[{$or:[{$eq:['$outcome','rejected']},{$eq:['$eventType','cabin_rejected']}]},1,0]}},reasons:{$push:{$cond:[{$and:[{$eq:['$outcome','rejected']},{$ne:['$rejectReason','']}]},'$rejectReason',null]}}}},{$project:{_id:0,sku:'$_id.sku',variant:'$_id.variant',name:1,tryOns:1,cart:1,sold:1,rejected:1,reasons:1,rate:{$cond:[{$gt:['$tryOns',0]},{$round:[{$multiply:[{$divide:['$sold','$tryOns']},100]},0]},0]}}},{$sort:{tryOns:-1,sku:1}}]).toArray();for(const x of rows){const c={};for(const r of x.reasons||[])if(r)c[r]=(c[r]||0)+1;x.topRejectReason=Object.entries(c).sort((a,b)=>b[1]-a[1])[0]?.[0]||'';delete x.reasons;}const tryOns=rows.reduce((n,x)=>n+x.tryOns,0),cart=rows.reduce((n,x)=>n+x.cart,0),sold=rows.reduce((n,x)=>n+x.sold,0),topArticle=[...rows].sort((a,b)=>b.tryOns-a.tryOns)[0]||null,alertSku=rows.filter(x=>x.tryOns>=3).sort((a,b)=>a.rate-b.rate||b.tryOns-a.tryOns)[0]||null;res.json({type:'success',data:{rows,summary:{tryOns,cart,sold,topArticle,alertSku}}});}catch(e){res.status(e.status||500).json({type:'error',message:e.message||'Could not load fitting-room analytics.'});}});
module.exports=router;
