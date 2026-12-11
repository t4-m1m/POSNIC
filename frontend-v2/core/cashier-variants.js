const normalizeKey = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('fr');
function normalizeCashierColor(value) {
  if (value && typeof value === 'object') {
    const channels = Array.isArray(value) ? value : [value.r ?? value.red, value.g ?? value.green, value.b ?? value.blue];
    if (channels.length >= 3 && channels.slice(0,3).every(channel => Number.isFinite(Number(channel)))) {
      return '#' + channels.slice(0,3).map(channel => Math.max(0,Math.min(255,Math.round(Number(channel)))).toString(16).padStart(2,'0')).join('').toUpperCase();
    }
    return '';
  }
  const raw = String(value ?? '').trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(raw)) {
    const hex = raw.slice(1,7);
    return '#' + (hex.length === 3 ? hex.split('').map(part => part + part).join('') : hex).toUpperCase();
  }
  const rgb = raw.match(/^rgba?\(\s*([\d.]+%?)\s*,\s*([\d.]+%?)\s*,\s*([\d.]+%?)/i);
  if (rgb) {
    const channels = rgb.slice(1,4).map(channel => channel.endsWith('%') ? Number(channel.slice(0,-1)) * 2.55 : Number(channel));
    if (channels.every(Number.isFinite)) return '#' + channels.map(channel => Math.max(0,Math.min(255,Math.round(channel))).toString(16).padStart(2,'0')).join('').toUpperCase();
  }
  return '';
}

const CASHIER_COLOR_RGB = Object.freeze({
 noir:'0, 0, 0',black:'0, 0, 0',blanc:'255, 255, 255',white:'255, 255, 255',
 'blanc casse':'245, 240, 230',ecru:'245, 240, 230','off white':'245, 240, 230',ivoire:'255, 255, 240',ivory:'255, 255, 240',
 rouge:'220, 38, 38',red:'220, 38, 38',bordeaux:'128, 0, 32',burgundy:'128, 0, 32',grenat:'128, 0, 32',wine:'114, 47, 55',
 corail:'255, 127, 80',coral:'255, 127, 80',orange:'255, 140, 0',
 bleu:'37, 99, 235',blue:'37, 99, 235','bleu ciel':'135, 206, 235','bleu clair':'173, 216, 230','bleu marine':'0, 0, 128',navy:'0, 0, 128',
 'bleu roi':'65, 105, 225','royal blue':'65, 105, 225','bleu canard':'31, 111, 120',turquoise:'64, 224, 208',cyan:'0, 255, 255',
 vert:'22, 163, 74',green:'22, 163, 74','vert bouteille':'0, 106, 78','vert olive':'128, 128, 0',olive:'128, 128, 0',
 'vert menthe':'152, 255, 152',mint:'152, 255, 152','vert emeraude':'80, 200, 120',emerald:'80, 200, 120',kaki:'120, 134, 107',khaki:'120, 134, 107',
 rose:'236, 72, 153',pink:'236, 72, 153','rose pale':'250, 218, 221','rose poudre':'232, 180, 184',fuchsia:'255, 0, 255',magenta:'255, 0, 255',
 violet:'139, 92, 246',purple:'128, 0, 128',lilas:'200, 162, 200',lilac:'200, 162, 200',lavande:'230, 230, 250',lavender:'230, 230, 250',
 jaune:'255, 215, 0',yellow:'255, 215, 0',moutarde:'212, 160, 23',mustard:'212, 160, 23',
 beige:'214, 194, 165',camel:'193, 154, 107',nude:'227, 185, 164',marron:'139, 69, 19',brown:'139, 69, 19',
 chocolat:'123, 63, 0',chocolate:'123, 63, 0',taupe:'139, 133, 137',caramel:'198, 142, 23',
 gris:'128, 128, 128',gray:'128, 128, 128',grey:'128, 128, 128','gris clair':'211, 211, 211','gris fonce':'64, 64, 64',
 silver:'192, 192, 192',argent:'192, 192, 192',or:'212, 175, 55',gold:'212, 175, 55',bronze:'205, 127, 50',cuivre:'184, 115, 51',copper:'184, 115, 51',
 creme:'255, 253, 208',cream:'255, 253, 208',transparent:'255, 255, 255'
});
export function resolveCashierColorRgb(name, value) {
 const raw = value && typeof value === 'object'
  ? (value.colorRgb ?? value.rgb ?? value.rgbColor ?? value.rgb_color ?? value.colorHex ?? value.color_hex ?? value.hex ?? value.hexCode ?? value.hex_code ?? value.swatch ?? value.color ?? '')
  : value;
 const normalized = normalizeCashierColor(raw);
 if (normalized && normalized.toUpperCase() !== '#B8A99A') {
  const hex = normalized.slice(1, 7);
  return [0, 2, 4].map(offset => parseInt(hex.slice(offset, offset + 2), 16)).join(', ');
 }
 const rawKey = normalizeKey(raw);
 if (rawKey && CASHIER_COLOR_RGB[rawKey]) return CASHIER_COLOR_RGB[rawKey];
 return CASHIER_COLOR_RGB[normalizeKey(name)] || '148, 163, 184';
}

function savedColorValue(meta) {
  if (!meta || typeof meta !== 'object') return typeof meta === 'string' ? meta.trim() : '';
  const keys = ['colorHex','color_hex','hex','hexCode','hex_code','swatch','rgb','rgbColor','rgb_color','color'];
  for (const key of keys) {
    const value = meta[key];
    if (value === undefined || value === null || String(value).trim() === '') continue;
    // #B8A99A was the old universal beige fallback, not a trustworthy saved color.
    if (typeof value === 'string' && /^#B8A99A$/i.test(value.trim())) continue;
    return value;
  }
  return '';
}
function field(source, names) {
  if (!source || typeof source !== 'object') return '';
  const wanted = new Set(names.map(normalizeKey));
  for (const [key, value] of Object.entries(source)) if (wanted.has(normalizeKey(key)) && value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
  return '';
}
function attribute(row, names, fallbackKeys) {
  const attrs = row?.variant_attributes || row?.attributes || row?.options || {};
  return field(attrs, names) || field(row, fallbackKeys);
}
function axisValue(row, axisNumber) {
  const axis = String(row?.['variant_axis_' + axisNumber] || '').trim();
  const attrs = row?.variant_attributes || row?.attributes || {};
  const fromAttributes = axis ? field(attrs, [axis]) : '';
  const fromOptions = Array.isArray(row?.variant_options)
    ? row.variant_options.find(option => normalizeKey(option?.axis) === normalizeKey(axis))?.value
    : '';
  const direct = row?.['variant_value_' + axisNumber];
  return String(fromAttributes || fromOptions || direct || '').trim();
}
function semanticAxis(row, kind) {
  const axes = [1, 2].map(number => ({
    number,
    name: String(row?.['variant_axis_' + number] || '').trim()
  })).filter(axis => axis.name);
  const pattern = kind === 'color' ? /couleur|color|colour|coloris|teinte|shade/i : /taille|size|pointure|dimension/i;
  const match = axes.find(axis => pattern.test(normalizeKey(axis.name)));
  return match ? axisValue(row, match.number) : '';
}
function legacyPair(row, index) {
  const value = String(row?.variant_value || row?.variant_label || '').trim();
  if (!value) return '';
  const parts = value.split(/\s*(?:\/|·|×|\|)\s*/);
  return parts[index] || '';
}
const COLOR_NAMES = ['Couleur', 'Color', 'Colour', 'Coloris', 'color_name', 'colour_name', 'variant_color', 'variantColor', 'teinte', 'shade'];
const SIZE_NAMES = ['Taille', 'Size', 'Pointure', 'size_name', 'variant_size', 'variantSize'];
export function normalizeCashierVariantFamily(rows, fallback = {}) {
  const source = Array.isArray(rows) ? rows : [];
  const parent = source.find(row => row?.parent_model)?.parent_model || fallback?.parent_model || fallback || {};
  const variants = source.map(row => {
    const id = String(row?._id || row?.id || row?.item_id || row?.variantId || row?.variant_id || '').trim();
    const color = field(row?.variant_attributes || row?.attributes || row?.options, COLOR_NAMES)
      || semanticAxis(row, 'color')
      || field(row, ['color', 'colour', 'couleur', 'colorName', 'colourName', 'color_name', 'colour_name', 'variant_color', 'variantColor'])
      || (String(row?.variant_axis_1 || '').trim() ? '' : field(row, ['option1', 'variant_value_1']))
      || legacyPair(row, 0);
    const size = field(row?.variant_attributes || row?.attributes || row?.options, SIZE_NAMES)
      || semanticAxis(row, 'size')
      || field(row, ['size', 'taille', 'pointure', 'sizeName', 'size_name', 'variant_size', 'variantSize'])
      || (String(row?.variant_axis_2 || '').trim() ? '' : field(row, ['option2', 'variant_value_2']))
      || legacyPair(row, 1);
    const rawStock = row?.available_quantity ?? row?.quantity_available ?? row?.stock_quantity ?? row?.stock ?? row?.quantity ?? 0;
    const stock = Number(rawStock);
    return { ...row, _id: id, id, _selectorColor: String(color).trim(), _selectorSize: String(size).trim(), available_quantity: Number.isFinite(stock) ? Math.max(0, stock) : 0, track_inventory: row?.track_inventory !== false && row?.trackInventory !== false, barcode_id: String(row?.barcode_id || row?.barcode || row?.barcodeId || ''), selling_price: Number(row?.selling_price ?? row?.sell_price ?? row?.price ?? 0) || 0 };
  }).filter(row => row._id && row._selectorColor && row._selectorSize);
  if (!variants.length) throw new Error('Aucune variante SKU valide avec couleur et taille ne correspond à cet article.');
  // A cell can contain more than one real SKU in legacy catalogues. Keep every
  // distinct SKU selectable; never merge stock or discard a barcode/identity.
  // Repeated API projections of the same SKU ID are collapsed safely.
  const uniqueVariants = [];
  const seenIds = new Set();
  for (const row of variants) {
    if (seenIds.has(row._id)) continue;
    seenIds.add(row._id);
    uniqueVariants.push(row);
  }
  const cells = new Map();
  for (const row of uniqueVariants) {
    const key = normalizeKey(row._selectorColor) + '|' + normalizeKey(row._selectorSize);
    const bucket = cells.get(key) || [];
    bucket.push(row);
    cells.set(key, bucket);
  }
  const duplicateCells = [...cells.values()]
    .filter(bucket => bucket.length > 1)
    .map(bucket => ({ color: bucket[0]._selectorColor, size: bucket[0]._selectorSize, skuIds: bucket.map(row => row._id) }));
  const parentColors = Array.isArray(parent.colors) ? parent.colors : [];
  const rowColorNames = variants.map(row => row._selectorColor);
  const parentColorNames = parentColors.map(color => String(color?.name ?? color?.value ?? color ?? '').trim()).filter(Boolean);
  const matrixColorNames = [...new Map([...parentColorNames, ...rowColorNames].map(name => [normalizeKey(name), name])).values()];
  const colorMetadata = name => {
    const key = normalizeKey(name);
    const parentMeta = parentColors.find(color => normalizeKey(color?.name ?? color?.value ?? color) === key);
    const rowMeta = variants.find(row => normalizeKey(row._selectorColor) === key);
    const raw = savedColorValue(parentMeta) || savedColorValue(rowMeta);
    const rgb = resolveCashierColorRgb(name, raw);
    return { name, colorHex: 'rgb(' + rgb + ')', colorRgb: rgb };
  };
  const colors = [...new Set(rowColorNames.map(normalizeKey))].map(key => colorMetadata(rowColorNames.find(value => normalizeKey(value) === key)));
  const matrixColors = matrixColorNames.map(colorMetadata);
  const sizeOrder = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', 'TU', '34', '35', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46'];
  const sortSizes = values => [...new Set(values.map(value => String(value?.name ?? value?.value ?? value ?? '').trim()).filter(Boolean))].sort((a, b) => {
    const ai = sizeOrder.indexOf(a.toUpperCase()), bi = sizeOrder.indexOf(b.toUpperCase());
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi) || a.localeCompare(b, 'fr', { numeric: true });
  });
  const sizes = sortSizes(variants.map(row => row._selectorSize));
  const matrixSizes = sortSizes([...(Array.isArray(parent.sizes) ? parent.sizes : []), ...variants.map(row => row._selectorSize)]);
  const parentName = String(parent.variant_parent_name || parent.parent_product_name || fallback.variant_parent_name || fallback.parent_product_name || parent.name || parent.item_name || parent.items_name || parent.product_name || fallback.name || fallback.item_name || 'Article').trim();
  return { parent: { ...parent, name: parentName }, variants: uniqueVariants, colors, sizes, matrixColors, matrixSizes, duplicateCells };
}
export function makeCashierVariantLine(row, parent = {}) {
  const id = String(row?._id || row?.id || '').trim();
  if (!id) throw new Error('Cette variante ne possède pas un identifiant SKU valide.');
  const color = String(row._selectorColor || attribute(row, COLOR_NAMES, ['variant_value_1']) || semanticAxis(row, 'color') || '');
  const size = String(row._selectorSize || attribute(row, SIZE_NAMES, ['variant_value_2']) || semanticAxis(row, 'size') || '');
  if (!color || !size) throw new Error('La couleur ou la taille exacte de cette variante est introuvable.');
  const rawBase = String(parent.name || parent.item_name || parent.items_name || parent.product_name || parent.variant_parent_name || row.variant_parent_name || row.parent_model?.name || row.name || row.item_name || 'Article').trim();
  const suffix = ' · ' + [color, size].join(' / ');
  const baseName = rawBase.toLocaleLowerCase('fr').endsWith(suffix.toLocaleLowerCase('fr')) ? rawBase.slice(0, -suffix.length).trim() : rawBase;
  const displayName = baseName + suffix, barcode = String(row.barcode_id || row.barcode || row.barcodeId || ''), price = Number(row.selling_price ?? row.sell_price ?? row.price ?? 0) || 0;
  return { ...row, _id: id, id, variantId: id, variant_id: id, name: displayName, item_name: displayName, items_name: displayName, product_name: displayName, variant_parent_name: baseName, parent_product_name: baseName, variant_display_name: displayName, _selectorColor: color, _selectorSize: size, color, colour: color, size, barcode, barcode_id: barcode, sellingPrice: price, selling_price: price, sell_price: price, available_quantity: Math.max(0, Number(row.available_quantity) || 0), variant_attributes: { ...(row.variant_attributes || row.attributes || {}), Couleur: color, Taille: size } };
}
