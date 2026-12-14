'use strict';
const express=require('express');
const {protect}=require('../middleware/auth');
const controller=require('../controllers/product-intelligence.controller');
const router=express.Router();
router.use(protect);
router.get('/:id',controller.get);
module.exports=router;
