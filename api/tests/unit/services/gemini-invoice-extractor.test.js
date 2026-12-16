'use strict';
const {MODEL,normalizeColor,normalizeType,parsePack,auditLine,auditInvoice,buildPosName,resolveApiKey}=require('../../../src/services/gemini-invoice-extractor');
describe('Gemini invoice normalization and math audit',()=>{
 test('uses the supported current AI Studio Flash model',()=>{expect(MODEL).toBe('gemini-3.8-flash');});
 test('prefers the key saved for the current shop over a machine-wide environment key',async()=>{
  const crypto=require('crypto'),branchId='64f8f2f4c2b9c0a1e4b12345',savedKey='AIzaSy-shop-specific-test-key';
  const secret=process.env.JWT_SECRET||process.env.ENCRYPTION_KEY||'samarina-pos-local-copilot-key';
  const key=crypto.createHash('sha256').update(secret).digest(),iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  const ciphertext=Buffer.concat([cipher.update(savedKey,'utf8'),cipher.final()]);
  const encrypted=Buffer.concat([iv,cipher.getAuthTag(),ciphertext]).toString('base64');
  const previousGemini=process.env.GEMINI_API_KEY,previousGoogle=process.env.GOOGLE_API_KEY;
  process.env.GEMINI_API_KEY='AIzaSy-machine-wide-stale-key';process.env.GOOGLE_API_KEY='';
  try{
   const db={collection:()=>({findOne:jest.fn().mockResolvedValue({settings:{apiKeyEncrypted:encrypted}})})};
   await expect(resolveApiKey({db,branchId})).resolves.toBe(savedKey);
  }finally{
   if(previousGemini===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=previousGemini;
   if(previousGoogle===undefined)delete process.env.GOOGLE_API_KEY;else process.env.GOOGLE_API_KEY=previousGoogle;
  }
 });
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
