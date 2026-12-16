'use strict';
const {normalizeColor,normalizeType,parsePack,auditLine,auditInvoice,buildPosName}=require('../../../src/services/gemini-invoice-extractor');
describe('Gemini invoice normalization and math audit',()=>{
 test('normalizes multilingual colours and strips supplier code noise',()=>{
  expect(normalizeColor('-29 BURGUNDY 酒')).toBe('BURGUNDY');
  expect(normalizeColor('黑色#006/Noir/Black')).toBe('BLACK');
  expect(normalizeColor('咖啡/Coffee')).toBe('COFFEE');
  expect(normalizeColor('')).toBe('UNSPECIFIED');
 });
 test('maps garment names',()=>{expect(normalizeType('Robe longue')).toBe('DRESS');expect(normalizeType('Pantalon')).toBe('PANT');});
 test('parses pack multiplication',()=>{expect(parsePack('1 x 6',null)).toBe(6);expect(parsePack('6 x 1',null)).toBe(6);});
 test('flags row and invoice arithmetic discrepancies',()=>{
  expect(auditLine({reference:'A1',quantity:6,unit_price:10,line_total:60}).math_ok).toBe(true);
  expect(auditLine({reference:'A1',quantity:6,unit_price:10,line_total:50}).review_required).toBe(true);
  expect(auditInvoice([{reference:'A1',quantity:6,unit_price:10,line_total:60}],61).invoice_math_ok).toBe(false);
 });
 test('builds POS names from invoice date',()=>{expect(buildPosName({type:'Robe',brandAbbreviation:'MQN',date:'2026-12-04',reference:'214'})).toBe('DRESS MQN-12-26/214');});
});
