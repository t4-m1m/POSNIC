'use strict';
const { ObjectId }=require('mongodb');
const BaseModel=require('../models/base.model');
const Service=require('../services/supplier-intelligence.service');
const service=new Service();
module.exports={
 async overview(req,res){
  try{if(req.user?.access?.supplier?.read===false)return res.status(403).json({type:'error',message:'Accès refusé.',data:null});const user=req.user||{},branch=req.tenantContext?.branchId||req.session?.selectedBranchId||req.session?.branch_id||user.branch_id||user.branch?._id||user.default_branch_id||user.branch_access?.[0]?.branch_id||null,license=req.tenantContext?.licenseId||user.license||user.license_id||null;if(branch)BaseModel.currentBranch=ObjectId.isValid(String(branch))?new ObjectId(String(branch)):branch;if(license)BaseModel.license=ObjectId.isValid(String(license))?new ObjectId(String(license)):license;const data=await service.getOverview({branchId:branch,licenseId:license});return res.json({type:'success',message:'Analyse globale des achats.',data});}catch(error){console.error('supplier-intelligence.overview:',error);return res.status(500).json({type:'error',message:error.message||'Analyse indisponible.',data:null});}
 },
 async brands(req,res){
  try{if(req.user?.access?.supplier?.read===false)return res.status(403).json({type:'error',message:'Accès refusé.',data:null});const user=req.user||{},branch=req.tenantContext?.branchId||req.session?.selectedBranchId||req.session?.branch_id||user.branch_id||user.branch?._id||user.default_branch_id||user.branch_access?.[0]?.branch_id||null,license=req.tenantContext?.licenseId||user.license||user.license_id||null;if(branch)BaseModel.currentBranch=ObjectId.isValid(String(branch))?new ObjectId(String(branch)):branch;if(license)BaseModel.license=ObjectId.isValid(String(license))?new ObjectId(String(license)):license;const data=await service.getBrandAnalytics({branchId:branch,licenseId:license});return res.json({type:'success',message:'Analyse des achats par marque.',data});}catch(error){console.error('supplier-intelligence.brands:',error);return res.status(500).json({type:'error',message:error.message||'Analyse indisponible.',data:null});}
 },
 async get(req,res){
  try{
   if(req.user?.access?.supplier?.read===false)return res.status(403).json({type:'error',message:'Accès refusé.',data:null});
   const user=req.user||{},branch=req.tenantContext?.branchId||req.session?.selectedBranchId||req.session?.branch_id||user.branch_id||user.branch?._id||user.default_branch_id||user.branch_access?.[0]?.branch_id||null;
   const license=req.tenantContext?.licenseId||user.license||user.license_id||null;
   if(branch)BaseModel.currentBranch=ObjectId.isValid(String(branch))?new ObjectId(String(branch)):branch;
   if(license)BaseModel.license=ObjectId.isValid(String(license))?new ObjectId(String(license)):license;
   const result=await service.get(req.params.id,{branchId:branch,licenseId:license});
   return res.json({type:'success',message:'Analyse fournisseur chargée.',data:result});
  }catch(error){
   const status=/introuvable|invalide/i.test(error.message)?404:500;
   console.error('supplier-intelligence.get:',error);
   return res.status(status).json({type:'error',message:error.message||'Impossible de charger l’analyse fournisseur.',data:null});
  }
 }
};
