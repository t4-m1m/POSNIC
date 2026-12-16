'use strict';

// Remote, schema-constrained invoice understanding. Images are resized on CPU;
// PDFs are passed through intact so Gemini can inspect every page and its layout.
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const MODEL = 'gemini-3.8-flash';
const DOCUMENT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    document_type: { type: 'STRING', enum: ['invoice','delivery_note','purchase_order','proforma','unknown'] },
    supplier_name: { type: 'STRING', nullable: true },
    document_reference: { type: 'STRING', nullable: true },
    document_date: { type: 'STRING', nullable: true },
    currency: { type: 'STRING', nullable: true },
    declared_total: { type: 'NUMBER', nullable: true },
    declared_quantity: { type: 'NUMBER', nullable: true },
    lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
      reference: { type: 'STRING', nullable: true },
      description: { type: 'STRING', nullable: true },
      garment_type: { type: 'STRING', nullable: true },
      brand: { type: 'STRING', nullable: true },
      color_original: { type: 'STRING', nullable: true },
      color_normalized: { type: 'STRING', nullable: true },
      size: { type: 'STRING', nullable: true },
      pack_expression: { type: 'STRING', nullable: true },
      quantity: { type: 'NUMBER', nullable: true },
      unit_price: { type: 'NUMBER', nullable: true },
      line_total: { type: 'NUMBER', nullable: true },
      currency: { type: 'STRING', nullable: true },
      evidence_quote: { type: 'STRING', nullable: true },
      source_page: { type: 'INTEGER', nullable: true },
      confidence: { type: 'NUMBER' }
    }, required: ['reference','description','garment_type','brand','color_original','color_normalized','size','pack_expression','quantity','unit_price','line_total','currency','evidence_quote','source_page','confidence'] } }
  },
  required: ['document_type','supplier_name','document_reference','document_date','currency','declared_total','declared_quantity','lines']
};
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const parseNumber = value => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let s = String(value).replace(/[\s€$]/g, '').replace(/[^\d,.-]/g, '');
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g,'').replace(',','.') : s.replace(/,/g,'');
  else if (s.includes(',')) { const tail=s.split(',').pop(); s=tail.length===3?s.replace(/,/g,''):s.replace(',','.'); }
  const n = Number(s); return Number.isFinite(n) ? n : null;
};
function decodeDataUrl(dataUrl) {
  const match = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(String(dataUrl || ''));
  if (!match) throw Object.assign(new Error('Format invalide. Utilisez JPG, PNG, WebP ou PDF.'), { status: 400 });
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES) throw Object.assign(new Error('Document vide ou supérieur à 20 Mo.'), { status: 413 });
  return { bytes, mimeType: match[1].toLowerCase() };
}
async function prepareDocument(dataUrl, sharpImpl) {
  const decoded = decodeDataUrl(dataUrl);
  if (decoded.mimeType === 'application/pdf') return { ...decoded, base64: decoded.bytes.toString('base64') };
  let sharp = sharpImpl;
  if (!sharp) { try { sharp = require('sharp'); } catch (_) { sharp = null; } }
  if (sharp) {
    const optimized = await sharp(decoded.bytes, { limitInputPixels: 40000000 })
      .rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    return { bytes: optimized, mimeType: 'image/jpeg', base64: optimized.toString('base64') };
  }
  return { ...decoded, base64: decoded.bytes.toString('base64') };
}
function normalizeColor(value) {
  const s = String(value || '').normalize('NFKC').toLocaleLowerCase('fr');
  const aliases = [
    ['BLACK',['黑色','黑','noir','black']],['WHITE',['白色','白','blanc','white']],
    ['NAVY',['藏青','深蓝','海军蓝','marine','navy']],['BLUE',['蓝色','蓝','bleu','blue']],
    ['RED',['红色','红','rouge','red']],['BURGUNDY',['酒红','酒紅','勃艮第','bordeaux','burgundy','wine red']],
    ['PINK',['粉色','粉红','粉紅','rose','pink']],['PURPLE',['紫色','紫','violet','purple']],
    ['KHAKI',['军绿','卡其绿','olive','kaki','khaki']],['GREEN',['绿色','绿','vert','green']],
    ['BEIGE',['米色','杏色','beige','cream']],['COFFEE',['咖啡','coffee','café','cafe']],
    ['BROWN',['棕色','marron','brown','camel']],['GREY',['灰色','灰','gris','grey','gray']]
  ];
  for (const [name, terms] of aliases) if (terms.some(term => s.includes(term))) return name;
  const latin = s.replace(/[\u3400-\u9fff]/g,' ').replace(/#[\w-]+/g,' ').replace(/^[\s\-\d]+/,'').replace(/\s+/g,' ').trim();
  return latin ? latin.toUpperCase().replace(/[^A-Z0-9 -]/g,'').trim() : 'UNSPECIFIED';
}
function normalizeType(value) {
  const s=String(value||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const rules=[['DRESS',/robe|dress/],['ENSEMBLE',/ensemble|set/],['COAT',/blouson|coat|doudoune/],['BLAZER',/veste|blazer|jacket/],['TOP',/top|pull|chemise|shirt|sweater/],['PANT',/pantalon|jean|trouser|pant/],['SKIRT',/jupe|skirt/],['BAG',/sac|bag/],['SHOES',/chaussure|shoe|sneaker/]];
  return (rules.find(([,re])=>re.test(s))||['ARTICLE'])[0];
}
function parsePack(expression, quantity) {
  const m=String(expression||'').match(/(\d+(?:[.,]\d+)?)\s*[x×*]\s*(\d+(?:[.,]\d+)?)/i);
  if (m) return round2(parseNumber(m[1])*parseNumber(m[2]));
  return parseNumber(quantity);
}
function auditLine(line) {
  const q=parsePack(line.pack_expression, line.quantity), p=parseNumber(line.unit_price), t=parseNumber(line.line_total);
  const missing=[];
  if (!line.reference) missing.push('reference');
  if (!(q>0)) missing.push('quantity');
  if (!(p>=0)) missing.push('unit_price');
  if (!(t>=0)) missing.push('line_total');
  const expected=q>0 && p>=0 ? round2(q*p) : null;
  const difference=expected!==null && t!==null ? round2(t-expected) : null;
  return { ...line, quantity:q, unit_price:p, line_total:t, color_normalized:normalizeColor(line.color_normalized||line.color_original),
    math_expected_total:expected, math_difference:difference, missing_fields:missing,
    math_ok:difference!==null && Math.abs(difference)<=0.02, review_required:missing.length>0 || difference===null || Math.abs(difference)>0.02 };
}
function auditInvoice(lines, declaredTotal) {
  const rows=(Array.isArray(lines)?lines:[]).map(auditLine);
  const computed=rows.every(x=>x.line_total!==null) ? round2(rows.reduce((s,x)=>s+x.line_total,0)) : null;
  const declared=parseNumber(declaredTotal);
  return { lines:rows, computed_line_total:computed, declared_total:declared,
    total_difference:computed!==null&&declared!==null?round2(computed-declared):null,
    invoice_math_ok:computed!==null&&declared!==null&&Math.abs(computed-declared)<=0.02&&rows.every(x=>x.math_ok),
    review_required:computed===null||declared===null||Math.abs((computed??0)-(declared??0))>0.02||rows.some(x=>x.review_required) };
}
function parseInvoiceDate(value) {
  const raw=String(value||'').trim();
  let m=raw.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
  if(m)return new Date(Date.UTC(Number(m[3]),Number(m[2])-1,Number(m[1])));
  m=raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if(m)return new Date(Date.UTC(Number(m[1]),Number(m[2])-1,Number(m[3])));
  const d=new Date(raw);return Number.isFinite(d.getTime())?d:null;
}
function buildPosName({ type, brandAbbreviation, date, reference, overrideDate }) {
  const d=parseInvoiceDate(overrideDate||date);
  if (!d || Number.isNaN(d.getTime())) return '';
  const mm=String(d.getUTCMonth()+1).padStart(2,'0'), yy=String(d.getUTCFullYear()).slice(-2);
  const brand=String(brandAbbreviation||'').toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,3);
  const ref=String(reference||'').toUpperCase().replace(/[^A-Z0-9._-]/g,'').replace(/[-_.]{2,}/g,'-');
  return brand&&ref ? normalizeType(type)+' '+brand+'-'+mm+'-'+yy+'/'+ref : '';
}
async function resolveApiKey({ db, branchId } = {}) {
  // A key deliberately saved for this shop must win over any stale machine-wide
  // environment key; otherwise the Settings screen appears to save but Achats
  // keeps authenticating with an unrelated credential.
  if (db?.collection && branchId) {
    try {
      const { ObjectId } = require('mongodb');
      const id = ObjectId.isValid(String(branchId)) ? new ObjectId(String(branchId)) : branchId;
      const row = await db.collection('copilot_settings').findOne({
        branch_id: { $in: [id, String(branchId)] },
      });
      const encrypted = String(row?.settings?.apiKeyEncrypted || '');
      if (encrypted) {
        const crypto = require('crypto');
        const packed = Buffer.from(encrypted, 'base64');
        if (packed.length >= 29) {
          const iv = packed.subarray(0, 12);
          const tag = packed.subarray(12, 28);
          const ciphertext = packed.subarray(28);
          const key = crypto.createHash('sha256')
            .update(process.env.JWT_SECRET || process.env.ENCRYPTION_KEY || 'samarina-pos-local-copilot-key')
            .digest();
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
          decipher.setAuthTag(tag);
          const savedKey = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString().trim();
          if (savedKey) return savedKey;
        }
      }
    } catch (_) {
      // Fall through to an explicitly configured machine-level key.
    }
  }
  return String(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}
async function extractDocument(dataUrl, options = {}) {
  const apiKey=String(options.apiKey||process.env.GEMINI_API_KEY||process.env.GOOGLE_API_KEY||'').trim();
  if (!apiKey) return null;
  const prepared=await prepareDocument(dataUrl, options.sharp);
  const GoogleGenAI=options.GoogleGenAI || require('@google/genai').GoogleGenAI;
  const ai=new GoogleGenAI({ apiKey });
  const prompt=[
    'You are a meticulous wholesale fashion invoice and delivery-note parser.',
    'Inspect the full visual layout, including multi-column and hierarchical rows. A parent model reference may be on a line above indented colour/size/pack subrows; inherit it only when the visual hierarchy supports it.',
    'Support French, English, simplified and traditional Chinese, Turkish and handwritten slips. Preserve original wording and never invent missing values.',
    'Return one structured row per actual colour/size/pack line. Distinguish pack count from per-unit quantity. quantity must be total physical units (pack factor multiplied by pack count).',
    'unit_price is the EUR price per single physical unit, not pack price, subtotal, tax, freight, or invoice balance. line_total is the supplier line total.',
    'If colour is absent or unreadable, set color_original and color_normalized to UNSPECIFIED. Include exact evidence quote and page number.',
    'Do not infer a unit price by dividing totals. Leave unknown numeric fields null. Exclude shipping, tax, deposits and summary rows from article lines unless they are actual goods.',
    'Date should be ISO YYYY-MM-DD when readable. Currency should be ISO code.'
  ].join(' ');
  const parts=[{text:prompt},{inlineData:{mimeType:prepared.mimeType,data:prepared.base64}}];
  const response=await ai.models.generateContent({
    model: options.model||MODEL,
    contents:[{role:'user',parts}],
    config:{responseMimeType:'application/json',responseSchema:DOCUMENT_SCHEMA,temperature:0}
  });
  const raw=response.text || response.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('');
  const parsed=JSON.parse(String(raw||'{}'));
  if (!Array.isArray(parsed.lines)) throw new Error('Gemini returned no structured invoice lines.');
  const audited=auditInvoice(parsed.lines,parsed.declared_total);
  return {
    ...parsed, ...audited, provider:MODEL,
    lines:audited.lines.map(line=>({...line,reference:String(line.reference||'').trim(),description:String(line.description||'').trim(),
      brand:String(line.brand||'').trim(),garment_type:normalizeType(line.garment_type||line.description),
      color:line.color_normalized,confidence:Math.max(0,Math.min(100,Number(line.confidence)||0)),
      raw_text:String(line.evidence_quote||''),source_line:String(line.evidence_quote||''),source_page:line.source_page||1,
      currency:String(line.currency||parsed.currency||'EUR').toUpperCase(),review_status:'unmatched'}))
  };
}
module.exports={MODEL,DOCUMENT_SCHEMA,decodeDataUrl,prepareDocument,normalizeColor,normalizeType,parsePack,auditLine,auditInvoice,parseInvoiceDate,buildPosName,resolveApiKey,extractDocument};
