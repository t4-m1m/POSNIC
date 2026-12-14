'use strict';
const { ObjectId } = require('mongodb');
const BaseController=require('./base.controller');
const BaseModel=require('../models/base.model');
const ProductIntelligenceService=require('../services/product-intelligence.service');
class ProductIntelligenceController extends BaseController{
 constructor(){super();this.service=new ProductIntelligenceService();this.get=this.get.bind(this);}
 async get(req,res){
  try{
   if(req.user?.access?.item?.read===false)return this.error(res,'Accès refusé.',403);
   const user=req.user||{},rawBranch=req.tenantContext?.branchId||user.branch_id||user.branchId||BaseModel.currentBranch||null,branch=rawBranch&&ObjectId.isValid(String(rawBranch))?new ObjectId(String(rawBranch)):rawBranch;
   const allowed=user.branch_access;
   if(branch&&Array.isArray(allowed)&&allowed.length&&!allowed.some(entry=>String(entry.branch_id||entry._id||entry)===String(branch)))return this.error(res,'Accès refusé à cette boutique.',403);
   BaseModel.currentBranch=branch;
   const result=await this.service.get(req.params.id);
   return this.success(res,result,'Analyse produit chargée.');
  }catch(error){const status=/introuvable|invalide/i.test(error.message)?404:500;console.error('product-intelligence.get:',error);return this.error(res,error.message||'Impossible de charger l’analyse produit.',status);}
 }
}
module.exports=new ProductIntelligenceController();
