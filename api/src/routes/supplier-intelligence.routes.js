'use strict';
const express=require('express');
const router=express.Router();
const {protect}=require('../middleware/auth');
const controller=require('../controllers/supplier-intelligence.controller');
router.use(protect);
router.get('/:id',controller.get);
module.exports=router;
